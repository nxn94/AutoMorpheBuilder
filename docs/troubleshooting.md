# Troubleshooting

This document mirrors and expands the "Common failures" section of `AGENTS.md`. Each entry follows the pattern:

- **Symptom** — what the log / user-visible failure looks like.
- **Cause** — what's actually happening.
- **Fix** — what to change.

If a failure you see is not listed here, capture a redacted workflow log and file an issue with the `bug-report.yml` template.

**Missing or incomplete Telegram notification:** Check the `notify-telegram` job and its **Send Telegram run digest** step. Up-to-date and cancelled runs are intentionally quiet. Verify both repository Actions secrets and that the bot can message the destination. If you got previews but no follow-up messages, check that the run's `config.json` sets `"telegram_changelog": "full"` and that the run published a release. If delivery stops partway through, the full published changelogs are still in GitHub Releases. Don't share the bot token in logs or issues.

## Google Play exact-version lookup fails

**Symptom:** `[goopdl] ...; trying existing sources`, an unavailable optional downloader, or a rejected package/version/ABI.

**Cause:** Play may not retain the requested build, metadata discovery may be blocked, the optional installer may have failed, or the delivered variant may not match. Verified stock ARM64 codes are a fast path, not a complete historical catalogue.

**Fix:** keep the existing fallbacks enabled. Unmapped versions use exact-release/architecture metadata discovery (APKMirror first, then APKPure's listing for ARM64), then an explicit requested version name if discovery fails or Play can't deliver the discovered code. Do not switch to an implicit latest download, derive stock codes from patched APKs, or disable integrity/version/ABI checks. Inspect the final provider outcome: a goopdl warning alone is not a failed app build. Never publish `tools/goopdl-home/`, authentication logs or signed delivery URLs.

## APKMirror Cloudflare block / missing download button

**Symptom:** `APKMirror Cloudflare block (HTTP 403)` or no download button on a page titled "Just a moment" / "Attention Required".

**Cause:** the browser received a challenge, not necessarily an app variant page. A blocked page does not prove the requested version or ARM64 variant is absent.

**Fix:** use the installed full Chromium (`channel: chromium`) and the shared warmed browser context with its matching Chrome user-agent. The helper tracks main-frame document responses, allowing an automatic 403 → 200 challenge recovery without reloading. Normal-looking HTTP errors still fail; genuine 404/500 and 429 do not trigger a challenge retry. Persistent challenges get at most one retry, with status preserved. Browser navigation and curl HTML requests share a Linux `flock` gate on the same runner: 1.5-second spacing after each operation and a 45-second lock acquisition timeout. HTTP 429 sets shared cooldown; Retry-After seconds or HTTP-date is honored in full without sleeping through the delay (invalid/missing: 30 seconds, minimum cooldown: 1.5 seconds). Extremely large numeric delays saturate at the largest safe timestamp rather than overflow or allow an early retry. During cooldown, subsequent same-origin paths fail before requesting, including fresh browser sessions. Parallel providers remain available. `pre_download_apks.sh` creates and cleans timestamp-only job temp state via `APKMIRROR_PACING_DIR`; standalone callers use workspace-keyed runner/temp state. Different runners do not coordinate. Verify the exact release and architecture-specific variant in a browser; multiple variants may exist for one version. Cloudflare may still block a runner IP, so retain Google Play/APKPure/API fallbacks. Share only redacted status/title diagnostics, never cookies or signed URLs.

---

## `Chosen APK has no classes.dex`

**Symptom:** the build step fails after `morphe-desktop patch` with a log line indicating the chosen APK has no `classes.dex`.

**Cause:** the downloader picked a split/config APK instead of the monolithic APK. This typically happens when the target version only ships as a BUNDLE (XAPK/APKM/APKS) variant on APKMirror.

**Fix:**

1. Open the app's APKMirror release page manually (use the `apkmirror_path` from `config.json`) and confirm whether the release ships a BUNDLE-only variant.
2. If yes, the post-merge step (which re-runs the version check on the inner `base.apk` of XAPK/APKM/APKS bundles) should handle it. The downloader hardcodes the saved filename to `${packageId}_${version}.apk` regardless of URL path, so the file lands with `.apk` extension — `detectApkShape` is content-based (it inspects zip contents, not extension) and still recognises the bundle. If aapt validation still throws on the outer zip, file an issue with the workflow run URL.
3. If the release ships only a BUNDLE variant and the post-merge step cannot extract a valid `base.apk`, set `pin_version` to an earlier release that ships a monolithic APK:

   ```json
   "com.example.app": { "name": "example", "repo": "...", "branch": "main", "apkmirror_path": "...", "pin_version": "1.2.3" }
   ```

The downloader now uses content-based split-package detection (`detectApkShape` in `apk-selection.js`) so a `.xapk` / `.apkm` / `.apks` bundle saved with `.apk` filename is still recognised and merged.

---

## A patch fails on the input APK's `META-INF`

**Symptom:** `morphe-desktop patch` aborts on a bundle-sourced app with a patch that reads the original APK's metadata, for example:

```
ERROR: Patching aborted: Patching failed: Patch "Disable analytics" failed: The patch
"Disable analytics" depends on "Spoof signature", which raised an exception
Caused by: PatchException: Expected one AliExpress signing certificate entry
  at ...aliexpress.misc.signin.SigningDataPatchKt.signingDataPatch$lambda$0$0(SigningDataPatch.kt:17)
```

or `META-INF not found in the input APK` from `iiec`'s `BypassSignatureCheckPatch`.

**Cause:** the APKEditor merge used to pass `-clean-meta`, which deletes the bundle's whole `META-INF` directory. Patches that read the original APK's metadata then find nothing. Only bundle-sourced apps were affected — a monolithic APK skips the merge entirely.

**Fix:** none needed on current `main`; the merge keeps `META-INF` (see `apkeditorMergeArgs` in `src/download/merge-args.js`). If you see this on an older checkout, update, or drop `-clean-meta` from the merge argv. Keeping the directory makes the original metadata available to patches; `create-release` later signs the patched APK with `apksigner`, replacing old signature entries, and verifies the result before publication.

A patch can still fail for its own reasons after this. If the error names a resource or method rather than `META-INF`, it is a patch-side problem — reproduce against the unmerged `base.apk` from the bundle to tell the two apart, and report it to the patch repository.

---

## `Wrong version of key store` / `keystore password was incorrect`

**Symptom:** the `Sign APKs` step of `create-release` fails with `No KEY_ALIAS set and no alias could be read`, or `apksigner` reports `keystore password was incorrect` or a `BadPaddingException`.

**Cause:** wrong keystore password, **or** the key password differs and only the keystore password is set, **or** the keystore format is not one `apksigner` reads.

**Fix:**

- Confirm `KEYSTORE_PASSWORD` matches the password used when the keystore was generated.
- If the key password differs, set `KEY_PASSWORD` to the key-specific password. `sign_apks.sh` falls back to `KEYSTORE_PASSWORD` when it is unset.
- If your keystore has multiple aliases and you want a non-first one, set `KEY_ALIAS`. `sign_apks.sh` otherwise uses the first alias from `keytool -list`.
- `apksigner` reads PKCS12 and JKS keystores. If yours is in another format, convert it locally before base64-encoding:

  ```bash
  base64 -d keystore.b64 > /tmp/test.keystore
  keytool -list -keystore /tmp/test.keystore -storepass "$KEYSTORE_PASSWORD"
  ```

  A wrong password surfaces immediately.

---

## `Could not resolve a Morphe-supported version`

**Symptom:** the `Resolve supported version` step fails with `::error::Could not resolve a Morphe-supported version for <pkg>`.

**Cause:** `morphe-desktop list-versions` returned no matching version. This typically means the patches `.mpp` for the resolved tag does not list the package id in `compatiblePackages`.

The most common upstream-format change that triggers this: `patches-list.json` moved from a key-indexed syntax (`.compatiblePackages[$pkg]`) to an array-of-objects syntax (`select(.packageName == $pkg)`). Both forms are handled by `prepare_target_version.sh` and the pre-download step.

**Fix:**

1. Run `node .github/scripts/preflight-apps.js` locally against the resolved tag. It dumps the `patches-list.json` `compatiblePackages` per repo and surfaces upstream rename or typo'd package id immediately.
2. Confirm the patch repo at `patch_repos[*].repo` actually publishes a `.mpp` artifact for your app.
3. Confirm the package id in `config.json` exactly matches the `applicationId` listed on APKMirror (including any `.beta` / `.canary` suffix).

The single-source pre-download fallback passes the per-app `.mpp` directly to `morphe-desktop list-versions` (no shared `patches.mpp` copy). Apps with additional patch repositories use the common version already verified by the compatibility probe.

## `No common compatible APK version`

For an app using [`additional_patch_repos`](configuration.md#additional_patch_repos-optional), the **Compat probe** checks enabled patches from every configured bundle. An empty intersection fails that app without trying the primary bundle on its own. Other compatible apps can still build.

1. Check the repo and patch named in the error. Compare supported versions in the exact bundle releases from the workflow log. In `patches.json`, disable a conflicting patch **under its own repo and app** if you don't need it, or remove or replace that source in `config.json`.
2. If the error says a repo has no patches for the app, confirm that release includes a patch for the exact Android package ID or a universal patch. If no patches are enabled, enable at least one.
3. If all enabled patches are unrestricted, set an exact `pin_version`. A pin cannot override conflicting requirements or select an experimental-only version.

---

## Raw patch metadata is missing or lists only patch names

A raw `patches-list.json` 404 does not by itself mean the app is unsupported. The resolver tries metadata on the same release and, when compatibility is still unavailable (including arrays of string names), derives it from that release's verified MPP using the configured verified CLI. Logs report `raw`, `release`, or `mpp` provenance and the exact tag. The initial preflight reports `deferred` rather than unsupported; the post-download validation must finish successfully before filtering releases or fetching APKs.

Release assets are fetched through the REST asset endpoint first and the public download URL second, so a `github.com/.../releases/download/` outage (observed as HTTP 504) doesn't stop metadata resolution. A `[metadata] release asset ... API route failed` line means the first route failed and the second was tried. If both fail, resolution stops; an unavailable asset is never treated as missing.

A missing release, malformed JSON/schema, HTTP 401/403/429, exhausted transport retries, missing asset digest, SHA mismatch, incompatible CLI, or unexpected CLI text output stops fallback. Check the exact configured patch pin and CLI release; do not replace the requested release with latest or bypass integrity checks. Standalone sync logs a warning and preserves existing choices on resolution failure.

For generated metadata, `No compatible version for enabled patches` means the enabled/default patch intersection is empty, or every selected patch is unrestricted without an exact `pin_version`. Check explicit opt-ins and exclusions in `patches.json`. Experimental-only compatibility is not unrestricted and never supplies an auto-selected version. Full version suffixes must be preserved through every phase.

## `morphe-desktop.jar not found` during `check-versions`

Check the tool-download step before the compatibility probe. If the download logged repeated HTTP errors from `release-assets.githubusercontent.com` (for example, HTTP 618), the missing JAR is a downstream symptom, not evidence that the CLI is incompatible with the patch bundle. Confirm that the selected upstream tag still publishes a `morphe-desktop-*-all.jar`, then retry the failed job once the asset is reachable. Keep digest checks enabled and redact signed asset URLs from shared logs.

## `java.lang.NoSuchMethodError: ...BytecodePatchBuilder.extendWithAll(Supplier)` during `list-versions`

**Symptom:** the `Compat probe` step fails with a `NoSuchMethodError`, `NoClassDefFoundError`, `IncompatibleClassChangeError`, `VerifyError`, or `LinkageError` referencing a morphe-patcher class.

**Cause:** the patches `.mpp` was compiled against a newer morphe-patcher than the `morphe-desktop.jar` the CI is running. Patches built against newer patcher APIs (e.g. `hoo-dles/morphe-patches` uses `extendWithAll` since 2026-07-27) crash every patch's `<clinit>` on an older CLI.

The repo defends against this in three layers:

1. **No jar caching.** `download_morphe_tools.sh` and `fetch_morphe_tools.sh` both `rm -f` and re-download `morphe-desktop.jar` on every run, because `actions/cache@v5` only saves on a miss — a restore would otherwise silently put a stale jar back into `tools/`.
2. **Compat probe.** Runs `list-versions` per app right after the jar download and classifies stderr for these specific error classes. Emits an actionable `::error::` ("bump cli or pin each affected app to an older patch tag") instead of waiting 30 minutes for the matrix to surface the same crash. A failing app is dropped so the others still build, and `report-compat-failures` turns the run red naming it. The step itself fails only on a config-level error or when no app passes.
3. **Implementation-Version check.** Both download scripts verify the jar's `Implementation-Version` from `META-INF/MANIFEST.MF` matches `CLI_VERSION` after download, so a partial download or wrong tag is caught at the source.

**Fix:**

- Bump `cli.repo` to a `morphe-desktop` release that carries the required patcher API (the compat probe error message names the minimum version).
- Or, for the affected apps, pin the patches tag to an older release that compiles against the current CLI:

  ```json
  "com.example.app": { "name": "example", "repo": "...", "branch": "main", "apkmirror_path": "...", "pin_patch_tag": "v1.18.3" }
  ```

---

## APK download fails / `No APK could be downloaded`

The run's `Could not download` annotation lists why each source failed.

**Symptom:** the `Download supported APK` step fails with `No APK could be downloaded` or hangs on Cloudflare 403s from APKMirror.

**Cause:** Cloudflare rate-limiting on APKMirror, transient APKMirror-API outage, or an invalid `apkmirror_path` slug.

**Fix:**

1. Re-run the workflow. Allow the reported cooldown to expire; runner-IP blocks may persist.
2. Verify `apkmirror_path` slugs in `config.json` `patch_repos` are still valid by visiting `https://www.apkmirror.com/apk/<apkmirror_path>/all-versions/` in a browser. Sofascore's slug changed from `soccer-scores-and-sports-livescore-sofascore` (deprecated) to `sofascore-live-sports-scores`; keep the current slug in `config.json`.
3. The `resolveApkmirrorReleaseSlugViaChromium` helper covers the `/all-versions/` 403 case — if it is not engaging, file an issue with the workflow run URL.
4. Set `APKMIRROR_API_USER` and `APKMIRROR_API_PASS` as repository secrets to skip the Playwright fallback entirely (faster, more reliable).

---

## `[pkg] could not determine version` in `Pre-download APKs (parallel)` log

**Symptom:** the pre-download step logs `[<pkg>] could not determine version` for one or more apps.

**Cause:** `morphe-desktop list-versions` returned no matching version for the per-app `.mpp`. The patch repo at `patch_repos[*].repo` does not publish a `.mpp` for that app.

**Fix:**

1. Open the upstream patch repo and check the latest release's artifacts. The `.mpp` artifact must exist and the patches must list your package id in `compatiblePackages`.
2. If the patches repo renamed the package (e.g. upstream `applicationId` changed), update `config.json` `patch_repos[*]` to the new package id.
3. The preflight step (`preflight-apps.js`) catches this earlier in `check-versions` and is the source of truth — the pre-download error is a fallback.

---

## `update-patches` fails with "Could not rebase" or "Could not push"

**Symptom:** the `Commit if changed` step of `update-patches.yml` ends with one of those errors.

**Cause:** other commits reached the branch while the sync ran. Rejected pushes are rebased and retried up to five times, but a conflict in the generated files, or five rejections, stops the job without changing the branch.

**Fix:** re-run `update-patches.yml` with `workflow_dispatch`; it starts again from the latest commit.

## `update-patches` says "No new patch repos; skipping sync" after moving an app's `repo` in `config.json`

**Symptom:** you changed one app's `patch_repos[*].repo` to a different `owner/repo` and pushed to `main`, but `update-patches.yml` logs "No new patch repos in config.json; skipping sync" and `patches.json` is unchanged. If the destination repo is brand-new, no commit at all is produced; if the destination already exists in `patches.json` (because another app lives under it), the "skipping" notice fires and you lose your existing per-patch toggles for the moved app on the next sync.

**Cause:** `scripts/detect-new-repos.js` only flagged repos that did not yet appear in `patches.json`. Moving an app to a repo that already exists (e.g. re-pointing `com.sofascore.results` from `heval99/morphe-patches` to `hoo-dles/morphe-patches`, which already carries `com.getmimo`) didn't open the gate, so `sync-patches.sh` was skipped. Even when the gate did open, the old jq merge only read existing toggles from the destination repo's key and dropped any app moved across repos.

**Fix on your current run:** trigger `update-patches.yml` via `workflow_dispatch` once. The script runs unconditionally on manual dispatch.

**Fix in the repo:** the gate is now `scripts/detect-new-repos.js`'s pure `detectChanges` (case (a) — brand-new repo — *or* case (b) — relocated app), unit-tested in `.github/scripts/__tests__/detect-new-repos.test.js`. The merge is now `scripts/merge-patches.js` (`mergeRepoEntries`), unit-tested in `.github/scripts/__tests__/merge-patches.test.js`. Both fall back to existing toggles wherever they sit in `patches.json` so explicit `false` toggles survive the move. On the same push, `patches.json` syncs and the README tables regenerate.

---

## Obtainium not finding updates

**Symptom:** an Obtainium entry that points at this repo's Releases does not see a new release.

**Cause:** the Release Tag Filter regex or APK filter regex does not match the actual tag / filename format.

**Fix:** set both filters per app. The release tag format is `<name>-v<base-version>-<patches-version>` (e.g. `youtube-v20.44.38-v1.24.0-dev.8`). The APK filename is `<name>-v<base-version>-<patches-version>.apk` — note the `-v` infix is required.

| App | Release Tag Filter | APK filter |
|-----|--------------------|------------|
| YouTube | `^youtube` | `^youtube-v.*\.apk$` |
| YouTube Music | `^ytmusic` | `^ytmusic-v.*\.apk$` |
| Reddit | `^reddit` | `^reddit-v.*\.apk$` |
| Sofascore | `^sofascore` | `^sofascore-v.*\.apk$` |
| Twitch | `^twitch` | `^twitch-v.*\.apk$` |
| NZB360 | `^nzb360` | `^nzb360-v.*\.apk$` |
| Flightradar24 | `^flightradar24` | `^flightradar24-v.*\.apk$` |

A missing APK filter (or one that lacks the `-v` infix) causes Obtainium to skip every release.

---

## Untracked `.xapk` / `.apkm` from a failed source pre-empts the good one

**Symptom:** the merged APK is missing the preferred architecture even though the downloader reported success via a later source.

**Cause:** an earlier source produced a partial `.xapk` / `.apkm` / `.apks` bundle that failed ABI or version validation, but the file remained on disk. `findPackageCandidate` then picked the stale file by readdir order (not guaranteed alphabetical on `ext4`) over the working bundle from a later source.

**Fix:** the downloader's cleanup-on-failure contract (delete partial APK on validation throw) ensures the file is removed when apkeep / direct-URL curl / Playwright fallback fails ABI or version validation. The contract is pinned by `__tests__/unified-downloader-cleanup.test.js`. If a stale file still pre-empts a good one, open an issue with the `download-resolver-failure.yml` template and include the list of files in `tools/apks/` (filenames + sizes, not content) immediately after the failure.

---

## `is the base APK of a split app` during download

**Symptom:** a download attempt fails with `Downloaded APK <file> is the base APK of a split app: it has no native libraries and its manifest requires an ABI split`, and the downloader moves on to the next source.

**Cause:** the source served only `base.apk` of a split app as a plain APK. Its native libraries live in the ABI split it left out, so the APK installs on no device. APKPure does this for Discord: its XAPK has no arm64-v8a split, and its "APK" is the bare base.

**Fix:** none needed if a later source succeeds. If none does, supply a full bundle (APKMirror `.apkm`) for that version. The check reads the manifest's `requiredSplitTypes`; a plain APK with no libraries and no required ABI split (a pure-Java app) is still accepted.

---

## `VERSION MISMATCH: expected <ver>, got undefined` from `downloadWithUrl`

**Symptom:** the post-download version check fails with `expected <ver>, got undefined` even though the download itself succeeded.

**Cause:** `aapt dump badging` cannot parse a split-package URL (the downloader hardcodes the saved filename to `.apk` regardless of URL path), so the version check on the outer zip-of-zips fails.

**Fix:** the downloader now skips the aapt check on bundles (`detectApkShape(outputPath) === 'bundle'`) and lets the post-merge step verify the inner `base.apk`'s `versionName`. Sofascore's arm64-v8a variant from APKPure is a `.xapk` URL — this path lets the 57 MB arm64-v8a variant win over the 93 MB universal.

The message now reports the version aapt found and the validator's reason, for example `VERSION MISMATCH: expected 20.44.38, got 99.99.99 (version mismatch: got 99.99.99, wanted 20.44.38)`; `got unknown (aapt not available - cannot validate version)` means the check could not run, not that the APK is wrong. Older builds printed `got undefined` for every failure.

If you see this error after upgrading, your saved file may not be the bundle shape expected — file an issue with the `download-resolver-failure.yml` template.

---

## Workflow skipping apps that should be rebuilt

**Symptom:** the `Filter matrix by existing releases` step drops an app from the matrix even though a new APK version was published upstream.

**Cause:** `check_existing_releases.sh` is fail-open, so the only way it can skip an app that genuinely needs a rebuild is if `morphe-desktop list-versions` returns a *different* version than what `releaseExists` matches against (e.g. experimental versions filtered out by the CLI). The release tag is `<name>-v<apk-version>-<patches-version>` — the `apk-version` part comes from `list-versions`, not from a direct lookup.

**Fix:**

1. Run **Build Morphe-patched apps** manually on the intended branch. Tick **force** (or name the app in **apps**) to rebuild even when the release tag already exists; no release deletion is required.

2. Check `build-inputs.json` and the completion marker in the release notes. Scheduled runs skip only complete releases with matching inputs; missing/stale provenance causes rebuilding.

3. If the issue is a mismatch between `list-versions` and the actual APKMirror release page, set `pin_version` on that app to lock the build to the desired APK version.

---

## Build job silently re-creates an existing release (stale `.mpp` from a prior patch tag)

**Symptom:** the `Filter matrix by existing releases` step keeps an app in the matrix (e.g. `[youtube] no release at youtube-v21.07.247-v1.41.0; keeping in matrix.`) but the build produces an artifact whose tag already exists (`create-release` logs `<app>.apk already attached; skipping`). The pre-download step and the build job disagree on the APK version: pre-download logs `<pkg> downloading v<new>` while the build job's `Resolve supported version` step logs `Selected version for <pkg>: <old>`.

**Root cause:** the build job's `Cache patches .mpp` step was restoring the per-repo `.mpp` from an *older* patch tag because the cache step had a `restore-keys: morphe-patches-<slug>-` fallback that matched across patch tags. `morphe-desktop list-versions` then read the stale `.mpp` and returned an APK version that was already published. `fetch_morphe_tools.sh` saw the `.mpp` already present on disk and skipped re-downloading, so the matrix tag (`<matrix.patchTag>`) and the actual `.mpp` content (from a previous tag) drifted apart.

**Fix:**

The build job's `.mpp` cache now uses exact-key match only — no `restore-keys` fallback. When the matrix's patch tag moves forward, the cache key changes (`morphe-patches-<slug>-<new-tag>`), the restore misses, `fetch_morphe_tools.sh` re-downloads the correct `.mpp` via `gh release download`, and `list-versions` resolves the new APK version. The build job and pre-download agree again, and `create-release` either publishes the new tag or notes a fresh asset (the existing `gh release upload --clobber` retry handles re-attachment).

If you see this symptom on an older deployment, clear it manually:

  ```bash
  gh cache delete morphe-patches-<slug>-<old-tag> --repo <owner/repo>
  ```

then re-run the workflow.

## Build job silently skips patches (stale `.mpp` cached under the current key)

**Symptom:** the input patch list at the top of the morphe-desktop log contains a patch (e.g. `PoToken provider`, `App refresh rate`, `Mute button`, `Wide search bar`, `Disable scrolling speed limit`) but it never appears in the `INFO: Applied:` block. No `INFO: Skipping disabled:` line matches the patch name either — it is simply absent from the second half of the log. Multiple patches can be missing from the same build.

**Root cause:** the build job's `Cache patches .mpp` step was populated with a `.mpp` from an earlier patch tag (back when `restore-keys: morphe-patches-<slug>-` was the cache pattern). The upstream `.mpp` no longer declares those patch names as YouTube-compatible, so `morphe-desktop filterPatchSelection` takes the silent `logger.fine("Skipping \"<name>\": incompatible with ...") → return@patchLoop` path — invisible at the default INFO log level.

**Fix:**

`fetch_morphe_tools.sh` now resolves the per-asset digest from the GitHub release API and verifies the on-disk bytes before letting the build continue. A stale cache entry fails the SHA check; the script logs the mismatch, deletes the stale file, re-downloads the correct `.mpp`, re-verifies, and only then exits 0. This repairs the current run. GitHub cache entries are immutable, so delete the corrupt exact-key entry with `gh cache delete <key>` or advance its key to avoid repeating recovery.

If you see this symptom on a deployment that hasn't picked up this version of `fetch_morphe_tools.sh` yet, the manual recipe is identical to the case above (`gh cache delete morphe-patches-<slug>-<old-tag>`).

---

## `verifyUrl` rejects the cached URL

**Symptom:** the build skips a known-good cached APK with a log line like `[url-cache] URL verify rejected: non-https scheme "http:"` or `[url-cache] URL verify rejected: unparseable URL (...)`, and the resolver falls through to the next source.

**Cause:** `verifyUrl()` (in `.github/scripts/unified-downloader.js`) now sanitises the URL through `new URL()` and requires `protocol === 'https:'` before issuing the HEAD probe. Any cached URL written before this change — or written by a manual edit to `config.json` `download_urls` — is rejected if it is not a parseable `https://` URL.

**Fix:**

1. Delete the stale cache entry so the resolver rebuilds it on the next run:

   ```bash
   rm -f ~/.cache/auto-morphe-builder/urls/<pkg>_<ver>.json
   ```

2. If `config.json` `download_urls` is the source of the bad URL, edit it to use `https://` (the resolver only writes `https://` URLs on its own, so a non-https here was almost certainly hand-edited).

The HEAD probe will not run on any non-https URL — even a tampered cache file can't redirect the downloader to `http://internal-server/...`. CodeQL alert #37 (`js/file-access-to-http` on `unified-downloader.js`) is the audit trail for this contract.

---

## `Not published: <apps>` from `create-release`

One app's upload failed; the others were published. Use **Re-run failed jobs**: uploads overwrite, so apps already published are unaffected.

## `Patch settings for "<name>" would also switch on a same-named patch` / `A patch setting ... was not applied`

**Cause:** `patch_options` in `config.json`. The first means passing `-e` for the patch's settings would also switch on another patch with the same name (any case) that is off by default, often a universal one, because morphe-desktop's `-e` acts on every patch of that name. The second means morphe-desktop logged `Could not set option` for a setting: the key doesn't exist for that patch, or the value has the wrong type or was rejected.

**Fix:** for the first, remove the settings, or turn the same-named patch on in `patches.json` if you want it. For the second, check the key and value against the patch's options (`morphe-desktop list-patches --with-options`) and correct them in `patch_options`.

## A patch fails to match a fingerprint on an app version it supports

`Failed to match the fingerprint` in the patch step, for a version the patches list as supported.

**Cause:** an app can ship two different files under the same versionName and versionCode (say a Google Play copy and an APKPure copy, differing in obfuscation). If the cached original is the one the patches don't match, every run fails the same way.

**What the builder does:** if the original came from the `apk-<appId>-<version>-*` cache, it downloads a fresh one and patches again. The retry skips the APK cache, the pre-downloaded files and the remembered or listed download URLs, but the sources tried first (Google Play by build, APKPure exact build) still run: if one of those served the bad file, the retry gets the same file and fails closed (the run fails with an error saying so; the patches, not the cache, are the likely cause). Pin another version or wait for a patch update. After a successful retry the run is green with a notice, though the first patch attempt shows an error. The fresh file is saved as a newer cache entry, so the next run starts from it (also when the retry fails). Cache keys changed to `apk-<appId>-<version>-<run_id>-<run_attempt>`, so each app downloads its original once after this upgrade.

## Reporting a new failure

If you hit a failure not listed here:

1. Strip secrets (`KEYSTORE_PASSWORD`, `KEY_PASSWORD`, `KEYSTORE_BASE64`, `KEY_ALIAS`) before pasting logs.
2. Capture the workflow run URL.
3. Use the `bug-report.yml` issue template and include the app package id, expected version, artifact format (monolithic / XAPK / APKM / APKS), and `preferred_arch`.

For downloader-specific failures, use the `download-resolver-failure.yml` template — it asks for the package name, target version, selected source, attempted sources, architecture, DPI, artifact format, stable error code, sanitized log, `pin_version` in use, and whether a `download_urls` cache was in use.

## Final APK identity or signing verification fails

The final selected or merged APK must expose the configured package ID and exact
target `versionName` through `aapt`/`aapt2`. Unreadable metadata fails the build.
A label after the version number is allowed, because some apps add one: Gboard's
`18.5.4.993608717-release-arm64-v8a` matches `18.5.4.993608717`, and Discord's
`351.11 - Stable` matches `351.11`. The number must still match in full, and a
test-build label such as `-beta2` or ` rc1` is rejected
(`src/download/version-match.js`). The release is named by the target version.
Delete a stale app APK cache if it contains another package or an invalid file;
check the upstream source before retrying. Two-part versions such as `24.3` are
supported. Bundles containing inner APKs are merged even when saved as `.apk` or
when their outer archive contains `AndroidManifest.xml`.

The patch command must create its declared unsigned output. Directory scans cannot
replace missing output with another APK. The separate `create-release` job signs
it and runs Android build-tools `apksigner verify` before publication. Signing
secrets are supplied only to that job's signing step; download and patch jobs do
not receive them.

## `Signature check failed`

Before patching, the original APK's signing certificate is compared with the
SHA-256 fingerprints listed for the app in `.github/scripts/apk-signers.json`
(`src/download/signer.js`). The digest is the SHA-256 of the certificate that
apksig verified (`src/download/SignerDigests.java`, run with Java and build-tools'
`apksigner.jar`), never text from apksigner's output. In a bundle, every APK is
checked (the base and every split), before the merge; the message names the one
that failed. Apps that aren't
listed aren't checked. Their notice, and the job summary, give the APK's signer as
an entry ready to paste into `apk-signers.json`; compare the digest with APKMirror's
"APK certificate fingerprints" first, because it comes from the same download.

- **`is signed by <digest>, not by <app>'s developer`:** the source served an APK
  signed by someone else, which usually means a modified APK. Don't patch it: delete
  the app's APK cache and let another source supply it. If the developer really did
  add a new key (check the "APK certificate fingerprints" on APKMirror), add the new
  fingerprint to the app's `sha256` list.
- **`apksig could not verify`:** the APK has no valid signature. A cached
  `<appId>.apk` left by an earlier merge is expected to be unsigned; when its bundle
  is still in the cache, that bundle is checked and merged again instead. Any other
  unsigned original fails.
- **`apksigner.jar not found`:** Android build-tools aren't on `PATH`. `install_aapt.sh`
  adds them; check that step ran.
- **`java not found`, `SignerDigests failed` or `unexpected output from SignerDigests`:**
  the runner can't run the helper. It needs Java 21 (`setup-java`) before the
  download step. These fail the app as a runner fault, not as an unsigned APK.

## Runner setup and URL caches

Matrix jobs install production Node dependencies from the npm package cache.
They restore the check job's bounded URL cache and package-isolated pre-downloads
under `tools/apks/<package-id>/`. Browser fallback setup runs only when no local
candidate passes the ABI check. The large browser artifact is no longer transferred
to every matrix job; Actions caches preserve browser executable modes.
