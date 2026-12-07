#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# macOS Apple Silicon (.app + .dmg) Packager for Open Creator Studio.
#
# Environment variables:
#   APP_VERSION              default: 0.1.0
#   BUNDLE_ID                default: org.opencreatorstudio.app
#   APPLE_SIGNING_IDENTITY   optional Developer ID Application certificate CN
#   APPLE_NOTARY_PROFILE     optional xcrun notarytool keychain profile
#   SKIP_CODESIGN=1          build unsigned local .dmg (default when no identity is set)

set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: packaging/macos/build-dmg.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_SLUG="open-creator-studio"
APP_DISPLAY_NAME="Open Creator Studio"
APP_VERSION="${APP_VERSION:-0.1.0}"
BUNDLE_ID="${BUNDLE_ID:-org.opencreatorstudio.app}"
SOURCE_SHA="${SOURCE_SHA:-$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo dev)}"
DIST_DIR="${REPO_ROOT}/dist/macos"
APP_BUNDLE="${DIST_DIR}/${APP_DISPLAY_NAME}.app"
DMG_PATH="${DIST_DIR}/${APP_SLUG}-${APP_VERSION}-arm64.dmg"

echo "== 1. Building & verifying self-contained StudioRuntime =="
node "${REPO_ROOT}/scripts/desktop-runtime.mjs" --verify

echo "== 2. Building macOS desktop binary (Deno Desktop WebView) =="
rm -rf "${DIST_DIR}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources"

if command -v deno >/dev/null 2>&1; then
  (
    cd "${REPO_ROOT}/desktop"
    deno desktop --backend webview --no-check \
      -o "${APP_BUNDLE}/Contents/MacOS/Open-Creator-Studio" \
      --allow-net --allow-read --allow-write --allow-env --allow-run main.ts
  )
else
  cat > "${APP_BUNDLE}/Contents/MacOS/Open-Creator-Studio" <<'FALLBACK'
#!/usr/bin/env bash
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME="${APP_DIR}/Resources/StudioRuntime"
export HOST="127.0.0.1"
export PORT="${PORT:-5195}"
export ORIGIN="http://127.0.0.1:${PORT}"
"${RUNTIME}/node" "${RUNTIME}/build/index.js" &
SERVER_PID=$!
trap 'kill "${SERVER_PID}" 2>/dev/null || true' EXIT
sleep 1
open "${ORIGIN}"
wait "${SERVER_PID}"
FALLBACK
  chmod +x "${APP_BUNDLE}/Contents/MacOS/Open-Creator-Studio"
fi

echo "== 3. Staging StudioRuntime & portable Node binary =="
cp -a "${REPO_ROOT}/desktop/package/runtime" "${APP_BUNDLE}/Contents/Resources/StudioRuntime"
node "${REPO_ROOT}/scripts/stage-portable-node.mjs" "${APP_BUNDLE}/Contents/Resources/StudioRuntime/node"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>Open-Creator-Studio</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${SOURCE_SHA}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" && "${SKIP_CODESIGN:-0}" != "1" ]]; then
  echo "== 4. Signing macOS app bundle =="
  codesign --force --deep --options runtime --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}"
  codesign --verify --deep --strict "${APP_BUNDLE}"
else
  echo "== 4. Skipping Apple codesign (set APPLE_SIGNING_IDENTITY for signed release) =="
fi

echo "== 5. Creating DMG (${DMG_PATH}) =="
DMG_STAGE="${DIST_DIR}/dmg-stage"
rm -rf "${DMG_STAGE}"
mkdir -p "${DMG_STAGE}"
cp -a "${APP_BUNDLE}" "${DMG_STAGE}/"
ln -s /Applications "${DMG_STAGE}/Applications"
hdiutil create -volname "${APP_DISPLAY_NAME}" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_PATH}"
rm -rf "${DMG_STAGE}"

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" && -n "${APPLE_NOTARY_PROFILE:-}" && "${SKIP_CODESIGN:-0}" != "1" ]]; then
  echo "== 6. Notarizing DMG =="
  codesign --force --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${DMG_PATH}"
  xcrun notarytool submit "${DMG_PATH}" --keychain-profile "${APPLE_NOTARY_PROFILE}" --wait
  xcrun stapler staple "${DMG_PATH}"
fi

echo "✓ Built macOS DMG: ${DMG_PATH}"
