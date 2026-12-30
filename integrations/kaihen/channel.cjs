'use strict';

const CHANNEL_ENV = 'MAC2JB_KAIHEN_CHANNEL';
const CHANNELS = Object.freeze(['pinned', 'latest']);
const REPOSITORY = 'ouncebrew/kaihen';
const LATEST_API = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const TAG = /^(\d+)\.(\d+)\.(\d+)$/;

function channelFrom(value) {
  return CHANNELS.includes(value) ? value : 'pinned';
}

function assetName(tag) {
  return `kaihen_${tag.replace(/\./g, '_')}.zip`;
}

function compareTags(a, b) {
  const x = TAG.exec(a), y = TAG.exec(b);
  if (!x || !y) throw Error('Unexpected kaiHEN release tag');
  for (let i = 1; i <= 3; i++) {
    const delta = Number(x[i]) - Number(y[i]);
    if (delta) return delta < 0 ? -1 : 1;
  }
  return 0;
}

async function fetchJson(url, signal) {
  const deadline = AbortSignal.timeout(15000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: {'Accept': 'application/vnd.github+json', 'User-Agent': 'mac2jb',
      'X-GitHub-Api-Version': '2022-11-28'},
  });
  if (!response.ok) throw Error(`GitHub answered HTTP ${response.status}`);
  return response.json();
}

function specFromRelease(release, pinned) {
  if (!release || typeof release !== 'object') throw Error('GitHub returned no release');
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !TAG.test(tag)) throw Error('the latest release tag is not a kaiHEN version tag');
  if (release.draft || release.prerelease) throw Error(`kaiHEN ${tag} is not a full release`);
  const filename = assetName(tag);
  const url = `https://github.com/${REPOSITORY}/releases/download/${tag}/${filename}`;
  const asset = (release.assets || []).find(item => item && item.name === filename);
  if (!asset) throw Error(`kaiHEN ${tag} has no ${filename}`);
  if (asset.browser_download_url !== url) throw Error(`${filename} is not served from the kaiHEN release`);
  const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '');
  if (!digest) throw Error(`GitHub publishes no SHA-256 for ${filename}`);
  if (!Number.isInteger(asset.size) || asset.size <= 0 || asset.size > pinned.maxBytes)
    throw Error(`${filename} has an unexpected size`);
  const noted = String(release.body || '').toLowerCase().match(/\b[0-9a-f]{64}\b/g) || [];
  if (noted.length && !noted.includes(digest[1]))
    throw Error(`the kaiHEN ${tag} release notes list a different SHA-256`);
  return Object.freeze({
    label: `kaiHEN ${tag}`, filename, url, sha256: digest[1], archiveRoot: null,
    maxBytes: pinned.maxBytes, release: tag, channel: 'latest',
  });
}

async function resolveSpec(pinned, options = {}) {
  const emit = options.emit || (() => {});
  const log = message => emit({type: 'log', message});
  const pinnedRelease = pinned.label.replace(/^kaiHEN /, '');
  if (channelFrom(options.channel) !== 'latest') {
    log(`Using kaiHEN ${pinnedRelease} (pinned)`);
    return pinned;
  }
  try {
    const spec = specFromRelease(await (options.fetchJson || fetchJson)(LATEST_API, options.abortSignal), pinned);
    if (compareTags(spec.release, pinnedRelease) <= 0) {
      log(`Latest kaiHEN release is ${spec.release}; using the pinned ${pinnedRelease}`);
      return pinned;
    }
    log(`Using kaiHEN ${spec.release} (latest release; pinned is ${pinnedRelease})`);
    return spec;
  } catch (error) {
    if (options.abortSignal?.aborted) throw error;
    log(`Could not use the latest kaiHEN release: ${error.message}. Using the pinned ${pinnedRelease}`);
    return pinned;
  }
}

async function withFallback(spec, pinned, attempt, options = {}) {
  try { return await attempt(spec); }
  catch (error) {
    if (spec === pinned || spec.channel !== 'latest' || options.abortSignal?.aborted) throw error;
    (options.emit || (() => {}))({type: 'log', message:
      `kaiHEN ${spec.release} could not be prepared (${error.message}). Using the pinned release instead`});
    return attempt(pinned);
  }
}

module.exports = {CHANNEL_ENV, CHANNELS, LATEST_API, channelFrom, compareTags,
  specFromRelease, resolveSpec, withFallback};
