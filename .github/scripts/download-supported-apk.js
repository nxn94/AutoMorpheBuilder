#!/usr/bin/env node
'use strict';

/**
 * Select a cached/pre-downloaded APK or run the multi-source downloader,
 * validate archives, merge bundles, then verify the exact final package,
 * version and architecture. Pins never silently change version.
 * Required env: APP_ID, TARGET_VERSION, APKS_DIR, TOOLS_DIR, GITHUB_OUTPUT.
 * Optional env: APKEDITOR_JAR, MANUAL_URL, RUNNER_TEMP,
 * FRESH_DOWNLOAD (1 = ignore the APKS_DIR cache (and delete what it holds), the
 * pre-downloaded TOOLS_DIR/apks files and the downloader's URL caches; the retry after a patch fingerprint failure).
 * Outputs: apk, version, source (cache | preloaded | download): where the original came from.
 */

const { inspectIdentity } = require('./apk-identity');
const { versionMatches } = require('../../src/download/version-match');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  findCachedApk,
  findPackageCandidate,
  bestRankedApkInDir,
  apkHasDex,
  apkHasNativeLibsForArch,
  findBundleInDir,
  listApkAbis,
  detectApkShape,
} = require('./apk-selection');
const { validateApkBoundary, validateArchiveSafe } = require('../../src/apk/validate-boundary');
const { validateDownloadedApkAbi } = require('./apk-abi-validator');
const { checkSigner, UnsignedApkError } = require('../../src/download/signer');
const { apkeditorMergeArgs } = require('../../src/download/merge-args');
const minSdkLib = require('../../src/download/min-sdk');

const APP_ID = process.env.APP_ID;
const SOURCE_PACKAGE = require('../../src/download/config').loadConfig().patch_repos?.[APP_ID]?.source_package || APP_ID;
const TARGET_VERSION = process.env.TARGET_VERSION || '';
const APKS_DIR = process.env.APKS_DIR;
const TOOLS_DIR = process.env.TOOLS_DIR;
const APKEDITOR_JAR = process.env.APKEDITOR_JAR || '';
const MANUAL_URL = process.env.MANUAL_URL || '';
const RUNNER_TEMP = process.env.RUNNER_TEMP || '/tmp';
const GITHUB_OUTPUT = process.env.GITHUB_OUTPUT;
const FRESH_DOWNLOAD = /^(1|true)$/i.test(process.env.FRESH_DOWNLOAD || '');

if (!APP_ID || !APKS_DIR || !TOOLS_DIR) {
  console.error('::error::APP_ID, APKS_DIR, and TOOLS_DIR are required.');
  process.exit(1);
}
if (!GITHUB_OUTPUT) {
  console.error('::error::GITHUB_OUTPUT not set; this script must run inside a workflow step.');
  process.exit(1);
}

function setOutput(key, value) {
  if (value === undefined || value === null) value = '';
  const line = `${key}=${value}`;
  console.log(line);
  fs.appendFileSync(GITHUB_OUTPUT, line + '\n');
}

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

/**
 * Wrap the unified-downloader.js invocation in a child node process so
 * its JSON output can be parsed without an in-process import (avoids
 * polluting the test environment).
 */
let lastDownloaderStderr = '';
let lastDownloaderError = '';
const { parseDownloaderOutput, wrongBuildAnnotation, wrongBuildFromStderr } = require('./failure-reasons');
function runUnifiedDownloader(appId, version, apksDir) {
  const script = path.join(__dirname, 'unified-downloader.js');
  // stderr still streams live to the log; tee keeps a copy for the failure reason.
  const errFile = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dl-')), 'stderr.log');
  const r = spawnSync('bash', ['-c',
    '{ timeout 600 "$NODE" "$0" "$@" 2>&1 1>&3 3>&- | tee "$ERR_FILE" >&2; } 3>&1',
    script, appId, version, apksDir], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 620000,
    env: { ...process.env, NODE: process.execPath, ERR_FILE: errFile },
  });
  try { lastDownloaderStderr = fs.readFileSync(errFile, 'utf8'); } catch { lastDownloaderStderr = ''; }
  fs.rmSync(path.dirname(errFile), { recursive: true, force: true });
  if (r.error) return { ok: false, error: r.error.message };
  return parseDownloaderOutput(r.stdout);
}

/**
 * Curl-with-retries fallback. Mirrors the bash `download_with_curl`:
 * 4 attempts, exponential-ish sleep, size sanity check.
 */
function downloadWithCurl(url, apksDir, appId) {
  if (!url) {
    console.error('::error::Manual APKMirror URL is empty.');
    return null;
  }
  console.error(`Using APK source URL for ${appId}: ${url}`);

  let apkName = url.split('/').pop().replace(/\/$/, '');
  if (!apkName) apkName = `${appId}.apk`;
  if (!/\.(apk|xapk|apkm|apks)$/i.test(apkName)) apkName += '.apk';
  const outputFile = path.join(apksDir, apkName);

  const MAX = 4;
  for (let attempt = 1; attempt <= MAX; attempt++) {
    console.log(`Download attempt ${attempt}/${MAX}...`);
    let r;
    try {
      r = spawnSync('curl', [
        '-fL', '--max-time', '120', '--connect-timeout', '20',
        '-A', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
        '-H', 'Accept: */*',
        '-H', 'Accept-Language: en-US,en;q=0.9',
        '-H', 'Referer: https://www.apkmirror.com/',
        '-o', outputFile,
        url,
      ], { encoding: 'utf8', timeout: 125000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      r = { error: e };
    }
    if (r.status === 0 && fs.existsSync(outputFile)) {
      const size = fs.statSync(outputFile).size;
      if (size > 1000) {
        console.log(`Download saved: ${outputFile}`);
        return outputFile;
      }
    }
    if (attempt >= MAX) {
      console.error(`Download failed after ${MAX} attempts.`);
      try { fs.unlinkSync(outputFile); } catch { /* ignore */ }
      return null;
    }
    console.log(`Download attempt ${attempt} failed, retrying...`);
    spawnSync('sleep', [String(attempt * 10)]);
    try { fs.unlinkSync(outputFile); } catch { /* ignore */ }
  }
  return null;
}

/**
 * Try aapt dump badging and return the versionName, or '' if not available.
 */
function readApkVersion(apkPath) {
  let info;
  try {
    info = execFileSync('aapt', ['dump', 'badging', apkPath], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    try {
      info = execFileSync('aapt2', ['dump', 'badging', apkPath], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return '';
    }
  }
  const m = info.match(/versionName='([^']+)'/);
  return m ? m[1] : '';
}

/**
 * Merge a split package with APKEditor. Returns true on success (writes
 * `outApk`), false otherwise. Mirrors merge_split_package_with_apkeditor.
 *
 * The flag set lives in `apkeditorMergeArgs`, which documents why the
 * merge keeps the bundle's `META-INF`: patches may read the original
 * APK's metadata, and morphe-desktop's signer replaces the v1
 * signature files, so keeping it ships nothing stale.
 */
function mergeSplitPackageWithApkeditor(splitPkg, outApk) {
  if (!APKEDITOR_JAR || !fs.existsSync(APKEDITOR_JAR)) {
    console.error('APKEditor jar not available; cannot merge split package.');
    return false;
  }
  try { fs.unlinkSync(outApk); } catch { /* ignore */ }
  const mergeLog = path.join(RUNNER_TEMP, `apkeditor_merge_${APP_ID}.log`);
  console.error(`Merging split package with APKEditor: ${splitPkg}`);
  let r;
  try {
    // Same fd for both streams: opens the file once instead of twice,
    // which removes the openSync-twice TOCTOU CodeQL flagged.
    const logFd = fs.openSync(mergeLog, 'a');
    r = spawnSync('java', apkeditorMergeArgs(APKEDITOR_JAR, splitPkg, outApk), {
      encoding: 'utf8', stdio: ['ignore', logFd, logFd],
    });
  } catch (e) {
    r = { error: e, status: null };
  }
  if ((r.status === 0) && !fs.existsSync(outApk)) {
    const defaultMerged = splitPkg.replace(/\.[^.]+$/, '') + '_merged.apk';
    const fallbackMerged = findFirstFile(path.dirname(splitPkg), '_merged.apk');
    if (fs.existsSync(defaultMerged)) {
      fs.renameSync(defaultMerged, outApk);
    } else if (fallbackMerged && fs.existsSync(fallbackMerged)) {
      fs.renameSync(fallbackMerged, outApk);
    }
  }
  if (r.status !== 0 || !fs.existsSync(outApk)) {
    console.error(`APKEditor merge failed for ${splitPkg}`);
    try { console.error(fs.readFileSync(mergeLog, 'utf8')); } catch { /* ignore */ }
    return false;
  }
  if (!apkHasDex(outApk)) {
    console.error(`APKEditor output has no classes.dex: ${outApk}`);
    return false;
  }
  // Post-merge diagnostics: log which ABIs the merge actually emitted.
  // If a split slipped through despite our best efforts, this is the line
  // that tells the maintainer which arch went missing. The source bundle
  // is a zip-of-zips (lib/ entries live inside the per-arch .apk splits,
  // not at the top level), so a direct comparison isn't possible without
  // extracting it; log the output and rely on the ABI guardrail below
  // to hard-fail when the preferred arch is missing.
  const mergedAbis = listApkAbis(outApk);
  console.log(`::debug::Merged APK ABIs: ${mergedAbis.length ? mergedAbis.join(', ') : '(none — pure-Java app?)'}`);
  return true;
}

function findFirstFile(dir, suffix) {
  let list;
  try { list = fs.readdirSync(dir); } catch { return null; }
  for (const f of list) {
    if (f.endsWith(suffix)) return path.join(dir, f);
  }
  return null;
}

/**
 * Read `preferred_arch` from config.json. Mirrors `loadConfig()` in
 * unified-downloader.js — keeps the script independent of the caller.
 * Empty string means "no preference" (skip the ABI guardrail).
 *
 * Env override: $PREFERRED_ARCH wins if set, so tests/CI can pin it
 * without rewriting config.json.
 */
function loadPreferredArch() {
  if (process.env.PREFERRED_ARCH) return process.env.PREFERRED_ARCH;
  const configPath = path.join(process.cwd(), 'config.json');
  if (!fs.existsSync(configPath)) return '';
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return cfg.preferred_arch || '';
  } catch {
    return '';
  }
}

/**
 * Best-effort dump of the APK's `native-code:` line from aapt badging,
 * for the guardrail error message. Returns '' on any failure.
 */
function readApkNativeCode(apkPath) {
  for (const bin of ['aapt', 'aapt2']) {
    try {
      const out = execFileSync(bin, ['dump', 'badging', apkPath], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      });
      const line = out.split('\n').find(l => l.startsWith('native-code:'));
      return line ? line.trim() : '';
    } catch { /* try next */ }
  }
  return '';
}

// === Main ===
console.log(`Downloading APK for ${APP_ID}...`);
ensureDir(APKS_DIR);

let downloadSuccess = false;
// Where the original came from: cache (apps/), preloaded (tools/apks/) or download.
let source = '';

/**
 * Return true if `filePath` is OK to use as-is (either no preferred
 * arch is configured, or the file actually ships the arch's .so libs).
 * Returns false on any failure — caller should drop the file and let
 * the next download path produce a fresh one.
 *
 * Wraps validateDownloadedApkAbi (which throws on missing arch) so
 * cache-hit code paths can decide whether to keep the cached file.
 */
function cachedFileHasPreferredAbi(filePath) {
  const arch = loadPreferredArch();
  if (!arch) return true;
  try {
    validateDownloadedApkAbi(filePath, arch);
    return true;
  } catch (e) {
    console.log(`::warning::Cached file ${path.basename(filePath)} rejected: ${e.message}`);
    return false;
  }
}

/**
 * Return true if `filePath` is not built for an older Android than the
 * patches support (config.json `min_sdk`, opt-in per app).
 * No floor, or a minimum that can't be read, keeps the file.
 */
let lastMinSdkRejection = null;
function minSdkFloor() {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config.json'), 'utf8')); } catch { /* no config: no floor from it */ }
  return minSdkLib.minSdkFromConfig(config, APP_ID);
}
function cachedFileMeetsMinSdk(filePath) {
  const floor = minSdkFloor();
  if (!floor) return true;
  const { ok, sdk } = minSdkLib.checkFileMinSdk(filePath, floor, { isBundle: detectApkShape(filePath) === 'bundle' });
  if (!ok) {
    lastMinSdkRejection = { sdk, floor };
    console.log(`::warning::Reused file ${path.basename(filePath)} rejected: built for an older Android (API ${sdk}+) than the patches need (API ${floor}+).`);
  }
  return ok;
}

// 1. Check for cached APK matching target version
// A fresh download skips the cache; the else branch below then clears APKS_DIR,
// the stale original and any merged <appId>.apk with it.
const cached = FRESH_DOWNLOAD ? null : findCachedApk(APKS_DIR, TARGET_VERSION);
if (cached) {
  // Cached files survive across builds via actions/cache@v5 keyed by
  // apk-<appId>-<version>. Files written BEFORE the download-side ABI
  // validation (commit c855306) can be 32-bit-only and would sail
  // through this cache hit into the ABI guardrail at the end of this
  // script, hard-failing the build. Validate the cache contents the
  // same way the live downloader would.
  if (cachedFileHasPreferredAbi(cached) && cachedFileMeetsMinSdk(cached)) {
    console.log(`Using cached APK: ${cached} (v${TARGET_VERSION})`);
    downloadSuccess = true;
    source = 'cache';
  } else {
    console.log(`Discarding bad cached APK (missing ${loadPreferredArch() || 'preferred-arch'} libs, or built for too old an Android) — will re-download.`);
  }
}
if (!downloadSuccess) {
  // Clear stale files in APKS_DIR (preserves nothing for this run). This also
  // removes a merged <appId>.apk built from a discarded original, which would
  // otherwise outrank the fresh download in the candidate scoring below.
  try {
    for (const f of fs.readdirSync(APKS_DIR)) {
      try { fs.unlinkSync(path.join(APKS_DIR, f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

// 2. Pre-downloaded APK from TOOLS_DIR?
if (!downloadSuccess) {
  if (!TARGET_VERSION) {
    console.error(`::error::No latest Morphe-supported version was resolved for ${APP_ID}.`);
    process.exit(1);
  }

  const preloaded = FRESH_DOWNLOAD ? null : findCachedApk(path.join(TOOLS_DIR, 'apks', APP_ID), TARGET_VERSION);
  if (preloaded) {
    // Same ABI validation as the APKS_DIR cache above. The
    // pre-downloaded file was produced by pre_download_apks.sh, which
    // runs unified-downloader.js (and would normally have caught a
    // 32-bit-only APK at download time) — but the artifact cache can
    // outlive a deploy by up to 1 day (see
    // actions/upload-artifact@v7 retention-days: 1 in morphe-build.yml).
    if (cachedFileHasPreferredAbi(preloaded) && cachedFileMeetsMinSdk(preloaded)) {
      console.log(`Using pre-downloaded APK from check-versions: ${preloaded} (matches v${TARGET_VERSION})`);
      fs.copyFileSync(preloaded, path.join(APKS_DIR, path.basename(preloaded)));
      // Mark success and skip the unified-downloader fallback below,
      // but DO NOT return — the post-processing block (aapt validation,
      // split-package merge for .apkm bundles, ABI guardrail, setOutput)
      // must still run, otherwise the workflow gets an empty `apk`
      // output and patch_apk.sh fails with "Required env var APK is
      // empty." (see exp-3 report on run 31908351240).
      downloadSuccess = true;
      source = 'preloaded';
    } else {
      // Preloaded file exists but is missing the preferred arch's libs, or is
      // built for an older Android than the patches support.
      // Discard it and fall through to the unified-downloader (which
      // has its own ABI validation + fallback chain).
      console.log(`Discarding bad pre-downloaded APK — will re-download via unified-downloader.`);
      try { fs.unlinkSync(preloaded); } catch { /* ignore */ }
    }
  }

  if (!downloadSuccess) {
    // No preloaded file (or we just discarded a bad one): run the
    // unified-downloader's full fallback chain (URL cache → parallel
    // resolve → apkeep → apkmirror-api → apkmirror Playwright).
    console.log(`No matching pre-downloaded APK, running unified-downloader...`);
    const dl = runUnifiedDownloader(APP_ID, TARGET_VERSION, APKS_DIR);
    if (dl.ok) {
      console.log(`unified-downloader succeeded: ${JSON.stringify(dl.result)}`);
      downloadSuccess = true;
      source = 'download';
    } else {
      console.log(`unified-downloader failed: ${dl.error}`);
      lastDownloaderError = dl.error;
      if (MANUAL_URL) {
        console.log('Trying manual URL fallback...');
        const manualFile = downloadWithCurl(MANUAL_URL, APKS_DIR, APP_ID);
        if (manualFile && cachedFileMeetsMinSdk(manualFile)) {
          downloadSuccess = true;
          source = 'download';
        } else if (manualFile) {
          try { fs.unlinkSync(manualFile); } catch { /* ignore */ }
          if (lastMinSdkRejection) {
            lastDownloaderError = minSdkLib.wrongBuildMessage({
              appId: APP_ID, version: TARGET_VERSION, rejectedSdks: [lastMinSdkRejection.sdk], floor: lastMinSdkRejection.floor, arch: loadPreferredArch() || 'arm64-v8a',
            });
          }
        }
      }
    }
  }
}

if (!downloadSuccess) {
  // The downloader's own error, or, if it was killed before printing one, rebuilt from its [min-sdk] log lines.
  const wrongBuild = wrongBuildAnnotation(lastDownloaderError)
    || wrongBuildAnnotation(wrongBuildFromStderr(lastDownloaderStderr, { appId: APP_ID, version: TARGET_VERSION, arch: loadPreferredArch() }));
  if (wrongBuild) console.error(wrongBuild);
  const reasons = require('./failure-reasons').downloadReasons(lastDownloaderStderr);
  console.error(`::error::Could not download requested version ${TARGET_VERSION} for ${APP_ID}`
    + (reasons.length ? `. ${reasons.join('; ')}.` : ''));
  process.exit(1);
}
const effectiveTargetVersion = TARGET_VERSION;
// Inspect archives before any extraction, including bundles disguised as APKs.
for (const file of fs.readdirSync(APKS_DIR)) {
  if (!/\.(apk|xapk|apkm|apks)$/i.test(file)) continue;
  const full = path.join(APKS_DIR, file);
  try {
    if (detectApkShape(full) === 'bundle' || /\.(xapk|apkm|apks)$/i.test(file)) validateArchiveSafe(full);
    else validateApkBoundary(full);
  } catch (error) {
    console.error(`::error::Invalid APK archive ${file}: ${error.message}`);
    process.exit(1);
  }
}

// 6. Pick best APK candidate.
let apkCandidate = findPackageCandidate(APKS_DIR);
if (!apkCandidate) {
  console.error(`::error::No package downloaded for latest Morphe-supported version ${effectiveTargetVersion} for ${APP_ID}.`);
  process.exit(1);
}
if (!fs.existsSync(apkCandidate)) {
  console.error(`::error::Resolved package path is missing: ${apkCandidate}`);
  console.error(`Files in ${APKS_DIR}:`);
  try { console.error(fs.readdirSync(APKS_DIR).join('\n')); } catch { /* ignore */ }
  process.exit(1);
}
console.log(`Found package in ${APKS_DIR}: ${apkCandidate}`);

// 6b. BUNDLE-vs-single-APK preference. `findPackageCandidate` scores a
//     plain `.apk` higher than a `.xapk`/`.apkm`/`.apks` (2000 vs 500)
//     because a .apk is ready-to-patch and skips the merge step. But that
//     scoring is purely filename-based: it doesn't know whether the .apk
//     is universal or single-arm. When both a single-arm .apk AND a
//     bundle are in APKS_DIR (e.g. apkeep produced an armeabi-v7a APK
//     and the apkmirror fallback downloaded a universal bundle on the
//     same run, or stale files from a previous build coexist with this
//     run's download), the .apk wins and the merge step is silently
//     skipped. The resulting build ships a single-architecture APK.
//
//     Fix: when the chosen .apk is missing the preferred architecture's
//     .so libs AND a bundle is also available, prefer the bundle. The
//     bundle is by definition multi-arch after merge. This preserves
//     the existing fast-path for genuine universal .apks (they keep the
//     +800 arm64 bonus and skip the merge entirely).
const preferredArchEarly = loadPreferredArch();
const bundleInDir = findBundleInDir(APKS_DIR);
if (
  apkCandidate.endsWith('.apk') &&
  bundleInDir &&
  bundleInDir !== apkCandidate &&
  preferredArchEarly &&
  !apkHasNativeLibsForArch(apkCandidate, preferredArchEarly)
) {
  const candidateAbis = listApkAbis(apkCandidate);
  console.log(
    `::warning::Single-arm APK ${path.basename(apkCandidate)} ` +
    `(ABIs: ${candidateAbis.join(', ') || 'none'}) is missing ` +
    `libs for preferred architecture '${preferredArchEarly}'. ` +
    `Switching to bundle ${path.basename(bundleInDir)} for universal merge.`,
  );
  apkCandidate = bundleInDir;
}

// 6c. The original must be signed by the app's developer
//     (src/download/signer.js). Checked before any merge, because the
//     merged APK is unsigned. A cached, unsigned <appId>.apk is this
//     builder's own merge of a bundle from an earlier build: then the
//     bundle it came from is checked and merged again. Only an unsigned
//     file gets that second chance; a wrong signer always fails.
try {
  try {
    checkSigner(apkCandidate, SOURCE_PACKAGE, { version: effectiveTargetVersion });
  } catch (error) {
    const bundle = findBundleInDir(APKS_DIR);
    if (!(error instanceof UnsignedApkError) || path.basename(apkCandidate) !== `${APP_ID}.apk` || !bundle) throw error;
    console.log(`${path.basename(apkCandidate)} is an earlier merge (unsigned); checking the bundle and merging it again.`);
    checkSigner(bundle, SOURCE_PACKAGE, { version: effectiveTargetVersion });
    // Patch only what was checked: drop the cached merge and merge the bundle again below.
    fs.unlinkSync(apkCandidate);
    apkCandidate = bundle;
  }
} catch (error) {
  console.error(`::error::Signature check failed: ${error.message}`);
  process.exit(1);
}

// 7. If the candidate is an APK without classes.dex, try to swap to a
//    dex-bearing APK from the same directory; failing that, fall back
//    to the first split package (which will be merged next).
//
//    CRITICAL: the dex check is content-based too. A bundle saved as
//    `.apk` (the unified-downloader hardcodes the saved filename to
//    `${packageId}_${version}.apk` regardless of the URL path) reports
//    "no classes.dex" because the outer zip-of-zips doesn't have a
//    `classes.dex` at the top level. Without the content check, the
//    loop would skip such a bundle and step 8's merge would never
//    fire (the extension check is `.xapk|.apkm|.apks` only).
function isSplitPackageFile(filePath) {
  if (/\.(xapk|apkm|apks)$/i.test(filePath)) return true;
  if (filePath.endsWith('.apk')) return detectApkShape(filePath) === 'bundle';
  return false;
}
if (apkCandidate.endsWith('.apk') && !apkHasDex(apkCandidate) && !isSplitPackageFile(apkCandidate)) {
  console.log('Selected APK does not contain classes.dex; trying another APK candidate.');
  const ranked = bestRankedApkInDir(APKS_DIR);
  for (const c of ranked) {
    if (apkHasDex(c)) {
      apkCandidate = c;
      console.log(`Using APK with dex content: ${apkCandidate}`);
      break;
    }
  }
}
if (apkCandidate.endsWith('.apk') && !apkHasDex(apkCandidate)) {
  const splitFound = fs.readdirSync(APKS_DIR).find(f => isSplitPackageFile(path.join(APKS_DIR, f)));
  if (splitFound) {
    console.log(`Switching to split package for merge: ${splitFound}`);
    apkCandidate = path.join(APKS_DIR, splitFound);
  }
}

// 8. Merge split packages into a standalone APK if necessary.
let finalApk = apkCandidate;
if (isSplitPackageFile(apkCandidate)) {
  console.log(`Split package detected (${apkCandidate}); attempting APKEditor merge...`);
  const outApk = path.join(APKS_DIR, `${APP_ID}.apk`);
  if (mergeSplitPackageWithApkeditor(apkCandidate, outApk)) {
    console.log(`Merged APK created: ${outApk}`);
    console.log('Validating merged APK version...');
    const mergedVersion = readApkVersion(outApk);
    console.log(`::debug::Merged APK version: ${mergedVersion} (expected: ${effectiveTargetVersion})`);
    if (mergedVersion && !versionMatches(mergedVersion, effectiveTargetVersion)) {
      console.error(`::error::Merged APK has wrong version: ${mergedVersion} (expected ${effectiveTargetVersion})`);
      process.exit(1);
    }
    finalApk = outApk;
  } else {
    // APKEditor merge failed. The previous fallback path here would
    // `unzip *.apk` out of the BUNDLE and copy the highest-scored
    // dex-bearing APK, which is always base.apk — and base.apk ships
    // only armeabi-v7a libs in most universal bundles (Reddit, YouTube,
    // etc.). The arm64-v8a / x86_64 native libs live in separate
    // split_config.*.apk files that get silently discarded, producing
    // an APK that installs nowhere on 64-bit-only devices. Refuse to
    // ship that. The maintainer needs to fix the merge step (install
    // APKEditor, update its jar, or hand a non-BUNDLE source).
    let archiveContents = '';
    try {
      const probe = spawnSync('unzip', ['-Z1', apkCandidate], {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (probe.status === 0) archiveContents = probe.stdout.split('\n').filter(Boolean).join(' ');
    } catch { /* ignore */ }
    console.error(`::error::APKEditor merge failed for ${APP_ID} ${effectiveTargetVersion}: ${apkCandidate}`);
    console.error('BUNDLE/APK set requires merging base.apk + split_config.*.apk before patching.');
    console.error('Falling back to base.apk-only would drop arm64-v8a / x86_64 native libs,');
    console.error('producing an APK that silently fails to install on 64-bit-only devices.');
    if (archiveContents) console.error(`Archive contents: ${archiveContents}`);
    process.exit(1);
  }
}

if (!fs.existsSync(finalApk)) {
  console.error(`::error::APK path check failed: ${finalApk}`);
  process.exit(1);
}
if (!apkHasDex(finalApk)) {
  console.error(`::error::Chosen APK has no classes.dex and cannot be patched: ${finalApk}`);
  try {
    const files = fs.readdirSync(APKS_DIR).filter(f => /\.(apk|xapk|apkm|apks)$/.test(f));
    console.error(`Files in ${APKS_DIR}:`, files.join(' '));
  } catch { /* ignore */ }
  process.exit(1);
}

// 8b. ABI guardrail. If the operator pinned a preferred_arch (typically
//     "arm64-v8a"), the final APK must actually ship lib/<arch>/*.so.
//     Without this check, the BUNDLE fallback path above used to happily
//     emit a base.apk-only APK declaring only armeabi-v7a, which then
//     silently fails to install on arm64-v8a-only devices (Pixel +
//     GrapheneOS, etc.). The check is opt-in: no preferred_arch means
//     no filter.
const preferredArch = loadPreferredArch();
if (preferredArch) {
  const hasLibs = apkHasNativeLibsForArch(finalApk, preferredArch);
  const nativeCodeLine = readApkNativeCode(finalApk);
  console.log(`::debug::ABI check: preferred=${preferredArch}, hasLib/${preferredArch}/*.so=${hasLibs}, manifest=${nativeCodeLine || '(no native-code line)'}`);
  if (!hasLibs && listApkAbis(finalApk).length > 0) {
    console.error(`::error::APK ${finalApk} is missing native libraries for preferred architecture '${preferredArch}'.`);
    if (nativeCodeLine) console.error(`Manifest declares: ${nativeCodeLine}`);
    console.error('This usually means a BUNDLE/APK set was not properly merged and only base.apk was kept,');
    console.error('which ships armeabi-v7a libs while arm64-v8a / x86_64 libs sit in separate split APKs.');
    console.error('Fix the merge step (APKEditor), or pin a non-BUNDLE source. Failing the build is');
    console.error('intentional — shipping an un-installable APK is worse than no release.');
    process.exit(1);
  }
}

console.log(`Downloaded ${APP_ID} → ${finalApk}`);

// Validate the exact selected/merged file; earlier scans cannot establish
// identity for a different candidate, nor can a filename substitute for aapt.
let identity;
try {
  validateApkBoundary(finalApk);
  identity = inspectIdentity(finalApk, SOURCE_PACKAGE, effectiveTargetVersion);
} catch (error) {
  console.error(`::error::Final APK validation failed: ${error.message}`);
  process.exit(1);
}
setOutput('apk', finalApk);
setOutput('source', source);
// Name the build by the version the patches asked for. An APK whose
// versionName adds a label (Gboard's "...-release-arm64-v8a") would
// otherwise get a release tag the up-to-date check never finds, so the app
// would rebuild on every run.
setOutput('version', versionMatches(identity.version, effectiveTargetVersion) ? effectiveTargetVersion : identity.version);
console.log(`Downloaded ${APP_ID} → ${finalApk} (v${identity.version})`);
