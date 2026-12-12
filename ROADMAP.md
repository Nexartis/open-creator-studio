<!-- SPDX-License-Identifier: MIT -->
# Open Creator Studio Roadmap

**Open Creator Studio** is a free, MIT-licensed cross-platform desktop music & video studio built for local-first AI creation, multitrack NLE mastering, Agent-OS MCP co-driving, C2PA 2.4 provenance, and Open Commercial Media Ecosystem (OCME) publishing.

> **Status Snapshot:** Latest tagged release is [`v0.2.2`](https://github.com/Nexartis/open-creator-studio/releases/tag/v0.2.2). Active development on `main` targets **`v0.3.0`** — see [`CHANGELOG.md`](./CHANGELOG.md) for committed changes and the [live showcase](https://nexartis.github.io/open-creator-studio/) for platform downloads.

---

## 1. Shipped Foundations (`v0.1.0` – `v0.2.2`)

- **Transactional Local Core:** 15-table Drizzle ORM + SQLite WAL persistence with pre-migrate backups, optimistic CAS revisions, bounded `studioJobRunner` concurrency lanes (`gpu=1`, `ffmpeg=2`), cross-process `runtime_locks`, and orphan media GC.
- **Hexagonal Architecture & Extension SDK:** Enforced `packages/*` boundaries via `dependency-cruiser`, Zod-validated `@open-creator-studio/plugin-sdk` manifests, and 7 open registries (plugins, custom GLSL shaders, JSON skins, engines, exporters).
- **Multitrack NLE & Open Interchange:** V1 video/stills + A1/A2/A3 audio buses, audio-first `xfade` transitions, 2-pass EBU R128 loudness mastering, OpenTimelineIO (`.otio`) import/export, and persistent SQLite Undo/Redo.
- **Provenance & Security Hardening:** RFC 8949 CBOR C2PA 2.4 claims, Deno desktop loopback/Origin gateway, SSRF DNS-rebinding guards, OS Keyring storage (macOS Keychain, Linux `libsecret`, Windows DPAPI), and sandboxed tests.
- **Cross-Platform Self-Contained Packaging:** macOS Apple Silicon `.dmg`, Linux/Omarchy `ARM64`/`x86_64` `.tar.gz` + `PKGBUILD`, Windows 11 `.zip` with portable `node.exe`, and reproducible MIT source ZIPs with `SHA256SUMS.txt`.
- **1-Click Cubi Pairing & MCP Standards:** Ephemeral AES-256-GCM AEAD pairing handoff, Streamable HTTP `/api/mcp` (`2025-06-18`), stdio MCP server, and browser WebMCP discovery.

---

## 2. Landed on `main` (Targeting `v0.3.0`)

- **Blank Canvas Workflow Shell (`#25`):** Minimalist workflow-first studio with collapsible Tools sidebar, Common Workflows drawer, top-right Assets Tray (`Local` | `OCME Cloud`), 1-step BYOK model auto-discovery, `Connect Cubi` modal, multi-Showrunner batch dispatch, and spend-capped optional BYOK fal cloud video.
- **ACE-Music V1 Flash & 15-Model Registry (`#26`):** Integrated ACE-Music V1 Flash local music generation engine and timeline MCP actions across 15 curated open-weight models.
- **V5 Kinetic Compositor Resilience (`#24`):** 15 fps default director cut preset, async job progress reporting, `libplacebo` capability fallback, and cross-platform Chromium detection.
- **103-Tool Unified MCP Registry (`#27` – `#29`):** Expanded unified MCP actions to `103` (`89` built-in + `14` CubiCube Manager add-on), including domain search/purchase/URL-forward, Build Flow, Pegasus deploy, `cubi_code_status`, HITL-gated `cubi_code_rollback`, and `studio_sync_*` Crew Review sync.
- **Security, Brand & Public Polish (`#30`, `#31`+):** Standardized OCME naming (**Open Commercial Media Ecosystem**), bounded redirect SSRF guards on cloud clips, unambiguous API-key prefix detection, `lstatSync` bootstrap file guards, contributor guides (`docs/`), and the static GitHub Pages showcase in `site/`.

---

## 3. Near-Term (`v0.3.0` – Release Cut & Tooling Hygiene)

- **Cut & Publish `v0.3.0` Installers:** Align `package.json`, `packaging/arch/PKGBUILD`, and `CHANGELOG.md` and tag `v0.3.0` so prebuilt macOS, Linux, and Windows installers ship the Blank Canvas shell, 15-model catalog, and 103 MCP tools.
- **SvelteKit `$lib` Subpath Import Migration:** Replace the deprecated `config.alias` (`$lib: 'src/lib'`) option in `vite.config.ts` with standard `package.json#imports` subpath mappings ahead of future SvelteKit major releases.
- **TypeScript 7.1+ Readiness:** Upgrade `typescript` from `6.0.x` once `@sveltejs/kit` and `svelte-check` ship full TS 7.1+ support, and remove stale `knip.json` workspace entries plus superseded pre-Blank-Canvas components (such as `src/lib/components/StudioHeader.svelte`).

---

## 4. Medium-Term (`v0.4.x` – Creator Workflow & Ecosystem Depth)

- **Expanded Local AI Hardware Matrix:** Published per-backend compatibility and benchmark profiles across Apple Metal, Vulkan, VA-API, and CPU, plus quantized model presets and automated SHA-256 weight integrity verification.
- **Multitrack NLE Depth:** Multi-lane snapping and ripple edits, keyframeable GLSL shader parameters, automated voice-over/SFX audio ducking envelopes, and broader `.otio` metadata round-trip fidelity.
- **Community Plugin, Shader & Skin Index:** Curated discovery of MIT-licensed community engines, `libplacebo` GLSL presets, and studio skins built on `@open-creator-studio/plugin-sdk` and the `pnpm run new:*` scaffolders.
- **Crew Review & Studio Sync Depth:** Timecode-pinned review notes synced directly to NLE timeline markers and side-by-side cut comparisons between local renders and Crew Review Rooms.

---

## 5. Long-Term (`v0.5.x` – `v1.0.0` – Open Commercial Media Standard)

- **Real-Time Viewport Parity:** Synchronize interactive WebGPU/GLSL timeline playback closely with offline FFmpeg + `libplacebo` mastering output.
- **Hardware-Backed C2PA 2.4 & OCME Clearance:** Streamlined key management and third-party verification workflows for C2PA 2.4 manifests, 10,000-bps split sheets, and federated remix clearance across the OCME Registry.
- **Stable `1.0.0` Extension Contracts:** Semver-stable `@open-creator-studio/plugin-sdk` APIs and JSON Schema-locked MCP action contracts for third-party DAW/NLE bridges and autonomous creative agents.

---

## How to Shape the Roadmap

- **Propose ideas & vote on priorities:** [GitHub Discussions](https://github.com/Nexartis/open-creator-studio/discussions)
- **Report bugs or request scoped features:** [GitHub Issues](https://github.com/Nexartis/open-creator-studio/issues/new/choose)
- **Pick up an improvement:** See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md)
