// Locate the native allocator's external link from this session's captures.
const fs = require('node:fs/promises');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const memory = require('../tools/endpoint.cjs');
const {SDK_TO_HEAP_BASE, classSpanStarts} = require('./cache-discovery.cjs');
const {captureBytes: inMemoryCaptureBytes} =
  require('../memory/capture-bytes.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };

const ALLOCATOR_INDEX_BYTES = 0x5000;

async function recordPromotion(evidence, discovery, installation) {
  const proof = {session: evidence.session, report: evidence.report,
    array: discovery.array, owner: discovery.owner,
    discoveryGraph: discovery.graph, attempts: []};
  const file = path.join(__dirname, evidence.session + '-retained-install.json');
  const save = () =>
    fs.writeFile(file, JSON.stringify(proof, null, 2) + '\n', {mode: 0o600});

  await save();
  proof.attempts.push({verified: true,
    strategy: 'fused-conversion-and-promotion-dispatch'});
  check(installation?.info,
    'Fused retained conversion did not return its promotion result');
  proof.installation = installation;
  proof.info = proof.installation.info;
  check(proof.info.ready && proof.info.steadyStateReliable &&
    !proof.info.requiresCorruption, 'Retained endpoint did not qualify');
  await save();

  return {file, installation: proof.installation, info: proof.info};
}

async function main(supervisorFile, options = {}) {
  const timingStarted = performance.now();
  let timingPrior = timingStarted;
  const timing = {phases: []};
  const mark = name => {
    const now = performance.now();

    timing.phases.push({name, elapsedMs: now - timingPrior,
      totalMs: now - timingStarted});
    timingPrior = now;
  };

  const rpc = require('../../shared/rpc.cjs');
  let reportFile = options.reportFile;
  let report = options.report;

  if (!reportFile || !report) {
    const deadline = Date.now() + 600000;
    let supervisor;

    for (;;) {
      supervisor = JSON.parse(await fs.readFile(supervisorFile));
      if (supervisor.stage === 'memory-ready') break;
      check(!supervisor.error && Date.now() < deadline,
        'Acquisition did not become ready');
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    reportFile = supervisor.attempts.at(-1).report;
    report = JSON.parse(await fs.readFile(reportFile));
  }
  const current = await rpc.request({command: 'status'});
  const socket = report.memoryControl.socketPath;
  const send = typeof options.request === 'function' ? options.request :
    request => memory.request(socket, request);

  check(current.ready && rpc.a.platform === 2 && rpc.a.session === report.session && report.memoryControl.ready,
    'Expected the current retained boot');
  if (report.retainedMemory?.ready) {
    const info = await send({command: 'retained-info'});

    return {resumed: true, retained: info};
  }

  const info = await send({command: 'info'});

  check(info.phase === 'bootstrap' && info.plan.readOffset >= 0x3000000,
    'Expected a broad bootstrap mapping');
  const evidence = {session: report.session, report: reportFile, started: new Date().toISOString(),
    casesBefore: report.cases.length, attempts: [], timing};

  mark('session-and-bootstrap-state');
  const file = path.join(__dirname, report.session + '-metadata-' + Date.now() + '.json');
  const save = () => fs.writeFile(file, JSON.stringify(evidence, null, 2) + '\n', {mode: 0o600});

  await save();

  try {
    check(report.cacheAddress?.install?.deferred === true,
      'Retained installation requires the deferred fused Stage-2 handoff');
    const result = await send({command: 'retained-bootstrap-fused',
      dynamicBootstrap: true, captureLength: ALLOCATOR_INDEX_BYTES,
      ...(Number.isSafeInteger(options.diagnosticBackgroundDelta) ? {
        diagnosticBackgroundDelta: options.diagnosticBackgroundDelta,
      } : {})});
    const {sdk, heapBase} = result.allocatorLayout;

    evidence.poolHypothesis = {strategy: 'console-fused-node-search'};
    evidence.poolCapture = {skipped: true,
      strategy: 'same-transaction-console-discovery'};
    mark('fused-native-pool-discovery-and-promotion');

    const {installation, ...conversion} = result;

    evidence.attempts.push(conversion);
    await save();
    console.log(JSON.stringify({stage: result.verified ? 'metadata-verified' : 'header-missed',
      file, capture: result.capture}));
    check(result.verified, 'Guarded metadata selection did not take effect');
    mark('bootstrap-to-allocator');
    evidence.verified = true;
    evidence.allocatorLayout = {sdk, heapBase, relation: SDK_TO_HEAP_BASE};
    evidence.allocatorIndex = {...result.allocatorCapture,
      purpose: 'allocator-index'};
    mark('allocator-index');
    const indexBytes = inMemoryCaptureBytes(evidence.allocatorIndex) ||
      await fs.readFile(evidence.allocatorIndex.outputFile);
    const class51 = classSpanStarts(indexBytes, heapBase, 51);
    const class55 = classSpanStarts(indexBytes, heapBase, 55);

    check(class51.length > 0 && class51.length <= 16,
      'Allocator class index has no bounded class-51 span set');
    check(class55.length > 0 && class55.length <= 32,
      'Allocator class index has no bounded class-55 span set');
    evidence.class51Spans = class51;
    evidence.class55Spans = class55;
    evidence.discovery = result.discovery;
    evidence.ownedCache = {array: evidence.discovery.array,
      owner: evidence.discovery.owner};
    mark('console-cache-discovery');
    evidence.installation = await recordPromotion(evidence,
      evidence.discovery, installation);
    mark('host-promotion-proof');
    timing.totalMs = performance.now() - timingStarted;
    console.log(JSON.stringify({stage: 'metadata-promoted', file,
      allocatorIndex: evidence.allocatorIndex, ...evidence.ownedCache,
      retained: evidence.installation}));

    return evidence;
  } catch (error) {
    evidence.error = error.stack;

    throw error;
  } finally {
    evidence.finished = new Date().toISOString();
    await save();
  }
}

if (require.main === module) main(process.argv[2]).catch(error => {console.error(error); process.exitCode = 1;});
module.exports = {main};
