<!-- SPDX-License-Identifier: MIT -->
<div align="center">

# Human Creativity Studio

**Where human creativity meets AI technology.**

[Human Creativity Studio](https://nexartis.github.io/open-creator-studio/) is the new name for Open Creator Studio. Keep using your existing projects, installation paths and `open-creator-studio` commands.

**A free, MIT-licensed, local-first cross-platform desktop music & video studio for macOS (Apple Silicon), Linux / Omarchy (ARM64 & x86_64), and Windows 11.**

Start with **free built-in engines and a catalog of optional local models**, co-drive via **MCP & MIT Agent-OS**, assemble and master multitrack timelines with **EBU R128 + C2PA 2.4**, compute exact **10,000-bps Hamilton split sheets**, and publish directly to **Creator Cubi v2** and the **Open Commercial Media Ecosystem (OCME)**.

[![MIT License](https://img.shields.io/badge/License-MIT-38bdf8?style=flat-square)](./LICENSE)
[![Human Creativity Studio CI](https://github.com/Nexartis/open-creator-studio/actions/workflows/ci.yml/badge.svg?branch=prod)](https://github.com/Nexartis/open-creator-studio/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/Nexartis/open-creator-studio?style=flat-square&color=c9973b)](https://github.com/Nexartis/open-creator-studio/releases/latest)
[![MCP Surface](https://img.shields.io/badge/MCP-Co--Drive-468be8?style=flat-square)](./docs/MCP_AND_AGENTS.md)
[![PRs Welcome](https://img.shields.io/badge/PRs-Welcome-22c55e?style=flat-square)](./CONTRIBUTING.md)

[**Website & Interactive Quick Start**](https://nexartis.github.io/open-creator-studio/) · [**Download Binaries**](https://github.com/Nexartis/open-creator-studio/releases/latest) · [**Getting Started**](./docs/GETTING_STARTED.md) · [**MCP & Agents**](./docs/MCP_AND_AGENTS.md) · [**Plugin SDK**](./docs/PLUGINS_AND_THEMING.md) · [**Architecture**](./ARCHITECTURE.md)

</div>

---

## Inside the Studio

<table>
  <tr>
    <td width="50%">
      <a href="./docs/assets/screenshots/blank-canvas.png">
        <img src="./docs/assets/screenshots/blank-canvas.png" alt="Blank Canvas Workflow Shell" width="100%" />
      </a>
      <br />
      <strong>Blank Canvas Workflow Shell</strong> — Guided Common Workflows, collapsible Tools sidebar, and <code>⌘K</code> Command Palette.
    </td>
    <td width="50%">
      <a href="./docs/assets/screenshots/model-lab-assets.png">
        <img src="./docs/assets/screenshots/model-lab-assets.png" alt="Open Model Lab and Local Assets Tray" width="100%" />
      </a>
      <br />
      <strong>Open Model Lab &amp; Assets Tray</strong> — Local-only Assets Tray (<code>Local | OCME Cloud</code>), <code>$0</code> built-in engines, and 15 open-weight models.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="./docs/assets/screenshots/timeline-mastering.png">
        <img src="./docs/assets/screenshots/timeline-mastering.png" alt="Multitrack NLE Timeline and Mastering" width="100%" />
      </a>
      <br />
      <strong>Multitrack NLE &amp; EBU R128 Mastering</strong> — Beat-locked V1/A1/A2/A3 tracks, GLSL shaders, <code>.otio</code> interchange, and BT.709 + C2PA 2.4 export.
    </td>
    <td width="50%">
      <a href="./docs/assets/screenshots/ocme-publish.png">
        <img src="./docs/assets/screenshots/ocme-publish.png" alt="OCME Cloud and Multi-Showrunner Publishing" width="100%" />
      </a>
      <br />
      <strong>OCME Cloud &amp; Multi-Showrunner Dispatch</strong> — Sentinel pairing, federated remix catalog, native R2 upload, and zero-reupload Showrunner dispatch.
    </td>
  </tr>
</table>

---

## Key Capabilities

- **Blank Canvas Workflow Shell & Local Assets Tray:**
  - Opens on a distraction-free `New Workflow` canvas with guided **Common Workflows**, a collapsible **Tools** sidebar (`+ Reveal` stations individually), and **`⌘K` / `Ctrl+K` Command Palette**.
  - Top-right **Assets Tray (`Local | OCME Cloud`)** supports local drag-and-drop (`+ Files` / `+ Folder` / `Scan`), inline playback, Heart (`★`) curation, and instant **+ Timeline** / **Animate** actions — strictly local until you publish.
- **Open-Model Lab (`Alt+1`, `$0` Built-In + 15 Curated Open-Weight Models + Optional BYOK Cloud Video):**
  - **Always-Ready `$0` Engines:** 16:9 keyframe generator (Sharp/SVG), Ken Burns BT.709 still-to-motion animator (FFmpeg), beat-locked stereo WAV synth, and local media importer.
  - **Auto-Detected Local AI Engines:** `ACE-Music V1 Flash`, `ACE-Step 1.5 Turbo`, `stable-diffusion.cpp` (`Z-Image-Turbo` / `FLUX` & `Wan2.2` / `Wan2.1`), `Stable Audio 3` (`sa3.cpp`), `TangoFlux`, `Kokoro-82M` ONNX TTS, `Qwen3-TTS`, `Dia-1.6B`, `FlashSR`, `RoFormer/HTDemucs`, `LAION-CLAP`, `ComfyUI`, `Ollama` / `llama.cpp`, and `ncnn-vulkan` (`rife` / `realesrgan`).
  - **Optional BYOK Cloud Video (`@open-creator-studio/media-generation`):** Animate keyframes via `fal` (`Kling 3 Pro`, `Veo 3.1 Fast`, `Wan 3`, `LTX 2.3 Pro`) through [Media providers](./docs/cloud-media/implementation.md) with explicit input review, secure storage, a daily estimate limit and resumable retrieval. Try the [Vivix W1.2 offline demo](./docs/cloud-media/phase-3.md) or opt into [read-only Vivix account checks](./docs/cloud-media/phase-4.md). Vivix generation remains disabled.
- **MIT Agent-OS & Unified MCP Registry (`pnpm run mcp` & `/api/mcp`):**
  - One Zod-typed `defineAction` registry powers **built-in and CubiCube Manager MCP tools** across both **Stdio MCP** and **Streamable HTTP `/api/mcp` (`2025-06-18`)**.
  - **Observe / Co-Drive / Autopilot** modes governed by **Human Priority Law**, single-use SHA-256 approvals (`alwaysConfirm`), and **1-click IDE connectors** for **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Windsurf**, and **Omarchy Agent OS** + 1-step BYOK key auto-detection.
- **Multitrack NLE Timeline & OOM-Safe Mastering (`Alt+2` & `Alt+3`):**
  - Multi-bus timeline (`V1`, `A1`, `A2`, `A3`) with audio-first `xfade` alignment, beat-synced FX, `libplacebo` GLSL shaders, Linux systemd cgroup guards (`process-guard.ts`), **OpenTimelineIO (`.otio`)** interchange, and persistent SQLite Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`).
  - **2-pass EBU R128 mastering** (`-9` / `-12` / `-14` / `-23 LUFS`), BT.709 H.264 MP4 + companion `.m4a` AAC proxy, 160-bin `peaks.json` waveform, Master QC, and MIT RFC 8949 CBOR **C2PA 2.4** dual-binding claims.
- **10,000-bps Hamilton Splits, Bulk Port & Multi-Showrunner Dispatch (`Alt+4` & `Alt+5`):**
  - Fail-closed integer **10,000-bps Hamilton split-sheet allocator** with live OCME creator search and collaborator onboarding invites.
  - **Bulk Port Drawer**, **Federated OCME Remix Search** (`ocme-remix-catalog-v1` / `ocme-license-v1`), **RIC Gateway v4.2** direct-to-R2 multipart uploads, **Studio Sync** (`studio_sync_*`), and batch **Multi-Showrunner** dispatch with zero media byte re-uploads.
- **Open Extension SDK (`@open-creator-studio/plugin-sdk`) & Hot Skins:**
  - **7 runtime-extensible registries** (**Engines**, **Shaders**, **Video FX**, **Mastering Profiles**, **Export Targets**, **Skins**, **Stations**) with Zod-validated manifests (`schemas/*.schema.json`) and 3 built-in hot-reloadable skins (**Midnight Console**, **Analog Tape**, **Cobalt Broadcast**).

---

## Binary Downloads (macOS, Linux / Omarchy & Windows 11)

Choose a tagged [desktop release](https://github.com/Nexartis/open-creator-studio/releases/latest). The published v0.5.0 build predates the current sponsor features and display name. Check [what changed](CHANGELOG.md) and [which names stay the same](docs/COMPATIBILITY.md) before upgrading. The packaged apps include their own runtime.

| Platform | Release Asset | Install |
|---|---|---|
| **macOS (Apple Silicon)** | `open-creator-studio-macos-arm64.dmg` | Open `.dmg` and drag **Open Creator Studio** to `/Applications` |
| **Windows 11 (x64)** | `open-creator-studio-win32-x64.zip` | Unzip & run `Open-Creator-Studio.cmd` or `.\install.ps1` (`uninstall.ps1` included; portable `node.exe` bundled) |
| **Linux / Omarchy (ARM64)** | `open-creator-studio-linux-arm64.tar.gz` | Extract & run `./install.sh` (includes portable Node.js runtime) |
| **Linux / Omarchy (x86_64)** | `open-creator-studio-linux-x64.tar.gz` | Extract & run `./install.sh` (includes portable Node.js runtime) |
| **Arch Linux / Omarchy** | `PKGBUILD` | Build locally with `makepkg -si` |
| **Complete Source Code** | `open-creator-studio-source.zip` | Reproducible MIT-audited source snapshot |
| **Checksums** | `SHA256SUMS.txt` | [Check the exact asset](docs/GETTING_STARTED.md) before opening it |

### Install on Linux or Omarchy

Start in an empty directory with your verified archive. Use the filename matching your CPU.

```bash
tar -xzf open-creator-studio-linux-arm64.tar.gz   # or open-creator-studio-linux-x64.tar.gz
cd open-creator-studio-*-linux-*
./install.sh
```

Passing `--cubi-url` validates your Creator Cubi v2 URL (`https://` or loopback `http://`) and saves `OPEN_CREATOR_STUDIO_CUBI_URL` into `~/.config/open-creator-studio/env` (`chmod 600`).

### Pairing with Creator Cubi v2

[Run your CubiCube with a local agent](docs/AGENT_CUBICUBES.md) walks through verified source downloads, local edits, private Pegasus previews and the Evolvables Store.

1. **1-Click AEAD Browser Pairing (Recommended):** Open `/workspace/studio` on your Creator Cubi v2 site and click **1-Click Pair Desktop Studio** (60-second single-use AES-256-GCM handoff; key stays in the URL `#fragment` and tokens are saved strictly in your OS Keyring).
2. **In-App `Connect Cubi` & Sentinel Magic-Code Login:** Click **Connect Cubi** in the studio footer (or Station 5 `Alt+5`) for passwordless email sign-in and CubiCube fleet management.
3. Existing installations can keep the saved site URL. Complete sign-in in the browser. Keep credentials in the OS keyring and out of project files.

---

## Quick Start (From Source or With an AI Agent)

### Install via Your AI Agent (No Terminal Experience Needed)

Let **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Windsurf**, or **Omarchy Agent OS** install and wire Human Creativity Studio for you using the copy-paste prompts in [**`docs/AI_AGENT_INSTALL_PROMPT.md`**](./docs/AI_AGENT_INSTALL_PROMPT.md).

### Run From Source

**Prerequisites:** Node.js `>= 22.17`, `pnpm` `10.x`, `ffmpeg` / `ffprobe` on `PATH` (and optional **Deno `v2.x`** for native desktop shell & `test:desktop`).

```bash
git clone --branch prod https://github.com/Nexartis/open-creator-studio.git
cd open-creator-studio
pnpm install --frozen-lockfile
pnpm run doctor   # Check Node, FFmpeg HW encoders, OS keyring & media roots
pnpm run dev      # Opens at http://127.0.0.1:5185
```

For a source install on Linux or macOS, run the installer from the checkout. Omit the optional site URL for local use.

```bash
./install-studio.sh
```

### Verification & Packaging

```bash
pnpm run validate            # audit:oss + Biome lint + boundaries + Knip + svelte-check + Vitest + Deno
pnpm run desktop:runtime     # Build & verify self-contained StudioRuntime (6/6 shaders + Drizzle SQL)
pnpm run test:e2e            # Isolated Playwright E2E suite (Blank Canvas, open models, timeline & OCME)
pnpm run package:source-zip  # Reproducible MIT source archive (+ SHA-256)
```

---

## Build Extensions & Contribute

Scaffold new engines, GLSL shaders, hot-reloadable skins, or export targets with one command:

```bash
pnpm run new:engine -- my-synth        # <mediaRoot>/plugins/my-synth/
pnpm run new:shader -- film-halation   # <mediaRoot>/shaders/film-halation.glsl
pnpm run new:skin -- warm-amber        # <mediaRoot>/skins/warm-amber.json
pnpm run new:exporter -- archive-tar   # <mediaRoot>/plugins/archive-tar/
```

### Documentation Index

- [**Getting Started Guide**](./docs/GETTING_STARTED.md) — First 5 minutes, Blank Canvas workflows, keyboard shortcuts
- [**Create a song locally**](./docs/collab/local-songs.md) — set up Flash, audition an instrumental or vocal and add the take to your edit
- [**Collab commands and permissions**](./docs/collab/agent-capabilities.md) — editor chat, local models and agent controls
- [**Collab editor and roadmap**](./docs/collab/roadmap.md) — sketch a storyboard, annotate a range, compare finished cuts and connect an assistant
- [**MCP & AI Agent Co-Drive**](./docs/MCP_AND_AGENTS.md) — tool discovery, Streamable HTTP vs stdio, Human Priority Law
- [**Plugins, Shaders & Skins**](./docs/PLUGINS_AND_THEMING.md) — `@open-creator-studio/plugin-sdk`, 7 registries, [`examples/`](./examples/)
- [**Architecture Reference**](./ARCHITECTURE.md) — Mermaid system diagram, hexagonal packages, Drizzle SQLite & security model
- [**AI Agent Playbook**](./AGENTS.md) — Contributor & agent rules enforced by CI
- [**Contributing**](./CONTRIBUTING.md) · [**Roadmap**](./ROADMAP.md) · [**Support**](./SUPPORT.md) · [**Security Policy**](./SECURITY.md) · [**Changelog**](./CHANGELOG.md)

---

## Companion Creator Cubi v2 & OCME Ecosystem

Human Creativity Studio pairs natively with **Creator Cubi v2** and the **Open Commercial Media Ecosystem (OCME)**:

- [**Creator Cubi v2 (`creatorcubi.link`)**](https://creatorcubi.link) — Flagship creator home & storefront (composable archetypes, Stripe Connect v2 commerce, R2 multipart ingest, GPX/GoPro Telemetry HUD, Crew Review Rooms, Remote MCP, WebMCP & x402).
- [**Showrunner Media Studio**](https://nexartis.github.io/showrunner-media-studio/) — 24/7 OCME broadcast channel programming, FFmpeg QC, and Show Wheel compilation.
- [**Omarchy Rocks (`v2.4.0`)**](https://nexartis.github.io/omarchy-rocks/) — Native Linux Wayland broadcast & E2EE vault player (`C++20`, `38 bezz_*` tools, RAM-only `VaultStreamProxy`).
- [**OCME Portable Player**](https://nexartis.github.io/ocme-player/) — Portable `<ocme-player>` Shadow DOM Web Component, Svelte 5 adapter, and cookieless embed edge.
- [**OmarchyKit**](https://nexartis.github.io/omarchy-kit/) & [**Voyager Edge**](https://nexartis.github.io/voyager-edge/) — Post-quantum Linux SDK and six MIT zero-knowledge Cloudflare Workers.
- [**OCME Portal (`ocmeco.org`)**](https://ocmeco.org) · [**OCME Registry (`ocmeregistry.com`)**](https://ocmeregistry.com) · [**CubiCube® (`cubicube.com`)**](https://cubicube.com) — Open `did:webvh` provenance, 10,000-bps split sheets, and creator site launchpad.
- [**Nexartis Cognition (`nexartis.ai`)**](https://nexartis.ai) · [**Voyager Suite (`voyagersuite.com`)**](https://voyagersuite.com) — Research hub and sovereign post-quantum communications portal.

---

## Credits & License

**Human Creativity Studio** is licensed under the [MIT License](./LICENSE).

- **Initial Codebase Production:** DJ Squircle & Tony Rose
- **Organizations:** The AI Music Studios, LLC & Nexartis, LLC
- **Typography:** Bundled fonts in [`static/fonts/`](./static/fonts/) are licensed under the SIL Open Font License (`OFL-1.1`).

See [NOTICE](./NOTICE) and [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) for full attribution details.
