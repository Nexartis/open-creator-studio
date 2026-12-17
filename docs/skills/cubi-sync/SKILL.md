<!--
  SPDX-FileCopyrightText: 2026 Nexartis, LLC
  SPDX-License-Identifier: MIT
-->
---
name: cubi-sync
description: Zero-dev-env local code sync & isolated preview workflow for CubiCube sites (managed_core_cubi and universal_app). Works with Antigravity, Claude Code, Codex, OpenCode, and Pi without installing git, node, pnpm, or wrangler locally.
---

# CubiCube Zero-Dev-Env Local Code Sync (`cubi-sync`)

Use this skill when a creator wants to customize their CubiCube website, add images/media, or build a custom full-stack Cloudflare Worker / static app locally — **without requiring any local dev environment (`git`, `node`, `pnpm`, or `wrangler`)**.

## Security & Operator Rules (Non-Negotiable)

1. **Cubi-Scoped Token Only (`cubi_dev_...`) or Paired Operator Sentinel JWT:** Never ask the user for raw Cloudflare API keys. Use a domain-pinned `cubi_dev_...` token minted from `cubicube.com` → **Local Workspace Sync** (or exchanged via `POST /api/v1/workspace/exchange`), or an authenticated Operator Sentinel Bearer session from `cubicube_connect`.
2. **Mandatory Operator HITL & Hash Pinning on Production Promotion:** Preview operations use `source:read`, `assets:upload`, `preview:deploy`, and `diagnostics:read`. Production promotion (`POST /api/v1/workspace/:domainId/previews/:previewId/promote`) accepts a logged-in `cubicube.com` browser session, an Operator Sentinel Bearer JWT, or a `cubi_dev_...` token explicitly minted with `prod:promote`, and requires exact `artifactSha256` pinning plus `alwaysConfirm` (`operator_confirm`) HITL approval when called via `cubi_code_promote_preview`. For managed sites check `cubi_code_status` first. Pegasus uses the server-selected base revision for a managed overlay. Compare that SHA with the intended deployment before submitting edits. If they differ, reconcile the tenant’s deployment record or use an isolated test tenant.
3. **Respect the Two-Track Boundary:**
   - `managed_core_cubi`: The pinned tenant’s `customizablePages` list controls which paths accept edits. Protected and platform paths remain excluded. Local validation alone cannot verify this server-side list. NEVER modify `src/hooks.server.*`, `src/lib/server/**`, `src/lib/auth/**`, `src/lib/db/**`, `+*.server.ts`, `+server.ts`, `drizzle/**`, `wrangler.*`, or `cube.jsonc`.
   - `universal_app`: Zero platform bindings at runtime — build anything supported by our 7-stack auto-detect CI (`static`, `vite-spa`, `vite-cloudflare`, `nextjs-opennext`, `astro`, `node-worker`, `python-worker`). Still NEVER submit `wrangler.*`, `.npmrc`, or `.git/`.
4. **Zero-Rebuild Media Shortcut (Core Cubi V2):** If the creator only wants to swap or upload site/gallery images on a live Core Cubi V2 without changing code, upload directly via `PUT /api/workspace/renditions` on their live Cubi instead of running a build.

## Recommended Workflow (Via Open Creator Studio MCP)

When connected to Open Creator Studio's MCP server (`/api/mcp` or stdio `mcp/server.ts`), follow these five steps:

1. **Pull workspace locally** (auto-creates a `.snapshots/` backup and `_context/CUBI_AGENT_GUIDE.md`):
   - Call `cubi_code_pull({ domainId, agentToken })`
   - Read `_context/CUBI_AGENT_GUIDE.md` inside the returned `workspaceDir` before editing.
2. **Edit files & drop images/media** directly in `workspaceDir` (binary files up to **25 MiB** are automatically deduplicated via SHA-256 R2 Content-Addressed Storage).
3. **Validate locally before uploading**:
   - Call `cubi_code_validate({ workspaceDir })`
   - Fix any boundary, case-collision, or `package.json` errors immediately.
4. **Push to isolated private preview**:
   - Call `cubi_code_push_preview({ workspaceDir, agentToken })`
   - Confirm dispatch succeeded or identify the existing preview. Before review, check the resulting base revision and artifact digest.
   - Poll `cubi_code_preview_status({ domainId, previewId, agentToken })` until `status` is `"ready"` or `"failed"`.
   - If `"failed"`, inspect `diagnostics.errors`, fix locally, and re-push (respecting the 30-second cooldown and 5-failure circuit breaker).
5. **Approve & promote to live (Operator HITL + SHA-256 Pinning)**:
   - Share the `previewUrl`, `previewId`, and `artifactSha256` with the creator/operator.
   - Either have them click **"Approve & promote to live"** on `cubicube.com` or invoke `cubi_code_promote_preview({ domainId, previewId, artifactSha256, agentToken })`, which always pauses for explicit operator confirmation (`operator_confirm`) even in autopilot mode.

## Standalone HTTP Fallback (No Studio Required)

If Open Creator Studio is not running, call the exact same REST endpoints directly with `Authorization: Bearer $CUBICUBE_AGENT_TOKEN`:

- Exchange bootstrap token: `POST https://cubicube.com/api/v1/workspace/exchange`
- Pull: `POST https://cubicube.com/api/v1/workspace/$DOMAIN_ID/pull`
- Check/upload binary asset (`≤25 MiB`):
  - `HEAD https://cubicube.com/api/v1/workspace/$DOMAIN_ID/assets/$SHA256`
  - If `404`: `PUT https://cubicube.com/api/v1/workspace/$DOMAIN_ID/assets/$SHA256` (raw binary body + `Content-Type`)
- Trigger isolated preview: `POST https://cubicube.com/api/v1/workspace/$DOMAIN_ID/preview`
- Poll status & diagnostics: `GET https://cubicube.com/api/v1/workspace/$DOMAIN_ID/previews/$PREVIEW_ID`
- Promote verified preview: `POST https://cubicube.com/api/v1/workspace/$DOMAIN_ID/previews/$PREVIEW_ID/promote` (`{ "artifactSha256": "..." }`)
