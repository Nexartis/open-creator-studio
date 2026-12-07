# Open Creator Studio

**Open Creator Studio** is a free, MIT-licensed, cross-platform desktop media studio for **macOS (Apple Silicon)** and **Linux / Omarchy (ARM64 & x86_64)** — shipped alongside **Creator Cubi v2** with its complete source code.

Generate your own media locally with **open-source AI models and built-in `$0` engines**, assemble clips on a **multitrack NLE timeline** with EBU R128 loudness mastering, compute exact **10,000-bps Hamilton split sheets**, and publish directly to **Creator Cubi v2**.

## Highlights

- **Open-Model & Local Tool Lab (`Alt+1`):**
  - **Built-in `$0` Engines (always ready):** 16:9 keyframe generator (Sharp/SVG), **Editorial Still-to-Motion** Ken Burns BT.709 animator (FFmpeg), beat-locked stereo WAV synth, and local media importer.
  - **Auto-Detected Open-Weight Local AI Engines:** `stable-diffusion.cpp` (`sd-cli` for Z-Image-Turbo / FLUX & Wan2.2 / Wan2.1 video), `acestep.cpp` (ACE-Step 1.5 Turbo 48 kHz songs), `sa3.cpp` (Stable Audio 3 music/SFX), `Kokoro-82M` ONNX TTS, `ComfyUI` loopback bridge, `Ollama` local LLM prompt co-pilot, and `ncnn-vulkan` (`rife` / `realesrgan`).
  - **Local Asset Take Bin:** Inline previews, **Heart (`★`) / Filter Hearted**, 1-click **Animate Motion**, and **+ Timeline**.
- **Monolithic Pro-Studio UI & UX:**
  - `44px` single-line header built for both macOS widescreen and Omarchy Hyprland tiling, Prev/Next station steppers (`Alt+Left/Right`), **`⌘K` / `Ctrl+K` Command Palette**, **Focus Stage (`F`)**, and two built-in themes (**Studio Obsidian** & **Warm Analog**).
- **Multitrack NLE Timeline & OOM-Safe Mastering (`Alt+2` & `Alt+3`):**
  - V1 Video/Stills + A1/A2 Audio buses with reorder, cut/fade transitions, systemd cgroup memory caps on Linux (`process-guard.ts`), BT.709 H.264 MP4 output, `-14 LUFS` web / `-23 LUFS` broadcast EBU R128 loudnorm, companion `.m4a` AAC proxy, and 160-bin `peaks.json` waveform.
- **Splits & Creator Cubi v2 Publishing (`Alt+4` & `Alt+5`):**
  - Exact **10,000-bps Hamilton integer split-sheet allocator** (zero rounding drift for Stripe payouts & Showrunner settlement), live OCME creator search, and automated collaborator onboarding invite emails.
  - Direct Creator Cubi v2 discovery (`/.well-known/mcp.json`, remote MCP `tools/list` / `tools/call`), native **RIC Gateway v4.2** direct-to-R2 multipart upload (`check-duplicate` → `init` with resume → `finalize` sync/async poll → `publish` → Showrunner `publish-target`), and out-of-band rendition upload (`PUT /api/workspace/renditions`).
- **Built-in Stdio MCP Server (`pnpm run mcp`):** Exposes 21 tools (local open models, AethrMusik MCP, ACE-Step 1.5, timeline mastering, 10,000-bps splits, Creator Cubi v2 cloud collections, and OCME publishing) so any MCP agent (Claude Code, Antigravity, Codex) can drive Open Creator Studio directly.

## Quick Start

### Turnkey Install (macOS & Linux / Omarchy)
```bash
./install-studio.sh
```

### Run from Source
```bash
pnpm install
pnpm run dev
# Opens at http://127.0.0.1:5185
```

### Packaging
- **macOS Apple Silicon `.dmg`:** `pnpm run package:macos`
- **Arch / Omarchy package:** `cd packaging/arch && makepkg -si`
- **Local Linux/Omarchy desktop entry:** `pnpm run desktop:install`

## Verification

```bash
pnpm run validate         # OSS audit + svelte-check + Vitest + Deno desktop tests
pnpm run desktop:runtime  # Builds & verifies self-contained StudioRuntime
pnpm run test:e2e         # Playwright Chromium full UI + open-model + timeline E2E
```

## Companion Open-Source Core Cubis (MIT)

Open Creator Studio pairs directly with our MIT-licensed CubiCube® web templates:

- [**`Nexartis/core-cubi-creator-v2`**](https://github.com/Nexartis/core-cubi-creator-v2) — Next-generation Creator Core Cubi (composable archetypes, Stripe Connect v2 commerce, field-ready R2 multipart ingest, GPX/GoPro Telemetry HUD, Frame.io-style Crew Review Rooms, Remote MCP, WebMCP & x402).
- [**`Nexartis/core-cubi-creator-v1`**](https://github.com/Nexartis/core-cubi-creator-v1) — Minimal Core Cubi v1 base model documenting all CubiCube® / OCME conventions for building and commercializing your own Core Cubis.

## Credits & License

**Open Creator Studio** is licensed under the [MIT License](./LICENSE).

- **Initial Codebase Production:** DJ Squircle & Tony Rose
- **Organizations:** The AI Music Studios, LLC & Nexartis, LLC
- **Typography:** Bundled fonts in `static/fonts/` are licensed under the SIL Open Font License (OFL).

See [NOTICE](./NOTICE) for full attribution details.
