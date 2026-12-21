#!/usr/bin/env bash
#
# Resolve the Morphe-supported target version for an app.
# Extracted from .github/workflows/morphe-build.yml so the workflow
# remains focused on orchestration and downstream APK download steps.
#
# Environment:
#   APP_ID          Required package/application ID.
#   PATCH_REPO      Required owner/repo used to locate the patch bundle.
#   TOOLS_DIR       Optional directory containing Morphe tools (default: tools).
#   PINNED_VERSION  Optional pinned version; use "null" to request resolution.
#   GITHUB_OUTPUT   Optional GitHub Actions output file.

set -euo pipefail

APP_ID="${APP_ID:-}"
PATCH_REPO="${PATCH_REPO:-}"
TOOLS_DIR="${TOOLS_DIR:-tools}"
PINNED_VERSION="${PINNED_VERSION:-}"

if [ -z "$APP_ID" ] || [ -z "$PATCH_REPO" ]; then
  echo "::error::APP_ID and PATCH_REPO are required"
  exit 1
fi

slug="${PATCH_SLUG:-${PATCH_REPO//\//-}}"
mpp="$TOOLS_DIR/${slug}.mpp"
jar="$TOOLS_DIR/morphe-desktop.jar"

if [ ! -f "$jar" ] || [ ! -f "$mpp" ]; then
  echo "::error::morphe-desktop jar or $mpp missing"
  exit 1
fi

MULTI_SOURCE="$(jq -r --arg app "$APP_ID" '(.patch_repos[$app].additional_patch_repos // []) | length > 0' "${CONFIG_FILE:-config.json}")"
if [ "$MULTI_SOURCE" = true ]; then
  version="${RESOLVED_VERSION:-}"
  if [ -z "$version" ] || { [ -n "$PINNED_VERSION" ] && [ "$PINNED_VERSION" != null ] && [ "$PINNED_VERSION" != "$version" ]; }; then
    echo "::error::Missing or inconsistent verified multi-source version for $APP_ID"
    exit 1
  fi
elif [ -f "$TOOLS_DIR/patches-list.json" ] && jq -e '.generated == true' "$TOOLS_DIR/patches-list.json" >/dev/null 2>&1; then
  versions="$(node .github/scripts/patch-metadata-runtime.js versions)"
  version="$(printf '%s\n' "$versions" | head -n1)"
  if [ -n "${RESOLVED_VERSION:-}" ] && [ "$version" != "$RESOLVED_VERSION" ]; then
    echo "::error::Generated metadata version disagrees with preflight target"
    exit 1
  fi
elif [ -n "$PINNED_VERSION" ] && [ "$PINNED_VERSION" != "null" ]; then
  version="$PINNED_VERSION"
elif [ -n "${RESOLVED_VERSION:-}" ]; then
  version="$RESOLVED_VERSION"
else
  # The CLI does not guarantee latest-first ordering. Sort versions
  # descending so Twitch's 16.9.1 does not beat a later 25.3.0.
  source_package="$(jq -r --arg app "$APP_ID" '.patch_repos[$app].source_package // $app' "${CONFIG_FILE:-config.json}")"
  version="$(java -jar "$jar" list-versions -f "$source_package" --patches="$mpp" \
    | node .github/scripts/patch-metadata-runtime.js tokens | head -n1 || true)"
fi

if [ -z "$version" ]; then
  echo "::error::Could not resolve a Morphe-supported version for $APP_ID"
  exit 1
fi

if [ -z "${GITHUB_OUTPUT:-}" ]; then
  echo "version=$version"
else
  echo "version=$version" >> "$GITHUB_OUTPUT"
fi
echo "Selected version for $APP_ID: $version"
