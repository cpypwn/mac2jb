#!/usr/bin/env node
'use strict';
const path = require('node:path');
const net = require('node:net');
const fs = require('node:fs');
const {spawn: spawnProcess} = require('node:child_process');
const {lines} = require('./gui-host.cjs');
const {validLocalFTPURL} = require('./gui-session.cjs');

const applications = Object.freeze({
  'launch-ouncecake': ['ouncecake', 'scripts/gui-ouncecake.cjs']
});
function availableHomebrew(root, application) {
  const marker = path.join(root, 'packaging/runtime-homebrew.json');
  if (!fs.existsSync(marker)) return true;
  try {
    const allowed = JSON.parse(fs.readFileSync(marker, 'utf8')).allowed;
    return Array.isArray(allowed) && allowed.includes(application);
  } catch { return false; }
}
function launchConfiguration(command) {
  const selected = applications[command.action];
  if (!selected) throw Error('Choose a supported homebrew app.');
  const [application, script] = selected;
  if (application === 'ouncecake') {
    if (!net.isIPv4(command.consoleAddress)) throw Error('Enter the Switch’s IPv4 address for OunceCake WebDAV.');
    if (command.mode !== undefined && !['webdav','ftp'].includes(command.mode))
      throw Error('Choose OunceCake WebDAV or FTP.');
    return {application, script, config: {consoleAddress: command.consoleAddress, port: 2121,
      ...(command.mode === 'ftp' ? {mode:'ftp'} : {})}};
  }
  return {application, script, config: {}};
}
function validCatalog(games) {
  return Array.isArray(games) && games.length > 0 && games.length <= 1000 &&
    games.every(game => game && /^[a-f0-9]{16}$/.test(game.titleId) && typeof game.name === 'string' &&
      Buffer.byteLength(game.name) <= 160 && !/[\x00-\x1f\x7f]/.test(game.name) && Array.isArray(game.storages) &&
      game.storages.length >= 1 && game.storages.length <= 3 && new Set(game.storages).size === game.storages.length &&
      game.storages.every(value => [2, 4, 5].includes(value))) && new Set(games.map(game => game.titleId)).size === games.length;
}
function signalOwned(child, signal, group = false) {
  if (!child) return;
  try {
    if (group && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {if (error.code !== 'ESRCH') throw error;}
}
function createDumpDirectory(root) {
  const dumps = path.join(root, 'dumps');
  fs.mkdirSync(dumps, {recursive:true, mode:0o700});
  const info = fs.lstatSync(dumps);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid())
    throw Error('The system-code dump folder is not private to this app session.');
  fs.chmodSync(dumps, 0o700);
  const destination = fs.mkdtempSync(path.join(fs.realpathSync(dumps), 'attached-'));
  fs.chmodSync(destination, 0o700);
  return destination;
}

async function main(options = {}) {
  const root = options.root || path.resolve(__dirname, '..');
  const input = options.input || process.stdin, output = options.output || process.stdout;
  const signals = options.signals || process;
  const emit = options.emit || ((type, fields) => output.write(JSON.stringify({type, ...fields}) + '\n'));
  const prepare = options.prepare || require('./rpc-attachment.cjs').prepare;
  const spawn = options.spawn || spawnProcess, signal = options.signal || signalOwned;
  const releaseMarkers = options.releaseMarkers || require('./homebrew-reentry.cjs').releaseMarkers;
  const makeDumpDirectory = options.createDumpDirectory || createDumpDirectory;
  const graceMs = options.graceMs ?? 300000, pollMs = options.pollMs ?? 2000;
  const preparationAbort = new AbortController();
  let context, attachmentTask, verificationTask, homebrewTask, finishTask, child, dumpTask, dumpChild;
  let attachmentAttempted = false, ready = false, launchAttempted = false, statusBusy = false, claiming = false;
  let finishing = false, closed = false, outputClosed = false, sourceLost = false, failure;
  let dumpBusy = false, dumpStarted = false, dumpClaimed = false, dumpStopTimer;
  let application, config, settled = false, running = false, cleanupBlocked = false, stopRequested = false;
  let awaitingGame = false, gameTitles = new Set(), monitor, stopTimer;
  let resolveDone;
  const done = new Promise(resolve => {resolveDone = resolve;});
  function safeEmit(type, fields = {}) {
    if (outputClosed) return;
    try {emit(type, fields);} catch (error) {
      outputClosed = true;
      if (error.code !== 'EPIPE') failure ||= 'The app event connection failed.';
      void finish('The app connection closed.');
    }
  }
  function fail(message, uncertain = false) {
    failure ||= message;
    if (uncertain && !cleanupBlocked) {
      cleanupBlocked = true;
      safeEmit('cleanup-blocked', {path: context?.directory, resourcesRetained: true,
        message: message + ' The original host and native resources were retained; restart the console before another app attempt.'});
    }
  }
  function stopHomebrew(force = false) {
    if (!child) return;
    if (force || cleanupBlocked || sourceLost) {signal(child, 'SIGKILL', true); return;}
    if (!settled && !stopRequested) {stopRequested = true; signal(child, 'SIGTERM', false);}
    stopTimer ||= setTimeout(() => {
      fail('The selected app did not confirm shutdown.', true);
      signal(child, 'SIGKILL', true);
    }, graceMs);
    stopTimer.unref?.();
  }
  function stopDump() {
    if (!dumpChild) return;
    fail('The system-code dump was interrupted. Keep its partial files and restart the console.', true);
    signal(dumpChild, 'SIGTERM', false);
    dumpStopTimer ||= setTimeout(() => signal(dumpChild, 'SIGKILL', true), 2000);
    dumpStopTimer.unref?.();
  }
  function finish(reason = 'Detaching from the held session.') {
    if (finishing) return finishTask || done;
    finishing = true; ready = false; clearInterval(monitor);
    preparationAbort.abort();
    if (!child && !dumpChild) context?.abortVerification?.();
    finishTask = (async () => {
      safeEmit('rpc-finishing', {message: reason + ' Stopping this app’s helpers; the original host remains open.'});
      await attachmentTask?.catch(() => {});
      stopHomebrew();
      stopDump();
      await homebrewTask?.catch(() => {});
      await dumpTask?.catch(() => {});
      if (dumpClaimed && !dumpStarted && !sourceLost && !cleanupBlocked) {
        try {await context.releaseApplication(); dumpClaimed = false;}
        catch (error) {fail('Could not release the unused dump claim: ' + error.message, true);}
      }
      context?.abortVerification?.();
      await verificationTask?.catch(() => {});
      if (context) {
        try {await context.close();} catch (error) {fail('Could not close the attachment authorization: ' + error.message);}
      }
      closed = true;
      if (failure) safeEmit('failed', {path: context?.directory, cleanupBlocked, resourcesRetained: true, message: failure});
      safeEmit('rpc-detached', {path: context?.directory, sourceSession: context?.sourceSession,
        cleanupBlocked, resourcesRetained: true,
        message: cleanupBlocked ? 'Detached. The original host and uncertain native resources remain held. Restart the console.' :
          'Detached. The original RPC host and its held resources remain open.'});
      resolveDone(failure ? 1 : 0);
    })().catch(error => {
      fail('Attachment shutdown failed: ' + error.message, Boolean(child));
      if (child) {try {signal(child, 'SIGKILL', true);} catch {}}
      safeEmit('failed', {cleanupBlocked, resourcesRetained: true, message: failure});
      closed = true; resolveDone(1);
    });
    return finishTask;
  }
  async function verify() {
    if (!context) throw Error('No verified attachment is available.');
    if (verificationTask) return verificationTask;
    verificationTask = Promise.resolve().then(() => context.verify()).then(status => {
      if (status?.ready === false) throw Error('The original RPC session is no longer ready.');
      return status;
    });
    try {return await verificationTask;} finally {verificationTask = undefined;}
  }
  function lost(error) {
    if (sourceLost || closed || finishing) return;
    sourceLost = true;
    fail('The original RPC session was lost: ' + error.message, Boolean(child));
    stopHomebrew(true);
    void finish('The source connection ended.');
  }
  function monitorSource() {
    if (finishing || closed || !ready || verificationTask || claiming || dumpBusy) return;
    void verify().catch(lost);
  }
  function protocolFailure(message) {
    fail(message);
    stopHomebrew();
  }
  async function homebrew(selection) {
    ({application, config} = selection);
    const ouncecakeMode = application === 'ouncecake';
    let retrySafeFailure, cleanStopProof;
    claiming = true;
    try {
      try {await verify();} catch (error) {lost(error); return;}
      if (finishing) return;
      // claim in the original run before any helper can issue a native request.
      // do not poll while this operation installs its ownership marker.
      await context.claimApplication(application);
    } finally {claiming = false;}
    if (finishing) {
      try {await context.releaseApplication();}
      catch (error) {fail('Could not release the unused application claim: ' + error.message, true);}
      return;
    }
  const configurable = application === 'ouncecake';
    child = spawn(process.execPath, [path.join(root, selection.script), context.directory], {
      cwd: root, detached: true, stdio: [configurable ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: {...process.env, MAC2JB_ATTACHED_RUN_MANIFEST: context.manifestPath}
    });
    const owned = child;
    const outcomeTask = new Promise(resolve => {
      owned.once('error', error => resolve({error}));
      owned.once('close', (code, exitSignal) => resolve({code, signal: exitSignal}));
    });
    const observe = line => {
      if (!line.startsWith('MAC2JB_HOMEBREW ')) {safeEmit('log', {message: line}); return;}
      let event;
      try {event = JSON.parse(line.slice('MAC2JB_HOMEBREW '.length));}
      catch {protocolFailure('The selected app returned an invalid event.'); return;}
      if (!event || typeof event !== 'object' || Array.isArray(event)) {protocolFailure('The selected app returned an invalid event.'); return;}
      if (sourceLost || closed) return;
      if (event.type === 'catalog') {
        if (!ouncecakeMode || gameTitles.size || awaitingGame || running || settled || finishing || !validCatalog(event.games)) {
          protocolFailure('OunceCake returned an invalid game list.'); return;
        }
        gameTitles = new Set(event.games.map(game => game.titleId)); awaitingGame = true;
        safeEmit('homebrew-catalog', {games: event.games, path: context.directory, message: event.message}); return;
      }
      if (!['started', 'progress', 'running', 'stopped', 'failed'].includes(event.type)) return;
      if (settled) {protocolFailure('The selected app sent activity after shutdown.'); return;}
      if (ouncecakeMode && event.type === 'running' &&
          (awaitingGame || gameTitles.size === 0 || event.host !== config.consoleAddress || event.port !== 2121 ||
           event.httpURL !== `http://${config.consoleAddress}:2121/` ||
           config.mode === 'ftp' && !validLocalFTPURL(event.ftpURL))) {
        protocolFailure('OunceCake did not confirm the selected file-service endpoint.'); return;
      }
      if (event.cleanupBlocked === true) fail('The selected app could not confirm native shutdown.', true);
      const wasRunning = running;
      if (event.type === 'running') running = true;
      if (event.type === 'stopped' || event.type === 'failed') {
        running = false; settled = true;
        if (event.type === 'stopped') cleanStopProof = event;
      }
      if (event.type === 'failed') {
        if (event.retrySafe === true && !wasRunning && !cleanupBlocked && !finishing && !failure)
          retrySafeFailure = event;
        else fail(event.message || 'The selected homebrew app failed.');
      }
      if (retrySafeFailure) return;
      safeEmit('homebrew-' + event.type, {path: context.directory, message: event.message,
        ...(ouncecakeMode ? {host: event.host, port: event.port,
          httpURL:event.httpURL,...(event.ftpURL && validLocalFTPURL(event.ftpURL) ? {ftpURL:event.ftpURL} : {}),
          cleanupBlocked} : {})});
    };
    lines(owned.stdout, observe, 1024 * 1024); lines(owned.stderr, observe);
    if (configurable) {
      owned.stdin.on('error', () => protocolFailure('Could not configure the selected app.'));
      try {
        owned.stdin.write(JSON.stringify(config) + '\n');
      } catch {protocolFailure('Could not configure the selected app.');}
    }
    const outcome = await outcomeTask;
    clearTimeout(stopTimer); stopTimer = undefined;
    child = undefined; running = false; awaitingGame = false;
    if (retrySafeFailure && !outcome.error && outcome.code === 1 && !outcome.signal && settled &&
        !cleanupBlocked && !sourceLost && !finishing && !closed && !failure) {
      claiming = true;
      try {
        await verificationTask?.catch(() => {});
        if (sourceLost || finishing) throw Error('The held RPC session changed during cleanup.');
        await context.releaseApplication();
        launchAttempted = false; application = undefined; config = undefined; settled = false;
        safeEmit('homebrew-failed', {path: context.directory, retrySafe: true,
          message: retrySafeFailure.message || 'Preparation failed before transfer. RPC remains open; choose another app.'});
        return;
      } catch (error) {fail('Could not restore the held session after preparation failed: ' + error.message, true);}
      finally {claiming = false;}
    }
    if (!outcome.error && outcome.code === 0 && !outcome.signal && settled &&
        !cleanupBlocked && !sourceLost && !finishing && !closed && !failure) {
      claiming = true;
      try {
        await verificationTask?.catch(() => {});
        if (sourceLost || finishing) throw Error('The held RPC session changed during shutdown.');
        const status = await verify();
        if (status?.ready !== true) throw Error('The held RPC session is no longer ready.');
        releaseMarkers(context.directory, cleanStopProof, ouncecakeMode);
        await context.releaseApplication();
        launchAttempted = false; application = undefined; config = undefined; settled = false;
        stopRequested = false; gameTitles = new Set();
        safeEmit('homebrew-ready', {path: context.directory,
          message: 'Homebrew stopped. RPC is ready for another app.'});
        return;
      } catch (error) {fail('Could not prepare the held session for another app: ' + error.message, true);}
      finally {claiming = false;}
    }
    if (failure || outcome.error || outcome.code !== 0 || outcome.signal || !settled) {
      fail('The selected app failed or did not confirm shutdown. This launch was not retried.', !settled || Boolean(outcome.signal));
      safeEmit('homebrew-failed', {path: context.directory, cleanupBlocked, message: failure});
    }
  }
  async function dumpSystemCode() {
    if (child) {
      safeEmit('dump-progress', {message:'Stopping the current app before reading system code.'});
      stopHomebrew();
      await homebrewTask;
      if (finishing || closed) return;
      if (child || launchAttempted && !settled || cleanupBlocked || failure)
        throw Error('The current app did not confirm safe shutdown. The system-code dump was not started.');
    }
    if (finishing || closed) return;
    if (launchAttempted) await verify();
    else {
      claiming = true;
      try {await context.claimApplication('system-code-dump'); dumpClaimed = true;}
      finally {claiming = false;}
    }
    if (finishing || closed) return;
    const destination = makeDumpDirectory(root);
    dumpChild = spawn(process.execPath, [path.join(root, 'scripts/gui-dump.cjs'), context.directory, destination], {
      cwd:root, detached:true, stdio:['ignore','pipe','pipe'],
      env:{...process.env, NS2_FIRMWARE_DUMP_DIR:destination}
    });
    dumpStarted = true;
    const helper = dumpChild;
    const outcomeTask = new Promise(resolve => {
      helper.once('error', error => resolve({error}));
      helper.once('close', (code, exitSignal) => resolve({code, signal:exitSignal}));
    });
    const observe = line => {
      if (line.trim().startsWith('Firmware:')) safeEmit('dump-progress', {message:line.trim()});
      else safeEmit('log', {message:line});
    };
    lines(helper.stdout, observe); lines(helper.stderr, observe);
    safeEmit('dump-started', {path:destination, message:'Dumping installed system code through the held RPC session.'});
    const outcome = await outcomeTask;
    clearTimeout(dumpStopTimer); dumpStopTimer = undefined; dumpChild = undefined;
    if (finishing || closed) return;
    if (outcome.error || outcome.code !== 0 || outcome.signal)
      throw Error('The firmware dump failed. Partial files were retained; do not retry this session.');
    const file = path.join(destination, 'firmware-dump.json'), info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
      throw Error('The firmware dump did not produce an owned inventory.');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (manifest.complete !== true || !Array.isArray(manifest.entries) ||
        !Number.isSafeInteger(manifest.inventory?.total) || manifest.inventory.total < 0 ||
        manifest.entries.length !== manifest.inventory.total)
      throw Error('The firmware dump did not produce a complete inventory.');
    if (dumpClaimed) {await context.releaseApplication(); dumpClaimed = false;}
    safeEmit('dump-complete', {path:destination, message:'Firmware dump completed and its inventory verified.'});
  }
  async function control(line) {
    let command;
    try {command = JSON.parse(line);} catch {safeEmit('action-rejected', {message: 'Invalid attachment action.'}); return;}
    if (!command || typeof command !== 'object' || Array.isArray(command)) {safeEmit('action-rejected', {message: 'Invalid attachment action.'}); return;}
    if (closed || finishing) {safeEmit('action-rejected', {message: 'The attachment is closing.'}); return;}
    if (command.action === 'finish') {void finish(); return;}
    if (command.action === 'attach') {
      if (attachmentAttempted) {safeEmit('action-rejected', {message: 'Attach only once in this session.'}); return;}
      if (!command.connection || command.connection.kind !== 'local') {
        safeEmit('action-rejected', {message: 'Choose an existing RPC run folder on this Mac.'}); return;
      }
      attachmentAttempted = true;
      attachmentTask = (async () => {
        context = await prepare(root, command.connection, {signal: preparationAbort.signal});
        if (finishing) return;
        await verify();
        if (finishing) return;
        ready = true;
        safeEmit('rpc-attached', {path: context.directory, sourceSession: context.sourceSession,
          profileId: context.profileId,
          message: context.description || 'Attached to the existing held RPC session.'});
        if (pollMs > 0) {monitor = setInterval(monitorSource, pollMs); monitor.unref?.();}
      })().catch(error => {if (!finishing) {fail('Could not attach: ' + error.message); void finish('Attachment verification failed.');}});
      return;
    }
    if (!ready) {safeEmit('action-rejected', {message: 'Attach to a verified open RPC session first.'}); return;}
    if (command.action === 'stop-homebrew') {
      if (!child || settled || stopRequested || cleanupBlocked || sourceLost || failure) {
        safeEmit('action-rejected', {action:command.action,
          message:'Wait for a running homebrew app before stopping it.'}); return;
      }
      safeEmit('homebrew-stopping', {path:context.directory, message:'Stopping the current homebrew app.'});
      stopHomebrew();
      return;
    }
    if (command.action === 'dump-system-code') {
      if (dumpTask || dumpBusy || statusBusy || claiming || cleanupBlocked || failure ||
          child && (!running || settled)) {
        safeEmit('action-rejected', {action:'dump-system-code',
          message:'Wait for a verified held RPC session and a safely running or stopped app before dumping system code.'});
        return;
      }
      dumpBusy = true;
      dumpTask = dumpSystemCode().catch(error => {
        if (finishing || closed) return;
        fail('The system-code dump did not finish: ' + error.message, dumpStarted);
        void finish('The system-code dump failed.');
      }).finally(() => {dumpBusy = false;});
      return;
    }
    if (applications[command.action]) {
      if (!availableHomebrew(root, applications[command.action][0])) {
        safeEmit('action-rejected', {action:command.action,message:'This homebrew option is unavailable in this build.'}); return;
      }
      let selection;
      try {selection = launchConfiguration(command);} catch (error) {safeEmit('action-rejected', {message: error.message}); return;}
      if (launchAttempted || statusBusy || dumpBusy || cleanupBlocked || failure) {
        safeEmit('action-rejected', {message:'Only one homebrew launch attempt is allowed for this held session.'}); return;}
      launchAttempted = true;
      homebrewTask = homebrew(selection).catch(error => {
        if (finishing && !child) return;
        fail('The selected app could not start: ' + error.message, Boolean(child));
        stopHomebrew();
        safeEmit('homebrew-failed', {path: context.directory, cleanupBlocked, message: failure + ' This launch was not retried.'});
      });
      return;
    }
    if (command.action === 'select-ouncecake-game') {
      if (application !== 'ouncecake' ||
          !awaitingGame || !child || settled || cleanupBlocked ||
          typeof command.titleId !== 'string' || !gameTitles.has(command.titleId)) {
        safeEmit('action-rejected', {message: 'Choose one game from this session’s OunceCake list.'}); return;
      }
      awaitingGame = false;
      child.stdin.write(JSON.stringify({action: 'select-game', titleId: command.titleId}) + '\n'); return;
    }
    if (command.action === 'rpc-status') {
      if (statusBusy || launchAttempted || dumpBusy) {
        safeEmit('action-rejected', {message: 'Wait for the current operation to finish.'}); return;}
      statusBusy = true; safeEmit('rpc-status-started', {message: 'Checking the original held RPC connection.'});
      try {
        const status = await verify();
        if (!finishing) safeEmit('rpc-status', {ready: true, calls: status?.calls, message: 'RPC is connected.'});
      } catch (error) {if (!finishing) {safeEmit('rpc-status', {ready: false, message: 'RPC status failed: ' + error.message}); lost(error);}}
      finally {statusBusy = false;}
      return;
    }
    safeEmit('action-rejected', {message: 'Unsupported attachment action.'});
  }
  const stop = () => {void finish('Attachment stopped.');};
  const inputEnd = () => {void finish('The app closed its attachment controls.');};
  const pipeError = error => {outputClosed = true; if (error.code !== 'EPIPE') fail('The app event connection failed.'); void finish('The app connection closed.');};
  const inputError = () => {fail('The app control connection failed.'); void finish();};
  signals.on('SIGTERM', stop); signals.on('SIGINT', stop); output.on('error', pipeError);
  input.on('error', inputError);
  lines(input, line => {void control(line).catch(error => {fail(error.message); void finish();});}, 4 * 1024 * 1024);
  input.once('end', inputEnd); input.resume();
  try {return await done;}
  finally {
    clearInterval(monitor); clearTimeout(stopTimer); clearTimeout(dumpStopTimer);
    signals.removeListener('SIGTERM', stop); signals.removeListener('SIGINT', stop);
    input.removeListener('end', inputEnd); input.removeListener('error', inputError); input.pause();
    // retain the stdout error listener through exit, just like gui-session,
    // so a delayed EPIPE cannot interrupt owned-helper cleanup.
  }
}
module.exports = {main, launchConfiguration, validCatalog};
if (require.main === module) main().then(code => {process.exitCode = code;}).catch(error => {
  try {process.stdout.write(JSON.stringify({type: 'failed', message: error.message, resourcesRetained: true}) + '\n');} catch {}
  process.exitCode = 1;
});
