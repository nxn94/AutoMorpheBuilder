#!/usr/bin/env node
'use strict';

/**
 * validate-config.js — schema gate for config.json.
 *
 * The build pipeline previously had ZERO per-app validation between
 * `config.json` and the matrix spin-up. Adding a new app (typo'd slug,
 * wrong patch-repo, missing `apkmirror_path`) silently fell through to
 * a `Could not resolve a Morphe-supported version` or
 * `Chosen APK has no classes.dex` failure an hour into the build.
 *
 * This script makes those mistakes impossible to merge: every PR that
 * touches `config.json` runs this as a CI step, and any error here
 * fails the PR check before it can be merged.
 *
 * Pure logic (validateConfig) is exported so the jest test suite can
 * exercise every rule without spinning up Node child processes or
 * touching disk. The CLI entry point lives in scripts/validate-config.js
 * (PR 3), which uses ajv for structural validation and calls
 * validateConfig for the semantic rules on top.
 *
 * What this validates:
 *   - Top-level shape: patch_repos (object, non-empty), cli.repo /
 *     cli.branch, preferred_arch (optional, known ABI).
 *   - Each per-app entry has name / repo / branch (apkmirror_path optional)
 *     with the right shape.
 *   - pin_version / pin_patch_tag, when present, look like real
 *     version strings and tag strings (catches typos like "v1,18.3").
 *   - No duplicate `name` values (release-tag collisions) or
 *     duplicate `packageId` keys (the keyset already implies the
 *     latter, but spelled out for clarity).
 *   - No unknown top-level keys (typo guard for `pach_repos` etc.).
 *
 * What this does NOT validate (covered by Layer B / preflight-apps):
 *   - Whether the patch repo actually exists on GitHub.
 *   - Whether the app's package id appears in patches-list.json.
 *   - Whether APKMirror has a release for the resolved version.
 *
 * Exit code: 0 on success, 1 on any error (warnings don't fail).
 */

/** Known Android ABIs that AGENTS.md / unified-downloader.js accept. */
const KNOWN_ABIS = new Set([
  'arm64-v8a',
  'armeabi-v7a',
  'x86',
  'x86_64',
]);

/** Keys config.json may contain at the top level. Anything else is a typo. */
const KNOWN_TOP_LEVEL = new Set([
  'preferred_arch',
  'auto_update_urls',
  'telegram_changelog',
  'honor_patch_opt_ins',
  'patch_repos',
  'cli',
  'download_urls',
]);

/** Keys each per-app entry may contain. */
const KNOWN_APP_KEYS = new Set([
  'name',
  'repo',
  'branch',
  'apkmirror_path',
  'pin_version',
  'pin_patch_tag',
  'min_sdk',
  'display_name',
  'extra_patches',
  'additional_patch_repos',
  'patch_options',
]);

const { parsePatchSource } = require('./patch-source');

/** Option key: what morphe-desktop takes before `=` in -Okey=value. */
const OPTION_KEY_RE = /^[^\s=\0]+$/;

/** Problems with a patch_options value; empty when valid. Values are strings,
 * Booleans, safe whole numbers or plain decimals (no exponent). */
function patchOptionsErrors(options) {
  const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(options)) return ['patch_options must be an object of {"Patch name": {"key": value}}.'];
  const errors = [];
  const seen = new Map();
  for (const [patch, values] of Object.entries(options)) {
    if (!patch.length) errors.push('patch_options has an empty patch name.');
    if (patch.includes('\0')) errors.push(`patch_options["${patch}"]: patch names can't contain NUL.`);
    const other = seen.get(patch.toLowerCase());
    if (other !== undefined) errors.push(`patch_options has "${other}" and "${patch}", which differ only in case.`);
    seen.set(patch.toLowerCase(), patch);
    if (!isMap(values) || !Object.keys(values).length) {
      errors.push(`patch_options["${patch}"] must be a non-empty object of {"key": value}.`);
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      const where = `patch_options["${patch}"]["${key}"]`;
      if (!OPTION_KEY_RE.test(key)) errors.push(`${where}: option keys must be non-empty, without spaces, "=" or NUL.`);
      const ok = typeof value === 'boolean'
        || (typeof value === 'string' && !value.includes('\0'))
        || (typeof value === 'number' && (Number.isSafeInteger(value) || /^-?\d+\.\d+$/.test(String(value))));
      if (!ok) errors.push(`${where} must be a string (no NUL), true/false, a whole number up to 2^53, or a plain decimal.`);
    }
  }
  return errors;
}

/** owner/repo slug — used by every <owner>/<repo> entry. */
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;

/** Patch source: a bare GitHub slug, or `<host>:owner/project`. The host is
 * only shape-checked here; parsePatchSource decides which hosts exist. */
const PATCH_SOURCE_RE = /^(?:[a-z][a-z0-9]*:)?[^/\s:]+\/[^/\s]+$/;

/** APKMirror path — `publisher/package-name`, no slashes beyond the one. */
const APK_PATH_RE = /^[^/\s]+\/[^/\s]+$/;

/** release-name / slug — lowercase letters, digits, hyphens. */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Android package id — `com.example.foo`. At least one dot, each
 * segment starts with a letter, contains `[A-Za-z0-9_]`. */
const PACKAGE_ID_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Numeric `X[.Y[.Z...]]` — what `pin_version` should look like. */
const PIN_VERSION_RE = /^\d+(\.\d+)+$/;

/** `v` followed by digits + dots, OR just digits + dots. Matches both
 * `v1.18.3` and `1.18.3`. The leading `v` is optional because some
 * patch repos tag their releases without it. */
const PIN_TAG_RE = /^v?\d+(\.\d+)+([-.+][\w.-]+)?$/;

/** `validateConfig` returns an array of `{ level, appId, message }`.
 * `level` is `'error'` (fails the build) or `'warning'`
 * (logged but doesn't fail). Pure function — no I/O, no globals. */
function validateConfig(config) {
  const issues = [];

  // --- top-level shape --------------------------------------------------
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    issues.push({
      level: 'error',
      appId: null,
      message: 'config.json must be a JSON object at the top level.',
    });
    return issues;
  }

  for (const key of Object.keys(config)) {
    if (!KNOWN_TOP_LEVEL.has(key)) {
      issues.push({
        level: 'warning',
        appId: null,
        message:
          `Unknown top-level key "${key}". ` +
          `Did you mean one of: ${[...KNOWN_TOP_LEVEL].join(', ')}?`,
      });
    }
  }

  if ('preferred_arch' in config && !KNOWN_ABIS.has(config.preferred_arch)) {
    issues.push({
      level: 'error',
      appId: null,
      message:
        `preferred_arch "${config.preferred_arch}" is not a known Android ABI. ` +
        `Expected one of: ${[...KNOWN_ABIS].join(', ')}.`,
    });
  }

  if ('auto_update_urls' in config && typeof config.auto_update_urls !== 'boolean') {
    issues.push({
      level: 'error',
      appId: null,
      message: `auto_update_urls must be a boolean (got ${typeof config.auto_update_urls}).`,
    });
  }

  if ('telegram_changelog' in config && !['summary', 'full'].includes(config.telegram_changelog)) {
    issues.push({ level: 'error', appId: null, message: 'telegram_changelog must be "summary" or "full".' });
  }

  if ('honor_patch_opt_ins' in config && typeof config.honor_patch_opt_ins !== 'boolean') {
    issues.push({
      level: 'error',
      appId: null,
      message: `honor_patch_opt_ins must be a boolean (got ${typeof config.honor_patch_opt_ins}).`,
    });
  }

  // --- cli ---------------------------------------------------------------
  if (!config.cli || typeof config.cli !== 'object') {
    issues.push({
      level: 'error',
      appId: null,
      message: "config.json is missing 'cli' (with .repo and .branch).",
    });
  } else {
    if (typeof config.cli.repo !== 'string' || !REPO_RE.test(config.cli.repo)) {
      issues.push({
        level: 'error',
        appId: null,
        message:
          `cli.repo must be an "owner/repo" slug ` +
          `(no slashes, no whitespace). Got: ${JSON.stringify(config.cli.repo)}.`,
      });
    }
    if (typeof config.cli.branch !== 'string' || !config.cli.branch) {
      issues.push({
        level: 'error',
        appId: null,
        message: 'cli.branch must be a non-empty string ("main" or "dev").',
      });
    } else if (!['main', 'dev'].includes(config.cli.branch.toLowerCase())) {
      issues.push({
        level: 'error',
        appId: null,
        message:
          `cli.branch must be "main" or "dev" ` +
          `(got "${config.cli.branch}"). Other branches aren't ` +
          `supported by resolve-tag.sh.`,
      });
    }
  }

  // --- patch_repos -------------------------------------------------------
  if (!config.patch_repos || typeof config.patch_repos !== 'object' || Array.isArray(config.patch_repos)) {
    issues.push({
      level: 'error',
      appId: null,
      message: "config.json is missing or invalid 'patch_repos' (must be a non-empty object).",
    });
    return issues;
  }
  const appIds = Object.keys(config.patch_repos);
  if (appIds.length === 0) {
    issues.push({
      level: 'error',
      appId: null,
      message: "'patch_repos' is empty. Add at least one app entry.",
    });
  }

  const seenNames = new Map(); // name -> first appId using it
  for (const appId of appIds) {
    const entry = config.patch_repos[appId];

    if (!PACKAGE_ID_RE.test(appId)) {
      issues.push({
        level: 'error',
        appId,
        message:
          `package id "${appId}" doesn't look like a valid Android ` +
          `package (expected com.example.foo — lowercase letters, ` +
          `digits, underscores, at least one dot).`,
      });
    }

    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push({
        level: 'error',
        appId,
        message: `patch_repos["${appId}"] must be a JSON object.`,
      });
      continue;
    }

    for (const key of Object.keys(entry)) {
      if (!KNOWN_APP_KEYS.has(key)) {
        issues.push({
          level: 'warning',
          appId,
          message:
            `Unknown key "${key}" under patch_repos["${appId}"]. ` +
            `Did you mean one of: ${[...KNOWN_APP_KEYS].join(', ')}?`,
        });
      }
    }

    // name
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      issues.push({
        level: 'error',
        appId,
        message: `patch_repos["${appId}"].name is required (used in release tags like "<name>-v<ver>-<patches>").`,
      });
    } else if (!NAME_RE.test(entry.name)) {
      issues.push({
        level: 'error',
        appId,
        message:
          `name "${entry.name}" must match ${NAME_RE} ` +
          `(lowercase letters, digits, hyphens — used directly in ` +
          `GitHub release tags).`,
      });
    } else {
      const prior = seenNames.get(entry.name);
      if (prior !== undefined) {
        issues.push({
          level: 'error',
          appId,
          message:
            `Duplicate name "${entry.name}" (also used by "${prior}"). ` +
            `Release tags would collide.`,
        });
      } else {
        seenNames.set(entry.name, appId);
      }
    }

    // repo — a bare "owner/repo" GitHub slug, or "gitlab:owner/project".
    // parsePatchSource is the single authority on what the pipeline can
    // actually address and verify; anything else is rejected here rather
    // than failing an hour into the matrix.
    if (typeof entry.repo !== 'string' || !PATCH_SOURCE_RE.test(entry.repo)) {
      issues.push({
        level: 'error',
        appId,
        message:
          `repo must be an "owner/repo" slug or "gitlab:owner/project" ` +
          `(no extra slashes, no whitespace). Got: ${JSON.stringify(entry.repo)}.`,
      });
    } else {
      try {
        parsePatchSource(entry.repo);
      } catch (error) {
        issues.push({ level: 'error', appId, message: error.message });
      }
    }

    if ('additional_patch_repos' in entry) {
      const additional = entry.additional_patch_repos;
      if (!Array.isArray(additional) || !additional.length) {
        issues.push({ level: 'error', appId, message: 'additional_patch_repos must be a non-empty array of repo slugs or { repo, branch } objects.' });
      } else {
        const seen = new Set([String(entry.repo).toLowerCase()]);
        for (const source of additional) {
          try {
            if (typeof source !== 'string' && (!source || typeof source !== 'object' || Array.isArray(source)
              || Object.keys(source).some((key) => key !== 'repo' && key !== 'branch')
              || typeof source.branch !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(source.branch))) {
              throw new Error('Each additional patch source must be a repo slug or { repo, branch } with a valid branch.');
            }
            const repo = typeof source === 'string' ? source : source.repo;
            parsePatchSource(repo);
            const key = repo.toLowerCase();
            if (seen.has(key)) throw new Error(`Duplicate patch repository in additional_patch_repos: ${repo}`);
            seen.add(key);
          } catch (error) {
            issues.push({ level: 'error', appId, message: error.message });
          }
        }
        if ('extra_patches' in entry) issues.push({ level: 'error', appId,
          message: 'Use either additional_patch_repos or extra_patches for an app, not both.' });
      }
    }

    // branch
    if (typeof entry.branch !== 'string' || entry.branch.length === 0) {
      issues.push({
        level: 'error',
        appId,
        message: `branch is required (e.g. "main" or "dev").`,
      });
    } else if (!/^[A-Za-z0-9._/-]+$/.test(entry.branch)) {
      issues.push({
        level: 'error',
        appId,
        message:
          `branch "${entry.branch}" contains characters that aren't ` +
          `legal in a git ref.`,
      });
    }

    // apkmirror_path (optional: without it the APKMirror sources are skipped)
    if (!('apkmirror_path' in entry)) {
      // fine
    } else if (typeof entry.apkmirror_path !== 'string' || entry.apkmirror_path.length === 0) {
      issues.push({
        level: 'error',
        appId,
        message:
          `apkmirror_path must be a non-empty string (the APKMirror URL slug ` +
          `for this package, e.g. "google-inc/youtube"), or be left out.`,
      });
    } else if (!APK_PATH_RE.test(entry.apkmirror_path)) {
      issues.push({
        level: 'error',
        appId,
        message:
          `apkmirror_path "${entry.apkmirror_path}" must look like ` +
          `"publisher-slug/package-slug" (no slashes beyond the ` +
          `separator, no whitespace).`,
      });
    }

    // pin_version
    if ('pin_version' in entry) {
      if (typeof entry.pin_version !== 'string' || !PIN_VERSION_RE.test(entry.pin_version)) {
        issues.push({
          level: 'error',
          appId,
          message:
            `pin_version "${entry.pin_version}" must be a numeric ` +
            `version like "20.44.38" or "26.07.27" (digits + dots).`,
        });
      }
    }

    // min_sdk (optional): the lowest Android API level the patches support
    if ('min_sdk' in entry) {
      if (!Number.isSafeInteger(entry.min_sdk) || entry.min_sdk < 1 || entry.min_sdk > 99) {
        issues.push({
          level: 'error',
          appId,
          message:
            `min_sdk ${JSON.stringify(entry.min_sdk)} must be a whole ` +
            `Android API level from 1 to 99, such as 30 (Android 11).`,
        });
      }
    }

    // pin_patch_tag
    if ('pin_patch_tag' in entry) {
      if (typeof entry.pin_patch_tag !== 'string' || !PIN_TAG_RE.test(entry.pin_patch_tag)) {
        issues.push({
          level: 'error',
          appId,
          message:
            `pin_patch_tag "${entry.pin_patch_tag}" must look like a ` +
            `release tag, e.g. "v1.18.3" or "v1.24.0-dev.8".`,
        });
      }
    }

    // extra_patches (optional): { "owner/repo": ["Patch name", ...] }, GitHub only
    if ('extra_patches' in entry) {
      const extra = entry.extra_patches;
      if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) {
        issues.push({
          level: 'error',
          appId,
          message: 'extra_patches must be an object of {"owner/repo": ["Patch name", ...]}.',
        });
      } else {
        for (const [source, names] of Object.entries(extra)) {
          if (source.includes(':')) {
            issues.push({
              level: 'error',
              appId,
              message:
                `extra_patches source "${source}" is not supported: extra patch ` +
                `bundles must be GitHub "owner/repo" slugs (GitLab only works as the app's own repo).`,
            });
          } else if (!REPO_RE.test(source)) {
            issues.push({
              level: 'error',
              appId,
              message: `extra_patches source "${source}" must be an "owner/repo" slug (no extra slashes, no whitespace).`,
            });
          }
          if (!Array.isArray(names) || names.length === 0 ||
              names.some((name) => typeof name !== 'string' || name.length === 0)) {
            issues.push({
              level: 'error',
              appId,
              message: `extra_patches["${source}"] must be a non-empty array of patch names.`,
            });
          }
        }
      }
    }

    // patch_options (optional): { "Patch name": { "key": value, ... } }
    if ('patch_options' in entry) {
      for (const message of patchOptionsErrors(entry.patch_options)) issues.push({ level: 'error', appId, message });
    }

    // display_name (optional)
    if ('display_name' in entry) {
      if (typeof entry.display_name !== 'string' || entry.display_name.length === 0) {
        issues.push({
          level: 'error',
          appId,
          message:
            `display_name "${entry.display_name}" must be a non-empty ` +
            `string (used in README tables and the Obtainium deep-link).`,
        });
      }
    }
  }

  // --- download_urls (loose shape check) --------------------------------
  if ('download_urls' in config && config.download_urls !== null) {
    if (typeof config.download_urls !== 'object' || Array.isArray(config.download_urls)) {
      issues.push({
        level: 'error',
        appId: null,
        message: 'download_urls must be an object keyed by package id (or absent).',
      });
    } else {
      for (const [pkgId, urls] of Object.entries(config.download_urls)) {
        if (typeof urls !== 'object' || urls === null || Array.isArray(urls)) {
          issues.push({
            level: 'error',
            appId: pkgId,
            message: `download_urls["${pkgId}"] must be an object of {version: url}.`,
          });
        }
      }
    }
  }

  return issues;
}

module.exports = {
  validateConfig,
  KNOWN_ABIS,
  KNOWN_TOP_LEVEL,
  KNOWN_APP_KEYS,
  REPO_RE,
  PATCH_SOURCE_RE,
  APK_PATH_RE,
  NAME_RE,
  PACKAGE_ID_RE,
  PIN_VERSION_RE,
  PIN_TAG_RE,
};