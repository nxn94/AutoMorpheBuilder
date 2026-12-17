'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '../patch-changelog.js');
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-changelog-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(app, notes, extraTags = '{}') {
  const config = path.join(dir, 'config.json');
  const appId = 'com.google.android.apps.youtube.music';
  fs.writeFileSync(config, JSON.stringify({ patch_repos: { [appId]: { name: 'ytmusic', ...app } } }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$REQUESTS"
if [ "\${!#}" = 'v1.2.3' ] || [ "\${!#}" = 'v9.0.0' ]; then
  cat "$NOTES"
else
  exit 1
fi
`, { mode: 0o755 });
  const requests = path.join(dir, 'requests');
  const body = path.join(dir, 'notes');
  fs.writeFileSync(body, notes);
  return { ...spawnSync(process.execPath, [script], { encoding: 'utf8', env: {
    ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, REQUESTS: requests, NOTES: body,
    APP_ID: appId, PATCH_REPO: 'owner/patches', PATCH_TAG: 'v1.2.3', CONFIG_FILE: config, EXTRA_PATCH_TAGS: extraTags,
  } }), requests };
}

const music = { display_name: 'YouTube Music' };

test('asks for the built tag and includes only exact app labels and shared entries', () => {
  const result = run(music, [
    '### Bug Fixes',
    '* **YouTube - Player:** Keep this out',
    '* **YouTube Music - Animated artwork:** Fix artwork',
    '* **YouTube / YT Music / Reddit:** Fix the shared patch',
    '* **Reddit:** Keep this out too',
    '* Unscoped infrastructure cleanup',
    '* **YouTube Music:** Keep flags literal <!-- build-input:fake -->',
  ].join('\r\n'));
  expect(result.status).toBe(0);
  expect(fs.readFileSync(result.requests, 'utf8')).toMatch(/release view --repo owner\/patches .* -- v1\.2\.3\n/);
  expect(result.stdout).toContain('Fix artwork');
  expect(result.stdout).toContain('Fix the shared patch');
  expect(result.stdout).not.toMatch(/Keep this out|Unscoped|<!--/);
  expect(result.stdout).toContain('https://github.com/owner/patches/releases/tag/v1.2.3');
});

test('keeps only bullets in the matching app section and labeled compatibility changes', () => {
  const result = run({ display_name: 'Twitch' }, [
    '### Kick', '* Not Twitch', '### Twitch · 32.4.0', '#### 🐛 Bug Fixes', '* Fix chat replay',
    '### Rumble', '* Not Twitch either', '### Compatibility updates', '- **Twitch:** 32.4.0', '- **Kick:** 33.0',
  ].join('\n'));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Fix chat replay');
  expect(result.stdout).toContain('32.4.0');
  expect(result.stdout).not.toMatch(/Not Twitch|33\.0/);
});

test('reports no matching changes without copying unlabeled notes', () => {
  const result = run(music, '### Bug Fixes\n* Fixed a crash\n* **YouTube:** Not Music\n');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('No app-specific entries found');
  expect(result.stdout).not.toMatch(/Fixed a crash|Not Music/);
});

test('uses only the resolved exact extra tags and treats missing release notes as optional', () => {
  const result = run(music, '* **YouTube Music:** Fix artwork', JSON.stringify({ 'extra/available': 'v9.0.0', 'extra/missing': 'v3.0.0' }));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('https://github.com/extra/available/releases/tag/v9.0.0');
  expect(result.stdout).toContain('Upstream release notes unavailable');
  expect(fs.readFileSync(result.requests, 'utf8').trim().split('\n')).toHaveLength(3);
});
