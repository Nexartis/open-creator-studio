<!-- SPDX-License-Identifier: MIT -->
# Human Creativity Studio Roadmap

**Human Creativity Studio** is a free, MIT-licensed cross-platform desktop music & video studio built for local-first AI creation, multitrack NLE mastering, Agent-OS MCP co-driving, C2PA 2.4 provenance, and Open Commercial Media Ecosystem (OCME) publishing.

> **Release line** · [Current downloads](https://github.com/Nexartis/open-creator-studio/releases/latest) See [`CHANGELOG.md`](./CHANGELOG.md) for committed changes and the [live showcase](https://nexartis.github.io/open-creator-studio/) for platform downloads.

---

## Current source and release priorities

Human Creativity Studio combines local media production with creator presence and sponsor review. The published v0.5.0 desktop build predates this work. [Release notes](CHANGELOG.md) distinguish source changes from packaged releases.

| Work | In current source | Required before the next step |
|---|---|---|
| Upgrade | Updated display names and stable [profile and agent IDs](docs/COMPATIBILITY.md) | Signed upgrades and recovery on macOS Apple Silicon, Windows x64 and both Linux architectures |
| Media | [Private briefs and measured exports](docs/SPONSOR_BRIEFS.md) for six and fifteen second placements | Verify the permitted recording, composition and final use with the issuer. Check captions and spoken and visible disclosure. |
| Review | Compare a supplied master against the selected cut and reject stale reports | Repeat a three-version review with an independent reviewer. Recheck changed material and withdrawal. Prove team authority and revocation before a connected exchange. |
| Agents | [Recover a Bezz decision](docs/playlist-review.md) locally after restart | Verify trusted operator focus, enrolled peers and external receipt reconciliation. Test unsupported clients and manual takeover. |
| Presence | [Creator Cubi pairing](docs/AGENT_CUBICUBES.md) and scoped review tools | Test one staged site revision, separate brand authority and consented replies before broadening automation. |

Keep media private by default. An accepted cut cannot authorize a publication, a charge or an airing. Inventory, quote expiry, delivery and settlement each need their own owner evidence before a commercial pilot.

## 0.5.0 · Local editing and explicit approvals

Creators can compose a song locally, review cuts in Collab and publish to a verified Creator Cubi. Each timeline change, cloud order and domain verification needs its own decision. Keep cloud access optional and preserve offline creation. Maintain one reviewed release line through `dev` and `prod`.

## Cloud media with your own API keys

[Product roadmap and advisor reviews](./docs/cloud-media/README.md) · [Technical design](./docs/cloud-media/architecture.md) · [Offline walkthrough](./docs/cloud-media/prototype.html)

The [shared generation foundation](./docs/cloud-media/implementation.md) and [Phase 3 offline integration](./docs/cloud-media/phase-3.md) cover fal image-to-video and Vivix W1.2 text-to-video. [Phase 4](./docs/cloud-media/phase-4.md) adds opt-in, read-only Vivix model and W balance checks using OS credential storage. The first real workspace check and a separate paid pilot decision remain outstanding.

---

## 1. Shipped Foundations (`v0.1.0` – `v0.2.2`)

- **Transactional Local Core:** 15-table Drizzle ORM + SQLite WAL persistence with pre-migrate backups, optimistic CAS revisions, bounded `studioJobRunner` concurrency lanes (`gpu=1`, `ffmpeg=2`), cross-process `runtime_locks`, and orphan media GC.
- **Hexagonal Architecture & Extension SDK:** Enforced `packages/*` boundaries via `dependency-cruiser`, Zod-validated `@open-creator-studio/plugin-sdk` manifests, and 7 open registries (plugins, custom GLSL shaders, JSON skins, engines, exporters).
- **Multitrack NLE & Open Interchange:** V1 video/stills + A1/A2/A3 audio buses, audio-first `xfade` transitions, 2-pass EBU R128 loudness mastering, OpenTimelineIO (`.otio`) import/export, and persistent SQLite Undo/Redo.
- **Provenance & Security Hardening:** RFC 8949 CBOR C2PA 2.4 claims, Deno desktop loopback/Origin gateway, SSRF DNS-rebinding guards, OS Keyring storage (macOS Keychain, Linux `libsecret`, Windows DPAPI), and sandboxed tests.
- **Cross-Platform Self-Contained Packaging:** macOS Apple Silicon `.dmg`, Linux/Omarchy `ARM64`/`x86_64` `.tar.gz` + `PKGBUILD`, Windows 11 `.zip` with portable `node.exe`, and reproducible MIT source ZIPs with `SHA256SUMS.txt`.
- **1-Click Cubi Pairing & MCP Standards:** Ephemeral AES-256-GCM AEAD pairing handoff, Streamable HTTP `/api/mcp` (`2025-06-18`), stdio MCP server, and browser WebMCP discovery.

---

## Shipped Post-v0.4.0 (PRs #60–#72)

- **Verified CubiCube Source Delivery, OCME Metadata Verification & Approved Starter Forks (`#72`):** Added verified source delivery (`cubicube_account_inventory`, Pegasus preview cancellation and release provenance), read-only `studio_verify_ocme_release` cross-checks, Evolvables storefront seller workflows (`cubicube_get_evolvable`, `cubicube_submit_evolvable`, `cubicube_store_*`), approved Creator v2 starter forks (`cubicube_prepare_platform_subdomain`, `cubicube_preview_evolvable_fork`, `cubicube_fork_evolvable`), `scripts/check-cubicube.mjs`, and `docs/AGENT_CUBICUBES.md` — expanding the unified MCP registry to `132` tools (`100` built-in + `32` CubiCube Manager add-on).
- **First-Party Studio License Code (`#71`):** Added `OCME-STUDIO-ORIGINAL` license code and `first_party_studio_custodian` provenance support across origin attribution and C2PA exports.
- **Bilingual Private App Builds & Shared Dev Review Controls (`#69`, `#70`):** Added bilingual private Dev setup guidance, shared review link controls, and `cubicube_get_dev_review` with interactive UI (`CubiCubeDevReview.svelte`) and E2E coverage.
- **Owned Apex Domain Resolution for Build Flow (`#68`):** Resolved the owned apex `domainId` automatically before starting CubiCube Build Flow sessions.
- **Cubi-Bridge Plane Isolation & MCP Session Hardening (`#65`):** Isolated `cubi-bridge` control/tenant planes, enforced fail-closed probes, and hardened Streamable HTTP/stdio MCP session semantics.
- **Co-Drive DomainId-Authoritative Scope Matching & Origin Pinning (`#63`):** Allowed `domainId`-authoritative Co-Drive approval scope matching and pinned omitted `controlPlaneUrl` arguments on scoped control-plane actions to the bound scope origin.
- **CubiCube DNS Record & Workspace Preview-Ticket MCP Tools (`#62`):** Added `cubicube_list_dns_records`, `cubicube_create_dns_record`, `cubicube_delete_dns_record`, and `cubi_code_preview_ticket` with strict validation and auth hardening.
- **Media Intelligence, Archive Indexing & Modular Series Pipeline (`#61`):** Introduced `@open-creator-studio/media-intelligence`, local archive indexing/hybrid search (`studio_archive_*`), modular series assembly/batch publishing (`studio_series_*`), captions/OTIO improvements, and multi-ingredient C2PA provenance.
- **Roadmap Sync & Dependency Hygiene (`#60`, `#64`, `#66`, `#67`):** Synced post-`v0.4.0` roadmap entries (`#60`), retired deprecated `kraken.helixpods.ai` from add-on `allowedDomains` (`#64`), updated `softprops/action-gh-release` to `3.0.6` (`#66`), and refreshed dev-tooling dependencies (`#67`).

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

## 4. Near-Term (`v0.5.x` – Platform & Toolchain Upgrades)

- **TypeScript 7.1+ Readiness:** Upgrade `typescript` from `6.0.x` once `@sveltejs/kit` and `svelte-check` ship full TS 7.1+ support.
- Keep the Knip and schema checks current when adding a new entry point, managed plugin or database.

---

## 5. Medium-Term (`v0.5.x` – Creator Workflow & Ecosystem Depth)

- **Expanded Local AI Hardware Matrix:** Published per-backend compatibility and benchmark profiles across Apple Metal, Vulkan, VA-API, and CPU, plus quantized model presets and automated SHA-256 weight integrity verification.
- **Multitrack NLE Depth:** Multi-lane snapping and ripple edits, keyframeable GLSL shader parameters, automated voice-over/SFX audio ducking envelopes, and broader `.otio` metadata round-trip fidelity.
- **Community Plugin, Shader & Skin Index:** Curated discovery of MIT-licensed community engines, `libplacebo` GLSL presets, and studio skins built on `@open-creator-studio/plugin-sdk` and the `pnpm run new:*` scaffolders.
- **Crew Review & Studio Sync Depth:** Timecode-pinned review notes synced directly to NLE timeline markers and side-by-side cut comparisons between local renders and Crew Review Rooms.

---

## 6. Long-Term (`v0.5.x` – `v1.0.0` – Open Commercial Media Standard)

- **Real-Time Viewport Parity:** Synchronize interactive WebGPU/GLSL timeline playback closely with offline FFmpeg + `libplacebo` mastering output.
- **Hardware-Backed C2PA 2.4 & OCME Clearance:** Streamlined key management and third-party verification workflows for C2PA 2.4 manifests, 10,000-bps split sheets, and federated remix clearance across the OCME Registry.
- **Stable `1.0.0` Extension Contracts:** Semver-stable `@open-creator-studio/plugin-sdk` APIs and JSON Schema-locked MCP action contracts for third-party DAW/NLE bridges and autonomous creative agents.

---

## How to Shape the Roadmap

- **Propose ideas & vote on priorities:** [GitHub Discussions](https://github.com/Nexartis/open-creator-studio/discussions)
- **Report bugs or request scoped features:** [GitHub Issues](https://github.com/Nexartis/open-creator-studio/issues/new/choose)
- **Pick up an improvement:** See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md)

## Studio integration priorities · 30 December 2026

| Order | Operator outcome | Release evidence |
|---|---|---|
| 1. Local media | Know why an import is empty and recover without restarting. | On a fresh Mac, scan unreadable and mixed folders, repair FFprobe, rescan, then decode an H.264 master and verify BT.709 metadata. Exercise missing text filters separately. |
| 2. Placement truth | See the same queued, rejected, removed or confirmed placement in the editor and Agent OS. | Replay invalid JSON, negative success bodies, contradictory site lists, a pending response and explicit removal. Never add a destination from the request alone. Verify reconciliation after a restart. |
| 3. Creator v2 handoff | Review one exact master, credits and destination before approving distribution. | Pin the master digest, content and media DIDs, split revision, rights and recipient. Repeat through UI and MCP with the same actor scope. Changed bytes or recipients invalidate the approval. |
| 4. Showrunner v2 receipt | Trace the approved cut through intake and delivery. | Use a controlled tenant to prove retries are idempotent, revoked consent stops retries and queued delivery stays distinct from verified airing. |

For each journey record the starting revision, final receipt, manual handoffs and recovery steps. Preserve a private draft when a connected step fails. Measure time to the first playable export and how often the operator must re-enter metadata.
