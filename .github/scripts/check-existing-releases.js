#!/usr/bin/env node
'use strict';

/**
 * check-existing-releases.js
 *
 * For every app in patch_repos, decide whether a release for the
 * currently-resolved APK version + patches tag already exists. Emit a
 * filtered matrix and a skip-list.
 *
 * Replaces the previous "always build" contract. The daily cron was
 * rebuilding every 24h even when no upstream APK / patches version had
 * moved, producing no-op releases. This script makes the build
 * conditional on actual upstream change.
 *
 * Behaviour:
 *   1. For each matrix entry, resolve the APK version:
 *        - pinned version (config.json patch_repos[name].pin_version), or
 *        - `morphe-desktop list-versions -f <pkg> --patches=<mpp>` head
 *   2. Compute the expected release tag (matches create_release.sh):
 *        <name>-v<apk-version>-<patch-tag>
 *   3. `gh release view <tag>` — present ⇒ already built ⇒ skip.
 *   4. Emit:
 *        matrix-include   filtered matrix (already-built apps removed)
 *        skip-list        JSON array of appIds skipped
 *        should-build     true if any app remains; false if all skipped
 *
 * Failure policy is "fail open": any per-app resolution / network /
 * release-view failure defaults to "needs build" and logs ::warning::
 * so the build still runs. We never block a build just because the
 * comparison couldn't be made.
 *
 * Environment:
 *   REPO_VERSIONS  required  JSON object {repo:tag} from check-versions
 *   TOOLS_DIR      required  where morphe-desktop.jar + *.mpp live
 *   GITHUB_OUTPUT  required  workflow output file
 *   CONFIG_FILE    optional  default ./config.json
 *   FORCE_BUILD    optional  truthy bypasses the release-existence
 *                            comparison. The workflow sets this when
 *                            a manual run has the `force` box ticked,
 *                            so the run patches + releases
 *                            regardless of whether a release for the
 *                            current APK version + patches tag already
 *                            exists. Default behaviour (cron / push)
 *                            stays as the smart skip-when-current.
 *
 * Outputs (written to $GITHUB_OUTPUT):
 *   matrix-include   JSON array of {name,appId,patchRepo,patchBranch,patchSlug,patchTag}
 *   skip-list        JSON array of appIds skipped
 *   should-build     "true" | "false"  (overrides the value set by check-versions)
 */

const { appFingerprint, pipelineDigest, releaseIsCurrent } = require('./build-fingerprint');
const { generatedVersions } = require('./patch-metadata');
const { readGenerated, readSelections } = require('./patch-metadata-runtime');
const { buildMatrix, supportedVersions } = require('./build-plan');
const { resolveExtraTags } = require('./extra-patches');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TOOLS_DIR = process.env.TOOLS_DIR || './tools';
const REPO_VERSIONS = process.env.REPO_VERSIONS || '';
const GITHUB_OUTPUT = process.env.GITHUB_OUTPUT;
const CONFIG_FILE = process.env.CONFIG_FILE || './config.json';

/**
 * Pure: decide which apps to keep vs skip, given the matrix, the
 * already-resolved APK versions, and a release-existence predicate.
 *
 * matrix        array of { name, appId, patchRepo, patchBranch, patchSlug, patchTag }
 * apkVersions   map of appId -> version string ('' when unresolved)
 * releaseExists function(tag) -> boolean
 *
 * Returns { matrix, skipList, shouldBuild }. Fail-open: any entry with
 * an unresolved APK version is kept in the matrix so the build still
 * runs.
 */
function decide(matrix, apkVersions, releaseExists) {
  const filtered = [];
  const skipList = [];
  for (const entry of matrix) {
    const version = apkVersions[entry.appId];
    if (!version) {
      filtered.push(entry);
      continue;
    }
    const tag = `${entry.name}-v${version}-${entry.patchTag}`;
    if (releaseExists(tag, entry)) {
      skipList.push(entry.appId);
    } else {
      filtered.push(entry);
    }
  }
  return { matrix: filtered, skipList, shouldBuild: filtered.length > 0 };
}

/** Pure: the matrix without the apps the compat probe dropped. */
function withoutCompatFailures(matrix, failed) {
  return matrix.filter((entry) => !failed.includes(entry.appId));
}

function setOutput(key, value) {
  const v = value === undefined || value === null ? '' : value;
  const line = `${key}=${v}`;
  console.log(line);
  fs.appendFileSync(GITHUB_OUTPUT, line + '\n');
}

function resolveApkVersion(appId, jarPath, mppPath, config, selections = readSelections()) {
  const pin = config.patch_repos?.[appId]?.pin_version;
  const generated = readGenerated(path.dirname(mppPath), path.basename(mppPath, '.mpp'));
  if (generated) return generatedVersions(generated, appId, selections[config.patch_repos[appId].repo]?.[appId] || {}, pin || '')[0] || '';
  if (pin) {
    console.log(`  [${appId}] using pinned version ${pin}`);
    return pin;
  }
  if (!fs.existsSync(jarPath)) {
    console.log(`  ::warning::[${appId}] ${jarPath} missing; cannot auto-resolve version`);
    return '';
  }
  if (!fs.existsSync(mppPath)) {
    console.log(`  ::warning::[${appId}] ${mppPath} missing; cannot auto-resolve version`);
    return '';
  }
  try {
    const out = execFileSync(
      'java',
      ['-jar', jarPath, 'list-versions', '-f', appId, `--patches=${mppPath}`],
      { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = supportedVersions(out);
    if (!m.length) return '';
    // supportedVersions() already sorts newest first (prereleases after their
    // release), so the head is the recommended version whatever order the CLI
    // prints — e.g. Twitch's RookieEnough/De-Vanced mpp prints 16.9.1 first.
    return m[0];
  } catch (e) {
    console.log(`  ::warning::[${appId}] morphe-desktop list-versions failed: ${e.message}`);
    return '';
  }
}

function checkReleaseExists(tag, entry) {
  try {
    const release = JSON.parse(execFileSync('gh', ['release', 'view', tag, '--json', 'body,assets'],
      { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }));
    return releaseIsCurrent(release, tag, entry.buildFingerprint);
  } catch { return false; }
}

function isTruthyEnv(name) {
  const v = process.env[name];
  return v === '1' || v === 'true' || v === 'TRUE' || v === 'yes' || v === 'YES';
}

function main() {
  if (!REPO_VERSIONS) {
    console.error('::error::REPO_VERSIONS is empty; check-versions must run first.');
    process.exit(1);
  }
  if (!GITHUB_OUTPUT) {
    console.error('::error::GITHUB_OUTPUT not set; this script must run inside a workflow step.');
    process.exit(1);
  }

  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const repoVersions = JSON.parse(REPO_VERSIONS);
  const patches = JSON.parse(fs.readFileSync(process.env.PATCHES_FILE || 'patches.json', 'utf8'));
  const pipeline = pipelineDigest();
  const jarPath = path.join(TOOLS_DIR, 'morphe-desktop.jar');
  const resolvedVersions = fs.existsSync(path.join(TOOLS_DIR, 'supported-versions.json'))
    ? JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'supported-versions.json'), 'utf8')) : {};
  // Every app in this run uses the same release of each extra patch source.
  const extraTags = resolveExtraTags(config);
  let matrix = buildMatrix(config, repoVersions).map((entry) => {
    const app = config.patch_repos[entry.appId];
    const additional = app.additional_patch_repos || [];
    return { ...entry,
      extraTags: { ...extraTags[entry.appId], ...Object.fromEntries(additional.map((repo) => [repo, repoVersions[repo]])) },
      buildFingerprint: appFingerprint(config, patches, entry.appId, process.env.CLI_VERSION || '', pipeline, repoVersions),
      targetVersion: (additional.length ? '' : app.pin_version) || resolvedVersions[entry.appId]?.[0] || '',
    };
  });

  // Apps the compat probe dropped can't build on this CLI, forced or not.
  // The file is written only after the probe has passed the run as a whole.
  const compatFailedPath = path.join(TOOLS_DIR, 'compat-failed.json');
  const compatFailed = fs.existsSync(compatFailedPath) ? JSON.parse(fs.readFileSync(compatFailedPath, 'utf8')) : [];
  matrix = withoutCompatFailures(matrix, compatFailed);
  for (const entry of matrix) {
    if (config.patch_repos[entry.appId].additional_patch_repos?.length && !entry.targetVersion) {
      throw new Error(`Missing verified multi-source target for ${entry.appId}`);
    }
  }
  setOutput('compat-failed', JSON.stringify(compatFailed));

  // Manual run limited to named apps. After the compat filter, so a dropped
  // app can't be built by naming it.
  const selection = require('./only-apps').selectApps(matrix, process.env.ONLY_APPS);
  if (selection) {
    if (selection.unknown.length) console.log(`::warning::Not in config.json or dropped: ${selection.unknown.join(', ')}`);
    console.log(`::notice::Building only: ${selection.matrix.map((e) => e.name).join(', ') || '(none)'}`);
    setOutput('matrix-include', JSON.stringify(selection.matrix));
    setOutput('skip-list', JSON.stringify(selection.skipList));
    setOutput('should-build', String(selection.matrix.length > 0));
    return;
  }

  // Manual trigger with the `force` box ticked: the workflow sets FORCE_BUILD
  // so the run patches + releases even when the current APK version +
  // patches tag already has a release. The existing release-tag is
  // overwritten on publish.
  if (isTruthyEnv('FORCE_BUILD')) {
    console.log('::notice::FORCE_BUILD is set; building all apps without release-existence check.');
    for (const entry of matrix) {
      const tag = `${entry.name}-v<apk>-${entry.patchTag}`;
      console.log(`  [${entry.name}] force-build; release ${tag} will be overwritten if it exists.`);
    }
    setOutput('matrix-include', JSON.stringify(matrix));
    setOutput('skip-list', '[]');
    setOutput('should-build', String(matrix.length > 0));
    return;
  }

  // Fail-open: if any entry has no patchTag, we can't compute a
  // deterministic release tag, so we build everything rather than
  // building nothing. (Shouldn't happen given check-versions validates
  // non-empty REPO_PAIRS upstream, but be defensive.)
  const missingTag = matrix.find((e) => !e.patchTag);
  if (missingTag) {
    console.log(`::warning::Matrix entry ${missingTag.appId} has no patchTag; failing open (build all).`);
    setOutput('matrix-include', JSON.stringify(matrix));
    setOutput('skip-list', '[]');
    setOutput('should-build', 'true');
    return;
  }

  // Resolve APK version per app.
  const apkVersions = {};
  for (const entry of matrix) {
    const mppPath = path.join(TOOLS_DIR, `${entry.patchSlug}.mpp`);
    apkVersions[entry.appId] = entry.targetVersion || resolveApkVersion(entry.appId, jarPath, mppPath, config, patches);
  }

  for (const entry of matrix) entry.targetVersion = apkVersions[entry.appId];

  // Decide.
  const result = decide(matrix, apkVersions, checkReleaseExists);

  // Per-entry log (one line per app, skip or keep).
  for (const entry of matrix) {
    const version = apkVersions[entry.appId];
    if (!version) continue;
    const tag = `${entry.name}-v${version}-${entry.patchTag}`;
    if (result.skipList.includes(entry.appId)) {
      console.log(`  [${entry.name}] release ${tag} already exists; skipping.`);
    } else {
      console.log(`  [${entry.name}] no release at ${tag}; keeping in matrix.`);
    }
  }

  if (result.shouldBuild) {
    console.log(`::notice::Building ${result.matrix.length} of ${matrix.length} app(s); skipped ${result.skipList.length}.`);
  } else {
    console.log('::notice::All apps already have a current release; nothing to build.');
  }

  setOutput('matrix-include', JSON.stringify(result.matrix));
  setOutput('skip-list', JSON.stringify(result.skipList));
  setOutput('should-build', String(result.shouldBuild));
}

if (require.main === module) {
  main();
}

module.exports = { decide, withoutCompatFailures, buildMatrix, resolveApkVersion, main, isTruthyEnv };

