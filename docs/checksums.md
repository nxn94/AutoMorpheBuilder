# Tool checksums

`checksums/tools.sha256` records selected tool digests. A verified digest mismatch fails the build; the behavior when no digest is available depends on the tool and source.

## Source of truth: GitHub release API

The verify step in `download_morphe_tools.sh` and `fetch_morphe_tools.sh` treats the **per-asset digest served by the GitHub release API** as the authoritative hash for each run. `gh release view <tag> --json assets` returns each asset's `digest` field (`sha256:HEX`), and `gh_asset_sha256 <repo> <tag> <asset-name>` in `lib/github.sh` extracts that hex.

This means a new CLI release does **not** require editing the manifest to keep the build green: the API digest we just fetched is what we compare the local bytes against.

## Role of `checksums/tools.sha256`

The pinned values in the manifest are a **tripwire, not the primary gate**:

1. **Local bytes must match the API digest** — this is the tamper / corruption gate. If they disagree, the build fails closed: someone republished the asset, the download was corrupted in transit, or `--pattern` matched the wrong file.
2. **Pin must agree with the API digest *for the same CLI tag*** — when the pin row carries a `# vX.Y.Z` annotation, the verify scripts compare the running CLI tag to the pin's annotation before treating a SHA disagreement as a tamper signal. If the pin is for a *different* CLI release, the mismatch is a normal version bump and the build continues with a `TODO(refresh-pin-…)` log line. If the pin is for the *same* CLI tag and the SHA still disagrees, that is a republish attack and the build fails closed.
3. **Pin row has no parseable `# vX.Y.Z` comment and SHA disagrees with API** — fail closed. Better to over-warn than to silently accept a malformed manifest.
4. **No pin → accept the API digest but emit a `TODO(refresh-pin-…)` marker** in the CI log. The build proceeds; a maintainer can refresh the pin before the next bump makes the drift harder to spot.

## Updating a checksum

1. Trigger a fresh build with `actions: write` permission.
2. The pinned row already in `checksums/tools.sha256` (if any) is only one of the two things being compared; the more useful line is `SHA-256 verified against upstream API digest (….)`, which is what actually matched the local bytes.
3. If the upstream version bumped, the API digest printed in the prior step is your new pin target. Replace the line **and** the `# vX.Y.Z` annotation on the same row so the tripwire stays active. The version annotation lets the verify scripts distinguish a normal CLI bump from a same-tag republish attack. A stale pin whose annotation no longer matches the running CLI tag is logged as a `TODO(refresh-pin-…)` instead of failing the build — but the next run with the same tag will fail closed if the asset is tampered with, so refresh promptly.

### Example: bumping `morphe-desktop.jar` from v1.15.0 → v1.15.1

Before:
```
727e3744aa5c0006474590de6f4041bd55edc59f3d6cb9b596e95f7116384506  morphe-desktop.jar  # v1.15.0
```

After (one-line edit, both SHA and `# vX.Y.Z` annotation refresh together):
```
6ae9954cd4e22e61055cf9ef6b0bbd25556d2092f354031828f824dc0f7364e1  morphe-desktop.jar  # v1.15.1
```

The verify scripts in `download_morphe_tools.sh` and `fetch_morphe_tools.sh` extract the version annotation via the `tools_sha_pinned_version` helper in `.github/scripts/pipeline/lib/checksums.sh`; if the helper returns empty (no annotation, malformed row), disagreement still fails closed so a damaged manifest cannot silently disable the tripwire.

## Empty or TODO entries

Some entries may be TODO (`# TODO(pin-aapt2)` etc.) when the value couldn't be computed at PR-creation time, or when the upstream doesn't publish a sibling hash:

- `morphe-desktop.jar`: the scripts check `Implementation-Version` against the requested tag. They verify the SHA-256 against the upstream API digest when available, or the manifest pin otherwise. If neither exists, they log that SHA-256 was not verified. Deriving patch metadata from an MPP has a stricter requirement: both the MPP and CLI must have verified upstream digests.
- `APKEditor.jar`: pinned to `V1.4.9` with its manifest digest; update the version and digest together. This is not an opt-in hash check.
- Per-repo `*.mpp` files: the GitHub matrix fetch verifies against the per-asset digest when available and re-downloads on a cache mismatch. If no digest is returned, this path retains the legacy fallback without SHA verification. GitLab requires the registry digest; Codeberg requires an asset digest or a release checksum attachment. MPP-derived metadata and separate named-extra bundles require an upstream digest on all three forges. Patch bundles do not use local per-tag digest pins.
- `aapt2` (Android build-tools): SHA changes per SDK release. Pin via the specific SDK version (`build-tools;35.0.0`) + a commit that introduces it. `install_aapt.sh` prints the actual SHA at the end of each install with a `TODO(pin-aapt2)` note.
- `chromium-linux.zip`: SHA changes per Playwright/Chromium release. `install_playwright.sh` prints the actual SHA at the end of each install with a `TODO(pin-chromium)` note.

## Published APK signing certificate

`sign_apks.sh` runs `apksigner verify` on each signed APK before publishing. This verifies the APK signature, not a configured certificate identity. The old `EXPECTED_CERT_SHA256` certificate-fingerprint comparison in the removed `sign_apk.sh` has not been re-implemented. Do not confuse signature validity or release SHA-256 checks with independently pinning the signing certificate.

Stock APKs have a separate [original-signer verification step](architecture.md#signing-model) before patching.

To extract the fingerprint of an existing keystore (still useful for documentation / rotation audits):

```bash
keytool -list -v -keystore <path-to-keystore.p12> -storetype PKCS12 \
  -storepass "$KEYSTORE_PASSWORD" \
  | grep -A1 'SHA256:' \
  | tail -n1 \
  | tr -d ' :'
```

## Direct APK download URL policy

`downloadWithUrl` accepts only parsed HTTPS URLs without embedded credentials.
Curl receives the canonical URL after `--`, and both `--proto` and
`--proto-redir` restrict transfers to HTTPS. Cache/config strings cannot become
curl options, local-file downloads, or redirects to non-HTTPS protocols. Node
opens the destination and passes its write-only descriptor as curl's stdout;
the local path is not a curl argument. APKPure version lookups send only a
validated package ID to the fixed HTTPS endpoint and reject redirects. Local
fixture tests use HTTPS identifiers with an isolated subprocess copy adapter;
production does not have a file-scheme bypass. APK version and ABI validation
remain mandatory after transfer.

## Per-release integrity

`create_release.sh` writes a `SHA256SUMS` file next to each release's APKs. Each line is `sha256  <apk-name>`; the file is verified with `sha256sum --check SHA256SUMS` before being uploaded alongside the APK assets. Downstream consumers (Obtainium, etc.) can `sha256sum --check` against the same file to confirm the APK they downloaded matches the one the workflow built.

## Files in this directory

- `tools.sha256` — single global manifest of tool digests consulted by the install / fetch scripts.
- (Future) `morphe-desktop-<version>.sha256` — per-CLI-version digest, useful when the JAR hash drifts between patch-tag runs.
## Installer archive verification

APKEditor is pinned to `V1.4.9` together with its existing manifest digest; update
both values together. `EXPECTED_AAPT_CMDLINE_TOOLS_SHA256` verifies the exact
cmdline-tools ZIP before extraction. Browser installers verify the exact
Playwright-pinned archives using `EXPECTED_PLAYWRIGHT_CHROMIUM_SHA256` and
`EXPECTED_PLAYWRIGHT_HEADLESS_SHA256` respectively. A configured digest mismatch
aborts installation; it never falls through to an unverified archive. Existing
browser installations without the matching digest marker are reinstalled before
being accepted under a new pin. These optional values are archive hashes, not
hashes of extracted executables.

GitHub Actions cache entries are immutable. Repairing restored files fixes the
current run but cannot replace an existing exact-key entry. Delete a corrupt
entry or advance its key to repair persistent storage.
