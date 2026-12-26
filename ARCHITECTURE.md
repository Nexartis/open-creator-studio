<!-- SPDX-License-Identifier: MIT -->
# Human Creativity Studio — Architecture Reference

Human Creativity Studio runs on macOS Apple Silicon, Linux ARM64 and x86_64, and Windows 11. Local editing uses SQLite and FFmpeg. A single registry exposes built-in actions and enabled plugin tools through MCP.

---

## High-Level System Architecture

```mermaid
flowchart TD
    subgraph UI["Frontend (Svelte 5 Runes + Tailwind v4)"]
        BC["Blank Canvas Workflow Shell + Assets Tray (Local | OCME Cloud)"]
        S1["Station 1 · Model Lab (+ Optional BYOK Cloud Video)"]
        S2["Station 2 · Timeline & OTIO"]
        S3["Station 3 · Audio & Mastering"]
        S4["Station 4 · 10,000-bps Splits"]
        S5["Station 5 · OCME & Multi-Showrunner Publish"]
        S6["Plugin Station · CubiCubes Manager"]
        CD["Agent OS Co-Drive Rail (SSE Replay)"]
    end

    subgraph GW["Security Gateway & Middleware"]
        DENO["Deno Desktop Gateway (Host/Origin Guard)"]
        HOOKS["SvelteKit hooks.server.ts (requestId, JSONL Logger, Loopback Guard)"]
    end

    subgraph CORE["Unified Action & Job Plane"]
        MCP_HTTP["Streamable HTTP /api/mcp"]
        MCP_STDIO["Stdio mcp/server.ts"]
        ACTIONS["Shared action registry with built-in and plugin tools"]
        JOBS["SQLite Job Runner (GPU=1, FFmpeg=2, runtime_locks)"]
    end

    subgraph EXT["@open-creator-studio/plugin-sdk (7 Open Registries)"]
        REG["Engines · Shaders · VideoFX · Mastering · Exporters · Skins · Stations"]
    end

    subgraph DATA["Persistence & Native Media"]
        DB["Drizzle ORM + SQLite WAL (CAS Revisions, Project Events)"]
        FF["FFmpeg / VideoToolbox / VA-API / NVENC / libplacebo GLSL"]
        KEY["OS Keyring (Keychain / secret-tool / Windows DPAPI)"]
    end

    UI --> DENO --> HOOKS
    HOOKS --> MCP_HTTP --> ACTIONS
    MCP_STDIO --> ACTIONS
    HOOKS --> JOBS
    ACTIONS --> JOBS
    ACTIONS --> REG
    JOBS --> FF
    JOBS --> DB
    ACTIONS --> DB
    ACTIONS --> KEY
```

---

## Hexagonal Package Boundaries

Enforced automatically by `.dependency-cruiser.cjs` (`pnpm run check:boundaries`):

1. **`packages/*` (Pure Domain & Port Layer):** Zero imports from `src/*`, acyclic, strict TypeScript (`tsconfig.json` per package).
   - `@open-creator-studio/plugin-sdk` — Zod manifests (`plugin.json`), capability permissions, 7 open registries, safe directory loader.
   - `@open-creator-studio/media-engine` — Canonical EBU R128 loudness profiles (`club-dj`, `social-punch`, `web-release`, `broadcast-tv`).
   - `@open-creator-studio/media-generation` — Optional BYOK cloud video catalog (`Kling 3 Pro`, `Veo 3.1 Fast`, `Wan 3`, `LTX 2.3 Pro`), fal input mapping, and daily spend-ceiling ledger.
   - `@open-creator-studio/media-timeline` — Dual-clock math, OpenTimelineIO (`Timeline.1`) JSON export/import, bounded `UndoRedoManager`.
   - `@open-creator-studio/platform-ports` — Exact 10,000-bps Hamilton split allocator (`./split-sheet` browser-safe export), RFC 8949 CBOR, C2PA claims.
   - `@open-creator-studio/agent-os` — Human-Priority Law, single-use argument-bound approvals, consent ledger, bounded SSE ring buffer (`Last-Event-ID`).
   - `@open-creator-studio/desktop-shell` — Cross-platform media-root confinement, safe path segments, GPU acceleration detection.
   - `@open-creator-studio/addon-cubicube-manager` — Built-in add-on plugin providing CubiCube fleet hydration, Pegasus deploy, domain/URL forwarding, and MCP tools.
2. **`src/lib/studio/` & `src/lib/skins/` (Client-Safe Shared Layer):** Zero `node:*` or `$lib/server/*` imports. Houses shared DTOs (`dto.ts`), reactive hot-skin store, and pure UI formatters.
3. **`src/lib/server/` (Server Adapters & Infrastructure):** Drizzle SQLite persistence, FFmpeg & local AI process runners (`SIGTERM → 5s → SIGKILL`), OS keyring adapters, structured secret-redacting JSONL logger, and unified MCP registry.

---

## Persistence & Concurrency (Drizzle ORM + SQLite WAL)

- [Studio schema](src/lib/server/db/schema.ts) defines the main SQLite database. [Playlist decisions](src/lib/server/db/playlist-review-schema.ts) use a separate ledger with [their own Drizzle config](drizzle.playlist.config.ts). A cold receipt lookup must not create a ledger or migrate a database.
- **Durability Pragmas:** `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=NORMAL`, `temp_store=MEMORY`, with automatic pre-migration backups (`studio.db.pre-migrate-*.bak`) and clean `wal_checkpoint(TRUNCATE)` on shutdown.
- **Optimistic Concurrency (CAS):** Project & timeline updates use transactional `WHERE id = ? AND revision = ?` checks returning `409 Conflict` on stale writes, while render receipts patch only `lastMasterPath` without overwriting concurrent edits.
- **Undo / Redo:** Timeline mutations append inverse snapshots into `project_events`, powering persistent `POST /api/timeline/undo` and `POST /api/timeline/redo` (`Ctrl+Z` / `Ctrl+Shift+Z`).

---

## Security & Privacy Model

- **Loopback-Only Transport:** Server binds strictly to `127.0.0.1`. Both `desktop/main.ts` and `src/hooks.server.ts` reject DNS-rebinding `Host` headers, cross-port `Origin` headers, and cross-site mutations (`403`).
- **SSRF & Path Confinement:** Outbound fetches pass `assertSafeOutboundUrl()` (blocking link-local, metadata, and private RFC 1918 hosts unless explicitly loopback-scoped). Media reads/writes pass `assertPathWithinMediaRoots()` after `realpathSync` symlink resolution.
- **Zero Secrets in Argv or Logs:** API keys and tokens are written via stdin to macOS Keychain (`security -i`), Linux Secret Service (`secret-tool`), or Windows DPAPI (`ProtectedData`), and redacted from all structured JSONL logs.

## Display names and machine identifiers

[Human Creativity Studio compatibility](docs/COMPATIBILITY.md) documents which names appear in launcher paths, saved profiles and agent protocols. The [agent identity](packages/agent-os/src/agent-identity.ts) supplies the display label and canonical IDs. Consult the running tool manifest for counts because installed add-ons can change the registry.

The [private sponsor check](docs/SPONSOR_BRIEFS.md) compares the selected bytes and placement locally. It creates no agency membership, order or broadcast authorization. A [Bezz decision](docs/playlist-review.md) belongs to the original selection and local ledger. External acknowledgement requires separate confirmation.
