const fs = require('node:fs/promises');
const path = require('node:path');
const rpc = require('../shared/rpc.cjs');
const {a} = rpc;
const {connect} = require('./tools/fs-memory.cjs');
const {canRetireAfterFailure, retirementProved} =
  require('./retained/replay-state.cjs');
const runtime = require('./ro/runtime.cjs');
const {read, save, local, hash} = runtime;
const check = (ok, message) => {if (!ok) throw Error(message);};

async function main(args = process.argv.slice(2)) {
  check(args.length <= 2 &&
    args.every(option => ['--dump-firmware', '--hold-rpc'].includes(option)) &&
    new Set(args).size === args.length,
  'Usage: pipeline.cjs [--dump-firmware] [--hold-rpc]');
  const dumpFirmware = args.includes('--dump-firmware');
  const holdRpc = args.includes('--hold-rpc');
  const frontendImage = process.env.NS2_RO_IMAGE ?
    path.resolve(process.env.NS2_RO_IMAGE) : null;
  const externalPayload = process.env.NS2_RO_HELPER_IMAGE ?
    path.resolve(process.env.NS2_RO_HELPER_IMAGE) : frontendImage;
  check(!(frontendImage && externalPayload && frontendImage !== externalPayload),
    'NS2_RO_IMAGE and NS2_RO_HELPER_IMAGE select different images');
  check(!(frontendImage && dumpFirmware),
    'The RO frontend handoff does not run the firmware dump');
  const payloadFile = externalPayload ||
    path.join(__dirname, 'ro/payload/main');
  const stage2AttemptLimit = 10;
  const file = path.join(__dirname, 'pipeline.json');
  const record = {session: a.session, started: new Date().toISOString(), stages: [],
    loaderGate: 'fast-console',
    ...(externalPayload ? {externalPayload: payloadFile} : {}),
    ...(frontendImage ? {roFrontend: true} : {}),
    stage2: {attemptLimit: stage2AttemptLimit, attempts: [],
      exhausted: false}};
  await fs.writeFile(file, JSON.stringify(record) + '\n', {flag: 'wx', mode: 0o600});
  async function stage(name, action) {
    console.log(name);
    const row = {name, started: new Date().toISOString(), status: 'running'};
    record.stages.push(row); await save(file, record);
    const rpcBefore = await rpc.counters().catch(error => {
      row.rpcCounterError = error.message;
      return null;
    });
    try {
      row.result = await action(); row.status = 'complete';
      return row.result;
    } catch (error) {row.status = 'failed'; row.error = error.stack; throw error;}
    finally {
      if (rpcBefore) {
        try {row.rpc = rpc.counterDelta(rpcBefore, await rpc.counters());}
        catch (error) {row.rpcCounterError = error.message;}
      }
      row.finished = new Date().toISOString(); await save(file, record);
    }
  }
  const script = (folder, name) => stage(folder + '/' + name, async () => {
    const implementation = require(path.join(__dirname, folder, name + '.cjs'));
    const entry = implementation.main || implementation.inspect;
    check(typeof entry === 'function', folder + '/' + name + ' has no in-process entry point');
    const summary = await entry();
    return summary;
  });
  async function proveStage2Replay(error, attempt) {
    if (!error?.acquisitionCleanedUp || !error.acquisitionReport) return null;
    const final = error.acquisitionState || await read(error.acquisitionReport);
    const liveness = await stage(`Stage 2 attempt ${attempt} replay liveness`, () =>
      require('./app/qualify-fs-liveness.cjs').main(mounts));
    check(liveness.verified && liveness.cleanedUp,
      'Post-failure FS liveness did not verify and clean up');
    check(final.cleanedUp && !final.cleanupError && !final.placementUncertain &&
      !final.replayUnsafe &&
      !final.retained?.threads?.length,
    'Bounded acquisition failure no longer has complete cleanup');
    final.replayProof = {file: liveness.file, session: a.session,
      verified: liveness.verified, cleanedUp: liveness.cleanedUp,
      completed: liveness.completed, afterBoundedFailure: true};
    final.replayVerified = true;
    await save(error.acquisitionReport, final);
    const replay = {attempt, status: 'failed', report: error.acquisitionReport,
      error: error.message, replayVerified: true, liveness};
    record.failureLiveness = replay;
    return replay;
  }
  async function proveRetainedReplay(error, attempt, candidate) {
    const before = candidate.reportState;

    if (!canRetireAfterFailure(before)) return null;
    let retirementError;

    try {await candidate.retire();}
    catch (retireError) {retirementError = retireError.stack;}
    const final = candidate.reportState;

    if (!final.cleanedUp || final.cleanupError || final.placementUncertain ||
        final.replayUnsafe || final.retainedMemory?.pending ||
        final.memoryControl?.pending || final.retained?.threads?.length ||
        !retirementProved(final))
      return null;
    const liveness = await stage(
      `Stage 2 attempt ${attempt} retained replay liveness`, () =>
        require('./app/qualify-fs-liveness.cjs').main(mounts));

    check(liveness.verified && liveness.cleanedUp,
      'Post-retained-failure FS liveness did not verify and clean up');
    final.replayProof = {file: liveness.file, session: a.session,
      verified: liveness.verified, cleanedUp: liveness.cleanedUp,
      completed: liveness.completed, afterRetainedFailure: true};
    final.replayVerified = true;
    await save(candidate.report, final);
    const replay = {attempt, status: 'failed', phase: 'retained-installation',
      report: candidate.report, error: error.message, replayVerified: true,
      liveness, ...(retirementError ? {retirementError} : {})};

    record.failureLiveness = replay;
    return replay;
  }
  let acquisition, held, mounts;
  async function publishHeld(result, donorCleanup,
    resultName = 'fs-execution-current.json') {
    const published = {...result,
      retainedEndpoint: {ready: true, session: a.session,
        socketPath: acquisition.socketPath},
      cleanup: {deferred: true, donor: donorCleanup},
      started: result.started || record.started,
      completed: new Date().toISOString()};
    const resultFile = path.join(__dirname, resultName);
    await save(resultFile, published);
    record.verified = true;
    record.hold = {state: 'ready', started: new Date().toISOString(),
      socketPath: acquisition.socketPath};
    record.result = published;
    let release;
    held = {held: true, resultFile, socketPath: acquisition.socketPath,
      result: published, pipeline: record,
      release(reason = 'request') {
        return release ||= (async () => {
          record.hold = {...record.hold, state: 'releasing', reason,
            released: new Date().toISOString()};
          await save(file, record);
          const cleanup = await stage('Release FS resources', () => acquisition.retire());
          published.cleanup = {...cleanup, donor: donorCleanup};
          published.retainedEndpoint = {...published.retainedEndpoint, ready: false};
          published.completed = new Date().toISOString();
          record.hold = {...record.hold, state: 'closed', closed: published.completed};
          record.result = published;
          record.finished = published.completed;
          await save(resultFile, published);
          await save(file, record);
          return cleanup;
        })();
      }};
    return held;
  }
  try {
    console.log('1/4 Checking the console');
    mounts = await script('app', 'inspect-mounts');
    console.log('2/4 Acquiring FS memory');
    let preparationMemory;

    for (let attempt = 1; attempt <= stage2AttemptLimit; attempt++) {
      const attemptRecord = {attempt, status: 'running'};

      record.stage2.attempts.push(attemptRecord);
      let acquired;

      try {
        await stage(attempt === 1 ? 'FS read, write and restoration' :
          `FS read, write and restoration (retry ${attempt})`,
        async () => {
          acquired = await require('./acquire.cjs').start({mounts});
          return {report: acquired.report, proof: acquired.proof};
        });
        acquisition = acquired;
      } catch (error) {
        const replay = await proveStage2Replay(error, attempt);
        if (!replay) throw error;
        Object.assign(attemptRecord, replay);
        await save(file, record);
        if (attempt === stage2AttemptLimit) {
          record.stage2.exhausted = true;
          await save(file, record);
          throw error;
        }
        console.log(`2/4 Stage 2 attempt ${attempt} cleaned up safely; retrying.`);
        continue;
      }

      try {
        await stage(attempt === 1 ? 'Retained installation and FS bootstrap' :
          `Retained installation and FS bootstrap (retry ${attempt})`, async () => {
          const retained = await require('./retained/install.cjs')
            .main(acquisition.supervisorReport,
              {request: acquisition.requestMemory,
                reportFile: acquisition.report,
                report: acquisition.reportState});
          preparationMemory = await connect(acquisition.report,
            {controller: acquisition.memoryController});
          const root = await preparationMemory.request({command: 'root-open'});
          check(root.initialized && root.clones.length === 1,
            'Dedicated FS root did not initialize');
          const bootstrap = await preparationMemory.request({
            command: 'root-native-fs-bootstrap'});
          check(!bootstrap.pending && bootstrap.rootAddress &&
            bootstrap.notifierAddress && bootstrap.eventHandle,
          'Fused FS setup returned incomplete ownership');
          return {retained, bootstrap};
        });
      } catch (error) {
        const replay = await proveRetainedReplay(error, attempt, acquisition);

        if (!replay) throw error;
        Object.assign(attemptRecord, replay);
        acquisition = null;
        preparationMemory = null;
        await save(file, record);
        if (attempt === stage2AttemptLimit) {
          record.stage2.exhausted = true;
          await save(file, record);
          throw error;
        }
        console.log(`2/4 Stage 2 attempt ${attempt} retained conversion cleaned up safely; retrying.`);
        continue;
      }

      Object.assign(attemptRecord, {status: 'complete',
        report: acquisition.report, proof: acquisition.proof});
      break;
    }
    check(acquisition && preparationMemory,
      'Stage 2 exhausted without retained FS memory');
    console.log('3/4 Starting the native helper');
    const layout = preparationMemory.artifacts.layout;
    await stage('RO bootstrap before policy', () => preparationMemory.request({
      command: 'root-native-bootstrap-pre', layout}));
    const donor = await stage('RO payload and current console policy', async () => {
      const policyStarted = process.hrtime.bigint();
      const policyTiming = {};
      const policyRpc = {};
      let rpcMark = await rpc.counters();
      const mark = async name => {
        policyTiming[name] = Number(process.hrtime.bigint() - policyStarted) / 1e6;
        const next = await rpc.counters();
        policyRpc[name] = rpc.counterDelta(rpcMark, next);
        rpcMark = next;
      };
      const sm = preparationMemory.artifacts.sm;
      const monitor = await preparationMemory.request({command: 'root-native-sm-service', handle: sm.export.handle, name: 'pm:dmnt'});
      check(!monitor.result && !monitor.transport, 'PM monitor did not open');
      await mark('monitorMs');
      const loader = preparationMemory.artifacts.loader;
      const code = await preparationMemory.request({command: 'root-native-code-open', handle: loader.copy.handle, title: '0x0400000000000037'});
      check(!code.result, 'Native RO CodeFS did not open');
      await mark('codeOpenMs');
      await preparationMemory.request({command: 'root-native-file-capture',
        handle: code.handle, name: 'main.npdm'});
      await mark('policyCaptureMs');
      const policyFile = path.join(__dirname, 'ro',
        a.session + '-code-0400000000000037', 'main.npdm');
      const packageFile = path.join(__dirname, 'ro',
        a.session + '-ro-exefs.nsp');
      const built = await require('./ro/package-build.cjs').build(
        payloadFile, policyFile, packageFile);
      const root = acquisition.reportState.ownedRoot?.clones?.[0];
      check(Number.isInteger(root), 'Owned FS root for the RO package is missing');
      const staged = await preparationMemory.request({
        command: 'root-native-package-stage', root, kind: 'ro',
        source: packageFile});
      const opened = await preparationMemory.request({
        command: 'root-native-package-open', root, kind: 'ro',
        selectDonor: true});
      check(!opened.result && opened.entries?.length === 2,
        'RO package did not expose its ExeFS files');
      const result = {...opened, ready: true,
        files: opened.entries.map(item => ({...item, verified: true})),
        package: {file: built.file, size: built.size, staged}};
      check(result.ready && result.files.every(item => item.verified), 'The payload files did not verify');
      await mark('donorReadyMs');
      result.pipelineTiming = policyTiming;
      result.pipelineRpc = policyRpc;
      return result;
    });
    await stage('ro/bind-sessions', () =>
      require('./ro/bind-sessions.cjs').main(preparationMemory, donor,
        preparationMemory.artifacts));
    const launch = await stage('ro/launch-fast', () =>
      require('./ro/launch-fast.cjs').main(preparationMemory));
    check(launch.imageAccepted && launch.restored && launch.pid, 'PM did not accept the payload');
    const activation = await stage('Start RO payload', () =>
      runtime.activate(launch, preparationMemory));
    if (frontendImage) {
      const handoff = await stage('Restore Loader session', () =>
        runtime.handoff(preparationMemory, activation));
      const ready = await stage('Connect to the RO frontend', () =>
        require('./ro/ready.cjs').main());
      const payload = donor.files.find(item => item.name === 'main');

      check(ready.ready && payload.sha256 === hash(await fs.readFile(payloadFile)),
        'RO frontend did not verify or changed during launch');
      const executionRecord = {verified: true, frontend: true,
        session: a.session, report: acquisition.report,
        pid: activation.pid, programId: '0400000000000037',
        payloadSha256: payload.sha256, launch: launch.file,
        identity: activation.file, handoff: handoff.file, ready};

      await save(runtime.executionFile, executionRecord);
      preparationMemory.artifacts.execution = executionRecord;
      const donorCleanup = await stage('4/4 Removing RO package', async () => {
        const result = await preparationMemory.request({command: 'root-native-package-release'});
        check(result.cleanedUp, 'Donor files did not clean up');
        return result;
      });
      const result = {verified: true, restored: true, frontend: ready,
        helper: {pid: activation.pid, programId: '0400000000000037'},
        started: record.started, completed: new Date().toISOString()};

      return publishHeld(result, donorCleanup, 'ro-frontend-current.json');
    }
    const proof = await stage('RO instruction challenges', () =>
      runtime.probe(activation.pid, preparationMemory, activation.serviceManager));
    const handoff = await stage('Restore Loader session', () =>
      runtime.handoff(preparationMemory, activation));
    const payload = donor.files.find(item => item.name === 'main');
    check(payload.sha256 === hash(await fs.readFile(payloadFile)),
      'Payload changed during launch');
    const executionRecord = {verified: true, session: a.session,
      report: acquisition.report,
      pid: proof.pid, programId: '0400000000000037', payloadSha256: payload.sha256,
      proof: proof.file, launch: launch.file, identity: activation.file,
      handoff: handoff.file};

    await save(runtime.executionFile, executionRecord);
    preparationMemory.artifacts.execution = executionRecord;
    if (!dumpFirmware) {
      const donorCleanup = await stage('4/4 Removing RO package', async () => {
        const result = await preparationMemory.request({command: 'root-native-package-release'});
        check(result.cleanedUp, 'Donor files did not clean up');
        return result;
      });
      const result = {verified: true, restored: true,
        helper: {pid: proof.pid, programId: '0400000000000037', proof: proof.file},
        started: record.started, completed: new Date().toISOString()};
      if (holdRpc) return publishHeld(result, donorCleanup);
      const cleanup = await stage('Release FS resources', async () =>
        ({...await acquisition.retire(), donor: donorCleanup}));
      const completed = {...result, cleanup, completed: new Date().toISOString()};
      await save(path.join(__dirname, 'fs-execution-current.json'), completed);
      record.verified = true; record.result = completed;
      return {held: false, result: completed, pipeline: record};
    }
    console.log('4/4 Capturing system code');
    const mapping = await stage('process/qualify', () =>
      require('./process/qualify.cjs').main(preparationMemory,
        executionRecord));
    check(mapping.verified && mapping.cleanup?.finished, 'Native process mapping did not qualify and clean up');
    const execution = await stage('FS instruction challenges', () =>
      require('./process/fs-execute.cjs').main(preparationMemory,
        executionRecord));
    check(execution.verified && execution.restored, 'FS execution or restoration did not verify');
    console.log('Firmware: beginning read-only system-program CodeFS capture');
    record.firmwareDump = await stage('Enumerate and capture installed system code',
      () => require('./firmware-dump.cjs').main(execution,
        preparationMemory, executionRecord));
    const donorCleanup = await stage('Remove RO package', async () => {
      const result = await preparationMemory.request({command: 'root-native-package-release'});
      check(result.cleanedUp, 'Donor files did not clean up');
      return result;
    });
    if (holdRpc) return publishHeld({...execution,
      firmwareDump: record.firmwareDump}, donorCleanup);
    const cleanup = await stage('Release FS resources', async () =>
      ({...await acquisition.retire(), donor: donorCleanup}));
    const result = {...execution, cleanup,
      started: record.started, completed: new Date().toISOString()};
    await save(path.join(__dirname, 'fs-execution-current.json'), result);
    record.verified = true; record.result = result;
  } catch (error) {
    record.error = error.stack;
    if (acquisition) {
      try {
        const latest = acquisition.reportState;
        // Before native setup, the original path or a verified promoted endpoint
        // can still retire and prove complete restoration.
        if (canRetireAfterFailure(latest)) {
          record.failureCleanup = await acquisition.retire();
          check(retirementProved(acquisition.reportState),
            'Retained memory did not prove retirement during failure cleanup');
          const liveness = await stage('Failure cleanup FS liveness', () =>
            require('./app/qualify-fs-liveness.cjs').main(mounts));
          check(liveness.verified && liveness.cleanedUp,
            'Post-cleanup FS liveness did not verify and clean up');
          record.failureLiveness = liveness;
        } else await acquisition.abandon();
      } catch (cleanupError) {
        record.cleanupError = cleanupError.stack;
        await acquisition.abandon();
      }
    }
    throw error;
  } finally {
    if (!held) record.finished = new Date().toISOString();
    else record.ready = new Date().toISOString();
    await save(file, record);
  }
  return held || {held: false, result: record.result,
    pipeline: record, firmwareDump: record.firmwareDump};
}

module.exports = {main};
if (require.main === module) main().catch(error => {console.error(error.stack); process.exitCode = 1;});
