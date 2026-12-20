'use strict';

const {
  extraBundlePath, extraBundleRepos, extraPatchArgs, resolveExtraTags,
} = require('../extra-patches');
const { appFingerprint } = require('../build-fingerprint');
const { validateConfig } = require('../validate-config');

const MORPHE = 'MorpheApp/morphe-patches';
const entry = (extra, repo = 'own/a') => ({ name: 'a', repo, branch: 'main', apkmirror_path: 'p/a', ...(extra !== undefined && { extra_patches: extra }) });

describe('extraPatchArgs', () => {
  test('no field gives no arguments', () => {
    expect(extraPatchArgs(entry(), 'own/a', '/t')).toEqual([]);
    expect(extraBundleRepos(entry(), 'own/a')).toEqual([]);
  });

  test('another source adds its bundle before its patches', () => {
    expect(extraPatchArgs(entry({ [MORPHE]: ['One', 'Two'] }), 'own/a', '/t')).toEqual([
      `--patches=${extraBundlePath('/t', MORPHE)}`, '-e', 'One', '-e', 'Two',
    ]);
    expect(extraBundlePath('/t', MORPHE)).toMatch(/^\/t\/extra-[0-9a-f]{64}\.mpp$/);
  });

  test("the app's own repo comes first and joins the main bundle", () => {
    const e = entry({ [MORPHE]: ['One'], 'own/a': ['Mine'] });
    expect(extraPatchArgs(e, 'own/a', '/t')).toEqual([
      '-e', 'Mine', `--patches=${extraBundlePath('/t', MORPHE)}`, '-e', 'One',
    ]);
    expect(extraBundleRepos(e, 'own/a')).toEqual([MORPHE]);
  });
});

describe('resolveExtraTags', () => {
  const config = { patch_repos: {
    'com.a': entry({ [MORPHE]: ['P'] }),
    'com.b': entry({ [MORPHE]: ['P'], 'own/b': ['Q'] }, 'own/b'),
    'com.c': entry(),
  } };

  test('resolves each source once, shared by every app, skipping own repos', () => {
    const lookup = jest.fn(() => 'v9.9.9');
    expect(resolveExtraTags(config, lookup, () => {})).toEqual({
      'com.a': { [MORPHE]: 'v9.9.9' },
      'com.b': { [MORPHE]: 'v9.9.9' },
    });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test('a failed lookup warns and leaves the tag out', () => {
    const warn = jest.fn();
    expect(resolveExtraTags(config, () => { throw new Error('HTTP 502\nmore'); }, warn)).toEqual({});
    expect(warn).toHaveBeenCalledWith(`::warning::Could not resolve the latest release of ${MORPHE}: HTTP 502`);
  });
});

describe('fingerprint', () => {
  const build = (e) => appFingerprint({ patch_repos: { 'com.a': e }, cli: {} }, {}, 'com.a', 'v1', 'pipe');

  test('is unchanged for apps without the field', () => {
    expect(build(entry())).toBe(build(entry()));
  });

  test('changes when the setting changes, not with a release of an extra source', () => {
    expect(build(entry({ [MORPHE]: ['P'] }))).not.toBe(build(entry()));
    expect(build(entry({ [MORPHE]: ['P'] }))).not.toBe(build(entry({ [MORPHE]: ['P', 'Q'] })));
    expect(build(entry({ [MORPHE]: ['P'] }))).toBe(build(entry({ [MORPHE]: ['P'] })));
  });
});

describe('validateConfig extra_patches', () => {
  const run = (extra) => validateConfig({
    patch_repos: { 'com.a': entry(extra) }, cli: { repo: 'x/y', branch: 'main' },
  }).filter((i) => i.level === 'error').map((i) => i.message);

  test('accepts GitHub sources with patch names', () => {
    expect(run({ [MORPHE]: ['Disable Play Store updates'] })).toEqual([]);
  });

  test('accepts GitLab and Codeberg sources and rejects unknown hosts', () => {
    expect(run({ 'gitlab:group/sub/p': ['X'], 'codeberg:o/p': ['Y'] })).toEqual([]);
    expect(run({ 'other:o/p': ['X'] })[0]).toMatch(/Unsupported patch source host/);
  });

  test.each([
    [['X']], [null], [{ 'noslash': ['X'] }], [{ [MORPHE]: [] }], [{ [MORPHE]: 'X' }], [{ [MORPHE]: [''] }],
  ])('rejects malformed %j', (extra) => {
    expect(run(extra).length).toBeGreaterThan(0);
  });
});

test('repos whose names would collide keep separate bundles through download and arguments', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extra-')).split(path.sep).join('/'); // sha256sum escapes backslashes
  const repos = ['owner/repo-one', 'owner-repo/one'];
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ patch_repos: { 'com.app': { extra_patches: { [repos[0]]: ['A'], [repos[1]]: ['B'] } } } }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in --repo) repo=$2; shift;; --output) out=$2; shift;; --json) json=$2; shift;; esac; shift; done
if [ -n "\${out:-}" ]; then printf '%s' "$repo" > "$out"
elif [ "\${json:-}" = tagName ]; then echo v1
else printf 'patches-1.mpp\\tsha256:%s\\n' "$(printf '%s' "$repo" | sha256sum | cut -d' ' -f1)"; fi
`, { mode: 0o755 });
  const run = spawnSync('bash', [path.resolve(__dirname, '../pipeline/extra_patch_args.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, APP_ID: 'com.app', PATCH_REPO: 'main/repo', TOOLS_DIR: dir, CONFIG_FILE: path.join(dir, 'config.json') },
  });
  expect(run.status).toBe(0);
  const args = run.stdout.split('\0').filter(Boolean).filter((a) => a.startsWith('--patches='));
  expect(args).toEqual(repos.map((repo) => `--patches=${extraBundlePath(dir, repo)}`));
  expect(new Set(args).size).toBe(2);
  repos.forEach((repo) => expect(fs.readFileSync(extraBundlePath(dir, repo), 'utf8')).toBe(repo));
  fs.rmSync(dir, { recursive: true, force: true });
});
