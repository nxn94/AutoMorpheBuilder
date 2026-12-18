# Security Policy

## Supported versions

Only the latest commit on the default branch (`main`) of this repository receives security fixes. Older tags, forks, and stale branches are not maintained.

## Reporting a vulnerability

**Please do not file a public GitHub issue for security problems.** Public disclosure before a fix is available makes it trivial for an attacker to target users of patched builds.

Report privately via GitHub's private vulnerability reporting:

**https://github.com/nxn94/AutoMorpheBuilder/security/advisories/new**

Include:

- A clear description of the vulnerability and its impact.
- Reproduction steps, including any workflow run URLs that show the issue.
- The affected app (`patch_repos[*].appId`), if known.
- Any relevant redacted logs (strip `KEYSTORE_PASSWORD`, `KEY_PASSWORD`, and `KEYSTORE_BASE64` — see "Sanitising logs" below).

You should receive an acknowledgement within 7 days. We aim to ship a fix or documented mitigation before any public disclosure.

## Signing keys and secrets

This pipeline signs patched APKs with **your** keystore (`KEYSTORE_BASE64` / `KEYSTORE_PASSWORD` / `KEY_ALIAS` / `KEY_PASSWORD`). Treat them as high-value secrets:

- **Never** paste a real `KEYSTORE_BASE64` value into an issue, PR, or workflow log. If you need to share a sample, base64-encode an empty/dummy keystore.
- **Never** reuse your production keystore for testing. Generate a throwaway PKCS12/JKS keystore per experiment.
- **Never** commit keystore files. The repository's `.gitignore` blocks `*.jks`, `*.keystore`, `*.p12`, `*.pfx`, `*.pem`, `*.b64`, and `morphe.jks*` for this reason — keep it that way.
- **Rotate** your keystore if you suspect it has leaked (a leaked keystore lets an attacker sign malicious APKs that your device will trust).
- In the build workflow, `create-release` has `contents: write` to publish and prune releases. `check-versions` and `build` do not have `contents: write` or access to signing secrets. The separate metadata refresh workflow can write `patches.json` and `README.md`.

## Sanitising logs

Before pasting workflow logs anywhere public (issues, PRs, discussions, chat):

1. Search for `KEYSTORE_PASSWORD`, `KEY_PASSWORD`, `KEYSTORE_BASE64`, `KEY_ALIAS` — replace with `<redacted>`.
2. Remove `Authorization` headers and any token values.
3. Strip signed delivery URLs (including release asset redirects) and private APK URLs. Keep the hostname and HTTP status if they help explain a failure.
4. If a log contains an APKMirror session cookie, replace it with `<cookie redacted>`.

`morphe-build.yml` runs only on `workflow_dispatch` or `schedule`, not on pull requests. PR validation runs without signing secrets. Only `create-release` uses the `signing` environment. Optional Telegram credentials are repository Actions secrets used only by the sending step; never put the token or chat ID in `config.json` or logs.

## Out of scope

The following are not security issues for this repository:

- Crashes in `morphe-desktop`, `morphe-patcher`, or upstream Morphe patches. File those at https://github.com/MorpheApp/morphe-patches or https://github.com/MorpheApp/morphe-desktop.
- Anti-piracy / DRM bypass on third-party apps. This pipeline modifies apps you already own; the patches repo is responsible for what those patches do.
- APKMirror rate-limiting or 403s. Those are upstream operational issues.
- Build failures covered in `docs/troubleshooting.md`.

## Security maintenance checks

Use the repository's [Dependabot alerts](https://github.com/nxn94/AutoMorpheBuilder/security/dependabot) (maintainer access) for tracked findings, and run both `npm audit` and `npm audit --omit=dev` against the current lockfile. The full audit includes test and tooling dependencies; the second isolates production dependencies. Passing CI or CodeQL does not imply either audit is clean.

See `package.json` for override ranges and `package-lock.json` for resolved versions. After changing either, verify with a clean `npm ci` and `npm run check` on Node.js 24 or newer.

Security analysis includes tests. Bash harnesses pass checkout paths as quoted
environment data instead of inserting them into shell source. The pin-validation
regression covers both accepted and rejected pins in a path containing spaces
and a quote. The sync test uses a static fetch preload under `test/fixtures/`
instead of generating JavaScript containing a filesystem path; it remains
outside Jest's `__tests__` discovery. Its `NODE_OPTIONS` preload path is quoted
and escaped, with a spaces-and-quote path regression. Keep `'use strict'` before executable
statements so it is an actual directive, not an ignored string expression.

## Attribution

We follow coordinated disclosure. Reporters who file a valid advisory will be credited in the fix commit (unless they prefer anonymity).
