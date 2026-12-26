<!-- SPDX-License-Identifier: MIT -->
# Plugins, Custom Shaders, Skins & Exporters

Human Creativity Studio is built around `@open-creator-studio/plugin-sdk`, exposing **7 runtime-extensible registries** with Zod-validated manifests, explicit capability permissions, JSON Schemas (`schemas/*.schema.json`), and hot-reloadable directories under `<mediaRoot>/`.

---

## 1. The 7 Open Extension Registries

1. **Engines** — Local generative audio, video, image, TTS, or stem processors.
2. **Shaders** — Custom GLSL color grading & visual passes (`.glsl` for `libplacebo` / WebGL preview).
3. **Video FX** — Declarative FFmpeg filtergraph effects (`buildFilters`).
4. **Mastering Profiles** — Custom LUFS / true-peak / stereo finishing recipes.
5. **Export Targets** — Custom delivery packagers & hardware/USB/network exporters.
6. **Skins** — Hot-reloadable UI color & typography themes (`tokens.css` variables).
7. **Stations** — Full custom workspace tabs & companion MCP action suites (like `@open-creator-studio/addon-cubicube-manager`).

---

## 2. 1-Command Scaffolding

Generate working starter templates in seconds:

```bash
pnpm run new:engine -- my-synth        # <mediaRoot>/plugins/my-synth/plugin.json
pnpm run new:shader -- film-halation   # <mediaRoot>/shaders/film-halation.glsl
pnpm run new:skin -- warm-amber        # <mediaRoot>/skins/warm-amber.json
pnpm run new:exporter -- archive-tar   # <mediaRoot>/plugins/archive-tar/
```

See working examples in [`examples/`](../examples/):
- [`examples/plugin-hello-engine/`](../examples/plugin-hello-engine/)
- [`examples/custom-shader-neon-bloom/`](../examples/custom-shader-neon-bloom/)
- [`examples/custom-skin-cyber-slate/`](../examples/custom-skin-cyber-slate/)

---

## 3. Manifest & Security Rules

Every plugin directory ships a `plugin.json` validated against [`schemas/plugin.schema.json`](../schemas/plugin.schema.json):

- **Explicit Capability Permissions:** Plugins declare only the capabilities they need (e.g., `registry:engines`, `registry:mcp`, `network:cubi`).
- **Path & Binary Safety:** Declarative engine commands run through `isAllowedEngineProgram()` and `assertPathWithinMediaRoots()` — arbitrary shell interpolation is rejected.
- **Hot Reload Endpoints:**
  - `GET /api/plugins`
  - `GET /api/shaders`
  - `GET /api/skins`

---

## 4. Sharing Your Extension

Ready to share a skin, shader, or engine with the Human Creativity Studio community?
1. Confirm `pnpm run audit:oss` passes with `SPDX-License-Identifier: MIT`.
2. Open a [**Plugin Submission**](https://github.com/Nexartis/open-creator-studio/issues/new?template=plugin_submission.yml) issue or a pull request against `examples/` or `packages/`.
