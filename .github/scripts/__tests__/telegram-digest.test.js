'use strict';

const { sendDigest } = require('../telegram-digest');

const env = {
  TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: '456',
  GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'owner/builder', GITHUB_RUN_ID: '42',
  PUBLISHED_TAGS: '["youtube-v1-v2","reddit-v3-v2"]', MATRIX: '[{"name":"youtube"},{"name":"reddit"}]',
  CHECK_RESULT: 'success', BUILD_RESULT: 'success', PUBLISH_RESULT: 'success', COMPAT_RESULT: 'skipped',
};

const notes = (tag) => `Title\n\n### Patch changelog\n\n- ${tag} fix\n\n## Obtainium Setup\n\n- Do not send this`;

function run(overrides = {}, loadNotes = async (tag) => notes(tag), ok = true) {
  const post = jest.fn(async () => ({ ok, json: async () => ({ ok }) }));
  const promise = sendDigest({ ...env, ...overrides }, loadNotes, post);
  return { promise, post };
}

const payload = (post) => JSON.parse(post.mock.calls[0][1].body);

test('sends one plain-text digest containing the run, exact releases and app changelogs', async () => {
  const { promise, post } = run();
  await promise;
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0]).toBe('https://api.telegram.org/bot123:abc/sendMessage');
  const body = payload(post);
  expect(body.chat_id).toBe('456');
  expect(body.parse_mode).toBeUndefined();
  expect(body.link_preview_options).toEqual({ is_disabled: true });
  expect(body.text).toContain('https://github.com/owner/builder/actions/runs/42');
  expect(body.text).toContain('https://github.com/owner/builder/releases/tag/youtube-v1-v2');
  expect(body.text).toContain('youtube-v1-v2 fix');
  expect(body.text).toContain('reddit-v3-v2 fix');
  expect(body.text).not.toContain('Do not send this');
});

test('reports a partial run even when the matrix aggregate reports success', async () => {
  const { promise, post } = run({ PUBLISHED_TAGS: '["youtube-v1-v2"]' });
  await promise;
  expect(payload(post).text).toContain('Published 1 of 2 planned releases');
  expect(payload(post).text).toContain('Not published: reddit');
});

test('reports failures before publishing and skips idle runs or unconfigured bots', async () => {
  const idle = { PUBLISHED_TAGS: '', MATRIX: '', BUILD_RESULT: 'skipped', PUBLISH_RESULT: 'skipped' };
  const failure = run({ ...idle, CHECK_RESULT: 'failure' });
  await failure.promise;
  expect(payload(failure.post).text).toContain('Version check: failure');
  const quiet = run(idle);
  await quiet.promise;
  expect(quiet.post).not.toHaveBeenCalled();
  const unconfigured = run({ TELEGRAM_CHAT_ID: '' });
  await unconfigured.promise;
  expect(unconfigured.post).not.toHaveBeenCalled();
});

test('caps a long digest, keeps release links and notes unavailable releases', async () => {
  const { promise, post } = run({}, async (tag) => {
    if (tag.startsWith('reddit')) throw new Error('notes unavailable');
    return `### Patch changelog\n\n${`- ${'😀'.repeat(5000)}\n`.repeat(10)}`;
  });
  await promise;
  const { text } = payload(post);
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(text).toContain('Full changelog in release notes');
  expect(text).toContain('/releases/tag/reddit-v3-v2');
  expect(text).toContain('Changelog unavailable');
  expect(text.isWellFormed()).toBe(true);
});

test('rejects a Telegram API failure without exposing the token', async () => {
  const { promise } = run({}, undefined, false);
  await expect(promise).rejects.toThrow(/^Telegram delivery failed\.$/);
});
