#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Turnkey non-developer installer for Open Creator Studio (macOS Apple Silicon + Linux Omarchy).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS="$(uname -s)"

echo "=== Open Creator Studio — Turnkey Setup (${OS} / $(uname -m)) ==="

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
