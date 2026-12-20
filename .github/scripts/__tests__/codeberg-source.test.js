'use strict';

const { parsePatchSource, resolvePatchBundle } = require('../patch-source');
const { run } = require('../patch-source-runtime');
const { createMetadataResolver } = require('../patch-metadata');
const { validateConfig } = require('../validate-config');

const repo = 'codeberg:owner/patches';
const api = 'https://codeberg.org/api/v1/repos/owner/patches/releases';
const sha = 'a'.repeat(64);
const mpp = 'patches-1.mpp';
const cb = (tag, prerelease = false, draft = false) => ({
  tag_name: tag, prerelease, draft,
  assets: [mpp, 'SHA256SUMS.txt', 'patches-list.json'].map(name => ({ name,
    browser_download_url: `https://codeberg.org/owner/patches/releases/download/${tag}/${name}` })),
});
const releases = [cb('v2.0-dev.1', true), cb('v2.0', false, true), cb('v1.0')];
const request = async (url, opts) => {
  if (url.startsWith(`${api}?`)) return releases;
  if (url.startsWith(`${api}/tags/`)) return releases.find(r => url.endsWith(`/${r.tag_name}`));
  if (url.endsWith('/SHA256SUMS.txt') && opts?.binary) return Buffer.from(`${sha}  ${mpp}\n`);
  throw new Error(`Unexpected request: ${url}`);
};

test('Codeberg CLI selects stable, prerelease, and exact bundles with digests', async () => {
  const out = jest.fn();
  const options = { out, requestImpl: request };
  await run(['host', repo], options);
  await run(['tag', repo, 'main'], options);
  await run(['tag', repo, 'dev'], options);
  await run(['mpp', repo, 'v1.0'], options);
  expect(out.mock.calls.flat()).toEqual(['codeberg', 'v1.0', 'v2.0-dev.1', `${mpp}\thttps://codeberg.org/owner/patches/releases/download/v1.0/${mpp}\t${sha}`]);
  await expect(run(['mpp', repo, 'v2.0'], options)).rejects.toThrow(/release/i);
});

test('Codeberg refuses missing checksums, unrelated entries, and foreign asset URLs', async () => {
  const source = parsePatchSource(repo);
  for (const [modify, contents, error] of [
    [r => r.assets.splice(1, 1), '', /checksum/i],
    [() => {}, `${sha}  other.mpp`, /checksum/i],
    [() => {}, `${sha}  ${mpp}\n${sha}  ${mpp}`, /checksum/i],
    [r => { r.assets[0].browser_download_url = 'https://other.invalid/patches-1.mpp'; }, '', /URL/i],
  ]) {
    const rel = cb('v1.0');
    modify(rel);
    await expect(resolvePatchBundle(source, { tag: 'v1.0', request: async (_, opts) => opts?.binary ? Buffer.from(contents) : rel })).rejects.toThrow(error);
  }
});

test('an unchecked release can resolve a tag for raw metadata sync but cannot supply a bundle', async () => {
  const release = cb('v1.0');
  release.assets.splice(1, 1);
  const out = jest.fn();
  const requestImpl = async (url) => url.includes('?') ? [release] : release;
  await run(['tag', repo, 'main'], { requestImpl, out });
  expect(out).toHaveBeenCalledWith('v1.0');
  await expect(run(['mpp', repo, 'v1.0'], { requestImpl, out })).rejects.toThrow(/missing a SHA-256/);
  expect(out).toHaveBeenCalledTimes(1);
});

test('managed Codeberg metadata consumes the exact checksummed release bundle', async () => {
  const derive = jest.fn(async () => ({ patches: [{ name: 'Theme', compatiblePackages: null }] }));
  const resolve = createMetadataResolver({ derive, log: () => {}, fetchImpl: async (url) => {
    const data = await request(url, { binary: url.endsWith('.txt') });
    return Buffer.isBuffer(data) ? new globalThis.Response(data) : globalThis.Response.json(data);
  } });
  expect((await resolve({ repo, tag: 'v1.0', cli: { repo: 'o/r', tag: 'v1' }, bundleOnly: true })).provenance).toBe('mpp');
  expect(derive.mock.calls[0][0].release.assets[0].digest).toBe(`sha256:${sha}`);
});

test('configuration accepts Codeberg and nested GitLab sources in primary and extra slots', () => {
  const app = { name: 'test', repo, branch: 'main' };
  const gl = 'gitlab:group/sub/project';
  expect(parsePatchSource(gl).projectPath).toBe('group/sub/project');
  for (const extra of [{ additional_patch_repos: [{ repo: gl, branch: 'dev' }] }, { extra_patches: { [gl]: ['Theme'] } }]) {
    expect(validateConfig({ cli: { repo: 'o/r', branch: 'main' }, patch_repos: { 'org.demo.app': { ...app, ...extra } } })).toEqual([]);
  }
  for (const invalid of ['codeberg:g/sub/p', 'gitlab:g/../p', 'codeberg:g/p?x', 'gitlab:g//p']) {
    expect(() => parsePatchSource(invalid)).toThrow();
  }
});
