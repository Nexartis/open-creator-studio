<!-- SPDX-License-Identifier: MIT -->
# Third-Party Notices

**Human Creativity Studio** is licensed under the [MIT License](./LICENSE). It relies on open-source software and bundled typography whose copyright and license notices are summarized below.

## Bundled Typography (`static/fonts/`)
- Fonts stored under `static/fonts/` are licensed under the **SIL Open Font License 1.1** (`LICENSES/OFL-1.1.txt` and per-family files in `static/fonts/licenses/`).

## Runtime & Core Dependencies
- **SvelteKit & Svelte** — MIT License
- **Node.js** (portable runtime bundled in self-contained release archives) — MIT License / Node.js License
- **Deno** (desktop WebView wrapper) — MIT License
- **Drizzle ORM & better-sqlite3** — Apache-2.0 / MIT License
- **sharp / libvips** — Apache-2.0 / LGPL-3.0-or-later (dynamically linked per upstream prebuilds)
- **Model Context Protocol TypeScript SDK (`@modelcontextprotocol/sdk`)** — MIT License
- **Zod** — MIT License

## External System Tools (Not Bundled)
- **FFmpeg / FFprobe** — Invoked externally by user-installed binaries on `PATH` (or `OPEN_CREATOR_FFMPEG_PATH` / `OPEN_CREATOR_FFPROBE_PATH`). FFmpeg is subject to its own LGPL/GPL build license.
- **Optional Local AI Runtimes** — `stable-diffusion.cpp`, `acestep.cpp`, `sa3.cpp`, `Kokoro-82M`, `ComfyUI`, and `Ollama` are discovered externally if installed by the user.
