<!-- SPDX-License-Identifier: MIT -->
# Cloud media with your own API keys

**[Phase 4 read-only access and review](./phase-4.md)** · [Phase 3 offline demo](./phase-3.md) · [Phase 1 and 2 foundation](./implementation.md) · Paid Vivix generation remains disabled.

**Product proposal · 20 December 2026 · reviewed against [cd0afaa](https://github.com/Nexartis/open-creator-studio/tree/cd0afaae6486083ccbf7b04183bf39bbb94a002b)**

A creator should be able to describe a shot, know what will leave the computer and what it may cost, then find the finished clip in the right project even after closing Studio. Start with **Vivix W1.2 text to video** alongside existing fal image to video. This exercises two different input contracts and avoids sending a creator's media on the first Vivix run.

[Open the offline prototype](./prototype.html) · [Read the architecture, data model and Vivix contract](./architecture.md) · [Studio roadmap](../../ROADMAP.md)

### Try the design

Open the HTML file locally in a browser. Choose **Cloud → Media providers → Use demo key → Check access → Return to draft**. Review the request, simulate generation and add the sample result to the timeline. Reset to try **No W credits**, **Download interrupted** or **Submission unknown**. Try reducing the limit to $0.01 before review.

The walkthrough uses a fixed project, an illustrated still, example prices and one simulated job per reset. It accepts no credentials and makes no network calls. Local and fal controls show how the modes fit together. Only the Vivix simulation completes a job. This walkthrough is separate from the Studio runtime.

## Decisions for the first release

| Decision | Why it matters |
|---|---|
| Keep local creation selected until the user intentionally chooses cloud. | A saved key grants access. Each job still needs permission to transfer data and spend money. |
| One **Media providers** screen in Model Lab, reachable from the composer, sidebar and command palette. | The desktop operator can control this installation. No organization server, shared keys or separate account system is required. |
| One composer and one server quote across Generate Media, Model Lab and agent proposals. | Each surface shows the same valid settings, cost and destination. Provider differences come from tested capabilities. |
| Start with the base model, one output, text only. | Test the full submission and retrieval process before adding reference uploads, premium speeds or batch work. Streaming avatars need a separate session design. |
| Return a normal local video asset. | Preview, trim, timeline, mastering, export and publication keep their existing workflows. No automatic placement, sync or publication. |
| One device-wide daily USD estimate limit for cloud video across projects and providers. | Switching keys or providers cannot bypass a local limit. A workspace balance and a final provider invoice are separate measures. |

## Independent advisor reviews

These are source-based CPO and CTO sub-agent reviews. They identify risks to test with creators and engineering. They do not constitute user research or production sign-off.

| Review | Evidence at the reviewed baseline | Product decision and proof |
|---|---|---|
| CPO · consent | [Blank Canvas](../../src/lib/components/BlankCanvasWorkflow.svelte#L1178) can switch from image to fal video and pick the first image. The [Assets tray](../../src/lib/components/BlankCanvasAssetsTray.svelte#L650) implies everything stays local until publication. | No automatic switching or upload. Make every attached file visible. Test with a saved key and a project containing private images. |
| CPO · completion | [Inline polling](../../src/lib/components/BlankCanvasWorkflow.svelte#L1232) ends around six minutes and expects an output path. The [service](../../src/lib/server/cloud-clip-service.ts) allows twenty minutes and returns an asset ID. | A task survives navigation. Resolve the actual asset by ID. Test an eight-minute simulated job with a project change and restart. |
| CTO · credentials | [Keyring](../../src/lib/server/keyring.ts#L125) supports a plaintext file fallback. [fal status](../../src/lib/server/cloud-clip-service.ts#L76) can label it keychain or fall through to the environment. | Secure storage required for new keys. Distinguish source, disable, verified removal and provider revocation. Test locked storage, failed deletion and multiple sources. |
| CTO · money and recovery | [Spend ledger](../../packages/media-generation/src/spend.ts) checks before an asynchronous submit and records afterward. Cloud jobs live in a process-local map. | Reserve the estimate before dispatch in SQLite. Simultaneous UI and agent requests compete for the same budget. Never replay an uncertain paid POST. |
| Both · consistency | [Project bootstrap](../../src/routes/api/projects/+server.ts#L83) returns a slice. [MCP discovery](../../src/lib/server/actions/creative-actions.ts#L298) lists the full catalog while [generation](../../src/lib/server/actions/creative-actions.ts#L1846) accepts four IDs. The server adds more presets. | Derive discovery, controls and validation from the same registry. Verify parity for every selectable operation and document policy differences. |

## Screen and interaction design

### Generate Media and Model Lab

1. **Header** shows project and scene. Choose Video, then Local or Cloud. Keep the draft when opening setup. For a new draft default to Local. A project change invalidates review and isolates attachments.
2. **Composer** shows prompt, provider and model, operation, duration, aspect and output resolution. Text mode has no file selector. Image mode requires choosing an eligible thumbnail by name. Changing mode warns before dropping incompatible inputs. Never silently clamp a reviewed setting.
3. **Footer** shows connection state, estimate with enough decimals to display sub-cent prices, estimate limit remaining and reset time. Display the cause of any disabled control with a next action. Offer **Use local** when appropriate and preserve the prompt.
4. **Review generation** shows the exact prompt, named files and thumbnails, destination provider and account label, model version, settings, amount, budget after submission and local project. State what leaves the device. **Send to Vivix · est. $…** authorizes one request. Enter in the prompt only inserts a newline. Edits, rate changes and expired reviews require a new review.
5. **Active Tasks** shows queued, generating, retrieving, ready or needs attention. No invented percentages. Returning to the task opens its original project context. On completion offer **View in Assets**, then **Add to timeline**. A closed Studio resumes tracking on launch.
6. **Assets** distinguishes local storage, external processing and OCME publication. Suggested copy is “Files are saved here on this computer. Cloud generation sends only the inputs you approve. Publishing is a separate step.” Keep the existing local Animate action. Offer **Generate with cloud…** for supported image operations only.

Use native keyboard controls, visible focus, text alongside status colors, a labelled modal with focus return and a polite live region for meaningful task changes. On narrow screens stack controls and keep cost adjacent to confirmation. Respect Studio skin tokens and reduced motion.

### Media providers · local operator administration

| Area | Information and controls |
|---|---|
| Connections | Each row shows provider, user-defined account label, actual credential source, last check and enabled operations. **Add key** uses a transient masked field and links to the provider console. A successful save shows **Saved · unchecked**. **Check access** is a separate read-only action. |
| Access | Distinguish invalid key, locked vault, endpoint denied, model unavailable, balance unknown, no W credits, rate limited, offline and ready. An unavailable check never becomes a zero balance. Keep unrelated local models usable. |
| Lifecycle | **Replace** stages a new key and verifies it before activation. **Disable** stops new calls and pauses retrieval. **Remove from Studio** disables first, warns about active work and verifies local deletion. Direct users to the provider to revoke a key. Never offer copy, reveal or export after save. |
| Usage | Show reserved, estimated, confirmed if known, remaining and UTC reset. Filter history by project, provider and day. Offer redacted diagnostics and a link to provider usage. Explain that other devices, external tools and provider price changes can affect the bill. |
| Boundaries | Media credentials stay separate from Agent Settings, Aethr music, OCME publishing, Cubi pairing and plugin permissions. Agents can propose work. Only the operator can change credentials or policy. |

### When something goes wrong

| Situation | What the creator sees | Available action |
|---|---|---|
| No W credits available | “Your key works. Vivix has no available W credits for this clip.” | Open API billing, refresh or choose Local. |
| Estimate stale or above remaining limit | “Review the updated cost” or “This clip exceeds today's limit.” | Refresh quote, shorten the clip or review limit. No send. |
| Submission outcome unknown | “Vivix may have received this request. Your estimate is still held.” | Inspect provider activity and reconcile. No one-click resubmit. |
| Provider completed, download interrupted | “Your video is ready at Vivix. Save it to this project.” | **Retrieve again** reuses the existing job. |
| Project removed or credential changed | “This job needs attention before Studio can retrieve it.” | Restore the project or explicitly reconnect the correct account. Never import into the active project by accident. |
| Provider rejected content | Show the safe reason and whether billing is known. | Edit draft and review a new request. Never route automatically to another provider. |

## Delivery sequence

Each row is a separately reviewable change. Sequence reflects prerequisites, with no release date assumed.

| Order and owner | Scope | Exit test |
|---|---|---|
| **Now 1 · Product + UI** | Remove auto-selection and first-file fallback. Capture fal behavior in fixtures. Correct transfer copy. Validate the prototype with creators. | Configuring a key leaves local drafts intact. Users can identify who receives their data, what costs money and where results appear. |
| **Now 2 · Platform** | Unify descriptors and server quote validation. Add strict credential handling, policy, migration and durable reservations. | Catalog parity, migration replay, cap races, restart and secret tests from the [engineering plan](./architecture.md#release-tests) pass offline. |
| **Now 3 · Studio + QA** | Connect the shared composer, admin, task, MCP approval and asset flows to fixture adapters for fal and Vivix. | Both surfaces deliver one playable local fixture. A failed retrieval resumes without another generation. All live flags remain off. |
| **Next 4 · Integrations** | Enable Vivix discovery only for an opted-in operator. | A locally entered key reports exact model access and W balance. Network evidence shows only the approved reads. No generation or media upload. |
| **Next 5 · Release owner** | Enable one reviewed, paid W1.2 text-only pilot after fresh price verification. | Confirm provider activity, one imported clip, timeline placement, restart recovery and redacted diagnostics. Disable new Vivix requests and confirm fal and local still work. |
| **Next 6 · Media** | Add first-frame image to video after reviewing upload, retention, rights and fees. Add speed variants one at a time. | No upload before approval. Validated file, added fee and destination all visible before spend. |
| **Later · Platform** | Prove the extension contract with another provider. Assess audio, stills, batches, shared budgets and live avatars independently. | A second adapter uses the same composer, credentials, task lifecycle and tests without provider branches in UI code. |

**Pilot measurements.** In local QA capture time from connection to first usable asset, the fraction of accepted jobs with a playable asset, retrieval recoveries, unresolved charges and observed versus estimated cost when available. Record denominators and separate provider failures from import failures. Require zero duplicate paid submissions, unauthorized transfers and credential leaks in the release suite. No background analytics are needed.

**Decision before live testing.** Confirm a maximum acceptable estimate for the single paid clip, current API pricing and workspace permission. Do not paste a key in chat, tickets, source or this walkthrough. Use only the [dedicated Vivix key field](./phase-4.md) for read-only testing.
