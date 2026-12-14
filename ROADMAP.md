<!-- SPDX-License-Identifier: MIT -->
# Open Creator Studio Roadmap

**Open Creator Studio** is a free, MIT-licensed cross-platform desktop music & video studio built for local-first AI creation, multitrack NLE mastering, Agent-OS MCP co-driving, C2PA 2.4 provenance, and Open Commercial Media Ecosystem (OCME) publishing.

> **Status Snapshot:** Latest release is [`v0.4.0`](https://github.com/Nexartis/open-creator-studio/releases/tag/v0.4.0). See [`CHANGELOG.md`](./CHANGELOG.md) for committed changes and the [live showcase](https://nexartis.github.io/open-creator-studio/) for platform downloads.

---

## 1. Shipped Foundations (`v0.1.0` – `v0.2.2`)

- **Transactional Local Core:** 15-table Drizzle ORM + SQLite WAL persistence with pre-migrate backups, optimistic CAS revisions, bounded `studioJobRunner` concurrency lanes (`gpu=1`, `ffmpeg=2`), cross-process `runtime_locks`, and orphan media GC.
- **Hexagonal Architecture & Extension SDK:** Enforced `packages/*` boundaries via `dependency-cruiser`, Zod-validated `@open-creator-studio/plugin-sdk` manifests, and 7 open registries (plugins, custom GLSL shaders, JSON skins, engines, exporters).
- **Multitrack NLE & Open Interchange:** V1 video/stills + A1/A2/A3 audio buses, audio-first `xfade` transitions, 2-pass EBU R128 loudness mastering, OpenTimelineIO (`.otio`) import/export, and persistent SQLite Undo/Redo.
- **Provenance & Security Hardening:** RFC 8949 CBOR C2PA 2.4 claims, Deno desktop loopback/Origin gateway, SSRF DNS-rebinding guards, OS Keyring storage (macOS Keychain, Linux `libsecret`, Windows DPAPI), and sandboxed tests.
- **Cross-Platform Self-Contained Packaging:** macOS Apple Silicon `.dmg`, Linux/Omarchy `ARM64`/`x86_64` `.tar.gz` + `PKGBUILD`, Windows 11 `.zip` with portable `node.exe`, and reproducible MIT source ZIPs with `SHA256SUMS.txt`.
- **1-Click Cubi Pairing & MCP Standards:** Ephemeral AES-256-GCM AEAD pairing handoff, Streamable HTTP `/api/mcp` (`2025-06-18`), stdio MCP server, and browser WebMCP discovery.

---

## Shipped Post-v0.4.0 (PRs #50–#59)

- **Scoped Agent-OS Approvals & MCP Session Isolation (`#50`):** Decoupled post-approval TTLs, introduced bounded scoped approvals, and hardened MCP session isolation.
- **OCME Video Proxy & Poster Auto-Attach (`#51`):** Automatically attaches `stream.mp4` (`video_proxy`) and `poster.webp` renditions on OCME video publish.
- **RIC v4 Composite Derivation Contract (`#52`):** Aligned OCME composite derivations and segments with the RIC v4 contract.
- **Canonical `originAttribution` & `.origin.json` Sidecars (`#53`):** Added canonical `originAttribution` contract enforcement, license firewall checks, and `.origin.json` sidecar generation on publish.
- **CubiSync ICE & Plugin SSRF Hardening (`#54`, `#55`):** Migrated ICE probe to `/api/cubisync/ice`, hardened plugin SSRF and `allowedDomains` validation, and removed temporary `src/lib/kraken` retention from `MANAGED_CORE_SERVER_RE`.
- **IPv6 Net-Guard & SSRF CIDR Hardening (`#56`, `#59`):** Normalized IPv6 and trailing-dot hostnames, enforced fail-closed DNS error handling in `net-guard`, and aligned origin-attribution SSRF CIDR blocklists across Studio and Showrunner.
- **Atomic `.omarchy-media.json` Export Sidecars (`#57`):** Emits atomic `.omarchy-media.json` sidecar files alongside rendered exports.
- **Inbound `omarchy.screening-marker/v1` & Verified Master Pull (`#58`):** Added inbound `omarchy.screening-marker/v1` receiver and verified master pull ledger integration.

---

## 2. Released in `v0.4.0`

- **Live Active Tasks Sidebar (`#40`):** Real-time Active Tasks tracker in the Studio sidebar with click-to-jump navigation across pending approvals, agent turns, builds, and background jobs.
- **25 fal.ai Video Models & OCME Cloud Previews (`#42`, `#47`):** Expanded optional BYOK cloud video catalog to 25 models with inline Generate Media picker, OCME Cloud thumbnails + hover previews, server-enforced spend ceilings across preset/custom payloads, and canonicalized linked-folder containment guards.
- **Creator Cubi Publish & Cubicube Domain Hardening (`#44`, `#45`):** Routed Showrunner publish flows through Creator Cubi with strict DID validation, added custom domain subdomain & `www` MCP tools, alias forwarding, flat domain search, and cross-platform `pnpm run mcp` auto-sync launcher.
- **Public Showcase & Canonical Metadata (`#43`, `#46`):** Fixed hidden lightbox image empty `src` attribute and added showcase `<link rel="canonical">`.

---

## 3. Released in `v0.3.0`

- **Blank Canvas Workflow Shell & Assets Tray (`#25`, `#36`):** Minimalist workflow-first studio with collapsible Tools sidebar, Common Workflows drawer, top-right Assets Tray (`Local` | `OCME Cloud` infinite scroll + 200-release fetch), direct `Send to Showrunners` and `Edit / Auto-Cut First` workflows, 1-step BYOK model auto-discovery, `Connect Cubi` modal, multi-Showrunner batch dispatch, and spend-capped optional BYOK fal cloud video.
- **ACE-Music V1 Flash & 15-Model Registry (`#26`):** Integrated ACE-Music V1 Flash local music generation engine and timeline MCP actions across 15 curated open-weight models.
- **V5 Kinetic Compositor Resilience (`#24`):** 15 fps default director cut preset, async job progress reporting, `libplacebo` capability fallback, and cross-platform Chromium detection.
- **103-Tool Unified MCP Registry (`#27` – `#29`):** Expanded unified MCP actions to `103` (`89` built-in + `14` CubiCube Manager add-on), including domain search/purchase/URL-forward, Build Flow, Pegasus deploy, `cubi_code_status`, HITL-gated `cubi_code_rollback`, and `studio_sync_*` Crew Review sync.
- **Security, Tooling Hygiene & Public Polish (`#30`, `#31`, `#32`, `#37`+):** Standardized OCME naming (**Open Commercial Media Ecosystem**), bounded redirect SSRF guards on cloud clips, unambiguous API-key prefix detection, `lstatSync` bootstrap file guards, contributor guides (`docs/`), GitHub Pages showcase (`site/`), Vite `resolve.alias` `$lib` cleanup, removal of unused `StudioHeader.svelte`, and Knip v6 workspace alignment.

---

## 4. Near-Term (`v0.4.x` – Platform & Toolchain Upgrades)

- **TypeScript 7.1+ Readiness:** Upgrade `typescript` from `6.0.x` once `@sveltejs/kit` and `svelte-check` ship full TS 7.1+ support.
- **Further Dead-Code & Schema Audits:** Trim unused internal exports identified by Knip and tighten automated contract checks across `packages/*` and `mcp/`.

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
