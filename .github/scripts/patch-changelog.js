'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { codebergReleaseApi, gitlabProjectId, parsePatchSource } = require('./patch-source');

const exec = promisify(execFile);
const nestedCategory = /^(new features|features|bug fixes|fixes|improvements|updated app support|compatibility updates|breaking changes)$/i;
const normalize = (value) => value.trim().toLowerCase();
const appLabels = (appId, app) => new Set([
  appId, app.name, app.display_name || '',
  ...(appId === 'com.google.android.apps.youtube.music' ? ['YT Music'] : []),
].filter(Boolean).map(normalize));

function plainMarkdown(text) {
  // Upstream text is data, not HTML, a mention, a provenance marker or a link.
  return text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '&#64;')
    .replace(/[\\*_[\]~#]/g, '\\$&');
}

function appChanges(body, labels) {
  const changes = [];
  let appHeading = 0;
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const label = heading[2].split(/\s+·\s+/)[0].replace(/^\*\*(.*)\*\*$/, '$1');
      if (labels.has(normalize(label))) appHeading = level;
      else if (level <= appHeading || !nestedCategory.test(label.replace(/^[^a-z]*/i, ''))) appHeading = 0;
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line)?.[1];
    if (!bullet) continue;
    const prefix = /^\*\*([^*]+?):\*\*|^\*\*([^*]+?)\*\*:/.exec(bullet);
    if (prefix) {
      const names = normalize((prefix[1] || prefix[2]).split(/\s+-\s+/)[0]);
      if (!labels.has(names) && !names.split(/\s*[/&,]\s*/).some((name) => labels.has(name))) continue;
    } else if (!appHeading) continue;
    changes.push(`- ${plainMarkdown(bullet)}`);
  }
  return changes;
}

async function releaseBlock(repo, tag, labels, env) {
  const source = parsePatchSource(repo);
  const encoded = encodeURIComponent(tag);
  const url = source.host === 'gitlab' ? `https://gitlab.com/${source.projectPath}/-/releases/${encoded}`
    : `https://${source.host === 'codeberg' ? 'codeberg.org' : 'github.com'}/${source.projectPath}/releases/tag/${encoded}`;
  const lines = [`**[${plainMarkdown(repo)} ${plainMarkdown(tag)}](${url})**`, ''];
  try {
    let body;
    if (source.host === 'github') {
      ({ stdout: body } = await exec('gh', ['release', 'view', '--repo', source.projectPath, '--json', 'body', '--jq', '.body // ""', '--', tag],
        { timeout: 15000, maxBuffer: 512 * 1024 }));
    } else if (source.host === 'gitlab') {
      const headers = env.GITLAB_TOKEN ? { 'PRIVATE-TOKEN': env.GITLAB_TOKEN } : {};
      const response = await fetch(`https://gitlab.com/api/v4/projects/${gitlabProjectId(source)}/releases/${encoded}`,
        { headers, signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) throw new Error('No GitLab release');
      body = (await response.json()).description || '';
    } else {
      const response = await fetch(codebergReleaseApi(source, tag), { signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) throw new Error('No Codeberg release');
      body = (await response.json()).body || '';
    }
    const changes = appChanges(body, labels);
    lines.push(...(changes.length ? changes : ['No app-specific entries found in the upstream notes.']));
  } catch {
    lines.push('Upstream release notes unavailable.');
  }
  return lines;
}

async function buildChangelog(env = process.env) {
  const { APP_ID, PATCH_REPO, PATCH_TAG, CONFIG_FILE, EXTRA_PATCH_TAGS } = env;
  if (!APP_ID || !PATCH_REPO || !PATCH_TAG) throw new Error('Missing app, patch repo or patch tag');
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE || 'config.json', 'utf8'));
  const entry = config.patch_repos[APP_ID];
  const labels = appLabels(entry.source_package || APP_ID, entry);
  const extras = Object.entries(JSON.parse(EXTRA_PATCH_TAGS || '{}') || {}).filter(([repo]) => repo !== PATCH_REPO);
  const sources = [[PATCH_REPO, PATCH_TAG], ...extras];
  const blocks = await Promise.all(sources.map(([repo, tag]) => releaseBlock(repo, tag, labels, env)));
  const lines = ['### Patch changelog', '', 'App-specific entries from the patch bundle releases used for this build.', ''];
  let bytes = 0;
  for (const line of blocks.flatMap((block) => [...block, ''])) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 24 * 1024) {
      lines.push('', 'More app-specific entries are available in the linked upstream notes.');
      break;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

if (require.main === module) {
  buildChangelog().then(console.log).catch(() => {
    console.log('### Patch changelog\n\nUpstream release notes unavailable.');
  });
}
