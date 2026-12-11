# Open Creator Studio

**Open Creator Studio** is a free, MIT-licensed, cross-platform desktop media studio for **macOS (Apple Silicon)**, **Linux / Omarchy (ARM64 & x86_64)**, and **Windows 11** — shipped alongside **Creator Cubi v2** with its complete source code, plugin SDK, and self-contained release binaries.

Generate your own media locally with **open-source AI models and built-in `$0` engines**, co-drive sessions with **MIT Agent-OS**, discover & license remix-cleared works via **Federated OCME Remix Search**, assemble & master clips on a **multitrack NLE timeline** with 2-pass EBU R128 loudness mastering + C2PA 2.4 claims, compute exact **10,000-bps Hamilton split sheets**, and publish or bulk-port directly to **Creator Cubi v2**.

## Highlights

- **Open-Model & Local Tool Lab (`Alt+1`):**
  - **Built-in `$0` Engines (always ready):** 16:9 keyframe generator (Sharp/SVG), **Editorial Still-to-Motion** Ken Burns BT.709 animator (FFmpeg), beat-locked stereo WAV synth, and local media importer.
  - **Auto-Detected Open-Weight Local AI Engines:** `stable-diffusion.cpp` (`sd-cli` for Z-Image-Turbo / FLUX & Wan2.2 / Wan2.1 video), `acestep.cpp` (ACE-Step 1.5 Turbo 48 kHz songs), `sa3.cpp` (Stable Audio 3 music/SFX), `Kokoro-82M` ONNX TTS, `ComfyUI` loopback bridge, `Ollama` local LLM prompt co-pilot, and `ncnn-vulkan` (`rife` / `realesrgan`).
  - **Local Asset Take Bin:** Inline previews, **Heart (`★`) / Filter Hearted**, 1-click **Animate Motion**, and **+ Timeline**.
- **MIT Agent-OS Co-Drive (`@open-creator-studio/agent-os`):**
  - Live **Observe / Co-Drive / Autopilot** rail with **Human Priority Law** (instant human yield), single-use SHA-256 approvals, L1/L2/L3 execution receipts, and loopback-guarded Streamable HTTP `/api/mcp` (`2025-06-18`).
  - 1-click IDE & agent MCP connectors (Antigravity, Claude Code, Codex, Cursor, Windsurf, Omarchy Agent OS), isolated git-worktree self-evolution (`studio_dev_*`) with mandatory verification digest & MIT SPDX gate, plus hot-reloadable **Skins** & custom **GLSL shaders**.
- **Unified 81-Tool MCP Registry (`pnpm run mcp` & `/api/mcp`):**
  - One Zod-typed action registry (`defineAction`) powers both stdio MCP and Streamable HTTP `/api/mcp` with automatic JSON Schema generation, covering local open-model generation, AethrMusik MCP, ACE-Step 1.5, multitrack timeline mastering, OpenTimelineIO (`.otio`) interchange, 10,000-bps Hamilton split sheets, federated OCME Remix Catalog search & import, Creator Cubi v2 cloud collections, collaborator onboarding invites, and isolated self-dev worktrees.
- **Open Extension SDK (`@open-creator-studio/plugin-sdk`):**
  - 7 runtime-extensible registries (**Engines**, **Shaders**, **Video FX**, **Mastering Profiles**, **Export Targets**, **Skins**, **Stations**) with Zod-validated `plugin.json` manifests, explicit capability permissions, JSON Schemas (`schemas/*.schema.json`), and 1-command scaffolding (`pnpm run new:engine`, `new:shader`, `new:skin`, `new:exporter`).
- **Drizzle ORM + SQLite WAL Persistence:**
  - 15 relational tables with versioned migrations (`drizzle/`), optimistic concurrency revisions (CAS), persistent SQLite-backed Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`), bounded async job queues (`gpu=1`, `ffmpeg=2`), and safe orphan media GC.
- **Federated OCME Remix Search (`ocme-remix-catalog-v1` / `ocme-license-v1`):**
  - Search remix-cleared audio & video works across federated Creator Cubi v2 catalogs, stream-import with SSRF & byte-cap safety + SHA-256 / `ffprobe` verification, auto-merge upstream 10,000-bps remix splits, drop straight to Timeline (**Import + Timeline**), and emit automatic `derivations[]` / `attributionSegments[]` provenance.
- **Multitrack NLE Timeline & OOM-Safe Mastering (`Alt+2` & `Alt+3`):**
  - V1 Video/Stills + A1/A2 Audio buses with audio-first xfade alignment, beat-synced FX, OOM-safe `showfreqs`, `libplacebo` shaders, systemd cgroup memory caps on Linux (`process-guard.ts`), BT.709 H.264 MP4 output, 2-pass `-14 LUFS` web / `-23 LUFS` broadcast EBU R128 loudnorm, companion `.m4a` AAC proxy, 160-bin `peaks.json` waveform, Master QC, and MIT RFC 8949 CBOR **C2PA 2.4** dual-binding claims.
- **Splits, Bulk Port Drawer & Creator Cubi v2 Publishing (`Alt+4` & `Alt+5`):**
  - Exact **10,000-bps Hamilton integer split-sheet allocator** (fail-closed validation, zero rounding drift for Stripe payouts & Showrunner settlement), live OCME creator search, and collaborator onboarding invites.
  - **Bulk Port Drawer** for batch catalog porting, live Showrunner Target / HITL distribution, per-release Remix License toggles, searchable Collections & Releases, in-app Sentinel magic-code auth, native **RIC Gateway v4.2** direct-to-R2 multipart upload, and out-of-band rendition upload (`PUT /api/workspace/renditions`).
- **Monolithic Pro-Studio UI & UX:**
  - `44px` single-line header built for macOS widescreen, Omarchy Hyprland tiling, and Windows 11, resizable collapsible side rails, **`⌘K` / `Ctrl+K` Command Palette**, **Focus Stage (`F`)**, **3 built-in hot-reloadable skins** (**Midnight Console**, **Analog Tape**, **Cobalt Broadcast**) plus drop-in custom JSON skins (`<mediaRoot>/skins/*.json`).

## Binary Downloads (macOS, Linux / Omarchy & Windows 11)

Prebuilt, checksum-verified downloads are published on [**GitHub Releases**](https://github.com/Nexartis/open-creator-studio/releases/latest) — no Node.js or pnpm required for the binary bundles:

| Platform | Asset | Install |
|---|---|---|
| **macOS (Apple Silicon)** | `open-creator-studio-macos-arm64.dmg` | Open `.dmg` and drag **Open Creator Studio** to `/Applications` |
| **Windows 11 (x64)** | `open-creator-studio-win32-x64.zip` | Unzip & run `Open-Creator-Studio.cmd` or `.\install.ps1` (`uninstall.ps1` included; portable `node.exe` bundled) |
| **Linux / Omarchy (ARM64)** | `open-creator-studio-linux-arm64.tar.gz` | Extract & run `./install.sh` (includes portable Node.js runtime) |
| **Linux / Omarchy (x86_64)** | `open-creator-studio-linux-x64.tar.gz` | Extract & run `./install.sh` (includes portable Node.js runtime) |
| **Arch Linux / Omarchy** | `PKGBUILD` | Build locally with `makepkg -si` |
| **Complete Source Code** | `open-creator-studio-source.zip` | Reproducible MIT-audited source snapshot |
| **Checksums** | `SHA256SUMS.txt` | Verify downloads with `sha256sum -c SHA256SUMS.txt` |

### 1-Command Binary Install on Linux / Omarchy (with optional `--cubi-url`)

```bash
tar -xzf open-creator-studio-linux-arm64.tar.gz   # or open-creator-studio-linux-x64.tar.gz
cd open-creator-studio-*-linux-*
./install.sh --cubi-url https://your-cubi-domain.example
```

Passing `--cubi-url` validates your Creator Cubi v2 URL (`https://` or loopback `http://`) and saves `OPEN_CREATOR_STUDIO_CUBI_URL` into `~/.config/open-creator-studio/env` (`chmod 600`) so the app launcher opens pre-paired to your Cubi.

### Pairing with Creator Cubi v2

You can connect Open Creator Studio to any Creator Cubi v2 site in three ways:

1. **1-Click AEAD Browser Pairing (Recommended):** Launch Open Creator Studio (default `http://127.0.0.1:5185`), open **`/workspace/studio`** in your Creator Cubi v2 site, and click **1-Click Pair Desktop Studio**. Your Cubi creates a 60-second single-use AES-256-GCM handoff whose ephemeral key stays strictly in the URL `#fragment`, then Open Creator Studio verifies and stores the Sentinel session tokens in your OS Keyring (`Keychain` / `secret-tool` / `Windows DPAPI`).
2. **In-App Sentinel Magic-Code Login:** Open **Station 5 (`Alt+5`)** in Open Creator Studio, enter your Creator Cubi v2 URL and email, and confirm the passwordless Sentinel login code.
3. **CLI Bridge Fallback (`cubi-bridge`):** Run `npx @nexartis/cubi-bridge login --site https://your-cubi-domain.example`; Open Creator Studio detects `~/.config/nexartis-cubi-bridge/session.json` automatically.

## Build From Source with an AI Agent

Want **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Windsurf**, or **Omarchy Agent OS** to install, verify, and connect Open Creator Studio for you?

See the copy-paste prompts in [**`docs/AI_AGENT_INSTALL_PROMPT.md`**](./docs/AI_AGENT_INSTALL_PROMPT.md).

## Quick Start (From Source)

### Prerequisites
- **Node.js** `>= 22.17` and **pnpm** `10+`
- **FFmpeg / FFprobe** on `PATH` (for local BT.709 rendering, EBU R128 mastering, and hardware acceleration)
- **Optional:** **Deno** `v2.x` (for the native WebView desktop shell & `pnpm run test:desktop`), OS Secret Service (`libsecret` / `secret-tool` on Linux), and local AI engines (`stable-diffusion.cpp`, `acestep.cpp`, `Ollama`, `ComfyUI`)

Copy `.env.example` to `.env` if you want to customize ports, media roots, or external engine paths.

### Turnkey Install (macOS & Linux / Omarchy)
```bash
./install-studio.sh --cubi-url https://your-cubi-domain.example
# Or omit --cubi-url to use the default Cubi URL:
./install-studio.sh
```

### Run from Source
```bash
pnpm install
pnpm run dev
# Opens at http://127.0.0.1:5185
```

### Packaging & Diagnostics
- **Environment Doctor:** `pnpm run doctor` (`--json` / `--bundle <path>`)
- **Reproducible source ZIP:** `pnpm run package:source-zip` → `dist/open-creator-studio-source.zip` (+ `.sha256`)
- **Self-contained Linux / Omarchy bundle:** `pnpm run package:linux` → `dist/linux/open-creator-studio-linux-<arch>.tar.gz` (+ `.sha256`)
- **macOS Apple Silicon `.dmg`:** `pnpm run package:macos` → `dist/macos/open-creator-studio-macos-arm64.dmg` (+ `.sha256`)
- **Windows 11 self-contained `.zip`:** `pnpm run package:windows` → `dist/windows/open-creator-studio-win32-<arch>.zip` (+ `.sha256`)
- **Arch / Omarchy package:** `cd packaging/arch && makepkg -si`
- **Local desktop install:** `pnpm run desktop:install`

## Verification & Architecture Docs

See [`AGENTS.md`](./AGENTS.md) for AI agent / vibe-coder rules and [`ARCHITECTURE.md`](./ARCHITECTURE.md) for diagrams and hexagonal boundaries.

```bash
pnpm run doctor           # Check Node, FFmpeg HW encoders, OS keyring, disk & StudioRuntime
pnpm run validate         # SPDX audit + Biome lint + boundary check + svelte-check + Vitest + Deno
pnpm run desktop:runtime  # Builds & verifies self-contained StudioRuntime (6/6 shaders + Drizzle SQL)
pnpm run test:e2e         # Isolated Playwright Chromium full UI + open-model + timeline E2E
```

## Companion Creator Cubi v2 & OCME Ecosystem

Open Creator Studio pairs directly with **Creator Cubi v2** and the **Open Creator Media Ecosystem (OCME)**:

- [**Creator Cubi v2 (`creatorcubi.link`)**](https://creatorcubi.link) — Flagship creator home & storefront (composable archetypes, Stripe Connect v2 commerce, field-ready R2 multipart ingest, GPX/GoPro Telemetry HUD, Crew Review Rooms, Remote MCP, WebMCP & x402).
- [**CubiCube® (`cubicube.com`)**](https://cubicube.com) — Launch and personalize your own Creator Cubi v2 site in minutes with full audience & catalog ownership.
- [**OCME Registry (`ocmeregistry.com`)**](https://ocmeregistry.com) — Open `did:webvh` provenance, 10,000-bps split sheets, and federated remix clearance.

## Credits & License

**Open Creator Studio** is licensed under the [MIT License](./LICENSE).

- **Initial Codebase Production:** DJ Squircle & Tony Rose
- **Organizations:** The AI Music Studios, LLC & Nexartis, LLC
- **Typography:** Bundled fonts in `static/fonts/` are licensed under the SIL Open Font License (OFL).

See [NOTICE](./NOTICE) for full attribution details.
