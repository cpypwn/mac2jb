const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { a } = require('../shared/rpc.cjs');
const { request } = require('./tools/endpoint.cjs');
const { verifyProof } = require('./memory/verify-proof.cjs');
const { save, read } = require('./ro/runtime.cjs');
const {retryBlockers} = require('./acquisition-retry.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// The acquisition owns native allocations until retire() completes.
async function start() {
  // Keep retries bounded; uncertain cleanup blocks any further attempt.
  const MAX_ATTEMPTS = 3;
  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; ++attempt) {
    const logFile = path.join(__dirname, 'acquisition.log');

    try {
      await fs.promises.unlink(logFile);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const log = fs.createWriteStream(logFile, { flags: 'wx', mode: 0o600 });
    await new Promise((resolve, reject) => { log.once('open', resolve); log.once('error', reject); });
    const child = spawn(process.execPath, [path.join(__dirname, 'memory/probe-reserved-gap.cjs')],
      { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
    let reportFile, exited, spawnError;
    child.once('error', error => { spawnError = error; });
    const done = new Promise(resolve => child.once('close', (code, signal) => {
      exited = { code, signal }; log.end(); resolve(exited);
    }));
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', line => {
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (row.stage === 'connected') reportFile = row.file;
    });
    const abandon = async () => {
      if (!exited) child.kill('SIGKILL');
      await done;
    };
    try {
      // Allow the bounded clean-alias search and its finally cleanup to finish;
      // this supervisor does not alter race timing or geometry.
      const deadline = Date.now() + 20 * 60 * 1000;
      let report, recorded = false;
      for (; ;) {
        if (reportFile) {
          report = await read(reportFile);
          if (!recorded) {
            // Keep the scratch owner discoverable even if acquisition later fails.
            await save(path.join(__dirname, 'current-acquisition.json'), { session: a.session, report: reportFile });
            recorded = true;
          }
        }
        if (report?.memoryControl?.ready) break;
        if (exited || spawnError || Date.now() >= deadline) {
          let summary = '';
          try {
            const failed = reportFile ? await read(reportFile) : null;
            if (failed?.failureSummary) summary = ' [' + failed.failureSummary.kind + ': ' + failed.failureSummary.message + ']';
          } catch {}
          throw Error('FS acquisition did not complete' + summary + '. Inspect ' + logFile + '; restart the console before another launch.');
        }
        await delay(500);
      }
      if (report.session !== a.session || report.error || report.cleanupError) {
        const summary = report.failureSummary ? ' [' + report.failureSummary.kind + ': ' + report.failureSummary.message + ']' : '';
        throw Error('FS acquisition has an error or belongs to another session' + summary);
      }
      const proof = await verifyProof(reportFile, a.session);
      const supervisorReport = path.join(__dirname, 'acquisition-supervisor.json');
      await save(supervisorReport, { stage: 'memory-ready', attempts: [{ report: reportFile }] });
      const current = {
        session: a.session, report: reportFile, supervisorReport,
        socketPath: report.memoryControl.socketPath, proof, finished: new Date().toISOString()
      };
      await save(path.join(__dirname, 'current-acquisition.json'), current);
      return {
        ...current, abandon,
        async retire() {
          const latest = await read(reportFile);
          const retained = latest.retainedMemory;
          if (!latest.memoryControl?.ready || latest.placementUncertain || retained?.pending ||
            latest.memoryControl.pending || latest.retained.threads.length ||
            retained?.promoted && (!retained.ready || !retained.canonical || !retained.zeroCountVerified))
            throw Error('The retained endpoint cannot be retired from its current state');
          const state = latest.nativeRo;
          if (state?.worker && !state.worker.joined) throw Error('A native worker is still pending');
          const result = await request(current.socketPath, { command: 'retire' });
          if (!result.retired && !result.retiring) throw Error('The retained endpoint did not retire');
          const deadline = Date.now() + 60000;
          while (!exited && Date.now() < deadline) await delay(100);
          if (!exited) throw Error('FS cleanup timed out; inspect ' + reportFile);
          const final = await read(reportFile);
          if (exited.code !== 0 || !final.cleanedUp || final.cleanupError)
            throw Error('FS resources did not clean up completely; inspect ' + reportFile);
          return { cleanedUp: true, report: reportFile };
        },
      };
    } catch (error) {
      let blockers = [];
      try {blockers = retryBlockers(reportFile ? await read(reportFile) : null);}
      catch (readError) {blockers = ['failure-report-unreadable: ' + readError.message];}
      await abandon();
      if (blockers.length) {
        const stopped = Error(error.message + ' Global acquisition retry blocked: ' + blockers.join(', ') + '.');
        stopped.cause = error;
        stopped.retryBlocked = {report: reportFile || null, blockers};
        throw stopped;
      }
      lastError = error;
    }
    if (attempt < MAX_ATTEMPTS - 1) await delay(1000);
  }
  throw lastError;
}

module.exports = { start };
