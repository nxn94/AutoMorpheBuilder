'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { downloadWithUrl, fetchApkpureVersionListing } = require('../unified-downloader');

test('rejects non-package APKPure lookup input before making a request', async () => {
  const fetchImpl = jest.fn();
  await expect(fetchApkpureVersionListing('com.example.app&other=value', fetchImpl))
    .rejects.toThrow('Invalid APKPure package ID');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('passes a canonical HTTPS URL after curl options and restricts redirects', async () => {
  const spawnImpl = jest.fn(() => { throw new Error('transfer fixture stopped'); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-url-security-'));
  try {
    await expect(downloadWithUrl('https://EXAMPLE.test:443/a/../app.apk', dir, 'com.test', '1.0', {
      spawnImpl, sleepImpl: async () => {},
    })).rejects.toThrow('transfer fixture stopped');
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const [command, args, options] = spawnImpl.mock.calls[0];
  expect(command).toBe('curl');
  expect(options.stdio).toEqual(['ignore', expect.any(Number), 'pipe']);
  expect(args).not.toContain('-o');
  expect(args).not.toContain('-w');
  expect(args).toContain('-sS');
  expect(args.slice(-2)).toEqual(['--', 'https://example.test/app.apk']);
  expect(args.slice(args.indexOf('--proto'), args.indexOf('--proto') + 2)).toEqual(['--proto', '=https']);
  expect(args.slice(args.indexOf('--proto-redir'), args.indexOf('--proto-redir') + 2)).toEqual(['--proto-redir', '=https']);
});

test.each(['file:///etc/passwd', 'http://example.test/app.apk', '--upload-file=/etc/passwd', 'https://user:secret@example.test/app.apk'])('rejects unsafe download URL %s before spawning curl', async (url) => {
  const spawnImpl = jest.fn(() => { throw new Error('curl must not run'); });
  await expect(downloadWithUrl(url, '/unused', 'com.test', '1.0', { spawnImpl, sleepImpl: async () => {} }))
    .rejects.toThrow(/HTTPS|credentials|Invalid URL/);
  expect(spawnImpl).not.toHaveBeenCalled();
});
