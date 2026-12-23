# `config.json` reference

Every field in `config.json`, with type, required-ness, default, example, and validation rules. The current default file is shown at the bottom of this document.

For browser-based editing, use [AutoMorpheBuilder UI](https://nxn94.github.io/AutoMorpheBuilder-UI/), then download and commit the changed JSON files to your fork. The repository schema and `npm run validate:config` remain authoritative; never put secrets into config files.

## Top-level shape

```jsonc
{
  "preferred_arch":  "arm64-v8a",
  "auto_update_urls": true,
  "telegram_changelog": "full",
  "patch_repos":     { /* per-app entries, key = package id */ },
  "cli":             { "repo": "MorpheApp/morphe-desktop", "branch": "main" },
  "download_urls":   { /* auto-managed, do not hand-edit */ }
}
```

## `preferred_arch`

| | |
|---|---|
| Type | `string` |
| Required | no |
| Default | `"arm64-v8a"` |
| Example | `"arm64-v8a"` |
| Allowed values | `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64` |

Selects the preferred native architecture when APKMirror / APKPure lists multiple ABIs in the same release. The downloader (`unified-downloader.js`) reads this to:

- Prefer an explicitly matching architecture over a compatible universal variant. APKPure's listing does not say which ABI a variant holds, and size does not tell either. When there is more than one candidate, the downloader reads the end of each variant's zip (a ranged request) and tries first the variants that contain a `config.<arch>.apk` split for this arch; the rest stay smallest first, and a failed read never removes a variant. Actual native libraries are still checked before acceptance.
- Download a file for another architecture only once: a retry would fetch the same file. If APKPure's pick is for another architecture, its other variants of the same version are tried next.
- Reject a downloaded bundle whose only `lib/` ABI does not match this preference (post-merge validation in `download-supported-apk.js`).

Validation: `schemas/config.schema.json` enforces the four-value ABI enum. `universal` is a possible upstream variant, not an accepted `preferred_arch` value. Actual delivered libraries must still pass ABI validation.

## `honor_patch_opt_ins`

Optional Boolean, default `false`. Generated patch metadata always honours a patch set `true` in `patches.json`. Structured patch lists do not by default, because the old sync marked every new patch `true`, so such entries may not be real choices. Set this to `true` once your `patches.json` reflects what you want: a patch that is off by default is then enabled when you set it `true`. Review diagnostic patches first.

## `auto_update_urls`

| | |
|---|---|
| Type | `boolean` |
| Required | no |
| Default | `true` |
| Example | `false` |

When `true`, `pre_download_apks.sh` writes reusable resolved APK URLs back to `download_urls` after a successful pre-download (via `node update-download-urls.js <pkg> <version> <url>`). After local APK reuse and the Google Play attempt, URL caches can short-circuit the remaining providers. Google Play returns local files; its expiring delivery URLs and authentication data are never written here.

When `false`, the resolved URL is logged but `config.json` is left untouched. Useful if you want to pin downloads to specific URLs, or want to avoid noisy diffs on every run.

Use JSON Booleans `true` or `false`; strings and numbers are rejected by the schema. The shell helper `pipeline/lib/config.sh` `auto_update_urls_enabled` also handles legacy truthy values defensively, but that does not make them valid configuration.

Apps with `pin_version` set **also** skip URL updates — the cached URL would never be used (the pin short-circuits version resolution) and updating it is wasted work.

## `telegram_changelog`

Optional string. `"summary"` sends one run overview with app-specific previews and is the fallback when the setting is omitted. `"full"` sends the overview followed by the complete per-app changelogs from the published release notes, split into messages of up to 4,096 characters. The checked-in `config.json` selects `"full"`.

This setting only changes notification format. Both modes require the two [Telegram Actions secrets](release-process.md#optional-telegram-notifications). Changing only this setting does not invalidate existing APKs or send notifications for old releases.

## `patch_repos`

| | |
|---|---|
| Type | object (`{ [packageId: string]: AppConfig }`) |
| Required | yes |
| Min entries | 1 (the build hard-fails on empty) |

The dynamic build matrix. Each key is an Android package ID and identifies one build. Normally the key is the original package ID. With [`source_package`](#source_package-optional), the key is the required package ID of the patched APK. Each value is an `AppConfig` (below). The order is preserved in the matrix for stable log output.

**Validation:** the `check-versions` job fails immediately if `patch_repos` is empty, and emits a per-app table of failures if a key is malformed (missing `name` / `repo` / `branch`, or an empty `apkmirror_path`).

### `AppConfig`

```jsonc
"com.example.app": {
  "name":           "example",                 // required, used for release tag + artifact filename
  "repo":           "owner/morphe-patches",    // required, the upstream patches repo
  "branch":         "main",                    // required, the patches repo branch to track tags from
  "apkmirror_path": "vendor/example",          // optional, APKMirror URL slug (recommended)
  "pin_version":    "1.2.3",                   // optional, lock to this APK version
  "apk_version_mode": "recommended",           // optional, or "experimental"
  "pin_patch_tag":  "v1.0.0",                  // optional, lock the patches release tag
  "min_sdk":        30,                        // optional, lowest Android API level the patches support
  "display_name":   "Example",                 // optional, human-readable name for README/Obtainium
  "extra_patches":  { "owner/other-patches": ["Patch name"] }, // optional, named patches from other sources
  // Alternatively: "additional_patch_repos": ["owner/other-patches"] to manage whole bundles.
  "patch_options":  { "Change app name": { "appName": "My Maps" } } // optional, patch settings
}
```

#### `name`

| | |
|---|---|
| Type | `string` |
| Required | yes |
| Example | `"youtube"` |

Short identifier used in:

- Release tag: `<name>-v<base-version>-<patches-version>` (e.g. `youtube-v20.44.38-v1.24.0-dev.8`).
- Artifact filename: `<name>-v<base-version>-<patches-version>.apk`.
- Obtainium Release Tag Filter: `^<name>`.
- APK cache key: `apk-<appId>-<version>-<run_id>-<run_attempt>`; the newest entry for the version is restored.

Must be unique across `patch_repos`. The schema enforces `^[a-z0-9][a-z0-9-]*$`; the semantic validator rejects duplicate names.

#### `repo`

| | |
|---|---|
| Type | `string` (see source formats below) |
| Required | yes |
| Example | `"MorpheApp/morphe-patches"`, `"gitlab:johninnld/nl-morphe-patches"` |

- GitHub: `owner/repo`.
- GitLab.com: `gitlab:group/project` or `gitlab:group/subgroup/project`.
- Codeberg: `codeberg:owner/repo`.

Use the full source ID, including any prefix, as the key in `patches.json`. Use the same formats for primary repos, managed additional repos, and named extras. Self-hosted instances and full URLs are not supported.

For a GitHub source the workflow:

1. Lists the latest release tag of this repo (used as the `patches-version`).
2. Downloads the `patches-<tag>.mpp` artifact attached to that release.
3. Calls `morphe-desktop.jar patch --patches <mpp>` with this `.mpp` to patch the APK.

The repo **must** publish `.mpp` artifacts. If it does not, the per-app `Preflight per-app patch availability` step fails the workflow before the build matrix spins up.

##### GitLab patch sources

1. Publish one `patches-*.mpp` per version in GitLab's **generic package registry**. The builder checks the registry's `file_sha256`. Release links alone are not sufficient.
2. Package versions resolve to `v<version>`. For example, `pin_patch_tag` values `v1.54.0` and `1.54.0` both address package version `1.54.0`.

Optional `GITLAB_TOKEN` repository secret: gitlab.com rate-limits its unauthenticated API, and a shared runner IP can receive HTTP 429 (a persistent 429 fails the run rather than skipping patches). If builds hit this, create a personal access token on a free gitlab.com account with only the `read_api` scope and add it as a repository secret named `GITLAB_TOKEN`. The steps that query GitLab in `morphe-build.yml` and `update-patches.yml` pass it through; it is sent as a `PRIVATE-TOKEN` header to gitlab.com only and never logged. Without the secret the value is empty, no header is sent, and public projects are still queried anonymously. Tokens expire, so renew the secret when yours does.

##### Codeberg patch sources

Attach exactly one `patches-*.mpp` to a published Forgejo release. To build, the release must provide a SHA-256 digest on the asset or a release attachment named `<bundle>.sha256`, `SHA256SUMS`, or `SHA256SUMS.txt`. A checksum list must name the exact bundle. A missing or mismatched checksum blocks the build, even if the release publishes metadata that can be synced separately. `pin_patch_tag` selects an exact published release tag.

For GitLab and Codeberg, `main` prefers stable and other channels prefer prereleases, falling back when no preferred release is found. Single-source selection sync can use `patches-list.json` at the exact tag or derive metadata from the verified bundle. Managed sources use the verified `.mpp` for compatibility. Release notes are read from the resolved tag when available.

`cli.repo` remains a GitHub slug; patch source formats do not apply to it.

##### Moving an app to a different patch repo

Edit the app's existing `patch_repos` entry and change `repo` (and `branch` / `pin_patch_tag` if needed) in the same commit. On the next push to `main` or `dev`:

1. `update-patches.yml` refreshes the assignments on a `config.json` push to `main` or `dev`, even if the destination repo already carries patches for other apps.
2. `sync-patches.sh` rebuilds the section under the destination repo. For each app under that destination, it looks up the user's existing per-patch toggles — first in the destination's own entry, then falling back to the entry under any other repo where the app lives. Explicit `false` toggles (e.g. `Disable telemetry: false`) are preserved across the move.
3. Sync removes the old assignment, leaving the app's matching toggles under the new repo.

Manual backstop: `workflow_dispatch` on `update-patches.yml` re-runs sync unconditionally; use it if a push trigger hasn't landed.

#### `branch`

| | |
|---|---|
| Type | `string` |
| Required | yes |
| Default | `"main"` |

The patches repo branch used to resolve the latest release tag. Almost always `"main"`. Set to a non-`main` branch only if the patches repo deliberately tags releases from a non-default branch.

#### `apkmirror_path` (optional, recommended)

| | |
|---|---|
| Type | `string` |
| Required | no |
| Example | `"google-inc/youtube"` |

APKMirror URL slug (the path segment after `https://www.apkmirror.com/apk/`). The downloader navigates to `https://www.apkmirror.com/apk/<apkmirror_path>/all-versions/` to enumerate releases. That page lists only the newest releases; for an older version that is no longer listed, the release-page name is inferred from the listed releases (e.g. LinkedIn's `linkedin-community-network-<version>-release`, which differs from the path's last part).

When Cloudflare blocks the `/all-versions/` page (403), the downloader falls back to a Chromium session that resolves the slug via the live page HTML. For Sofascore, the historical slug `soccer-scores-and-sports-livescore-sofascore` was deprecated and is now `sofascore-live-sports-scores`; keep `apkmirror_path` current with APKMirror's current URL.

Without `apkmirror_path`, the APKMirror API, scraper and Playwright sources are skipped and the downloader uses only package-name sources (goopdl, APKPure, `download_urls`, and the URL cache). The slug can't be derived from the package name, so set it whenever the app is on APKMirror.

#### `apk_version_mode` (optional)

In the Web UI, set **Target APK version** on the app's Config entry. In JSON, set `"apk_version_mode": "experimental"` on that entry. This selects the original APK version, not the patch release; `branch` and `pin_patch_tag` still select the patch bundle. Variants of the same app can choose different modes.

- **Recommended** (`"recommended"` or omitted) keeps the existing version resolution.
- **Experimental** (`"experimental"`) selects the newest version marked experimental by at least one enabled patch and supported by every enabled patch in the verified bundles. If there is no such version, the app is skipped with a compatibility error; it never falls back to Recommended. A `pin_version` must match a shared experimental target.

Use `additional_patch_repos` for secondary bundles in Experimental mode. The legacy `extra_patches` format does not participate in compatibility checks and is not supported in this mode.

#### `pin_version` (optional)

| | |
|---|---|
| Type | `string` |
| Required | no |
| Example | `"20.45.36"` |

Lock the build to this exact APK version, bypassing `morphe-desktop list-versions`. For MPP-derived metadata, the pin must satisfy every enabled patch; an incompatible pin fails before APK downloads. Useful when:

- The latest Morphe-supported version only ships as a BUNDLE variant on APKMirror and produces `Chosen APK has no classes.dex`.
- A specific upstream version is known to have arm64-v8a libs (and a later universal bundle is mislabeled).
- You want to verify a build reproducibly before letting CI follow latest.

Without a pin, the newest version the patches support is built. Versions are ordered by their dotted numeric core first (`24.3.1` before `24.3`); on an equal core a plain version outranks one with a `-label`, so `1.2.3` is chosen over `1.2.3-beta`, and labels such as `12.39.0-prod.01` compare numerically among themselves (`compareVersionsDesc` in `build-plan.js`).

When set:

- `prepare_target_version.sh` outputs `pinned=1` and exports `PINNED_VERSION=<value>`.
- `update-download-urls.js` skips URL write-backs for this app (the cached URL would never be used).
- The Obtainium release filter `^<name>` still matches — the release tag format is unchanged.

#### `pin_patch_tag` (optional)

| | |
|---|---|
| Type | `string` |
| Required | no |
| Example | `"v1.18.3"` |

Lock the patches tag to this exact release instead of selecting the latest compatible upstream tag. Currently `nzb360` pins `rushiranpise/morphe-patches` to `v1.18.3`; see `config.json` for current pins.

#### `additional_patch_repos` (optional)

Keep the app's primary `repo` and `branch`, then add other bundles to the same app entry:

```json
{
  "name": "youtube",
  "repo": "MorpheApp/morphe-patches",
  "branch": "dev",
  "additional_patch_repos": [
    { "repo": "heval99/Heval-Morphe-Patches", "branch": "main" }
  ]
}
```

- List each source once. A string still means `main` (stable preferred). Use `{ "repo": "codeberg:owner/repo", "branch": "dev" }` to prefer prereleases for that source. This is a release selector, not a checkout of a Git branch. The app-level `branch` and `pin_patch_tag` still apply only to the primary repo.
- On `config.json` pushes to `main` or `dev`, **Update patches.json from upstream repos** refreshes `patches.json` on the same branch. Selections stay under `repo → Android package ID → patch name`. Extra repos are grouped next to the primary where possible; a shared repo block only appears once. Matching toggles are preserved and new patches follow the bundle's enabled defaults. Set `true` to enable a patch or `false` to disable it, then commit `patches.json`. Use manual dispatch to refresh without editing config.
- Each bundle must provide at least one patch for the app (a universal patch counts). The builder intersects the versions supported by the enabled patches across bundles, then applies the app's [`apk_version_mode`](#apk_version_mode-optional). Disabled and unrestricted patches add no version constraint. At least one patch must be enabled. If all enabled patches are unrestricted, use Recommended with an exact `pin_version`; there is no explicit experimental target. A pin must pass the same compatibility check. If there is no shared version, the app is skipped with a compatibility error instead of falling back to the primary bundle.
- The build uses the same resolved bundle tags as the compatibility check. A new additional bundle release can trigger an app rebuild. `patch_options` still applies only to the primary bundle.
- Use either `additional_patch_repos` or `extra_patches` for an app, not both.

#### `extra_patches` (optional)

| | |
|---|---|
| Type | `object` (`{ "owner/repo": ["Patch name", ...] }`) |
| Required | no |
| Example | `{ "MorpheApp/morphe-patches": ["Disable Play Store updates"] }` |

Applies named patches in addition to the app's primary selection, for example a universal patch that the primary repo doesn't ship. Keys use the same GitHub, GitLab, or Codeberg source IDs as `repo`. A separate source uses a verified release; if the key is the app's own `repo`, the names are enabled in its existing bundle.

- **Release:** the `check-versions` job resolves each extra source's latest release once, so every app in a run uses the same release. If that lookup fails, the build looks up the latest release itself.
- **Integrity:** the bundle must match the upstream SHA-256 from the release or package registry. A missing digest, a mismatch, or any failure to fetch a listed bundle fails that app's build.
- **Rebuilds:** changing `extra_patches` rebuilds that app only. A new release of an extra source does not rebuild anything on its own; apps pick it up the next time they rebuild.
- **Version resolution:** supported versions and the compatibility probe consider only the app's own bundle. Extra patches are not part of them, so use patches that are not tied to specific app versions.
- Apps without the field behave exactly as before.

#### `patch_options` (optional)

| | |
|---|---|
| Type | `object` (`{ "Patch name": { "key": value, ... } }`) |
| Required | no |
| Example | `{ "Change app name": { "appName": "My Maps" } }` |

Sets values for patches that take settings, for patches in the app's own `repo`. `patches.json` still only says which patches are on; this only gives them values.

- **Values:** strings, `true`/`false`, whole numbers, or decimals such as `1.5`. Whole numbers are passed as integers, so a decimal setting needs a fractional value. Each is passed as its own `-Okey=value` argument straight after the patch's `-e`, with no shell in between, so spaces and quotes are kept. Strings are wrapped in double quotes, which morphe-desktop removes once, so `"1"` or `"true"` stays a string. Keys can't contain spaces or `=`.
- **Names:** patch names must match the patch list exactly, including case, because morphe-desktop looks settings up by exact name. A different spelling is skipped with a warning naming the right one.
- **Errors:** a setting the patch doesn't have, or a value it rejects, fails the app's build. morphe-desktop itself would only log it.
- **Selection is unchanged:** settings apply only to a patch that runs anyway (on by default, or chosen in `patches.json` where opt-ins are honoured). A patch set `false` stays off, and settings for a patch that is off, or not in this release, are skipped with a warning.
- **Same-named patches:** morphe-desktop's `-e` acts on every patch of that name, ignoring case. If passing `-e` for a patch's settings would also switch on a same-named patch that is off by default (for example a universal one), the app's build fails instead.
- **Rebuilds:** changing `patch_options` rebuilds that app only (it is part of the app entry).
- Apps without the field behave exactly as before.

##### Example: clone YouTube with a custom package name

In `patches.json`, set `Clone app` to `true` under `MorpheApp/morphe-patches` → `com.google.android.youtube`. Leave the other toggles in place.

In `config.json`, add this field inside the existing `patch_repos` → `com.google.android.youtube` entry:

```json
{
  "patch_options": {
    "Clone app": {
      "packageName": "com.example.youtubeclone"
    }
  }
}
```

Use a package name unique to this clone. Keep the original app ID (`com.google.android.youtube`) as the key in both files: the builder uses it to find the original APK. If your source uses structured metadata and the patch is off by default, also set [`"honor_patch_opt_ins": true`](#honor_patch_opt_ins) at the top level of `config.json`. Review your other `true` selections first, because this setting applies to all apps. `patch_options` sets the value; it does not enable the patch.

For other patches or versions, check the exact patch name and option **key**, not the displayed option title:

```bash
java -jar morphe-desktop.jar list-patches --patches=patches.mpp \
  --filter-package-name=com.google.android.youtube --with-options
```

Use the `.mpp` for the release your build uses. A clone is a separate Android app; install it alongside the original, not as an update to it.

#### `source_package` (optional)

Build the same original APK as multiple independent apps in one fork. Set `source_package` to the original Android package ID and use the desired **installed package ID** as the key in `patch_repos`. It is also the key for that build in `patches.json` and `download_urls`. The builder resolves compatible patches and downloads against `source_package`, then checks the patched APK before publishing it. Setting `source_package` does not rename the APK by itself.

##### Example: stable and dev YouTube side by side

Merge these entries into the existing `config.json`. Each entry has a separate release slug, patch channel, package ID and launcher name. Change the example IDs to IDs you intend to keep; changing one later creates a different installed app.

```json
{
  "honor_patch_opt_ins": true,
  "patch_repos": {
    "com.example.youtube.stable": {
      "source_package": "com.google.android.youtube",
      "name": "youtube-stable",
      "display_name": "YouTube Stable",
      "repo": "MorpheApp/morphe-patches",
      "branch": "main",
      "apkmirror_path": "google-inc/youtube",
      "patch_options": {
        "Clone app": { "packageName": "com.example.youtube.stable" },
        "Custom branding": { "customName": "YouTube Stable" }
      }
    },
    "com.example.youtube.dev": {
      "source_package": "com.google.android.youtube",
      "name": "youtube-dev",
      "display_name": "YouTube Dev",
      "repo": "MorpheApp/morphe-patches",
      "branch": "dev",
      "apkmirror_path": "google-inc/youtube",
      "patch_options": {
        "Clone app": { "packageName": "com.example.youtube.dev" },
        "Custom branding": { "customName": "YouTube Dev" }
      }
    }
  }
}
```

After **Update patches.json from upstream repos** runs, set `Clone app` and `Custom branding` to `true` under both new keys in `patches.json` → `MorpheApp/morphe-patches`. Keep the generated toggles and change the rest independently. Review existing `true` toggles before setting `honor_patch_opt_ins`, which applies to all apps. `display_name` affects README and Obtainium labels; `Custom branding` changes the APK's launcher name. Keep the two Obtainium entries separate so each follows its own release stream. If you already imported an app with a broad filter such as `^youtube`, update it to the filter shown in the generated README (for example, `^youtube[ -]v[0-9]`), so it won't pick up the new variants.

If you already have a clone installed, use its existing installed package ID as the variant key, keep its release slug and signing key, and copy any choices you want to keep into the new `patches.json` entry. Remove the old build entry if the variant replaces it. Existing entries that omit `source_package` don't need to migrate.

#### `min_sdk` (optional)

| | |
|---|---|
| Type | integer 1-99 (Android API level) |
| Required | no |
| Example | `30` (Android 11) |

The lowest Android the patches support. A store can serve a build for an older Android than the patches handle (a store's arm64 build was made for Android 9 while the patches need Android 11), and the patcher then fails minutes after the download was accepted.

- **Floor:** this value, and only this value. The check is opt-in per app: absent means no check. The patch list's own `minSdk` is deliberately not used, because it may describe the device or patched app rather than the APK's `minSdkVersion` (Morphe's YouTube targets carry 28/29) and would reject correct downloads.
- **Check:** after each download (Google Play, exact APKPure build, URL cache, `patches.json` URL, resolvers) the file's `sdkVersion` is read with `aapt` (a bundle's base APK). A file below the floor is deleted, never cached (and removed from the URL cache if it came from there), and the next source is tried. After APKPure's smallest variant is rejected, its other variants of the same version are tried too. A pre-downloaded APK in `apps/` and a `MANUAL_URL` download below the floor are discarded. A rejected build is not downloaded again (APKPure variants are recognised by build number and size, because their URLs change between fetches), and, best effort, the whole download stops starting new steps after about 540 s so the message below can survive the 600 s limit (if the downloader is killed anyway, the annotation is rebuilt from its `[min-sdk]` log lines). The error is also emitted as its own `::error title=Wrong build::` annotation.
- **Unreadable:** if the minimum Android can't be read the file is kept and the patcher judges it.
- **Failure:** if every source failed and at least one file was too old, the error reads `Wrong build: every download of <package> <version> was for older Android (API X+); the patches need API N+. Patch the <preferred_arch> (Android <name>+) build of <package> instead.`
- **Rebuilds:** changing `min_sdk` rebuilds that app only (it is part of the app entry).

#### `display_name` (optional)

| | |
|---|---|
| Type | `string` (non-empty) |
| Required | no |
| Example | `"YouTube Music"` |

Human-readable name rendered in the README's **Releases & Obtainium** table and embedded in the Obtainium deep-link's `name` field. The `name` field is a build slug baked into release tags; set `display_name` explicitly for labels such as YouTube Music, NZB360 and Flightradar24.

When `display_name` is omitted, the generator falls back to a capitalised `name` (so `nzb360` renders as `Nzb360` if no `display_name` is set). The field stays optional so adding a new app entry never blocks on picking a pretty name.

## `cli`

| | |
|---|---|
| Type | object (`{ repo: string, branch: string }`) |
| Required | yes |

```jsonc
"cli": {
  "repo":   "MorpheApp/morphe-desktop",
  "branch": "main"
}
```

#### `cli.repo`

| | |
|---|---|
| Type | `string` (`owner/repo`) |
| Required | yes |
| Example | `"MorpheApp/morphe-desktop"` |

GitHub `owner/repo` slug pointing at the morphe-desktop CLI repo. The workflow resolves the latest release tag and downloads `morphe-desktop-<tag>.jar` as `tools/morphe-desktop.jar`.

Hard-fail if missing.

#### `cli.branch`

| | |
|---|---|
| Type | `string` |
| Required | yes |
| Default | `"main"` |

The branch to query for the latest release tag. Hard-fail if missing.

## Patch metadata and selections

The shared resolver reads `patches-list.json` from the exact resolved or `pin_patch_tag` tag. If raw metadata is absent (HTTP 404), it tries the asset on that same release. A names-only list, or a list without usable compatibility, requires fallback to the exact release's MPP. The configured `cli.repo` and resolved CLI tag load that bundle with `list-patches -p -v --with-descriptions=false` (options and descriptions are unused and omitted); both binaries must match the GitHub release API's SHA-256 digests. There is no latest-release or third-party metadata fallback. Malformed metadata, auth errors, rate limits and transport failures are errors rather than evidence of an unsupported package.

Legacy structured metadata keeps its existing sync rule: new patches use an explicit upstream `default` Boolean when present, else an explicit `use` Boolean (some sources, such as SysAdminDoc/HushGram, write only `use`), otherwise `true`, existing choices survive, and patch execution uses CLI defaults with explicit exclusions. For generated metadata, new patches use upstream enabled defaults; explicit `true` and `false` choices survive sync and repo moves. Explicit `true` opt-ins are also passed with `-e` when executing these bundles. This corrects the former mismatch where a selected default-disabled patch was never enabled by the patch command. Legacy all-true selections do not acquire new diagnostic opt-ins. Explicit `compatiblePackages: null` is universal compatibility; an omitted compatibility field is malformed. Raw metadata may repeat patch names across package declarations; generated CLI metadata requires unique names. Structured target rows may explicitly use `version: null` for unrestricted compatibility; a missing version is malformed.

Generated version resolution intersects compatible versions across the effective selection, preserving full names such as `12.40.1-prod.01`. Recommended excludes experimental targets. Experimental mode compares the regular and `--include-experimental` listings from the verified bundle; the latter includes both kinds of targets. Universal CLI patches (no package section or `(universal)`) apply to every package. Optional version-code rows are validated without altering version names. An explicitly unrestricted patch adds no version constraint; if all selected patches are unrestricted, use Recommended with an exact `pin_version`. Missing or malformed compatibility is never interpreted as unrestricted. Preflight, the release matrix, predownload and target resolution use the same selection semantics.

Standalone `bash scripts/sync-patches.sh` requires Java 21 when MPP fallback is needed. The update workflow sets Java up automatically. The script resolves the configured CLI tag; the resolver downloads and verifies fallback tools lazily under `tools/metadata-artifacts/`. A failed metadata resolution preserves the app's previous selection and emits a warning.

## `download_urls`

| | |
|---|---|
| Type | object (`{ [packageId: string]: { [version: string \| "latest_supported"]: string } }`) |
| Required | no |
| Auto-managed | yes (do not hand-edit) |

Reusable APK URLs cached for fast-path resolution. After local APK reuse and the optional goopdl attempt, this section is consulted **after** `~/.cache/auto-morphe-builder/urls/` and **before** apkeep / APKMirror-API / browser fallback. Cached downloads still require validation.

Shape:

```jsonc
"download_urls": {
  "<packageId>": {
    "<version>":           "<url>",
    "latest_supported":    "<url>"
  }
}
```

- `<version>` keys are the APK `versionName` (not the package version).
- `latest_supported` is the last URL picked when no `pin_version` was in effect.

**Write-back policy:** `pre_download_apks.sh` only updates this section when `auto_update_urls` is `true` AND the app does **not** have `pin_version` set. To force re-resolution on the next run, delete the relevant entries from this object **and** clear `~/.cache/auto-morphe-builder/urls/` on the runner.

## Current defaults

The authoritative complete file (including optional `display_name` labels) is [`config.json`](../config.json). The checked-in settings include:

```json
{
  "preferred_arch": "arm64-v8a",
  "auto_update_urls": true,
  "telegram_changelog": "full",
  "patch_repos": {
    "com.google.android.youtube":                { "name": "youtube", "repo": "MorpheApp/morphe-patches",     "branch": "dev",  "apkmirror_path": "google-inc/youtube" },
    "com.google.android.apps.youtube.music":     { "name": "ytmusic", "repo": "MorpheApp/morphe-patches",     "branch": "main", "apkmirror_path": "google-inc/youtube-music" },
    "com.reddit.frontpage":                      { "name": "reddit",  "repo": "MorpheApp/morphe-patches",     "branch": "main", "apkmirror_path": "redditinc/reddit" },
    "com.sofascore.results":                     { "name": "sofascore","repo": "heval99/Heval-Morphe-Patches", "branch": "main", "apkmirror_path": "sofascore/soccer-scores-and-sports-livescore-sofascore" },
    "tv.twitch.android.app":                     { "name": "twitch",  "repo": "jordanwoodson/lurk-morphe-patches", "branch": "main", "apkmirror_path": "twitch-interactive-inc/twitch-live-streaming" },
    "com.kevinforeman.nzb360":                   { "name": "nzb360",  "repo": "rushiranpise/morphe-patches",  "branch": "main", "apkmirror_path": "kevin-foreman/nzb360",          "pin_patch_tag": "v1.18.3" },
    "com.flightradar24free":                     { "name": "flightradar24", "repo": "rushiranpise/morphe-patches", "branch": "main", "apkmirror_path": "flightradar24-ab/flightradar24-flight-tracker-2" }
  },
  "cli":             { "repo": "MorpheApp/morphe-desktop", "branch": "main" },
  "download_urls":   {}
}
```

## Independent release selectors

Each app resolves its own `(repo, branch, pin_patch_tag)` selection. Apps sharing
an upstream repository can use `main`, `dev`, and explicit tags simultaneously.
Only apps with the same resolved repository/tag share a downloaded patches bundle.
Patch synchronization uses the same selection and preserves existing Boolean
choices, including when an app moves repositories or upstream metadata is unavailable.
Adding a package under an existing repository also triggers initial toggle seeding.

`auto_update_urls: false` disables config URL write-back. The separate bounded URL
cache can still speed up resolution; cached URLs and the final APK remain validated.
