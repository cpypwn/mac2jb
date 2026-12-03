'use strict';

// Which HEN goes on the card.
//
// kaiHEN's release ships the HEN that its own tools use, and the launchers stage that
// release whole: whatever its sdcard/ tree holds is what the card gets. nx2-flow
// (github.com/Olmectron/nx2-flow) starts its games through LayeredFS with a modified
// HEN: the same file, sdcard/kaihen/bin/hen/main, built from Olmectron's kaihen fork.
// With that HEN the card serves a game's files and mods where they are, which the
// stock HEN does not. A launcher that only ever stages the official release therefore
// leaves a card that nx2-flow cannot use.
//
// So the HEN is asked for by name: 'official' stages the release as it is, and
// 'nx2flow' stages it with the fork's HEN in place of the release's own. The fork is
// downloaded from the nx2-flow release that carries it and checked against the
// SHA-256 GitHub publishes for that asset, as the official release is. It is not
// copied into this repository: it is GPL-2.0, and this one is MIT.
//
// The fork's own README says to install the official kaiHEN first and then replace
// only that one file: it is built on 20261201, and mac2jb pins 20261201.1, whose
// bootstrap.bin and ro/main are byte for byte the 20261201 ones. A release whose RO
// or bootstrap is not the fork's base is refused, by digest and not by name, so that
// a later pin that changes them is caught rather than assumed.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const HEN_SOURCE_ENV = 'MAC2JB_KAIHEN_HEN_SOURCE';
const HEN_SOURCES = Object.freeze(['official', 'nx2flow']);

// The one file that is replaced, in a staged release tree.
const HEN_CARD_PATH = 'sdcard/kaihen/bin/hen/main';
// Where layout.cjs's normalizeRelease puts a copy for the hosts that read the flat tree.
const HEN_FLAT_PATH = 'hen/main';

// The nx2-flow release that carries the fork, and the asset in it. The asset is the
// same file in every nx2-flow release that has one (v0.5.0 onwards), so the release
// named here is only where it is fetched from, not which HEN is had.
const NX2FLOW = Object.freeze({
  release: 'v0.6.5',
  repository: 'Olmectron/nx2-flow',
  filename: 'kaihen-nx2-fork-hen-20261201-official.zip',
  url: 'https://github.com/Olmectron/nx2-flow/releases/download/v0.6.5/kaihen-nx2-fork-hen-20261201-official.zip',
  sha256: '54f826d9fe2180302f3943566e3fcb63b5d92149efccd2b122a1c64799c9a8f4',
  maxBytes: 4 * 1024 * 1024,
  // (the HEN inside the asset, so that what is put on the card is checked as well as the asset)
  henSha256: 'a8d38a94ee7739eb0d8de77dacca6bf1da55793766891cdbd23972aaac00cbb0',
  // The base the fork is built on: its README says it works with that release's RO
  // and bootstrap, and with no other.
  base: Object.freeze({
    release: '20261201',
    roSha256: '1fa183f096c3cbecc4c4a6d5da056d29ff260f4657e0edb59798f9334bc51b2f',
    bootstrapSha256: '5cc07ff55890d0653a826e9038bbedfb28ec9e7213f62380f5eeb3c543c79753',
  }),
});

function henSourceFrom(value) {
  return HEN_SOURCES.includes(value) ? value : 'official';
}

// The fork as a pinned archive, in the shape launch.cjs's pinnedArchive takes.
function forkSpec() {
  return Object.freeze({
    label: `nx2-flow HEN (${NX2FLOW.release})`,
    filename: NX2FLOW.filename,
    url: NX2FLOW.url,
    sha256: NX2FLOW.sha256,
    archiveRoot: null,
    maxBytes: NX2FLOW.maxBytes,
    henSource: 'nx2flow',
  });
}

async function digest(file) {
  const hash = crypto.createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    for await (const part of handle.createReadStream()) hash.update(part);
  } finally { await handle.close(); }
  return hash.digest('hex');
}

// Is the staged release one the fork was built for? Its RO and bootstrap have to be
// the ones of the fork's base; nothing else about the release matters. `base` is the
// fork's base, NX2FLOW.base unless another is given.
async function baseMatches(stagedRoot, base = NX2FLOW.base) {
  for (const [file, expected] of [['sdcard/kaihen/bin/ro/main', base.roSha256],
    ['bootstrap.bin', base.bootstrapSha256]]) {
    let have;
    try { have = await digest(path.join(stagedRoot, file)); }
    catch { return {ok: false, reason: `the staged kaiHEN has no ${file}`}; }
    if (have !== expected)
      return {ok: false, reason: `${file} is not the one of kaiHEN ${base.release}, which the nx2-flow HEN is built on`};
  }
  return {ok: true};
}

// The file operations that change the staged tree, so that a test can make one fail.
const FILE_IO = Object.freeze({copyFile: fs.copyFile, rename: fs.rename, rm: fs.rm});

// A failure after which the staged tree is not known to be either the official
// release or the fork. Nothing of that stage may reach the card: the launcher's own
// staging removes its run folder when this reaches it.
function stateUnknown(message, cause) {
  return Object.assign(Error(message, {cause}), {stagedStateUnknown: true});
}

// Put the fork's HEN in place of the release's own, in a staged release tree. The hosts
// read either the sdcard/ path (ns2jb, Seedsow) or the flat copy normalizeRelease made
// (Civ7), and both have to hold the same HEN, so both are replaced or neither is.
//
// Nothing is written into the tree the hosts send until the fork has been checked, and
// nothing is added to it: the work is done in a folder beside the tree, and each file is
// put in place by a rename, so that it is at every moment either the official HEN or the
// fork, whole. If anything fails once a file has been replaced, the official HEN is put
// back and checked; if that cannot be done, the error says the stage is unknown.
//
// `extract` is launch.cjs's extractArchive and `requireRegular` its file check: both
// are passed in, so that this module needs nothing of launch.cjs, which needs this.
// `base` and `henSha256` are what the fork is held to, the pinned ones unless given.
// `io` is the file operations, the real ones unless given.
async function applyFork(stagedRoot, forkArchive,
  {extract, requireRegular, emit = () => {}, base = NX2FLOW.base, henSha256 = NX2FLOW.henSha256,
    io = FILE_IO}) {
  const held = await baseMatches(stagedRoot, base);
  if (!held.ok) throw Error(`The nx2-flow HEN cannot be used with this kaiHEN: ${held.reason}`);
  const targets = [path.join(stagedRoot, HEN_CARD_PATH), path.join(stagedRoot, HEN_FLAT_PATH)];
  for (const target of targets)
    await requireRegular(target, `kaiHEN ${path.relative(stagedRoot, target)}`);
  const official = await digest(targets[0]);
  if (await digest(targets[1]) !== official)
    throw Error('the staged kaiHEN holds two different HENs');
  // (beside the tree, in the launcher's own private run folder: never sent to the card)
  const work = await fs.mkdtemp(path.join(path.dirname(stagedRoot), '.nx2flow-hen-'));
  const replaced = [];
  try {
    await extract(forkArchive, path.join(work, 'unpack'), null);
    const fork = path.join(work, 'unpack', HEN_CARD_PATH);
    await requireRegular(fork, `nx2-flow HEN ${HEN_CARD_PATH}`);
    if (await digest(fork) !== henSha256)
      throw Error('the nx2-flow HEN does not match its pinned SHA-256');
    const kept = path.join(work, 'official');
    await io.copyFile(targets[0], kept);
    if (await digest(kept) !== official) throw Error('the official HEN could not be kept aside');
    for (const [index, target] of targets.entries()) {
      const next = path.join(work, `next-${index}`);
      await io.copyFile(fork, next);
      if (await digest(next) !== henSha256) throw Error('the nx2-flow HEN was not copied whole');
      await io.rename(next, target);
      replaced.push(target);
    }
    for (const target of targets)
      if (await digest(target) !== henSha256) throw Error('the nx2-flow HEN is not where it was put');
    emit({type: 'log', message: `Using the nx2-flow HEN from ${NX2FLOW.repository} ${NX2FLOW.release}`});
    return {henSource: 'nx2flow'};
  } catch (error) {
    if (!replaced.length) throw error;
    try {
      for (const [index, target] of replaced.entries()) {
        const back = path.join(work, `back-${index}`);
        await io.copyFile(path.join(work, 'official'), back);
        if (await digest(back) !== official) throw Error('the official HEN kept aside is not whole');
        await io.rename(back, target);
      }
      for (const target of targets)
        if (await digest(target) !== official) throw Error('the official HEN is not back in place');
    } catch (restoreError) {
      throw stateUnknown(`the nx2-flow HEN failed (${error.message}) and the official HEN could not be put back (${restoreError.message})`, error);
    }
    throw error;
  } finally {
    // (outside the tree the hosts send, and inside a run folder the launcher removes:
    //  a folder left here is untidy, not a different card)
    try { await io.rm(work, {recursive: true, force: true}); } catch { /* see above */ }
  }
}

// The whole of it for a launcher: when the fork is asked for, fetch it, check it, and
// put it in the staged tree. Returns what applyFork did, or null when the official
// HEN is used.
//
// A failure before the tree is changed, or after which the official HEN was put back
// and checked, stages the official release and says why: asking for the fork and
// silently getting the official HEN would be worse than saying so. A failure that
// leaves the tree unknown is thrown, so that the launcher's staging removes it and
// nothing is sent.
async function withFork(stagedRoot, cacheRoot, options,
  {pinnedArchive, extract, requireRegular, emit = () => {}, base, henSha256, io}) {
  if (henSourceFrom(options.henSource) !== 'nx2flow') return null;
  let applying = false;
  try {
    const archive = await pinnedArchive(cacheRoot, forkSpec(), options);
    if (options.abortSignal?.aborted) return null;
    applying = true;
    return await applyFork(stagedRoot, archive, {extract, requireRegular, emit, base, henSha256, io});
  } catch (error) {
    if (error.stagedStateUnknown) throw error;
    // (a stop while the fork was being fetched says nothing: nothing was done. A stop
    //  while it was being put in place, which then failed, leaves the official HEN, and
    //  that is said, so that the log never describes a tree it does not hold.)
    if (options.abortSignal?.aborted && !applying) return null;
    if (options.abortSignal?.aborted) {
      emit({type: 'log', message:
        `Stopped while putting the nx2-flow HEN in place (${error.message}). The official kaiHEN HEN is staged`});
      return null;
    }
    emit({type: 'log', message:
      `Could not use the nx2-flow HEN: ${error.message}. Using the official kaiHEN HEN instead`});
    return null;
  }
}

module.exports = {HEN_SOURCE_ENV, HEN_SOURCES, HEN_CARD_PATH, HEN_FLAT_PATH, NX2FLOW, FILE_IO,
  henSourceFrom, forkSpec, digest, baseMatches, applyFork, withFork};
