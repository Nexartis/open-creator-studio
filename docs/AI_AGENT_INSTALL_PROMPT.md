<!-- SPDX-License-Identifier: MIT -->
# Build & Install Open Creator Studio with Your AI Agent

Not a developer? You do not need to learn terminal commands to install, customize, or build **Open Creator Studio** from source.

Copy either prompt below into **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Windsurf**, or **Omarchy Agent OS**, replace `https://YOUR-CUBI-URL` with your Creator Cubi v2 website (or delete the `--cubi-url` line if you just want to try the studio offline first), and press Enter.

---

## Option A — Fast Binary Install (Recommended for Most Creators)

> **Copy & paste into your AI agent:**
>
> ```text
> Please install the latest release of Open Creator Studio for my computer from:
> https://github.com/Nexartis/open-creator-studio/releases/latest
>
> 1. Detect my operating system and CPU architecture:
>    - macOS Apple Silicon: download `open-creator-studio-macos-arm64.dmg`
>    - Linux / Omarchy ARM64: download `open-creator-studio-linux-arm64.tar.gz`
>    - Linux / Omarchy x86_64: download `open-creator-studio-linux-x64.tar.gz`
> 2. Also download `SHA256SUMS.txt` and verify the SHA-256 checksum of the archive before installing.
> 3. On Linux / Omarchy: extract the `.tar.gz` archive and run:
>      ./install.sh --cubi-url https://YOUR-CUBI-URL
>    (If I didn't provide a Cubi URL, run `./install.sh` with no flags.)
>    On macOS: mount the `.dmg`, copy `Open Creator Studio.app` to `/Applications`, and save
>    `OPEN_CREATOR_STUDIO_CUBI_URL="https://YOUR-CUBI-URL"` in `~/.config/open-creator-studio/env` (chmod 600) if provided.
> 4. Check whether `ffmpeg` is installed (and offer to install it if missing so local BT.709 rendering & EBU R128 mastering work).
> 5. Tell me how to launch Open Creator Studio from my app launcher or terminal.
> ```

---

## Option B — Build From Source & Connect 103-Tool MCP Co-Drive

Use this if you want the full editable source code (for custom Skins, GLSL shaders, `@open-creator-studio/plugin-sdk` extensions, self-evolution, or connecting your AI agent directly to Open Creator Studio's unified 103-tool MCP registry).

> **Copy & paste into your AI agent:**
>
> ```text
> Please clone and install Open Creator Studio from source on my machine:
> https://github.com/Nexartis/open-creator-studio
>
> 1. Check prerequisites:
>    - Node.js >= 22.17 (`node --version`)
>    - pnpm (`pnpm --version`)
>    - FFmpeg (`ffmpeg -version`)
>    If any are missing, guide me or install them cleanly using my OS package manager.
> 2. Clone the repository into `~/Projects/open-creator-studio` (or extract `open-creator-studio-source.zip` if I already downloaded it).
> 3. Run the turnkey installer paired to my Creator Cubi v2 site:
>      ./install-studio.sh --cubi-url https://YOUR-CUBI-URL
>    (Omit `--cubi-url` if I haven't deployed a Creator Cubi v2 yet.)
> 4. Run `pnpm run validate` to confirm the MIT open-source audit, typecheck, unit tests, and desktop shell tests all pass.
> 5. Optionally register Open Creator Studio's unified 103-tool stdio MCP server (`pnpm run mcp`) or Streamable HTTP endpoint (`/api/mcp`) in my AI agent / IDE configuration so we can co-drive media generation, multitrack timeline mastering, 10,000-bps split sheets, federated OCME Remix Search, and Creator Cubi v2 publishing together.
> 6. Summarize what was installed and how to launch Open Creator Studio.
> ```

---

## Updating Your Paired Creator Cubi v2 URL Later

You can change or add your paired Creator Cubi v2 URL at any time without reinstalling:

```bash
mkdir -p ~/.config/open-creator-studio && chmod 700 ~/.config/open-creator-studio
printf 'OPEN_CREATOR_STUDIO_CUBI_URL="https://your-cubi-domain.example"\n' > ~/.config/open-creator-studio/env
chmod 600 ~/.config/open-creator-studio/env
```

The desktop launcher reads `~/.config/open-creator-studio/env` automatically on startup.
