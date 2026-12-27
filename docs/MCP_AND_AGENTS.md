<!-- SPDX-License-Identifier: MIT -->
# MCP & AI Agent Co-Drive Guide

[Run your CubiCube with a local agent](AGENT_CUBICUBES.md) covers sign-in, verified source, Pegasus previews, Creator v2, store submissions and customer replies.

Human Creativity Studio includes **MIT Agent-OS** (`@open-creator-studio/agent-os`) and a unified **Model Context Protocol (MCP) registry** defined once via Zod schemas (`defineAction`).

CubiCube Manager's Dev tab shows the active build, candidate, reviewer and test services for an enrolled app. Co-Drive can inspect this state with `cubicube_get_dev_review`. Use the Dev tab to confirm a replacement, approve a build and separately request publication.

---

The [agent card](../src/routes/.well-known/agent-card.json/+server.ts) and [local guide](../src/routes/llms.txt/+server.ts) use **Vela — Human Creativity Studio**. Retain `open-creator-studio` as the MCP server name and `vela` as the agent ID. Inspect the connected server’s `tools/list` to see its current capabilities. Never infer authority from a display label. See [upgrade compatibility](COMPATIBILITY.md).

## Try the Collab editor

Choose **Open Collab editor** on the home screen. Use **Sketch storyboard**, **Inspect timeline** or **Show generators** for an offline first pass. Open the provider selector to use your own AI or provision [Nexartis AI Gateway](collab/roadmap.md#architecture-and-boundaries). The gateway supports advisory chat with the configured team model. Use an MCP client or a tool-capable provider for actions.

Drag the notes lane to mark a time range or leave a point at the playhead. Notes stay local until you choose **Draft in chat** and send. Review the proposed change and its target before accepting. Use the compact Collab control to bring back a minimized conversation.

After rendering two masters, choose **Compare cuts**. Select the two renders, play side by side or drag the wipe, choose the audio and return to the timeline at that time. Each cut keeps its source tracks. The comparison player is local and makes no generation requests.

## Cloud video

Choose an operation returned by `studio_list_models`. Live operations may incur charges. Simulation operations in the [offline sandbox](./cloud-media/phase-3.md) create sample videos locally. Supply `startAssetId` only for image-to-video. Every proposal requires individual approval and the exact returned `retryWith` parameters.

For cloud video, follow the [media provider setup and approval guide](./cloud-media/implementation.md). Keep media keys out of Agent Settings. [Vivix read-only checks](./cloud-media/phase-4.md) and key management are local operator controls. Agents cannot enable Vivix generation. A paid request requires a five-minute, individual approval and the returned review ID.

## 1. Two Transports, One Tool Registry

| Transport | Endpoint / Command | Best For |
|---|---|---|
| **Streamable HTTP MCP** | `http://127.0.0.1:5185/api/mcp` (MCP `2025-06-18`) | Live co-driving alongside the running desktop UI with real-time timeline/project updates |
| **Stdio MCP** | `pnpm run mcp` (`tsx mcp/server.ts`) | Headless CLI / IDE agent connections launching the MCP server directly |

Both transports use the Studio action registry for tool descriptions, input schemas and validation. The same authority tiers and SQLite `agent_receipts` audit log apply. Browser WebMCP exposes a curated set of read-only actions.

### Check what a connected agent can do

Compare `tools/list` on the running desktop and the configured stdio server. Use the same Studio revision and enabled add-ons for a release comparison. Match tool names, input fields, required fields, bounds, descriptions and annotations. A matching version string or tool count alone can hide differences.

If a gateway advertises an older schema, compare its listing with a fresh provider listing. Refresh the affected catalog entry and reconnect clients that retain a startup snapshot. Keep any pending approval on the connection that requested it.

For [incremental deployment](AGENT_CUBICUBES.md#update-a-managed-site-without-replacing-it), check that `cubicube_deploy_stack` advertises both `incremental` and `clientOperationId`. If either field is missing, stop before requesting approval and update the connection. Never substitute a fresh installation or replacement for maintenance.

---

## 2. 1-Click IDE & Agent Connectors

From the Human Creativity Studio header, click **Connect Agent** to:

1. **Paste Any Cloud API Key (1-Step BYOK Setup) or Use Local Ollama:**
   - Unambiguous key prefixes (`sk-ant-`, `AIza`, `sk-or-`, `xai-`, `gsk_`, `fw_`, `sk-proj-`) auto-detect your provider and fetch live `/models` catalogs.
   - Keys are stored strictly in your OS Keyring (`Keychain` / `secret-tool` / `Windows DPAPI`), never in SQLite or logs.
2. **Install 1-Click CLI & MCP Configs:**
   - Auto-detects and configures **Antigravity** (`~/.gemini/config/mcp_config.json` / legacy path), **Claude Desktop**, **Claude Code**, **Gemini CLI**, **Codex CLI**, **Cursor**, **Windsurf**, **VS Code**, **OpenCode** (`~/.config/opencode/opencode.json`), and **Pi** (`~/.pi/agent/mcp.json`).
   - Connect Agent opens directly on the **1-Click CLI & MCP** tab so terminal and desktop agents can connect in one click.

Manual stdio configuration example for any MCP client:

```json
{
  "mcpServers": {
    "open-creator-studio": {
      "command": "node",
      "args": ["/path/to/open-creator-studio/scripts/run-mcp.mjs"]
    }
  }
}
```

---

### CubiSync Creator companion

When your project points to a Showrunner, set `OPEN_CREATOR_STUDIO_SYNC_ORIGIN` to the exact HTTPS origin of an already trusted Creator Cubi site, for example `https://creatorcubi.link`. For the native desktop app, add it to your Human Creativity Studio local `env` file and restart the app. For source or embedded stdio sessions, set it in the launched process environment.

This setting applies only to the CubiSync contacts, room, invite, and WebRTC ICE status tools. Explicit `siteUrl` arguments take precedence. The project and publishing destinations are unchanged. The companion must still pass the existing origin trust and Sentinel checks. The setting does not pair a site or add it to the trust list.

## 3. Co-Drive Modes & Human Priority Law

### Review a pending request

Open **Approvals** beside **Menu** from any workspace, or press **Ctrl+K** and search for **Approvals**. **Pending** lists requests that still need a decision. **Active scopes** shows existing access and lets you revoke it.

With the updated Linux desktop build, run `open-creator-studio --approvals` to bring the inbox forward. On Omarchy, click the notification or **Review request** to see just that request. Use **Show all pending requests** to review the others. Reopening the app uses the existing window. Opening a card never approves it. Check the requesting agent, sites, environment, time limit and action count before making a decision.

On Omarchy, choose **Open all approvals in Voyager** to find requests from other admitted apps. This option requires the installed Linux desktop, Voyager Approvals, the standard work context and a clear Privacy Shield. Start Studio with `OPEN_CREATOR_REVIEW_CONTEXT=work` to opt in for that session. Leave it unset for Studio-only review.

The desktop launcher checks the local account and installed Voyager executable with Linux peer credentials. It needs the system Python 3 interpreter for that check. The private launcher socket returns only the number of pending requests and opaque links for this session. If the context, shield, presenter or peer cannot be verified, the shared view is unavailable. A pending request created outside eligible Work mode or restored from disk keeps the shared view unavailable until it leaves the queue. Delegated requests from the MCP action or local API must explicitly set `privacy_tier` to `standard` for desktop sharing. Requests without a tier remain available for review in Studio only. No grant, message, command or approval action crosses this link.

Studio keeps each connected window available while the Co-Drive rail is closed. Closing a window unregisters that window. An interrupted connection loses presence, and a missing heartbeat expires after 45 seconds.

An expired request or an earlier session's notification may have no matching card. Check the current inbox and ask the requesting agent to submit a fresh request if necessary. A disconnected inbox will ask you to reconnect. Older installers without the Approvals button show requests in the Co-Drive rail inside **CubiCubes**.

Every agent session operates under **Human Priority Law**:

- **Observe:** Read-only project, timeline, asset, QC, and catalog inspection.
- **Co-Drive:** Safe local edits and media generation alongside you; the agent yields immediately whenever you interact with the UI.
- **Autopilot** can execute multiple steps. High-risk actions require operator approval. An active approval scope may authorize a matching call within its limits. Actions marked individual-only (such as `studio_pair_owned_site` and `cubicube_purchase_domain`) and stack replacement require a separate confirmation. When a tool returns `blockedBy: "approval_required"`, Studio auto-opens Co-Drive, returns a direct `reviewUrl` (`/?codrive=1&approval=<id>`), and agents should block on `studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 })` and retry immediately once approved. Check mode, consent and scope on the connected Studio session before acting.

### Registering a domain

The public v0.5.0 installer predates the separate renewal prompt. Check the [installed release](COMPATIBILITY.md#before-upgrading). If your build cannot show the terms and an unchecked choice, use **CubiCube → Account → Domains** to review future renewal. Check for an existing order before trying to register again.

Call `cubicube_preview_domain_purchase` and show the buyer the price due today. When the preview includes `data.preview.renewalTerms`, pass that object unchanged as `renewalTerms` to `cubicube_purchase_domain`. This opens a separate, unchecked renewal choice in the individual Co-Drive prompt. If the preview has no terms, the purchase is one-time. A saved-card purchase also needs `expectedAmountCents` matching the current order.

Only the person at the approval screen can opt in. Leaving the box empty approves one registration. Selecting it authorizes the use of a saved payment method at each expiry, starting up to 24 hours beforehand. The prompt shows the term, price basis and how to withdraw. Change the setting in **CubiCube → Account → Domains** before the next payment starts. A different domain or term requires a new review.

A saved choice alone does not extend the current term. If CubiCube shows automatic renewal as paused, check **Account → Billing Dashboard → Recent invoices & receipts** for an existing invoice. For a one-time extension, review the price under **Account → Domains** before choosing **Renew now**. Check the new expiry date after registrar confirmation.

Check the control plane shown in the prompt and the account signed in to Studio. Approval is valid only for that session. A signed-out prompt cannot run a purchase. After a sign-in change, session refresh, Studio restart or change to the selected control plane, check the account and request fresh approval. If another window already decided, refresh Co-Drive to see the recorded choice. Check any existing order before starting another purchase.

---

## 4. Tool Surface Overview

- **Projects, Scenes & Assets:** Project creation, scene sequencing, local asset generation, voice/music/stem pipelines (`ACE-Music V1 Flash`, `ACE-Step`, `Kokoro`, `Qwen3-TTS`, `Audio AI`), and take hearting.
- **Timeline & Mastering (`OTIO` + FFmpeg):** Clip placement, beat-synced FX, EBU R128 mastering, Master QC, C2PA 2.4 claim inspection, and `.otio` import/export.
- **Splits & OCME Publishing:** 10,000-bps split sheet calculation, federated OCME Remix Catalog search/import, Creator Cubi v2 uploads, multi-Showrunner batch dispatch, and Studio Sync (`studio_sync_*`).
- **CubiCube Manager add-on** covers account inventory, store submissions, seller inbox, fleet hydration (including `untrustedCustomDomains` surfacing and first-class `edge-omnicommerce` stack KPIs/proposals), generalized owned-site pairing (`studio_pair_owned_site`), stack inspection, archetype config, Pegasus deploy (including inline `parentDomainId` + `subdomainName` custom subdomains), Build Flow sessions, domain availability/WHOIS preflight/purchase, HTTPS URL forwarding, and HITL-gated `cubi_code_rollback`.
- **Self-Evolution (`studio_dev_*`):** Isolated git-worktree branches with mandatory `pnpm run validate` verification digest and MIT SPDX gating.
