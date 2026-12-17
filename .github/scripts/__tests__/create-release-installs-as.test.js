'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '../pipeline/create_release.sh');
let dir; let apks; let tools; let log;
const stub = (name, body) => fs.writeFileSync(path.join(tools, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
const run = () => spawnSync('bash', [script], {
  encoding: 'utf8',
  env: { ...process.env, PATH: `${tools}${path.delimiter}${process.env.PATH}`, APKS_DIR: apks, CLI_VERSION: 'v1', REPO_VERSIONS: '{}', GH_LOG: log, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), PUBLISHED_TAGS_FILE: path.join(dir, 'published') },
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-release-'));
  apks = path.join(dir, 'apks'); tools = path.join(dir, 'bin'); log = path.join(dir, 'gh.log');
  fs.mkdirSync(apks); fs.mkdirSync(tools);
  fs.writeFileSync(path.join(apks, 'aa-v1-p1.apk'), 'a');
  stub('node', 'echo "{}"');
  stub('jq', 'echo digest');
  stub('gh', `[ "$2" = view ] && exit 1
[ "$2" = edit ] && printf '%s\\n' "$*" >> "$GH_LOG"
exit 0`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('release notes name the installed package, sanitised', () => {
  fs.writeFileSync(path.join(apks, 'aa-v1-p1.package'), 'com.renamed.app;$(x)\n');
  expect(run().status).toBe(0);
  expect(fs.readFileSync(log, 'utf8')).toContain('**Installs as:** `com.renamed.appx`');
});

test('no line when the package is unknown', () => {
  expect(run().status).toBe(0);
  expect(fs.readFileSync(log, 'utf8')).not.toContain('Installs as');
});

test('publishes the matching APK changelog in release notes without changing the job summary', () => {
  const changelog = '### Patch changelog\n\n- Fix this app\n';
  const summaryPath = path.join(dir, 'summary');
  fs.writeFileSync(summaryPath, 'Existing workflow summary\n');
  fs.writeFileSync(path.join(apks, 'bb-v2-p2.apk'), 'b');
  fs.writeFileSync(path.join(apks, 'aa-v1-p1.changelog.md'), changelog);
  fs.writeFileSync(path.join(apks, 'aa-v1-p0.changelog.md'), '- Old tag\n');
  fs.writeFileSync(path.join(apks, 'bb-v2-p2.changelog.md'), '### Patch changelog\n\n- Fix the second app\n');
  expect(run().status).toBe(0);
  const [first, second] = fs.readFileSync(log, 'utf8').trim().split(/^release edit /m).filter(Boolean);
  expect(first).toContain(changelog.trim());
  expect(first).not.toMatch(/Old tag|second app/);
  expect(second).toContain('Fix the second app');
  expect(second).not.toContain('Fix this app');
  expect(fs.readFileSync(summaryPath, 'utf8')).toBe('Existing workflow summary\n');
  expect(fs.readFileSync(path.join(dir, 'published'), 'utf8')).toBe('aa-v1-p1\nbb-v2-p2\n');
});

test('records only releases whose publication completed', () => {
  fs.writeFileSync(path.join(apks, 'bb-v2-p2.apk'), 'b');
  stub('gh', `
[ "$2" = view ] && exit 1
[ "$2" = edit ] && [ "$3" = aa-v1-p1 ] && exit 1
exit 0`);
  expect(run().status).toBe(1);
  expect(fs.readFileSync(path.join(dir, 'published'), 'utf8')).toBe('bb-v2-p2\n');
});
