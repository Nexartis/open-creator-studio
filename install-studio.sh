#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Turnkey non-developer installer for Human Creativity Studio (macOS Apple Silicon + Linux Omarchy).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS="$(uname -s)"
CUBI_URL=""

usage() {
  cat <<'USAGE'
Human Creativity Studio — Turnkey Setup (macOS Apple Silicon + Linux / Omarchy)

Usage:
  ./install-studio.sh [--cubi-url <https://your-cubi.example>]

Options:
  --cubi-url <url>   Optional Creator Cubi v2 URL to pre-pair with Human Creativity Studio
                     (validated and saved to ~/.config/open-creator-studio/env with chmod 600).
  -h, --help         Show this help message.
USAGE
}

validate_cubi_url() {
  local url="$1"
  local https_re='^https://[^[:space:]"'\''`\\$;]+$'
  local loopback_re='^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/[^[:space:]"'\''`\\$;]*)?$'
  if [[ "$url" =~ $https_re ]] || [[ "$url" =~ $loopback_re ]]; then
    return 0
  fi
  echo "Error: --cubi-url must start with https:// or be a loopback http://127.0.0.1 / http://localhost URL." >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cubi-url)
      if [[ $# -lt 2 ]]; then
        echo "Error: --cubi-url requires a URL value." >&2
        exit 2
      fi
      CUBI_URL="$2"
      shift 2
      ;;
    --cubi-url=*)
      CUBI_URL="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'. Run './install-studio.sh --help' for usage." >&2
      exit 2
      ;;
  esac
done

echo "=== Human Creativity Studio — Turnkey Setup (${OS} / $(uname -m)) ==="

if [[ -n "$CUBI_URL" ]]; then
  validate_cubi_url "$CUBI_URL"
  CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
  CONFIG_DIR="${CONFIG_HOME}/open-creator-studio"
  ENV_FILE="${CONFIG_DIR}/env"
  mkdir -p "${CONFIG_DIR}"
  chmod 700 "${CONFIG_DIR}"
  tmp_env="${ENV_FILE}.$$.tmp"
  if [[ -f "${ENV_FILE}" && ! -L "${ENV_FILE}" && -O "${ENV_FILE}" ]]; then
    grep -v '^OPEN_CREATOR_STUDIO_CUBI_URL=' "${ENV_FILE}" > "${tmp_env}" || true
  else
    : > "${tmp_env}"
  fi
  printf 'OPEN_CREATOR_STUDIO_CUBI_URL="%s"\n' "${CUBI_URL}" >> "${tmp_env}"
  chmod 600 "${tmp_env}"
  mv "${tmp_env}" "${ENV_FILE}"
  export OPEN_CREATOR_STUDIO_CUBI_URL="${CUBI_URL}"
  echo "✓ Saved Creator Cubi v2 URL to ${ENV_FILE} (chmod 600)"
fi

command -v node >/dev/null 2>&1 || { echo "Error: Node.js >= 22.17 is required (https://nodejs.org)." >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "Error: pnpm is required (https://pnpm.io)." >&2; exit 1; }
command -v ffmpeg >/dev/null 2>&1 || { echo "Warning: ffmpeg not found on PATH. Install ffmpeg for local rendering." >&2; }

cd "${REPO_ROOT}"
echo "1/3 Installing dependencies..."
pnpm install --frozen-lockfile

echo "2/3 Building & verifying self-contained StudioRuntime..."
pnpm run desktop:runtime

if [[ "${OS}" == "Darwin" ]]; then
  echo "3/3 Building macOS Apple Silicon .dmg..."
  pnpm run package:macos
elif [[ "${OS}" == "Linux" ]]; then
  echo "3/3 Installing desktop launcher for Linux / Omarchy..."
  pnpm run desktop:install
else
  echo "3/3 Build complete! Run 'pnpm run dev' to launch locally."
fi
