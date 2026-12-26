#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# macOS Apple Silicon (.app + .dmg) Packager for Human Creativity Studio.
#
# Environment variables:
#   APP_VERSION              default: version from package.json (fallback 0.5.0)
#   BUNDLE_ID                default: org.opencreatorstudio.app
#   APPLE_SIGNING_IDENTITY   optional Developer ID Application certificate CN (also accepts APPLE_CODESIGN_IDENTITY)
#   APPLE_NOTARY_PROFILE     optional xcrun notarytool keychain profile (also accepts APPLE_NOTARY_KEYCHAIN_PROFILE)
#   SKIP_CODESIGN=1          build unsigned local .dmg (default when no identity is set)

set -euo pipefail

APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-${APPLE_CODESIGN_IDENTITY:-}}"
APPLE_NOTARY_PROFILE="${APPLE_NOTARY_PROFILE:-${APPLE_NOTARY_KEYCHAIN_PROFILE:-}}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: packaging/macos/build-dmg.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_SLUG="open-creator-studio"
# Keep the installed .app path, bundle name and DMG volume stable across upgrades.
APP_BUNDLE_NAME="Open Creator Studio"
APP_DISPLAY_NAME="Human Creativity Studio"
PKG_VERSION="$(node -e "import('node:fs').then(fs => console.log(JSON.parse(fs.readFileSync('${REPO_ROOT}/package.json','utf8')).version))" 2>/dev/null || echo "0.5.0")"
APP_VERSION="${APP_VERSION:-${PKG_VERSION}}"
BUNDLE_ID="${BUNDLE_ID:-org.opencreatorstudio.app}"
SOURCE_SHA="${SOURCE_SHA:-$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo dev)}"
DIST_DIR="${REPO_ROOT}/dist/macos"
APP_BUNDLE="${DIST_DIR}/${APP_BUNDLE_NAME}.app"
DMG_PATH="${DIST_DIR}/${APP_SLUG}-${APP_VERSION}-macos-arm64.dmg"
STABLE_DMG_PATH="${DIST_DIR}/${APP_SLUG}-macos-arm64.dmg"
ICON_SVG="${REPO_ROOT}/static/brand/open-creator-mark.svg"

render_icon_png() {
  local size="$1"
  local out_png="$2"
  if command -v rsvg-convert >/dev/null 2>&1; then
    rsvg-convert -w "${size}" -h "${size}" "${ICON_SVG}" -o "${out_png}"
    return 0
  fi
  if node --input-type=module -e "import sharp from 'sharp'; await sharp(process.argv[1]).resize(Number(process.argv[2]), Number(process.argv[2])).png().toFile(process.argv[3]);" "${ICON_SVG}" "${size}" "${out_png}" 2>/dev/null; then
    return 0
  fi
  if command -v qlmanage >/dev/null 2>&1 && command -v sips >/dev/null 2>&1; then
    local ql_tmp="${DIST_DIR}/.ql-icon"
    mkdir -p "${ql_tmp}"
    qlmanage -t -s 1024 -o "${ql_tmp}" "${ICON_SVG}" >/dev/null 2>&1
    local rendered="${ql_tmp}/$(basename "${ICON_SVG}").png"
    sips -z "${size}" "${size}" "${rendered}" --out "${out_png}" >/dev/null
    return 0
  fi
  echo "Error: Unable to rasterize ${ICON_SVG} (install librsvg via 'brew install librsvg')." >&2
  return 1
}

echo "== 1. Building & verifying self-contained StudioRuntime =="
node "${REPO_ROOT}/scripts/desktop-runtime.mjs" --verify

echo "== 2. Building macOS desktop binary (Deno Desktop WebView) =="
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"
PLIST_PATH="${APP_BUNDLE}/Contents/Info.plist"

if command -v deno >/dev/null 2>&1 && deno desktop --help >/dev/null 2>&1; then
  (
    cd "${REPO_ROOT}/desktop"
    deno desktop --backend webview --no-check \
      -o "${APP_BUNDLE%.app}" \
      --allow-net --allow-read --allow-write --allow-env --allow-run --allow-sys=uid main.ts
  )
  # Deno emits an entire WebView bundle. Keep its runtime, principal class and launcher.
  EXECUTABLE="$(plutil -extract CFBundleExecutable raw -o - "${PLIST_PATH}")"
else
  mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources"
  EXECUTABLE="Open-Creator-Studio"
  plutil -create xml1 "${PLIST_PATH}"
  cat > "${APP_BUNDLE}/Contents/MacOS/Open-Creator-Studio" <<'FALLBACK'
#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
ENV_FILE="${CONFIG_HOME}/open-creator-studio/env"
if [[ -f "${ENV_FILE}" && ! -L "${ENV_FILE}" && -O "${ENV_FILE}" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#$'\xEF\xBB\xBF'}"
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then val="${BASH_REMATCH[1]}";
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
      [[ -z "${!key+x}" ]] && export "${key}=${val}"
    fi
  done < "${ENV_FILE}"
fi
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME="${APP_DIR}/Resources/StudioRuntime"
export HOST="127.0.0.1"
export PORT="${PORT:-5185}"
export ORIGIN="http://127.0.0.1:${PORT}"
export OPEN_CREATOR_RUNTIME_ROOT="${RUNTIME}"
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
RUNTIME_DIR="${APP_BUNDLE}/Contents/Resources/StudioRuntime"
node "${REPO_ROOT}/scripts/stage-portable-node.mjs" "${RUNTIME_DIR}/node"
if [[ ! -x "${RUNTIME_DIR}/node" || ! -f "${RUNTIME_DIR}/build/index.js" ]]; then
  echo "Error: StudioRuntime is incomplete. Refusing to package an unlaunchable app." >&2
  exit 1
fi

echo "== 4. Generating macOS AppIcon.icns from static/brand/open-creator-mark.svg =="
if [[ ! -f "${ICON_SVG}" ]]; then
  echo "Error: Missing brand icon SVG at ${ICON_SVG}" >&2
  exit 1
fi
ICONSET_DIR="${DIST_DIR}/AppIcon.iconset"
rm -rf "${ICONSET_DIR}"
mkdir -p "${ICONSET_DIR}"
render_icon_png 16   "${ICONSET_DIR}/icon_16x16.png"
render_icon_png 32   "${ICONSET_DIR}/icon_16x16@2x.png"
render_icon_png 32   "${ICONSET_DIR}/icon_32x32.png"
render_icon_png 64   "${ICONSET_DIR}/icon_32x32@2x.png"
render_icon_png 128  "${ICONSET_DIR}/icon_128x128.png"
render_icon_png 256  "${ICONSET_DIR}/icon_128x128@2x.png"
render_icon_png 256  "${ICONSET_DIR}/icon_256x256.png"
render_icon_png 512  "${ICONSET_DIR}/icon_256x256@2x.png"
render_icon_png 512  "${ICONSET_DIR}/icon_512x512.png"
render_icon_png 1024 "${ICONSET_DIR}/icon_512x512@2x.png"
iconutil -c icns "${ICONSET_DIR}" -o "${APP_BUNDLE}/Contents/Resources/AppIcon.icns"
rm -rf "${ICONSET_DIR}" "${DIST_DIR}/.ql-icon"

# Update Studio branding without discarding Deno's WebView settings.
plutil -replace CFBundleExecutable -string "${EXECUTABLE}" "${PLIST_PATH}"
plutil -replace CFBundleDisplayName -string "${APP_DISPLAY_NAME}" "${PLIST_PATH}"
plutil -replace CFBundleName -string "${APP_BUNDLE_NAME}" "${PLIST_PATH}"
plutil -replace CFBundleIconFile -string AppIcon "${PLIST_PATH}"
plutil -replace CFBundleIdentifier -string "${BUNDLE_ID}" "${PLIST_PATH}"
plutil -replace CFBundlePackageType -string APPL "${PLIST_PATH}"
plutil -replace CFBundleShortVersionString -string "${APP_VERSION}" "${PLIST_PATH}"
plutil -replace CFBundleVersion -string "${APP_VERSION}" "${PLIST_PATH}"
plutil -replace StudioSourceRevision -string "${SOURCE_SHA}" "${PLIST_PATH}"
plutil -replace LSMinimumSystemVersion -string 14.0 "${PLIST_PATH}"
plutil -lint "${PLIST_PATH}"
if [[ ! -f "${APP_BUNDLE}/Contents/MacOS/${EXECUTABLE}" || ! -x "${APP_BUNDLE}/Contents/MacOS/${EXECUTABLE}" ]]; then
  echo "Error: missing macOS launcher: ${EXECUTABLE}" >&2
  exit 1
fi

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" && "${SKIP_CODESIGN:-0}" != "1" ]]; then
  echo "== 5. Signing macOS app bundle (inside-out with Hardened Runtime entitlements) =="
  ENTITLEMENTS="${REPO_ROOT}/packaging/macos/entitlements.plist"
  # Sign nested native addons (.node, .dylib) first, then bundled Node binary, then main bundle.
  find "${APP_BUNDLE}/Contents" -type f \( -name '*.node' -o -name '*.dylib' \) -print0 | \
    while IFS= read -r -d '' bin; do
      codesign --force --options runtime --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${bin}"
    done
  codesign --force --options runtime --entitlements "${ENTITLEMENTS}" --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}/Contents/Resources/StudioRuntime/node"
  codesign --force --options runtime --entitlements "${ENTITLEMENTS}" --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}/Contents/MacOS/${EXECUTABLE}"
  codesign --force --options runtime --entitlements "${ENTITLEMENTS}" --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}"
  codesign --verify --deep --strict "${APP_BUNDLE}"
else
  echo "== 5. Using local ad hoc signature (no Developer ID or notarization) =="
  codesign --force --sign - "${APP_BUNDLE}"
  codesign --verify --deep --strict "${APP_BUNDLE}"
fi

echo "== 6. Creating DMG (${DMG_PATH}) =="
DMG_STAGE="${DIST_DIR}/dmg-stage"
rm -rf "${DMG_STAGE}"
mkdir -p "${DMG_STAGE}"
cp -a "${APP_BUNDLE}" "${DMG_STAGE}/"
ln -s /Applications "${DMG_STAGE}/Applications"
hdiutil create -volname "${APP_BUNDLE_NAME}" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_PATH}"
rm -rf "${DMG_STAGE}"

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" && -n "${APPLE_NOTARY_PROFILE:-}" && "${SKIP_CODESIGN:-0}" != "1" ]]; then
  echo "== 7. Notarizing DMG =="
  codesign --force --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${DMG_PATH}"
  xcrun notarytool submit "${DMG_PATH}" --keychain-profile "${APPLE_NOTARY_PROFILE}" --wait
  xcrun stapler staple "${DMG_PATH}"
fi

cp "${DMG_PATH}" "${STABLE_DMG_PATH}"
(
  cd "${DIST_DIR}"
  shasum -a 256 "$(basename "${DMG_PATH}")" > "$(basename "${DMG_PATH}").sha256"
  shasum -a 256 "$(basename "${STABLE_DMG_PATH}")" > "$(basename "${STABLE_DMG_PATH}").sha256"
)

echo "✓ Built macOS DMG (versioned): ${DMG_PATH}"
echo "✓ Built macOS DMG (stable):    ${STABLE_DMG_PATH}"
echo "✓ Checksums written to ${DMG_PATH}.sha256 and ${STABLE_DMG_PATH}.sha256"
