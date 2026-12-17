'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const TELEGRAM_LIMIT = 4096;

async function releaseNotes(tag) {
  const { stdout } = await exec('gh', ['release', 'view', '--repo', process.env.GITHUB_REPOSITORY,
    '--json', 'body', '--jq', '.body // ""', '--', tag], { timeout: 10000, maxBuffer: 128 * 1024 });
  return stdout;
}

function changelogEntries(body) {
  const [, changelog = ''] = body.split(/^### Patch changelog\s*$/m, 2);
  return changelog.split(/^## /m, 1)[0].split(/\r?\n/).filter((line) => line.startsWith('- '))
    .map((line) => line.replace(/\\([\\*_[\]~#])/g, '$1')
      .replace(/&(amp|lt|gt|#64);/g, (entity) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#64;': '@' })[entity]));
}

async function sendDigest(env, loadNotes = releaseNotes, post = fetch) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = env;
  if (!token || !chatId) return;
  if (!/^\d+:[\w-]+$/.test(token) || !/^-?\d+$/.test(chatId)) throw new Error('Invalid Telegram credentials.');

  const tags = JSON.parse(env.PUBLISHED_TAGS || '[]');
  const planned = JSON.parse(env.MATRIX || '[]').map(({ name }) => name);
  const publishedApps = new Set(tags.map((tag) => tag.replace(/-v[0-9].*/, '')));
  const missing = planned.filter((name) => !publishedApps.has(name));
  const failures = Object.entries({ 'Version check': env.CHECK_RESULT, 'Compatibility': env.COMPAT_RESULT,
    'Build': env.BUILD_RESULT, 'Release job': env.PUBLISH_RESULT }).filter(([, result]) => result === 'failure');
  if (!tags.length && !failures.length && !missing.length) return;

  const repo = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`;
  const runUrl = `${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
  const status = failures.length || missing.length ? (tags.length ? 'Partial success' : 'Failed') : 'Success';
  const header = [`AutoMorpheBuilder — ${status}`, runUrl];
  if (planned.length) header.push(`Published ${tags.length} of ${planned.length} planned releases`);
  for (const [job, result] of failures) header.push(`${job}: ${result}`);
  if (missing.length) header.push(`Not published: ${missing.join(', ')}`);

  const releaseHeaders = tags.map((tag) => `${tag}\n${repo}/releases/tag/${encodeURIComponent(tag)}`);
  const summary = header.join('\n');
  const remaining = TELEGRAM_LIMIT - [summary, ...releaseHeaders].join('\n\n').length;
  let text;
  if (remaining < 0) {
    text = `${header.slice(0, 3).join('\n')}\nSee the workflow run for full release details.`;
  } else {
    const budget = tags.length ? Math.floor(remaining / tags.length) : 0;
    const previews = await Promise.all(tags.map(async (tag) => {
      const suffix = '\n… Full changelog in release notes.';
      try {
        const entries = changelogEntries(await loadNotes(tag));
        if (!entries.length) return budget >= 34 ? '\nNo app-specific changelog entries.' : '';
        let preview = '';
        for (const entry of entries) {
          if (preview.length + entry.length + 1 + suffix.length > budget) {
            if (budget < suffix.length) return '';
            if (!preview && budget > suffix.length + 1) {
              preview = `\n${entry.slice(0, budget - suffix.length - 1).replace(/[\uD800-\uDBFF]$/u, '')}`;
            }
            return preview + suffix;
          }
          preview += `\n${entry}`;
        }
        return preview;
      } catch {
        return budget >= 22 ? '\nChangelog unavailable.' : '';
      }
    }));
    text = [summary, ...releaseHeaders.map((line, i) => line + previews[i])].join('\n\n');
  }

  try {
    const response = await post(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.ok && (await response.json()).ok === true) return;
  } catch {
    // Transport errors can contain the token-bearing URL. Never log them.
  }
  throw new Error('Telegram delivery failed.');
}

if (require.main === module) {
  sendDigest(process.env).catch(() => {
    console.log('::warning::Could not send Telegram run digest. Check the bot token, chat ID and bot access.');
  });
}

module.exports = { sendDigest };
