# Open Creator Studio

**Open Creator Studio** is a free, MIT-licensed, cross-platform desktop media studio for **macOS (Apple Silicon)** and **Linux / Omarchy (ARM64 & x86_64)** — shipped alongside **Creator Cubi v2** with its complete source code.

Create beat-locked video & audio proofs locally at **$0 cloud cost**, transcode web-ready `.m4a` audio proxies & waveform `peaks.json`, compute exact **10,000-bps Hamilton split sheets**, and publish directly to your **Creator Cubi v2** site over standard MCP & out-of-band media rendition endpoints.

## Highlights

- **Cross-Platform Native Desktop:** Runs natively on **macOS Apple Silicon** (`.app` / `.dmg` with VideoToolbox hardware encoding) and **Linux Omarchy / Arch** (`PKGBUILD` / standalone Wayland Chromium window or WebKitGTK fallback, VA-API / NVENC / libx264).
- **Local-First & Zero Cloud Lock-In:** SQLite project database (`better-sqlite3`) with optimistic revision fencing (`409`), confined local media root (`OPEN_CREATOR_MEDIA_ROOT`), and zero required cloud keys.
- **5 Focused Creator Stations (`Alt+1` – `Alt+5`):**
  1. **Project & Media Lab** — Edit scenes/tracks, BPM, musical key, captions, and palette presets.
  2. **Beat-Grid & Visual Editor** — Live beat-locked `<canvas>` preview and `$0` BT.709 H.264 MP4 proof rendering via FFmpeg + Sharp.
  3. **Audio & Loudness** — Web (`-14 LUFS`) & Broadcast TV (`-23 LUFS`) targets, local `.m4a` AAC proxy export, and deterministic `peaks.json` waveform generation.
  4. **Splits & Rights** — Exact 10,000-bps Hamilton integer basis-point split-sheet allocator (`100.00%` guaranteed, zero rounding drift).
  5. **Publish to Creator Cubi v2** — Discover `/.well-known/mcp.json`, inspect remote Creator Cubi v2 MCP tools, upload `stream.mp4`, `stream.m4a`, and `peaks.json` to `PUT /api/workspace/renditions`, and review SHA-256 render receipts.
- **Built-in Stdio MCP Server:** Drive Open Creator Studio from Claude Code, Antigravity, Codex, or any MCP-compatible coding agent via `pnpm run mcp`.

## Quick Start

### Prerequisites
- Node.js `>= 22.17`
- `pnpm`
- `ffmpeg` & `ffprobe` on your `PATH`
- Optional: `deno` (for compiling the Deno Desktop WebView shell)

### Run from Source
```bash
pnpm install
pnpm run dev
# Opens at http://127.0.0.1:5185
```

### Install Desktop App on Linux / Omarchy
```bash
pnpm run desktop:install
# Launches via ~/.local/bin/open-creator-studio or your Omarchy app launcher
```

### Build macOS Apple Silicon `.dmg`
```bash
pnpm run package:macos
# Outputs dist/macos/open-creator-studio-0.1.0-arm64.dmg
```

### Build Arch / Omarchy Package (`PKGBUILD`)
```bash
cd packaging/arch && makepkg -si
```

### Connect an AI Agent via Stdio MCP
```json
{
  "mcpServers": {
    "open-creator-studio": {
      "command": "pnpm",
      "args": ["--dir", "/path/to/open-creator-studio", "run", "mcp"]
    }
  }
}
```

## Verification & Open-Source Hygiene

```bash
pnpm run audit:oss        # Verifies MIT headers, zero private paths/secrets
pnpm run check            # SvelteKit sync + svelte-check
pnpm run test:unit        # Vitest unit test suite
pnpm run test:desktop     # Deno desktop shell tests
pnpm run desktop:runtime  # Builds & verifies self-contained StudioRuntime
pnpm run test:e2e         # Playwright headless Chromium E2E suite
```

## License

Licensed under the [MIT License](./LICENSE). Bundled fonts in `static/fonts/` are licensed under the SIL Open Font License (OFL); see `static/fonts/licenses/`.
