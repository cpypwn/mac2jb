'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const channel = require('./channel.cjs');
const {ARCHIVES} = require('./launch.cjs');

const pinned = ARCHIVES.kaihen;
const pinnedRelease = pinned.label.replace(/^kaiHEN /, '');
const DIGEST = 'a'.repeat(64);

function release(tag, overrides = {}, asset = {}) {
  const name = `kaihen_${tag.replace(/\./g, '_')}.zip`;
  return {
    tag_name: tag, draft: false, prerelease: false,
    body: `SHA-256: ${DIGEST}`,
    assets: [{name, size: 20965958, digest: `sha256:${DIGEST}`,
      browser_download_url: `https://github.com/ouncebrew/kaihen/releases/download/${tag}/${name}`,
      ...asset}],
    ...overrides,
  };
}

function collect() {
  const lines = [];
  return {lines, emit: value => lines.push(value.message)};
}

test('unknown channel values mean pinned', () => {
  assert.equal(channel.channelFrom(undefined), 'pinned');
  assert.equal(channel.channelFrom('nightly'), 'pinned');
  assert.equal(channel.channelFrom('latest'), 'latest');
});

test('release tags order by semantic version', () => {
  assert.ok(channel.compareTags('1.0.0', '1.0.1') < 0);
  assert.ok(channel.compareTags('1.0.2', '1.0.10') < 0);
  assert.ok(channel.compareTags('1.2.0', '1.1.9') > 0);
  assert.ok(channel.compareTags('2.0.0', '1.9.9') > 0);
  assert.equal(channel.compareTags('1.0.0', '1.0.0'), 0);
  assert.throws(() => channel.compareTags('v1.0', '1.0.0'));
  assert.throws(() => channel.compareTags('20261201', '1.0.0'));
});

test('a well-formed release becomes a spec checked against GitHub\'s digest', () => {
  const spec = channel.specFromRelease(release('1.0.5'), pinned);
  assert.equal(spec.url, 'https://github.com/ouncebrew/kaihen/releases/download/1.0.5/kaihen_1_0_5.zip');
  assert.equal(spec.filename, 'kaihen_1_0_5.zip');
  assert.equal(spec.sha256, DIGEST);
  assert.equal(spec.maxBytes, pinned.maxBytes);
  assert.equal(spec.channel, 'latest');
});

test('releases that cannot be verified are refused', () => {
  const cases = [
    [release('1.0.5', {prerelease: true}), /not a full release/],
    [release('1.0.5', {draft: true}), /not a full release/],
    [release('latest-build'), /not a kaiHEN version tag/],
    [release('1.0.5', {assets: []}), /has no kaihen_1_0_5.zip/],
    [release('1.0.5', {}, {browser_download_url: 'https://example.com/kaihen_1_0_5.zip'}), /not served from/],
    [release('1.0.5', {}, {digest: null}), /no SHA-256/],
    [release('1.0.5', {}, {digest: 'sha512:' + 'a'.repeat(128)}), /no SHA-256/],
    [release('1.0.5', {}, {size: pinned.maxBytes + 1}), /unexpected size/],
    [release('1.0.5', {body: `SHA-256: ${'b'.repeat(64)}`}), /different SHA-256/],
  ];
  for (const [record, message] of cases)
    assert.throws(() => channel.specFromRelease(record, pinned), message);
});

test('release notes without a digest do not block the release', () => {
  assert.equal(channel.specFromRelease(release('1.0.5', {body: 'Fixes.'}), pinned).sha256, DIGEST);
});

test('the pinned channel never asks GitHub', async () => {
  const {lines, emit} = collect();
  const spec = await channel.resolveSpec(pinned, {channel: 'pinned', emit,
    fetchJson: () => { throw Error('should not fetch'); }});
  assert.equal(spec, pinned);
  assert.match(lines[0], /\(pinned\)/);
});

test('the latest channel uses a newer release', async () => {
  const {lines, emit} = collect();
  let asked;
  const spec = await channel.resolveSpec(pinned, {channel: 'latest', emit,
    fetchJson: async url => { asked = url; return release('9.9.9'); }});
  assert.equal(asked, channel.LATEST_API);
  assert.equal(spec.release, '9.9.9');
  assert.match(lines[0], /Using kaiHEN 9.9.9 \(latest release; pinned is /);
});

test('the latest channel keeps the pinned release when it is not older', async () => {
  const {lines, emit} = collect();
  const spec = await channel.resolveSpec(pinned, {channel: 'latest', emit,
    fetchJson: async () => release(pinnedRelease)});
  assert.equal(spec, pinned);
  assert.match(lines[0], /using the pinned/);
});

test('the latest channel falls back to pinned when GitHub fails', async () => {
  const {lines, emit} = collect();
  const spec = await channel.resolveSpec(pinned, {channel: 'latest', emit,
    fetchJson: async () => { throw Error('GitHub answered HTTP 403'); }});
  assert.equal(spec, pinned);
  assert.match(lines[0], /Could not use the latest kaiHEN release: GitHub answered HTTP 403/);
});

test('a stop during the lookup is not turned into a fallback', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(channel.resolveSpec(pinned, {channel: 'latest',
    abortSignal: controller.signal, fetchJson: async () => { throw Error('aborted'); }}), /aborted/);
});

test('a latest release that cannot be staged is replaced by the pinned one', async () => {
  const {lines, emit} = collect();
  const latest = channel.specFromRelease(release('9.9.9'), pinned);
  const tried = [];
  const result = await channel.withFallback(latest, pinned, async spec => {
    tried.push(spec.filename);
    if (spec === latest) throw Error('Missing kaiHEN hen/main');
    return 'staged';
  }, {emit});
  assert.equal(result, 'staged');
  assert.deepEqual(tried, ['kaihen_9_9_9.zip', pinned.filename]);
  assert.match(lines[0], /could not be prepared \(Missing kaiHEN hen\/main\)/);
});

test('a pinned failure is reported, not retried', async () => {
  let calls = 0;
  await assert.rejects(channel.withFallback(pinned, pinned, async () => {
    calls++; throw Error('download failed');
  }), /download failed/);
  assert.equal(calls, 1);
});

test('a stop during a latest attempt is not retried', async () => {
  const controller = new AbortController();
  const latest = channel.specFromRelease(release('9.9.9'), pinned);
  let calls = 0;
  await assert.rejects(channel.withFallback(latest, pinned, async () => {
    calls++; controller.abort(); throw Error('stopped');
  }, {abortSignal: controller.signal}), /stopped/);
  assert.equal(calls, 1);
});
