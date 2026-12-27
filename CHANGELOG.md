<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes to **Human Creativity Studio** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Review [domain registration and future renewal](docs/MCP_AND_AGENTS.md#registering-a-domain) separately. When CubiCube offers renewal terms, the Co-Drive prompt starts with renewal unchecked. Only the person reviewing the purchase can opt in.

- Show overlong entries in the advertising worksheet and hold the review until corrected. Pasting a long supplier version or permission reference no longer records a shortened value.

- Preserve unrelated profile settings when changing the Creator site in the Windows bundle or source installer. Quick-start commands leave pairing unchanged.

- Use Human Creativity Studio in Vela discovery, plugin descriptions, installer help and the developer guides. Keep the [existing machine identifiers](docs/COMPATIBILITY.md).
- Remove the unused launch reel, unused internal helpers and the ignored `gatewayUrl` option on the internal Creator publish-target client. Publishing still uses the paired Creator site.
- Check for unused files, exports and dependencies in local validation and CI. The check generates SvelteKit types for clean checkouts.

- Use Human Creativity Studio across the dashboard, desktop titles and agent handoff. Existing package names and project locations stay the same.
- Choose the CH01 sponsor target to measure a finished export. Compare local reports for supplied masters and check playback against the intended placement in [Sponsor brief](docs/SPONSOR_BRIEFS.md).
- Check the [local Bezz receipt](docs/playlist-review.md) with the original selection after an interrupted reply or restart. Looking up a result does not repeat the decision.

- Preview a supplied MP4 or WebM privately, compare a saved Sponsor check and review the supplier’s version. Check expiry for each permission on both supplied and rendered cuts.
- Leave unavailable loudness and peak measurements empty in new timeline sidecars.
- Keep one active standalone Linux Chromium session per profile. Use the file picker to select media explicitly. Start URL overrides are limited to the local Studio home page.

- Compare contributing files and import evidence around a render and before automatic attribution of a new Studio master. Changed inputs and ambiguous matches stop automatic attribution.
- Prepare a private [CH01 advertising worksheet](docs/SPONSOR_BRIEFS.md). Check picture, recording and composition separately. No permissions are issued or sent.
- Find Human Creativity Studio by either name in updated Linux menu entries. Existing launcher and profile paths remain unchanged.

- Review a local timeline master’s picture and sound cues in the editor. Compare the planned cut with measured stream lengths and draft a permission request privately.
- Calculate attribution for newly rendered Studio masters with render timing, including dissolves and the end of the picture. Muted, late and unused imports no longer receive credit on these masters. Conflicting source bounds or ambiguous import matches stop automatic attribution.

- Use the Human Creativity Studio display name throughout the launch and editing interface. Existing project storage, package names, Vela and export identifiers stay unchanged.
- Choose a [local CH01 sponsor brief](docs/SPONSOR_BRIEFS.md) manually or from a production brief JSON file. The cut choice stays in memory for the current window. Launch uses bundled fonts without a web font request.

- Import video on V2 and text tracks alongside captions without losing footage. Timeline renders release their project lock even when scratch directory setup or cleanup fails.
- Check Vela presence with `studio_door_status` and submit requests with `studio_door_request_approval`. For delegated approval updates, `studio_codrive_wait_signal` reports only the event type, sequence number and timestamp. Only the operator receives a signed grant.
- After restarting Studio, submit the original pending playlist review again under the same identity and privacy tier. Completed decisions remain final. The private playlist ledger keeps its own Drizzle journal without storing playlist contents or file paths.

## [0.5.0] - 2026-12-23

### Editing and delivery

- Create songs locally, compare cuts and review individual agent edits in the Collab editing room (#85). Returning to a project preserves drafts while showing newly finished renders.
- Preview a Creator Cubi homepage and verify a reserved subdomain (#82, #83). Large media uploads stream and refresh expiring multipart URLs (#81).
- Review cloud video jobs, recover interrupted work and check provider access (#84). Vivix discovery stays read-only. Cloud generation and timeline writes require separate decisions.

### Safety and maintenance

- Keep the editor and execution gate in sync for actions requiring individual approval. Bound image reads to the verified file and restrict desktop gateway profiles to a single source.
- Update the MCP SDK, Svelte toolchain and release actions (#86, #87, #88, #90). TypeScript remains at 6.0.3 because 7.1.2 failed component checks on every CI platform (#89).
- Integrate through `dev` and publish from `prod`. Use the same branch for showcase links and release artifacts.

### Added
- **Creator v2 verification.** Check the deployed homepage and pair the exact origin of an owned release or a completed first fork with individual Co-Drive approval. Read registration and callback matches separately from payment account status. Empty starters can report owner inventory and split validation before a work exists. See [the agent guide](docs/AGENT_CUBICUBES.md#pair-a-completed-creator-v2-fork).
- **Verified CubiCube Source Delivery, OCME Verification & Starter Forks (`#72`):** Added verified source delivery (`cubicube_account_inventory`, Pegasus preview cancellation and active-release provenance), read-only `studio_verify_ocme_release` metadata verification, Evolvables storefront seller tools (`cubicube_get_evolvable`, `cubicube_submit_evolvable`, `cubicube_store_summary`, `cubicube_store_inbox`, `cubicube_store_request`, `cubicube_store_reply`), approved Creator v2 starter fork tools (`cubicube_prepare_platform_subdomain`, `cubicube_preview_evolvable_fork`, `cubicube_fork_evolvable`), read-only diagnostic CLI (`scripts/check-cubicube.mjs`), and `docs/AGENT_CUBICUBES.md` — expanding the unified MCP registry to `132` tools (`100` built-in + `32` CubiCube Manager add-on).
- **First-Party Studio License Code (`#71`):** Allowed `OCME-STUDIO-ORIGINAL` and `first_party_studio_custodian` in origin attribution and C2PA provenance validation.
- **Bilingual Private App Builds & Shared Review Controls (`#69`, `#70`):** Added bilingual private Dev build setup guidance, shared review protections, `cubicube_get_dev_review`, `CubiCubeDevReview.svelte`, and Playwright E2E coverage.
- **CubiCube DNS Record & Preview-Ticket MCP Tools (`#62`):** Added `cubicube_list_dns_records`, `cubicube_create_dns_record`, `cubicube_delete_dns_record`, and `cubi_code_preview_ticket` with strict validation and auth hardening.
- **Media Intelligence, Archive Indexing & Modular Series Pipeline (`#61`):** Added `@open-creator-studio/media-intelligence`, local archive indexing/search (`studio_archive_*`), modular series creation/assembly/batch publishing (`studio_series_*`), captions/OTIO support, and multi-ingredient C2PA provenance.

### Fixed & Security
- **Owned Apex Domain Resolution (`#68`):** Resolved owned apex `domainId` before starting CubiCube Build Flow sessions.
- **Cubi-Bridge Isolation & MCP Session Semantics (`#65`):** Isolated `cubi-bridge` planes, enforced fail-closed probes, and hardened MCP session lifecycle handling.
- **Co-Drive DomainId Scope Matching & `controlPlaneUrl` Pinning (`#63`):** Enabled `domainId`-authoritative Co-Drive scope matching and pinned omitted `controlPlaneUrl` arguments on scoped control-plane actions to the authorized scope origin.

### Maintenance & Docs
- **Roadmap Sync, Allowed-Domains Cleanup & Dependency Updates (`#60`, `#64`, `#66`, `#67`):** Documented shipped post-`v0.4.0` changes in `ROADMAP.md` (`#60`), removed deprecated `kraken.helixpods.ai` from CubiCube Manager `allowedDomains` (`#64`), bumped `softprops/action-gh-release` to `3.0.6` (`#66`), and updated dev-tooling dependencies (`#67`).

## [0.4.0] - 2026-12-13

### Added
- **Active Tasks Sidebar Tracker (`#40`):** Live Active Tasks sidebar panel with click-to-jump focus across pending approvals, agent turns, builds, and rendering jobs.
- **25 fal.ai Video Models & OCME Cloud Previews (`#42`):** Expanded optional BYOK cloud video generation catalog to 25 models with inline Generate Media picker, OCME Cloud thumbnails, and hover video previews.
- **Cubicube Custom Domain Subdomains & MCP Sync Launcher (`#45`):** Added `prepareCustomDomainSubdomain`, `listDomainSubdomains`, and `enableDomainWww` in `@open-creator-studio/addon-cubicube-manager`, alias forwarding, flat domain search, and `scripts/run-mcp.mjs` (`svelte-kit sync` preflight).

### Fixed & Security
- **fal.ai Spend Guard & Linked-Folder Canonicalization (`#47`):** Enforced spend ceilings cleanly on extended/custom fal.ai presets and canonicalized symlinked paths in linked-folder containment checks.
- **Creator Cubi Showrunner Publishing (`#44`):** Routed Showrunner publish targets through Creator Cubi and enforced strict DID validation.
- **Showcase Polish (`#43`, `#46`):** Omitted empty `src` on the hidden lightbox image and added canonical metadata in `site/index.html`.

## [0.3.0] - 2026-12-12

### Added
- **Blank Canvas Workflow Shell & Assets Tray (`#25`):** Minimalist workflow-first workspace with collapsible Tools sidebar, Common Workflows drawer, top-right Assets Tray (`Local` | `OCME Cloud`), 1-step BYOK model auto-discovery, `Connect Cubi` modal (`Manage & Customize` + auto-polling Sentinel login), multi-Showrunner batch dispatch (`studio_batch_publish_showrunners`), and optional BYOK fal cloud video (`CloudVideoPanel` + `studio_generate_cloud_clip`).
- **Direct Showrunners, Auto-Cut & OCME Cloud Infinite Scroll (`#36`):** Formalized zero-reupload `Send Album / Playlist to Showrunners` (`siteDids` fix + collection/release pickers), direct `Edit / Auto-Cut First` BT.709 clip assembly with inline `<video>` preview, 200-release OCME snapshot fetches, and `IntersectionObserver` infinite scroll in the Assets Tray.
- **ACE-Music V1 Flash & 15-Model Registry (`#26`):** Integrated ACE-Music V1 Flash local music generation engine and timeline MCP actions, expanding the curated open-weight catalog to 15 models.
- **V5 Kinetic Compositor Resilience (`#24`):** Added 15 fps default director cut preset, async job progress reporting, libplacebo capability fallback, and cross-platform Chromium detection.
- **Agentic CubiCube & Studio Sync MCP Tools (`#27`, `#28`, `#29`):** Added domain search/purchase/URL-forward, Build Flow, Pegasus deploy, `cubi_code_status` / HITL-gated `cubi_code_rollback`, and `studio_sync_*` MCP actions (expanding the unified MCP registry to `103` tools: `89` built-in + `14` CubiCube add-on).
- **Public Showcase & Contributor Docs:** Added `ROADMAP.md`, `SUPPORT.md`, `.github/ISSUE_TEMPLATE/config.yml`, Getting Started / MCP & Agents / Plugins & Theming guides in `docs/`, and the static GitHub Pages showcase site in `site/`.

### Security & Maintenance
- **PR #25 Follow-Up Security Hardening (`#31`):** Added bounded manual redirect SSRF re-validation on cloud-clip downloads, full secret redaction, unambiguous-only API key prefix auto-detection (eliminating multi-provider key probing), and `lstatSync` symlink/size guards on auto-pair bootstrap files.
- **Auth & Nonce Boundaries (`#27`) & OCME Brand Standardization (`#30`):** Hardened auth/nonce boundaries in `cubicube-manager` and standardized OCME expansion to **Open Commercial Media Ecosystem**.
- **Tooling & Hygiene (`#32`, `#37`+):** Resolved all Biome lint warnings, removed SvelteKit's `config_option_deprecated_alias` warning via Vite `resolve.alias`, removed unused `StudioHeader.svelte`, cleaned `knip.json` workspace config, updated `REUSE.toml` `OFL-1.1` overrides for `site/fonts/**`, pinned `@types/node` to Node 22 LTS, and updated dev dependencies (`@sveltejs/kit@3.5.2`, `svelte@5.60.2`, `vite@8.4.2`, `vitest@5.1.2`, `@types/better-sqlite3@9.6.0`).

## [0.2.2] - 2026-12-11

### Added
- **Release & Packaging Parity:** Aligned `package.json`, `PKGBUILD`, `StudioRuntime`, and `release.yml` version verification so release tags, artifact filenames, and `/api/health` always match; added `NOTICE`, Start Menu/Desktop shortcuts, strict `-CubiUrl` validation, and `uninstall.ps1` to Windows 11 bundles.
- **Open-Source Contributor Polish:** Added `.env.example` (with source ZIP allowlisting), `THIRD-PARTY-NOTICES.md`, prerequisites and Creator Cubi v2 pairing docs in `README.md`, and aligned `CONTRIBUTING.md` checks with CI.

### Fixed
- Aligned macOS codesigning/notarization environment variable names between `.github/workflows/release.yml` and `packaging/macos/build-dmg.sh`.
- Corrected MCP tool count documentation across docs (`81` tools: `74` built-in + `7` CubiCube Manager add-on) and resolved all Biome lint warnings.

## [0.2.1] - 2026-12-10

### Added
- **1-Click Cubi AEAD Pairing & OAEI Security Hardening:** Ephemeral AES-256-GCM pairing handoff via loopback `#fragment`, Streamable HTTP `/api/mcp` (`2025-06-18`), WebMCP discovery, and workspace sync (`cubi_code_promote_preview`).
- **Studio Arsenal & Mastering QC:** 14-model open-weight registry, Audio AI Suite, 10 V5 Director Presets, `engines.d` runner, and Master QC.

## [0.2.0] - 2026-12-09

### Added
- **Self-Contained Cross-Platform Installers:** Portable Node.js bundling for macOS Apple Silicon (`.dmg`), Linux/Omarchy (`ARM64` & `x86_64` `.tar.gz` + `PKGBUILD`), Windows 11 (`.zip`), and reproducible MIT source archives.

## [0.1.0] - 2026-12-08

### Added
- **Drizzle ORM + SQLite WAL Persistence:** 15-table relational schema (`projects`, `scenes`, `project_splits`, `timelines`, `studio_jobs`, `project_events`, `agent_receipts`, `runtime_locks`, and more), versioned SQL migrations in `drizzle/`, pre-migrate backups, optimistic CAS revisions, and safe orphan media GC.
- **Unified 81-Tool MCP Registry:** Single Zod-typed `defineAction(...)` registry serving both stdio (`mcp/server.ts`) and Streamable HTTP (`/api/mcp`) with automatic JSON Schema generation, authority tiers, and SQLite audit receipts.
- **Plugin SDK & 7 Open Extension Registries (`@open-creator-studio/plugin-sdk`):** Zod-validated `plugin.json` manifests, explicit capability permissions, filesystem discovery for plugins (`<mediaRoot>/plugins/`), custom GLSL shaders (`<mediaRoot>/shaders/`), custom JSON skins (`<mediaRoot>/skins/`), and `/api/plugins`, `/api/skins`, `/api/shaders` endpoints.
- **OpenTimelineIO (`.otio`) Interchange & Persistent Undo/Redo:** Export/import `Timeline.1` JSON via `GET/POST /api/timeline/otio` and SQLite-backed `POST /api/timeline/undo` + `POST /api/timeline/redo` (`Ctrl+Z` / `Ctrl+Shift+Z`).
- **Async Job Queue & SSE Replay:** SQLite-backed `studioJobRunner` with bounded concurrency lanes (`gpu=1`, `ffmpeg=2`), `AbortController` cancellation (`/api/jobs`), cross-process `runtime_locks`, and `Last-Event-ID` ring-buffer replay on `/api/local/agent-os/stream`.
- **Full Windows 11 Support:** Windows DPAPI keyring backend, portable `node.exe` SHA-256 staging, `where.exe` binary discovery, PowerShell removable drive detection, and self-contained Windows 11 ZIP packaging (`pnpm run package:windows`).
- **Vibe-Coder & Contributor DX:** `AGENTS.md`, `ARCHITECTURE.md`, `pnpm run doctor`, `pnpm run new:{engine,shader,skin,exporter}` scaffolder, JSON Schemas (`schemas/*.schema.json`), Biome linting, `dependency-cruiser` boundary gates, and Knip dead-code analysis.

### Security
- Hardened Deno desktop gateway & SvelteKit `hooks.server.ts` against DNS-rebinding `Host` headers, cross-port `Origin` requests, and cross-site mutations.
- Added SSRF outbound URL guard (`net-guard.ts`), SVG XML escaping, strict media-root confinement on USB export & rendering, and trusted-origin gating on Cubi token forwarding.
- Isolated unit tests and Playwright E2E runs into disposable temp sandboxes so tests never read or mutate user studio data.
