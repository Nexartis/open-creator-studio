<!-- SPDX-License-Identifier: MIT -->
# Getting Started with Open Creator Studio

Welcome to **Open Creator Studio** — a free, MIT-licensed, local-first desktop studio for creating music and video with open-weight local models, assembling multitrack timelines, mastering to broadcast loudness with C2PA 2.4 claims, calculating exact 10,000-bps split sheets, and publishing to **Creator Cubi v2** and the **Open Commercial Media Ecosystem (OCME)**.

---

## 1. Install Open Creator Studio

### Option A: Prebuilt Release Bundles (Fastest, No Node.js Required)

Download the latest release for your OS from [**GitHub Releases**](https://github.com/Nexartis/open-creator-studio/releases/latest) along with `SHA256SUMS.txt`:

- **macOS (Apple Silicon):** Open `open-creator-studio-macos-arm64.dmg` and drag **Open Creator Studio** to `/Applications`.
- **Linux / Omarchy (ARM64 or x86_64):**
  ```bash
  tar -xzf open-creator-studio-linux-arm64.tar.gz   # or open-creator-studio-linux-x64.tar.gz
  cd open-creator-studio-*-linux-*
  ./install.sh
  ```
- **Windows 11 (x64):** Unzip `open-creator-studio-win32-x64.zip` and run `Open-Creator-Studio.cmd` or `.\install.ps1`.
- **Arch Linux / Omarchy (`PKGBUILD`):** `cd packaging/arch && makepkg -si`.

> **Prerequisite for Rendering & Mastering:** Ensure `ffmpeg` and `ffprobe` are available on your `PATH` (`brew install ffmpeg`, `sudo apt install ffmpeg`, `sudo pacman -S ffmpeg`, or `winget install Gyan.FFmpeg`).

### Option B: Run From Source

```bash
git clone https://github.com/Nexartis/open-creator-studio.git
cd open-creator-studio
pnpm install
pnpm run doctor   # Verify Node >=22.17, FFmpeg encoders, OS keyring, and media roots
pnpm run dev      # Opens at http://127.0.0.1:5185
```

---

## 2. Your First 5 Minutes in the Blank Canvas Workspace

When Open Creator Studio launches, it opens on the **Blank Canvas Workflow Shell**:

1. **Choose a Common Workflow (or Reveal Tools):**
   - Expand **Common Workflows** for guided flows (generate & animate stills, compose music/audio, assemble & master a timeline, split sheets & OCME publish, or connect CubiCubes).
   - Reveal any of the built-in stations individually from the collapsible **Tools** sidebar, or jump anywhere with **`⌘K` / `Ctrl+K`**.
2. **Manage Media in the Assets Tray (`Assets · N`):**
   - Click **Assets** in the top-right header to open the collapsible **Local | OCME Cloud** drawer.
   - Drag and drop local audio, video, or image files (`+ Files`, `+ Folder`, or `Scan`), heart (`★`) favorite takes, or send clips straight to **+ Timeline** or **Animate**.
   - All local media stays strictly on your machine until you explicitly choose to publish.
3. **Generate Local Takes (`$0` Built-In + 15 Curated Open-Weight Engines):**
   - Out of the box, Open Creator Studio includes zero-cost built-in engines (Sharp/SVG 16:9 keyframes, FFmpeg Ken Burns BT.709 motion, beat-locked stereo WAV synthesis).
   - Auto-detected local AI engines include `ACE-Music V1 Flash`, `ACE-Step 1.5`, `stable-diffusion.cpp`, `Wan 2.2 / 2.1`, `Stable Audio 3`, `Kokoro-82M` TTS, `Qwen3-TTS`, `ComfyUI`, `Ollama`, and `ncnn-vulkan`.
   - Optionally connect your own `fal` API key in the OS Keyring (protected by a configurable daily USD spend cap) for cloud image-to-video animation.
4. **Assemble & Master on the NLE Timeline:**
   - Arrange `V1` video/stills and `A1`/`A2` audio buses with beat-synced FX, GLSL `libplacebo` shaders, and OpenTimelineIO (`.otio`) import/export.
   - Master to canonical EBU R128 loudness (`-9` club, `-12` social, `-14` web, `-23` broadcast) with companion `.m4a` AAC proxy, 160-bin waveform peaks, and RFC 8949 CBOR **C2PA 2.4** dual-binding claims.
5. **Pair & Publish to Creator Cubi v2 / OCME:**
   - Click **Connect Cubi** in the footer to pair via 1-Click AEAD browser handoff, passwordless Sentinel magic-code login, or Manage & Customize your CubiCube fleet.
   - Compute exact **10,000-bps Hamilton split sheets**, invite collaborators, and publish or batch-dispatch releases across one or multiple Showrunner channels with zero media byte re-uploads.

---

## 3. Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `⌘K` / `Ctrl+K` | Open Command Palette |
| `Alt+1` – `Alt+5` | Jump to Model Lab, Timeline, Audio/Mastering, Splits, OCME Cloud |
| `F` | Toggle Focus Stage |
| `Ctrl+Z` / `Ctrl+Shift+Z` | Persistent SQLite-backed Timeline Undo / Redo |

---

## 4. Next Steps

- Connect your coding/creative AI agent via MCP: [`docs/MCP_AND_AGENTS.md`](./MCP_AND_AGENTS.md)
- Build custom engines, shaders, skins, or exporters: [`docs/PLUGINS_AND_THEMING.md`](./PLUGINS_AND_THEMING.md)
- Read the architecture & security model: [`ARCHITECTURE.md`](../ARCHITECTURE.md)
