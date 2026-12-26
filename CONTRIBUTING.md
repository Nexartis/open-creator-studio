<!-- SPDX-License-Identifier: MIT -->
# Contributing to Human Creativity Studio

We welcome pull requests, bug reports, packaging improvements, custom skins, GLSL shaders, and new visual/audio engines!

Whether you are submitting a typo fix, a new `@open-creator-studio/plugin-sdk` extension, or a core NLE mastering improvement, this guide covers how the project is organized and how we verify changes.

---

## 1. Quick Local Setup

### Prerequisites
- **Node.js** `>= 22.17`
- **pnpm** `10.x`
- **FFmpeg / FFprobe** on `PATH`
- **Deno** `v2.x` (required for `pnpm run test:desktop` and the native WebView shell)

```bash
git clone https://github.com/Nexartis/open-creator-studio.git
cd open-creator-studio
pnpm install --frozen-lockfile
pnpm run doctor   # verify local environment
pnpm run dev      # starts at http://127.0.0.1:5185
```

---

## 2. Repository Map

| Path | Responsibility |
|---|---|
| `packages/plugin-sdk/` | Zod-validated `plugin.json` manifests, capability permissions & 7 open registries |
| `packages/media-engine/` | EBU R128 loudness profiles (`-9 / -12 / -14 / -23 LUFS`), mastering & QC |
| `packages/media-timeline/` | Dual-clock math, OpenTimelineIO (`.otio`) interchange & persistent Undo/Redo |
| `packages/media-generation/` | BYOK cloud clip catalog, fal input mapping & daily spend-ceiling ledger |
| `packages/platform-ports/` | Exact 10,000-bps Hamilton split allocator, RFC 8949 CBOR & C2PA 2.4 claims |
| `packages/agent-os/` | Human-Priority Co-Drive hub, single-use approvals, consent ledger & SSE replay |
| `packages/desktop-shell/` | Cross-platform media-root confinement, GPU probe & safe path guards |
| `packages/addon-cubicube-manager/` | Built-in CubiCube Manager add-on plugin (MCP actions and the CubiCubes station) |
| `src/lib/components/` | Svelte 5 Runes UI (Blank Canvas Workflow Shell, Assets Tray, Stations, Modals) |
| `src/lib/server/` | SQLite WAL persistence (Drizzle ORM), job runner, FFmpeg/AI engines, MCP actions |
| `desktop/` | Deno native WebView shell & loopback security gateway |
| `mcp/` | Unified stdio MCP server (`pnpm run mcp`) |
| `docs/` & `site/` | User/contributor documentation and GitHub Pages showcase site |

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`AGENTS.md`](./AGENTS.md) for strict hexagonal boundary rules.

---

## 3. Coding Standards & Conventions

- **SPDX Header:** Every `.ts`, `.js`, `.mjs`, `.cjs`, `.svelte`, `.glsl`, `.sh`, `.py`, and `.ps1` file under `src/`, `packages/`, `mcp/`, `scripts/`, `tests/`, `e2e/`, and `desktop/` must include `SPDX-License-Identifier: MIT` within its first 5 lines.
- **Formatting & Linting:** We use Biome (`pnpm run lint` / `pnpm run format`).
- **Hexagonal Boundaries:** Enforced by `dependency-cruiser` (`pnpm run check:boundaries`). Client files must never import `$lib/server/*` or `node:*`; workspace packages (`packages/*`) must never import `src/*`.
- **Commit Messages:** Use [Conventional Commits](https://www.conventionalcommits.org/) (e.g., `feat(timeline): ...`, `fix(ocme): ...`, `docs(readme): ...`).
- **Database Changes:** Edit `src/lib/server/db/schema.ts`, run `pnpm run db:generate`, and commit the generated SQL migration in `drizzle/`.
- **Zero Personal Paths or Secrets:** Never hardcode `/home/...`, `/Users/...`, API keys, or tokens. CI enforces `pnpm run audit:oss`.

---

## 4. Building Extensions & Plugins (1-Command Scaffolding)

You can scaffold and hot-reload custom extensions in seconds — see [`docs/PLUGINS_AND_THEMING.md`](./docs/PLUGINS_AND_THEMING.md) for full details:

```bash
pnpm run new:engine -- my-engine       # Scaffolds <mediaRoot>/plugins/my-engine/
pnpm run new:shader -- my-grade        # Scaffolds <mediaRoot>/shaders/my-grade.glsl
pnpm run new:skin -- my-theme          # Scaffolds <mediaRoot>/skins/my-theme.json
pnpm run new:exporter -- my-target     # Scaffolds an export target plugin
```

Want to submit your plugin for community discovery? Use the **Plugin Submission** issue template!

---

## 5. Verification Checklist Before Opening a PR

Use `pnpm run check:deadcode` to generate SvelteKit types and run Knip. This also runs in validation and CI. The separate playlist schema is a Drizzle entry point. FFmpeg, FFprobe, the desktop database updater, systemd, Secret Service and platform library inspectors are host utilities. Knip checks package references while Doctor and platform tests check runtime prerequisites.

Keep the [compatibility rules](docs/COMPATIBILITY.md) in new checkout and upgrade tests. When a name changes, verify agent discovery, profile lookup and the original command together.

Run the full local validation suite (matches CI across Linux, macOS, and Windows):

```bash
pnpm run validate          # audit:oss + lint + check:boundaries + check + test:unit + test:desktop
pnpm run desktop:runtime   # builds & verifies StudioRuntime
pnpm run test:e2e          # isolated Playwright E2E suite (if UI, runtime, or API changed)
```

Also ensure `docs/` or `CHANGELOG.md` (`[Unreleased]`) reflects any user-facing feature or MCP tool changes.

---

## 6. Code of Conduct & License

Participation in this project is governed by our [Code of Conduct](./CODE_OF_CONDUCT.md). By contributing, you agree that your contributions will be licensed under the MIT License in [LICENSE](./LICENSE).
