const path = require('node:path');
const {a} = require('../shared/rpc.cjs');
const {verifyProof} = require('./memory/verify-proof.cjs');
const {save, read} = require('./ro/runtime.cjs');

function hasParkedStage2Pool(report) {
  const threads = report.retained?.threads, workers = report.retained?.workers;
  const expected = report.workerPool?.workers;
  if (report.workerPool?.kind !== 'two-generation-vm' ||
      !Number.isInteger(expected) || expected <= 0 || report.retained?.released !== false ||
      !Array.isArray(threads) || !Array.isArray(workers) || workers.length !== expected ||
      threads.length !== workers.length)
    return false;
  const owned = new Set(threads);
  return workers.every(worker => worker.controlFlow === 'vm' && !worker.joined &&
    Number.isSafeInteger(worker.thread) && owned.delete(worker.thread)) && !owned.size;
}

// Acquisition and its retained controller run concurrently on this process's
// event loop. They share the one serialized native transport; no child owns
// console state that the production pipeline cannot account for directly.
async function start(options = {}) {
  let reportFile, control, executionDone = false,
    executionError, memoryController, wake;
  const notify = () => {if (wake) {const resolve = wake; wake = null; resolve();}};
  const execution = require('./memory/probe-reserved-gap.cjs').main({
    mounts: options.mounts,
    onControl(value) {control = value;},
    onMemoryController(value) {
      // Keep the direct controller and its live report after endpoint closure;
      // executionDone is the lifecycle authority. Cleanup still needs the
      // final in-memory report after a successful retire request has stopped
      // the socket-facing endpoint.
      if (value) memoryController = value;
      notify();
    },
    onStage(row) {
      if (row.stage === 'connected') reportFile = row.file;
      if (row.stage === 'memory-ready') {
        reportFile = row.file;
      }
      notify();
    },
  }).then(result => {
    executionDone = true;
    notify();
    return result;
  }, error => {
    executionDone = true;
    executionError = error;
    reportFile ||= error.reportFile;
    notify();
    throw error;
  });
  // Observe a concurrent rejection immediately. Explicit awaits below still
  // receive the original error.
  execution.catch(() => {});

  const abandon = async () => {
    if (!executionDone) control?.abandon();
    try {await execution;} catch {}
  };
  try {
    const deadline = Date.now() + 10 * 60 * 1000;
    let report, recorded = false;
    for (;;) {
      if (reportFile && !recorded) {
        // Keep the scratch owner discoverable even if acquisition later fails.
        await save(path.join(__dirname, 'current-acquisition.json'),
          {session: a.session, report: reportFile});
        recorded = true;
      }
      if (memoryController) {
        report = memoryController.report;
        break;
      }
      if (executionDone || Date.now() >= deadline)
        throw executionError || Error('FS acquisition did not become ready; inspect ' +
          (reportFile || path.join(__dirname, 'memory')) +
          ' and restart the console before another launch.');
      await new Promise(resolve => {
        const finish = () => {clearTimeout(timer); resolve();};
        const timer = setTimeout(() => {
          if (wake === finish) wake = null;
          resolve();
        }, 500);
        wake = finish;
      });
    }
    if (report.session !== a.session || report.error || report.cleanupError)
      throw Error('FS acquisition has an error or belongs to another session');
    const proof = await verifyProof(reportFile, a.session, report);
    const supervisorReport = path.join(__dirname, 'acquisition-supervisor.json');
    await save(supervisorReport, {stage: 'memory-ready', attempts: [{report: reportFile}]});
    const current = {session: a.session, report: reportFile, supervisorReport,
      socketPath: report.memoryControl.socketPath, proof, finished: new Date().toISOString()};
    await save(path.join(__dirname, 'current-acquisition.json'), current);
    let retirement;
    const retire = () => retirement ||= (async () => {
      const latest = memoryController.report;
      const retained = latest.retainedMemory;
      const live = memoryController.state();
      if (!executionDone) {
        // SIGINT/SIGTERM asks the endpoint itself to stop. Once that path has
        // won, its execution promise owns restoration and must finish before
        // the host bridge closes; the socket may already be absent.
        if (control?.stopping()) {
          await execution;
        } else {
          if (!latest.memoryControl?.ready || latest.placementUncertain ||
              retained?.pending || latest.memoryControl.pending ||
              (live.threads.length &&
                !hasParkedStage2Pool({...latest, retained: live})) ||
              retained?.promoted && (!retained.ready || !retained.canonical || !retained.zeroCountVerified))
            throw Error('The retained endpoint cannot be retired from its current state');
          const state = latest.nativeRo;
          if (state?.worker && !state.worker.joined) throw Error('A native worker is still pending');
          const result = await memoryController.request({command: 'retire'});
          if (!result.retired && !result.retiring)
            throw Error('The retained endpoint did not retire');
        }
      }
      // Recursive removal and commit of the probe tree can legitimately take
      // more than a minute. Await this process's controller instead of polling.
      let timeout;
      try {
        await Promise.race([execution, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(Error(
            'FS cleanup timed out; inspect ' + reportFile)), 5 * 60 * 1000);
        })]);
      } finally {clearTimeout(timeout);}
      const final = memoryController.report;
      if (executionError || !final.cleanedUp || final.cleanupError)
        throw Error('FS resources did not clean up completely; inspect ' + reportFile);
      return {cleanedUp: true, report: reportFile};
    })();
    return {
      ...current, abandon,
      requestMemory: memoryController.request,
      memoryController,
      reportState: report,
      retire,
    };
  } catch (error) {
    await abandon();
    if (reportFile) {
      try {
        const final = memoryController?.report || await read(reportFile);
        const threads = final.retained?.threads;
        error.acquisitionReport = reportFile;
        error.acquisitionState = final;
        error.acquisitionCleanedUp = final.cleanedUp === true && !final.cleanupError &&
          !final.placementUncertain && !final.replayUnsafe &&
          Array.isArray(threads) && threads.length === 0 &&
          !final.memoryControl?.pending && !final.retainedMemory?.pending;
      } catch {}
    }
    throw error;
  }
}

module.exports = {start};
