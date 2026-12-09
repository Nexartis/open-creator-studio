<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes to **Open Creator Studio** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Drizzle ORM + SQLite WAL Persistence:** 15-table relational schema (`projects`, `scenes`, `project_splits`, `timelines`, `studio_jobs`, `project_events`, `agent_receipts`, `runtime_locks`, and more), versioned SQL migrations in `drizzle/`, pre-migrate backups, optimistic CAS revisions, and safe orphan media GC.
- **Unified 49-Tool MCP Registry:** Single Zod-typed `defineAction(...)` registry serving both stdio (`mcp/server.ts`) and Streamable HTTP (`/api/mcp`) with automatic JSON Schema generation, authority tiers, and SQLite audit receipts.
- **Plugin SDK & 7 Open Extension Registries (`@open-creator-studio/plugin-sdk`):** Zod-validated `plugin.json` manifests, explicit capability permissions, filesystem discovery for plugins (`<mediaRoot>/plugins/`), custom GLSL shaders (`<mediaRoot>/shaders/`), custom JSON skins (`<mediaRoot>/skins/`), and `/api/plugins`, `/api/skins`, `/api/shaders` endpoints.
- **OpenTimelineIO (`.otio`) Interchange & Persistent Undo/Redo:** Export/import `Timeline.1` JSON via `GET/POST /api/timeline/otio` and SQLite-backed `POST /api/timeline/undo` + `POST /api/timeline/redo` (`Ctrl+Z` / `Ctrl+Shift+Z`).
- **Async Job Queue & SSE Replay:** SQLite-backed `studioJobRunner` with bounded concurrency lanes (`gpu=1`, `ffmpeg=2`), `AbortController` cancellation (`/api/jobs`), cross-process `runtime_locks`, and `Last-Event-ID` ring-buffer replay on `/api/local/agent-os/stream`.
- **Full Windows 11 Support:** Windows DPAPI keyring backend, portable `node.exe` SHA-256 staging, `where.exe` binary discovery, PowerShell removable drive detection, and self-contained Windows 11 ZIP packaging (`pnpm run package:windows`).
- **Vibe-Coder & Contributor DX:** `AGENTS.md`, `ARCHITECTURE.md`, `pnpm run doctor`, `pnpm run new:{engine,shader,skin,exporter}` scaffolder, JSON Schemas (`schemas/*.schema.json`), Biome linting, `dependency-cruiser` boundary gates, and Knip dead-code analysis.

### Security
- Hardened Deno desktop gateway & SvelteKit `hooks.server.ts` against DNS-rebinding `Host` headers, cross-port `Origin` requests, and cross-site mutations.
- Added SSRF outbound URL guard (`net-guard.ts`), SVG XML escaping, strict media-root confinement on USB export & rendering, and trusted-origin gating on Cubi token forwarding.
- Isolated unit tests and Playwright E2E runs into disposable temp sandboxes so tests never read or mutate user studio data.
