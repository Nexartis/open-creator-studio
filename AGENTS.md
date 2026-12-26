<!-- SPDX-License-Identifier: MIT -->
# AGENTS.md — Human Creativity Studio Playbook for AI Agents & Vibe Coders

Human Creativity Studio is an **MIT-licensed, local-first cross-platform desktop media studio** (macOS Apple Silicon, Linux/Omarchy ARM64 & x86_64, Windows 11) built with **SvelteKit 3 + Svelte 5 Runes + Drizzle ORM (SQLite WAL) + FFmpeg + Deno Desktop + Unified MCP**.

---

Read [compatibility rules](docs/COMPATIBILITY.md) before editing the product name, profiles, external IDs or release assets.

## 1. Essential Commands (Run Before Every Commit)

```bash
pnpm run doctor             # Verify Node >=22.17, FFmpeg HW encoders, keyring, media root & runtime
pnpm run audit:oss          # Enforce MIT SPDX headers, zero personal paths, zero secrets
pnpm run lint               # Biome lint across src/, packages/, mcp/, scripts/, tests/, e2e/
pnpm run check:boundaries   # dependency-cruiser hexagonal & client/server boundary gate
pnpm run check:deadcode     # Verify entry points, dependencies and internal exports
pnpm run check              # svelte-kit sync + svelte-check (0 errors, 0 warnings)
pnpm run test:unit          # Vitest unit suite (isolated temp DBs — never touches user data)
pnpm run test:desktop       # Deno typecheck + desktop gateway security tests
pnpm run desktop:runtime    # Build & verify self-contained StudioRuntime (6/6 shaders + Drizzle SQL)
pnpm run test:e2e           # Isolated Playwright E2E suite against packaged StudioRuntime
```

> **Shortcut:** `pnpm run validate` runs `audit:oss` + `lint` + `check:boundaries` + `check:deadcode` + `check` + `test:unit` + `test:desktop`.
> **Important:** `playwright.config.ts` serves `desktop/package/runtime/build/index.js` via `scripts/e2e-webserver.mjs`. Always run `pnpm run desktop:runtime` before `pnpm run test:e2e` after source edits.

---

## 2. Architecture Rules (Enforced by CI)

1. **SPDX License Header Required:** Every `.ts`, `.js`, `.mjs`, `.cjs`, `.svelte`, `.glsl`, `.sh`, `.py`, and `.ps1` file under `src/`, `packages/`, `mcp/`, `scripts/`, `tests/`, `e2e/`, `desktop/` MUST begin with `SPDX-License-Identifier: MIT` within the first 5 lines.
2. **Strict Client / Server Boundary:**
   - Browser code (`src/lib/components/`, `src/lib/studio/`, `src/lib/skins/`) MUST NEVER import from `$lib/server/*` or `node:*`.
   - Put shared client-safe DTOs in `src/lib/studio/dto.ts`.
   - Use browser-safe workspace subpaths such as `@open-creator-studio/platform-ports/split-sheet`.
3. **Workspace Package Imports Only:** Never write relative `../../packages/*` imports. Always import via `@open-creator-studio/*` workspace names.
4. **Workspace Packages Stay App-Agnostic:** Code inside `packages/*` MUST NEVER import from `src/*` and MUST stay acyclic.
5. **Single Source of Truth:**
   - **Database Schema:** `src/lib/server/db/schema.ts` + Drizzle SQL migrations in `drizzle/`. Never add ad-hoc `CREATE TABLE` DDL outside Drizzle.
   - **MCP tools and add-ons:** Define every action ONCE in `src/lib/server/actions/creative-actions.ts`, `src/lib/server/actions/archive-actions.ts`, `src/lib/server/actions/series-actions.ts`, `src/lib/server/actions/sync-actions.ts`, `src/lib/server/agent-os/studio-actions.ts`, or an add-on plugin using `defineAction(...)` with a Zod schema. Both stdio (`mcp/server.ts`) and Streamable HTTP (`/api/mcp`) inherit it automatically.
   - **Mastering Loudness Profiles:** `packages/media-engine/src/loudness.ts` (`CANONICAL_MASTERING_PROFILES`).
   - **Extension Registries:** `packages/plugin-sdk/src/registries.ts` wired via `src/lib/server/plugins/registry.ts`.
6. **Security Invariants:**
   - Loopback-only binding (`127.0.0.1`), Host/Origin checks on `/api/*` and `/api/mcp` (`src/hooks.server.ts`, `desktop/main.ts`).
   - All media file paths MUST pass `assertPathWithinMediaRoots(...)`.
   - All outbound URLs MUST pass `assertSafeOutboundUrl(...)` (blocks SSRF to private/metadata IPs).
   - Never pass secrets in CLI argv — pass via stdin to OS keyrings (`src/lib/server/keyring.ts`).
   - All SQLite writes requiring concurrency safety use Drizzle transactions + CAS (`expectedRevision`).

---

## 3. One-Step Extension Recipes

| Want to add… | Command or File |
|---|---|
| **Custom GLSL Shader** | `pnpm run new:shader -- my-grade` (drops into `<mediaRoot>/shaders/my-grade.glsl`, live at `GET /api/shaders`) |
| **Custom Studio Skin** | `pnpm run new:skin -- my-theme` (drops into `<mediaRoot>/skins/my-theme.json`, live at `GET /api/skins`) |
| **Custom Local Engine Plugin** | `pnpm run new:engine -- my-engine` (scaffolds `<mediaRoot>/plugins/my-engine/plugin.json`, live at `GET /api/plugins`) |
| **Custom Export Target Plugin** | `pnpm run new:exporter -- my-target` (scaffolds exporter plugin manifest + entrypoint) |
| **New Video FX Filter** | Call `studioRegistries.videoFx.register({ id, label, description, source: 'plugin', buildFilters })` |
| **New MCP Action / Co-Drive Tool** | Add one `defineAction({...})` entry in `src/lib/server/actions/creative-actions.ts` (or call `registerStudioAction(...)`) |
| **New DB Table / Column** | Edit `src/lib/server/db/schema.ts`, run `pnpm run db:generate`, commit `drizzle/*.sql` |

---

## 4. Directory Map

- `packages/plugin-sdk/` — Zod plugin manifests, capability permissions, 7 open registries & filesystem plugin loader
- `packages/media-engine/` — Canonical loudness profiles (`-9 / -12 / -14 / -23 LUFS`), 2-pass loudnorm & QC helpers
- `packages/media-generation/` — Optional BYOK cloud video catalog (`fal`), input mappers & daily spend-ceiling ledger
- `packages/media-timeline/` — Dual-clock timeline math, OpenTimelineIO (`.otio`) interchange & undo/redo command history
- `packages/platform-ports/` — Pure Hamilton 10,000-bps split allocator (`./split-sheet`) & C2PA/CBOR ports
- `packages/agent-os/` — Human-Priority Co-Drive session hub, SSE ring-buffer replay, consent ledger, telemetry
- `packages/desktop-shell/` — Media-root confinement, hardware acceleration probe, safe path segment guards
- `packages/addon-cubicube-manager/` — Built-in CubiCube fleet, Pegasus deploy, domain/DNS/forwarding, storefront & MCP tools
- `src/lib/server/db/` — Drizzle ORM schema and migrations, WAL connection manager, atomic filesystem writes
- `src/lib/server/http/api.ts` + `src/hooks.server.ts` — Composed requestId, structured JSONL logging, loopback guard, standardized Zod error envelopes
- `src/lib/server/job-runner.ts` — SQLite-backed async job queue (`gpu=1`, `ffmpeg=2`) + cross-process `runtime_locks`
- `desktop/` — Deno native desktop window & reverse-proxy security gateway
- `packaging/` — macOS `.dmg` (inside-out signing + entitlements), Linux `.tar.gz`, Arch `PKGBUILD`, Windows 11 `.zip` + PowerShell launcher
