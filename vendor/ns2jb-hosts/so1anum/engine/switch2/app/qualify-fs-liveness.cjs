// Prove that FS still serves fresh requests after a stage-2 acquisition has
// retired. The borrowed application mount is never closed; only our cloned
// domain object and application allocation are owned here.
const fs = require('node:fs/promises');
const path = require('node:path');
const {Session, live, check} = require('./session.cjs');
const mounted = require('./mounted-save.cjs');
const filesystem = require('./filesystem.cjs');

async function main(mounts = null) {
  const label = 'post-stage2-fs-liveness-' + Date.now();
  const session = new Session(label);
  const file = path.join(__dirname, label + '.json');
  const proof = {file, session: live.session,
    started: new Date().toISOString(), verified: false};
  let handle, failure;
  try {
    await session.initialize();
    handle = await mounted.cloneMountedFilesystem(session, 'save', mounts);
    const type = await filesystem.pathMethod(session, handle, 7, '/');
    check(!type.result && type.data.length >= 4 && type.data.readUInt32LE() === 0,
      'Fresh save-filesystem root query failed');
    const space = await filesystem.pathMethod(session, handle, 11, '/');
    check(!space.result && space.data.length >= 8,
      'Fresh save-filesystem free-space query failed');
    proof.rootType = type.data.readUInt32LE();
    proof.freeBytes = space.data.readBigUInt64LE().toString();
    proof.verified = true;
  } catch (error) {
    proof.error = error.stack;
    failure = error;
  } finally {
    try {
      if (await session.ready()) {
        if (handle && session.handles.has(handle)) await session.close(handle);
        await session.cleanup();
      }
    } catch (error) {
      proof.cleanupError = error.stack;
      failure ||= error;
    }
    proof.cleanedUp = !session.base && !session.handles.size && !session.threads.size;
    proof.completed = new Date().toISOString();
    await fs.writeFile(file, JSON.stringify(proof, null, 2) + '\n', {mode: 0o600});
    console.log(JSON.stringify({file, verified: proof.verified, cleanedUp: proof.cleanedUp,
      error: failure?.message}));
  }
  if (failure) throw failure;
  check(proof.verified && proof.cleanedUp, 'Post-stage-2 FS liveness did not verify and clean up');
  return proof;
}

module.exports = {main};
if (require.main === module) main().catch(error => {console.error(error.stack); process.exitCode = 1;});
