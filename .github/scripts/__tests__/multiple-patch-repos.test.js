'use strict';

const { syncSelections } = require('../sync-patch-selections');
const { commonVersions, parseListPatches, reconcileExperimental } = require('../patch-metadata');
const { multiSourcePlan } = require('../multi-source-patches');
const { extraBundlePath } = require('../extra-patches');
const { detectChanges } = require('../../../scripts/detect-new-repos');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildMatrix } = require('../build-plan');

const app = 'org.example.app';
const primary = 'a/patches';
const secondary = 'b/patches';
const config = { patch_repos: { [app]: { repo: primary, additional_patch_repos: [secondary] } } };
const versions = { [app]: 'v1', [secondary]: 'v2' };
const patch = (name, versions, use = true) => ({ name, use, compatiblePackages: [{ packageName: app,
  ...(versions === null ? { unrestricted: true } : {}), targets: (versions || []).map((version) => ({ version })) }] });
const list = (...patches) => ({ generated: true, patches });

test('sync keeps independent choices for the same patch name in separate bundles', () => {
  const original = { [primary]: { [app]: { A: false } } };
  const lists = { [`${primary}|v1`]: list(patch('A', ['2.0'])), [`${secondary}|v2`]: list(patch('A', ['2.0'])) };
  expect(syncSelections(config, original, versions, lists)).toEqual({
    [primary]: { [app]: { A: false } }, [secondary]: { [app]: { A: true } },
  });
});

test('adding an already-known repo to an app creates a missing assignment', () => {
  const patches = { [primary]: { [app]: {} }, [secondary]: { 'org.example.other': {} } };
  expect(detectChanges(config, patches)).toMatchObject({ hasMissingApps: true, hasRelocatedApps: false });
});

test('sync keeps a shared primary and its later app’s extras adjacent without losing toggles', () => {
  const other = 'org.example.other';
  const first = 'org.example.first';
  const unrelated = 'c/patches';
  const grouped = { patch_repos: {
    [first]: { repo: primary }, [other]: { repo: unrelated }, [app]: config.patch_repos[app],
  } };
  const choices = { [primary]: { [first]: { First: true }, [app]: { A: false } },
    [unrelated]: { [other]: { B: false } }, [secondary]: { [app]: { A: true } } };
  const result = syncSelections(grouped, choices, versions, {});
  expect(result).toEqual(choices);
  expect(Object.keys(result)).toEqual([primary, secondary, unrelated]);
});

test('one secondary repo can resolve different branches for different apps', () => {
  const other = 'org.example.other';
  const mixed = { patch_repos: {
    [app]: { repo: primary, branch: 'main', additional_patch_repos: [{ repo: secondary, branch: 'dev' }] },
    [other]: { repo: primary, branch: 'main', additional_patch_repos: [secondary] },
  } };
  const tags = { [`${primary}|main|`]: 'v1', [`${secondary}|main|`]: 'v2', [`${secondary}|dev|`]: 'v3-dev' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-sources-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(mixed));
    const output = spawnSync('bash', ['-ec', 'source .github/scripts/pipeline/lib/config.sh; list_repo_branches; resolved_repo_versions "$1"',
      'test', JSON.stringify(tags)], { encoding: 'utf8', env: { ...process.env, CONFIG_FILE: file } });
    expect(output.stderr).toBe('');
    expect(output.status).toBe(0);
    const lines = output.stdout.trim().split('\n');
    const resolved = JSON.parse(lines.pop());
    expect(lines).toEqual(Object.keys(tags).sort());
    expect(buildMatrix(mixed, resolved).map(({ extraTags }) => extraTags)).toEqual([{ [secondary]: 'v3-dev' }, { [secondary]: 'v2' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selects the newest shared version, ignoring disabled and unrestricted patches', () => {
  const sources = [
    { repo: primary, list: list(patch('A', ['4.0', '3.0', '2.0']), patch('Disabled', ['4.0'])), choices: { Disabled: false } },
    { repo: secondary, list: list(patch('B', ['3.0', '2.0', '1.0']), patch('Universal', null)) },
  ];
  expect(commonVersions(sources, app)).toEqual(['3.0', '2.0']);
  expect(() => commonVersions(sources, app, '4.0')).toThrow(/4\.0.*b\/patches/);
});

test('disjoint version constraints fail rather than falling back to the primary', () => {
  const sources = [{ repo: primary, list: list(patch('A', ['4.0'])) }, { repo: secondary, list: list(patch('B', ['3.0'])) }];
  expect(() => commonVersions(sources, app)).toThrow(/No common compatible APK version/);
});

test('real CLI grammar allows reused patch names and form-factor rows', () => {
  const parsed = parseListPatches([
    'Index: 0', 'Name: Hide ads', 'Enabled: true', 'Compatible packages:',
    '\tPackage name: org.example.other', '\tCompatible versions:', '\t\t14.17.0 build 206 InAPP', '',
    'Index: 1', 'Name: Hide ads', 'Enabled: true', 'Compatible packages:',
    `\tPackage name: ${app}`, '\tCompatible versions:', '\t\t3.0', '\t\t2.0',
    `\tPackage name: ${app}`, '\tForm factor: TV', '\tCompatible versions:', '\t\t2.0', '',
  ].join('\n'));
  expect(commonVersions([{ repo: primary, list: parsed }], app)).toEqual(['2.0']);
  const reordered = JSON.parse(JSON.stringify(parsed));
  reordered.patches[1].compatiblePackages.reverse();
  reordered.patches.reverse();
  expect(reconcileExperimental(parsed, reordered)).toEqual(parsed);
});

test('pins exact bundle tags and scopes each CLI selection to its own bundle', async () => {
  const resolveMetadata = jest.fn(async ({ repo }) => ({ status: 'ready', list: repo === primary
    ? list(patch('Same', ['4.0']), patch('Base', ['3.0', '2.0']))
    : list(patch('Same', ['2.0'], false)) }));
  const result = await multiSourcePlan({ appId: app, entry: config.patch_repos[app], repoVersions: versions,
    cli: { repo: 'a/cli', tag: 'v3' }, toolsDir: './tools', materialize: true, resolveMetadata,
    selections: { [primary]: { [app]: { Same: false } }, [secondary]: { [app]: { Same: true } } } });
  expect(result).toEqual({ versions: ['2.0'], args: ['-d', 'Same', `--patches=${extraBundlePath('./tools', secondary)}`, '-e', 'Same'] });
  expect(resolveMetadata.mock.calls.map(([r]) => [r.repo, r.tag, r.bundleOnly])).toEqual([[primary, 'v1', true], [secondary, 'v2', true]]);
});
