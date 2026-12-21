'use strict';

const { buildMatrix } = require('../build-plan');
const { syncSelections } = require('../sync-patch-selections');
const { multiSourcePlan } = require('../multi-source-patches');
const { validateConfig } = require('../validate-config');
const { buildAdditionalSettings, buildObtainiumTable } = require('../generate-readme-tables');

const source = 'org.example.app';
const stable = 'org.example.app.stable';
const dev = 'org.example.app.dev';
const repo = 'example/patches';
const entry = (id, branch) => ({ name: `app-${branch}`, repo, branch, source_package: source,
  patch_options: { 'Clone app': { packageName: id } } });
const config = { cli: { repo: 'example/cli', branch: 'main' }, patch_repos: {
  [stable]: entry(stable, 'main'), [dev]: entry(dev, 'dev'),
} };
const versions = { [stable]: 'v1.0', [dev]: 'v2.0-dev.1' };
const metadata = (name, version) => ({ generated: true, patches: [
  { name: 'Clone app', use: false, compatiblePackages: null, options: [{ key: 'packageName', type: 'string' }] },
  { name, use: true, compatiblePackages: [{ packageName: source, targets: [{ version }] }] },
] });
const lists = { [`${repo}|v1.0`]: metadata('Stable only', '1.0'), [`${repo}|v2.0-dev.1`]: metadata('Dev only', '2.0') };

test('two channels share compatibility lookup but keep separate choices and release identities', () => {
  expect(validateConfig(config)).toEqual([]);
  expect(buildMatrix(config, versions)).toMatchObject([
    { appId: stable, name: 'app-main', patchTag: 'v1.0' }, { appId: dev, name: 'app-dev', patchTag: 'v2.0-dev.1' },
  ]);
  expect(syncSelections(config, { [repo]: { [stable]: { 'Clone app': true }, [dev]: { 'Clone app': false } } }, versions, lists)).toEqual({
    [repo]: { [stable]: { 'Clone app': true, 'Stable only': true }, [dev]: { 'Clone app': false, 'Dev only': true } },
  });
});

test.each([[stable, '1.0'], [dev, '2.0']])('the patch planner uses the original package and independent options for %s', async (appId, version) => {
  const result = await multiSourcePlan({ appId, entry: config.patch_repos[appId], repoVersions: versions,
    toolsDir: './tools', selections: { [repo]: { [appId]: { 'Clone app': true } } },
    resolveMetadata: async ({ tag }) => ({ status: 'ready', list: lists[`${repo}|${tag}`] }),
  });
  expect(result.versions).toEqual([version]);
  expect(result.args).toEqual(['-e', 'Clone app', `-OpackageName="${appId}"`]);
});

test('Obtainium keeps distinct package IDs and matches exact release slug boundaries', () => {
  const table = buildObtainiumTable(config);
  const records = [...table.matchAll(/obtainium:\/\/app\/([^"]+)/g)]
    .map(([, encoded]) => JSON.parse(decodeURIComponent(encoded)));
  expect(records.map(({ id }) => id)).toEqual([stable, dev]);
  const pattern = buildAdditionalSettings(config.patch_repos[dev].name, true).filterReleaseTitlesByRegEx;
  expect(JSON.parse(records[1].additionalSettings).filterReleaseTitlesByRegEx).toBe(pattern);
  expect(table).toContain(`\`${pattern}\``);
  const filter = new RegExp(pattern);
  expect(filter.test('app-dev v1.2.3-v3.0')).toBe(true);
  expect(filter.test('app-dev-v1.2.3-v3.0')).toBe(true);
  expect(filter.test('app-dev-other v1.2.3-v3.0')).toBe(false);
});

test('a variant slug must not look like the start of an APK version', () => {
  const invalid = { ...config, patch_repos: { [dev]: { ...config.patch_repos[dev], name: 'app-v2-dev' } } };
  expect(validateConfig(invalid)).toContainEqual(expect.objectContaining({ level: 'error', appId: dev, message: expect.stringMatching(/reserved/) }));
});
