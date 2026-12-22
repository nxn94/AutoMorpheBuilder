'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { additionalTags, patchSources, patchSlug, patchTag } = require('./build-plan');
const { commonVersions, createMetadataResolver, enableArgs } = require('./patch-metadata');
const { readSelections } = require('./patch-metadata-runtime');
const { extraBundlePath } = require('./extra-patches');

async function multiSourcePlan({ appId, entry, repoVersions, cli, toolsDir, selections, materialize = false,
  primarySlug = patchSlug(appId, entry, repoVersions), jarPath = path.join(toolsDir, 'morphe-desktop.jar'),
  extraTags = additionalTags(entry, repoVersions), resolveMetadata = createMetadataResolver(), warn = console.error }) {
  const includeExperimental = entry.apk_version_mode === 'experimental';
  if (includeExperimental && 'extra_patches' in entry) throw new Error('Experimental targets require additional_patch_repos instead of extra_patches');
  const sources = [];
  for (const [index, repo] of patchSources(entry).entries()) {
    const tag = index === 0 ? patchTag(appId, entry, repoVersions) : extraTags[repo];
    const extraMpp = index === 0 ? undefined : extraBundlePath(toolsDir, repo);
    if (!tag) throw new Error(`Missing resolved release tag for ${repo}`);
    const { list, status } = await resolveMetadata({ repo, tag, cli, toolsDir, bundleOnly: true, includeExperimental,
      mppPath: index === 0 ? path.join(toolsDir, `${primarySlug}.mpp`) : undefined,
      jarPath, outputMpp: materialize ? extraMpp : undefined });
    if (status !== 'ready') throw new Error(`Could not load bundle metadata for ${repo}@${tag}`);
    sources.push({ repo, list, choices: selections[repo]?.[appId] || {}, extraMpp });
  }
  const sourcePackage = entry.source_package || appId;
  const versions = commonVersions(sources, sourcePackage, entry.pin_version, entry.apk_version_mode);
  const args = sources.flatMap(({ extraMpp, list, choices }) => [
    ...(extraMpp ? [`--patches=${extraMpp}`] : []),
    ...Object.keys(choices).filter((name) => choices[name] === false).flatMap((name) => ['-d', name]),
    ...enableArgs(list, sourcePackage, choices, { options: extraMpp ? {} : entry.patch_options || {}, warn }),
  ]);
  if (args.some((arg) => arg.includes('\0'))) throw new Error('Patch argument contains NUL');
  return { versions, args };
}

async function main(env = process.env) {
  const { APP_ID: appId, APK_VERSION, PATCH_TAG, PATCH_SLUG, CLI_REPO, CLI_VERSION } = env;
  const config = JSON.parse(fs.readFileSync(env.CONFIG_FILE || 'config.json', 'utf8'));
  const entry = config.patch_repos[appId];
  const { versions, args } = await multiSourcePlan({ appId, entry,
    repoVersions: { [appId]: PATCH_TAG }, extraTags: JSON.parse(env.EXTRA_PATCH_TAGS || '{}'),
    cli: { repo: CLI_REPO || config.cli.repo, tag: CLI_VERSION }, toolsDir: env.TOOLS_DIR || './tools',
    selections: readSelections(env.PATCHES_FILE), materialize: true, primarySlug: PATCH_SLUG, jarPath: env.CLI_JAR });
  if (versions[0] !== APK_VERSION) throw new Error(`APK version ${APK_VERSION} differs from the verified target ${versions[0]}`);
  for (const arg of args) process.stdout.write(`${arg}\0`);
}

if (require.main === module) main().catch((error) => { console.error(`::error::${error.message}`); process.exitCode = 1; });
module.exports = { multiSourcePlan };
