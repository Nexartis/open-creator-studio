<!-- SPDX-License-Identifier: MIT -->
# Cloud media integration design

**Proposed implementation · [Product scope and sequence](./README.md) · [Baseline cd0afaa](https://github.com/Nexartis/open-creator-studio/tree/cd0afaae6486083ccbf7b04183bf39bbb94a002b)**

The unit of work is one operator-approved generation intent. A connection identifies who pays. A model operation describes what can be sent. The resulting asset belongs to a project. Keeping those three lifetimes separate lets someone remove a key without losing their work.

## 1. Ownership and boundaries

```mermaid
flowchart TD
  UI[Generate Media and Model Lab] --> API[Operator guarded HTTP]
  Admin[Media providers] --> API
  Agents[Co-Drive and MCP] --> Actions[defineAction and operator approval]
  API --> Service[Cloud generation service]
  Actions --> Service
  Service --> Catalog[media-generation descriptors and adapters]
  Service --> DB[(SQLite jobs, intents and budget)]
  Service --> Vault[OS credential store]
  DB --> Worker[Leased worker]
  Worker --> Vault
  Worker --> Adapter[Approved adapter via guarded transport]
  Adapter --> Remote[fal or Vivix]
  Worker --> Import[Credential-free download and verified import]
  Import --> Assets[Local Assets and timeline]
  DB --> Tasks[Active Tasks]
```

| Existing integration point | Proposed change |
|---|---|
| [media-generation](../../packages/media-generation/src/) | Own versioned descriptors, pure input validators, pricing functions, mappings and response decoders. Move extended fal presets out of the service. Keep legacy IDs as aliases. Replace permissive rate defaults on paid paths. Planned models, generic submit functions and speculative capabilities do not confer executable status. |
| [cloud-clip-service.ts](../../src/lib/server/cloud-clip-service.ts) and [cloud-clips route](../../src/routes/api/cloud-clips/+server.ts) | Extract orchestration into a server-only generation service. Keep a thin fal compatibility facade. Route catalog, extended presets and supported custom paths through identical policy, quote, reservation and import logic. |
| [model-registry](../../src/lib/server/model-registry.ts), [provider-runner](../../src/lib/server/provider-runner.ts), [plugins](../../src/lib/server/plugins/) | Keep binary discovery, GPU scheduling and local plugin permissions separate. Compose display data through a common picker. Cloud adapters are reviewed built-ins. No user-supplied authentication hosts or automatic plugin access to credentials. |
| [DTOs](../../src/lib/studio/dto.ts), [projects](../../src/routes/api/projects/+server.ts), [Model Lab](../../src/lib/components/StationModelLab.svelte), [CloudVideoPanel](../../src/lib/components/CloudVideoPanel.svelte), [Blank Canvas](../../src/lib/components/BlankCanvasWorkflow.svelte) | Replace independent model lists, forms, price math and pollers with one client-safe catalog projection, draft store, composer and review dialog. Replace the 14-item slice with the same projection. No server imports in Svelte. Preserve local generation and existing automation targets. |
| [creative actions](../../src/lib/server/actions/creative-actions.ts), [MCP](../../mcp/server.ts) and [Co-Drive](../../src/lib/server/agent-os/) | Keep `studio_list_models` and `studio_generate_cloud_clip`. Derive policy-filtered discovery and validate the exact operation on the server. Use one `defineAction` registration per action across stdio, HTTP and browser tools. Preserve `high`, `operator_confirm`, `alwaysConfirm` for paid work. |
| [Jobs](../../src/lib/server/job-runner.ts), [API](../../src/routes/api/jobs/+server.ts), [page](../../src/routes/+page.svelte), [sidebar](../../src/lib/components/BlankCanvasSidebar.svelte) | Publish a safe projection into existing jobs. Include active and attention items ahead of recent history, independent of the ten-item view. Refresh on submit, focus, reconnect and completion. Poll by ID while active, including jobs started by another process. Route task clicks to the original project. |
| [Store](../../src/lib/server/studio-store.ts), [Assets](../../src/lib/components/BlankCanvasAssetsTray.svelte), [timeline](../../src/lib/components/TimelineWorkbench.svelte), [provenance](../../src/lib/server/origin-attribution.ts) | Resolve the actual saved asset by ID. Preserve video playback, Take Bin, timeline, undo, archive, render, OTIO, export, sidecars, C2PA and OCME review. Audit all serialization paths, including sync and support exports. Generation alone supplies no rights grant. |

## 2. Contract for adding a provider

A picker option represents **provider + exact model + operation**. Use a stable internal ID such as `vivix/w1.2/text-to-video`. Store provider model name and optional tag separately. Existing fal IDs resolve through an explicit alias table. Names and labels never determine routing.

```ts
// Proposed package interfaces, abbreviated. No application imports.
type ModelOperation = {
  id: string
  provider: string
  remoteName: string
  tag?: string
  operation: 'text-to-video' | 'image-to-video'
  inputs: { role: 'start' | 'end' | 'reference', kind: 'image' | 'audio' | 'video',
            min: number, max: number, maxBytes: number }[]
  seconds: number[]
  aspects: string[]
  resolutions: string[]
  outputs: { kind: 'video', count: 1 }
  features: { negativePrompt: boolean, seed: boolean, cancel: boolean }
  revision: string
  rateRevision: string
}
interface GenerationAdapter {
  check(io: ProviderIO): Promise<Access>
  validate(request: Draft, model: ModelOperation): ValidatedDraft
  quote(request: ValidatedDraft, rates: RateCard): Estimate | Unpriced
  submit(request: ApprovedDraft, io: ProviderIO): Promise<RemoteHandle>
  inspect(handle: RemoteHandle, io: ProviderIO): Promise<RemoteState>
  result(handle: RemoteHandle, io: ProviderIO): Promise<TransientMedia>
  cancel?(handle: RemoteHandle, io: ProviderIO): Promise<CancelOutcome>
}
```

The server injects a credential-bound transport with fixed destinations, deadlines, validation and redaction. Keep response URLs transient. Adapters describe allowlisted requests and decode provider envelopes. The application owns consent, persistent state, budgeting, network rules and file writes. Do not extend the generic Bearer poller to guess arbitrary response shapes.

Visible options are the intersection of shipped operations, supported adapter mappings, access evidence and local policy. Show unavailable options with reasons where useful. Providers without discovery can use curated operation lists with **access unverified** clearly distinguished. Reject unknown fields, invalid combinations, mismatched project or scene, missing files and unsupported features. Never silently upgrade, substitute a model or route to a fallback after approval.

**Expansion checklist.** Ship a descriptor, exact destination list, connection probe, auth scheme, rate source with validity, normalized errors, submit and recovery protocol, download rules, redacted fixtures and contract tests. Document cancellation, idempotency, ownership and retention limits. Enable a new model behind its own switch after the same gates. Extend the operation union only when a real second modality needs it.

## 3. Logical data model

Add schema through [Drizzle](../../src/lib/server/db/schema.ts) and generated migrations in [drizzle/](../../drizzle/). UTC timestamps, opaque IDs, integer millionths of USD, checked non-negative amounts and optimistic revisions throughout. Use exact decimal parsing and round the final reservation up to a microdollar. The following is a schema proposal, with no migration applied.

| Record | Key fields and constraints | Lifecycle |
|---|---|---|
| Code-owned catalog | Unique operation ID, revision, input constraints, pricing function, rate source, reviewed time and expiry | No editable provider URLs or mirrored database catalog. Snapshot the selected revision per intent. |
| New `media_connections` | PK id, provider, local label, enabled, credential source, opaque vault account, key version, last check time, safe access state, revision. Unique provider for the first release. | One personal connection per provider on this installation. Retain disabled tombstones while referenced. Expiring model access and balance snapshots are private, scoped to the key version. |
| Existing `studio_meta` | Versioned limit and policy revision, per-provider feature switches, ledger import marker | Preserve current fal ceiling on upgrade. Explicitly confirm the shared limit before first Vivix spend. Turning spending off is an explicit policy, never a zero value that falls back to a default. |
| Existing `studio_jobs` | PK id, kind `cloud_generation`, projectId, coarse status, safe stage, times, final assetId | Shared task index. No prompt, remote handle, file path or secret in payload, error or result. |
| New `media_generations` | PK jobId references studio_jobs, unique intentId, unique quoteId, request digest, approval reference, project and scene snapshot, connectionId + keyVersion, operation ID + revisions, private normalized draft, remoteId, stage, nextPollAt, lease owner/expiry, revision, safe error code | Unique (connectionId, remoteId) when present. Index (stage, nextPollAt). Store only validated provider IDs or relative poll paths. Prompt stays local and private except approved transmission. Erase duplicate draft data after import or abandonment. |
| New `media_budget_entries` | PK id, unique jobId for new work, unique legacy row ID for imports, UTC submission day, provider, estimateMicros, confirmedMicros nullable, native unit and amount if known, state, reason, revision | One allocation per intent. Index (day, state). Preserve accounting after deletion of media, project or credentials. Append redacted transitions to the audit trail. |
| New `media_outputs` | PK (jobId, outputIndex), unique assetId, digest, import state | Preallocate one asset ID at index zero. Retry publication of that same asset across crashes. Retain a tombstone on deliberate asset deletion. |
| Existing `local_assets` and project events | Project, scene, engine, measured duration, hash, local path, local prompt under existing policy. Safe metadata contains provider, exact model, operation, source IDs, generation ID and estimate basis. | Separate private account and spend details from portable provenance. No prompt in generated filenames. Persist only allowlisted export fields. |

**Relationships.** One connection has many generations. Each generation has one task, one allocation and zero or more outputs. Each ready output points to one local asset. Avoid cascading accounting deletion. Deleted projects block automatic import and purge sensitive drafts. Include lifecycle events for connection changes, approvals, dispatch, reconciliation and retrieval with time, actor type, job and reason only.

## 4. API and human approval

Proposed loopback endpoints reuse the [operator guard](../../src/lib/server/loopback-guard.ts), request IDs, typed errors and Zod schemas. All mutations and sensitive reads require the operator session. Mark responses `no-store`. Never pass keys through URLs, agent tools, chat, command arguments or analytics.

| Endpoint | Contract |
|---|---|
| GET `/api/media-providers` | Local status, allowed operations, availability reasons and policy. No automatic provider request on startup or selection. Operator-only view adds source, check age and usage. |
| POST `/api/media-providers/{id}` | Discriminated actions for save, check, replace, enable, disable and remove. Only save/replace accept transient secret material. Separate operator-only policy update with expected revision. |
| POST `/api/generations/quote` | Project, scene, operation ID, exact prompt, asset IDs by role, settings. No uploads. Return a short-lived server-side review ID, input manifest, destination, estimate, pricing timestamp, remaining limit and blocking reasons. |
| POST `/api/generations` | Accept intentId and reviewed quoteId from the confirming operator or approved action. Resolve immutable server draft. Return 202 with local job ID. Identical replay returns that job. Changed input with reused intent returns 409. |
| GET `/api/jobs` and GET `/api/generations/{id}` | Return safe task summary and project-scoped detail respectively. Final result contains assetId. Do not expose the private generation record through the generic job mapper. |
| POST `/api/generations/{id}` | Operator-only resume retrieval, reconcile, or cancel when supported. The existing [generic cancel route](../../src/routes/api/jobs/[id]/cancel/+server.ts) must refuse unsupported remote cancellation. |

Bind the review to actor/session, project and scene, credential version, model and rate revisions, prompt, input IDs and content digests, normalized settings, policy revision, estimate and expiry. Suggested review TTL is five minutes. Recheck all dependencies before admission. A stale review returns a typed conflict and reopens review. An agent receives the same proposed cost and disclosure before operator approval. Neither a caller-supplied boolean nor general Co-Drive consent can approve paid work. No direct MCP key, policy or raw provider I/O actions.

Keep old fal reads and model aliases during migration. Map legacy forms to the canonical draft. A legacy paid submission without a matching review returns `review_required` and instructions to update the client. Retire bypasses in the same release as the new UI. Keep custom fal IDs discoverable, but suspend unpriced arbitrary endpoints until a reviewed mapping and rate exist. This deliberately tightens compatibility for safety.

## 5. Money, recovery and delivery

1. **Admit once.** Use a short serialized SQLite write transaction. Check for a matching prior intent before expiry checks on retries. Validate the approval, current policy and connection revisions, and available budget. Consume approval, reserve and create both rows atomically. Perform no network I/O in the transaction. Cross-process safety relies on database constraints and CAS, independent of the existing JSON idempotency helper.
2. **Dispatch once.** Claim by revision and expiring lease. Start with one in-flight paid request per connection. Persist `submitting` before sending. Write the returned remote ID immediately. A crash or ambiguous timeout between these writes becomes `submission_unknown`. Hold funds, show an attention item and never automatically repeat the POST. No claim of exactly-once remote processing without provider support.
3. **Recover on boot.** Explicitly register a startup scan in the Studio server. An approved but unsent reservation can be released and re-reviewed if stale. Known IDs resume checks after validating the original account. Exclude cloud work from generic interruption cleanup. Respect lease expiry, bound the queue, use jittered backoff and honor Retry-After on safe reads. Pause after a deadline and let the operator resume. Closing the app does not cancel a remote job.
4. **Separate cost from delivery.** On definite rejection before acceptance release the hold. On acceptance convert it to an estimated debit, even if local import fails. Keep it counted until reliable billing evidence supersedes it. A failed job does not prove a refund. Unknown submissions remain held pending audited resolution. Where proof is absent, allow marking the estimate as spent. Never infer a charge from a shared balance delta.
5. **Retrieve safely.** Re-fetch the result via the saved ID. Download without provider credentials, validate each redirect and enforce deadlines and a streamed byte limit. Check project, scene, media-root containment, disk space, actual container and playable streams. Stage a temporary file, hash, probe and atomically rename to an opaque job-derived filename. Commit the asset, output and completion in one transaction. Recover the file/DB gap by verifying the staged or final file against the existing output record. Exclude active staging paths from garbage collection.
6. **Return to editing.** Emit an asset refresh by project and asset ID. Explicit Add to timeline uses the existing revision and undo path. On missing scene ask where to place the clip. Never fabricate an asset from the currently visible prompt, model or project.

```text
review → reserved → submitting → queued → generating → retrieving → importing → ready
                        │           └── provider failure                 ↑
                        └── unknown → reconcile by evidence              │
                                           retrieval interrupted → retry import
```

Daily available estimate = limit minus the sum of current UTC-day allocations, counting each once at its reserved, estimated or confirmed value. Released entries count zero. Reconciliation adjusts the original admission day. If held work crosses midnight show it separately. Block new submissions on unresolved ambiguous sends for that connection. Lowering the cap never cancels accepted work. This policy bounds Studio estimates, with no guarantee of a provider-side billing ceiling.

## 6. Credentials and transport

- Extend [keyring.ts](../../src/lib/server/keyring.ts) with an OS-only mode for cloud credentials, on reads and writes. Use Keychain, Secret Service or current-user DPAPI. Reject invalid characters and limit size before invoking helpers. Use stdin, verify write and deletion outcomes, and distinguish locked, missing and failed states. Protect secret fields from request logs, recordings, form persistence and error bodies. Clear drafts on close.
- Stage replacement under a new vault account. Check the candidate, atomically switch the active reference and invalidate old approvals and cached access. Warn about in-flight work first. If storage or verification fails, preserve the previous connection. Report pending cleanup of old entries. Never silently use another account for retrieval.
- Enforce enabled state before every provider call. Read the exact authorized source only. Disable takes precedence over environment credentials. Leave local assets usable when offline. Apply local redaction and rotation practices consistent with the [OWASP secrets guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
- Restrict authenticated traffic to exact reviewed HTTPS origins, routes and methods. Reject credentialed redirects and arbitrary endpoint overrides. Apply [net-guard](../../src/lib/server/net-guard.ts) with DNS checks to every outbound destination, including CDN hops. Use project-owned IDs and `assertPathWithinMediaRoots` before reading inputs or writing outputs. Recheck file identity before any upload. Never log raw responses, bearer tokens, prompts, signed URLs or provider-supplied error text.

## 7. Vivix adapter and first live check

Public documentation reviewed 20 December 2026. The [API overview](https://docs.vivix.ai/overview/introduction) distinguishes asynchronous video jobs from real-time sessions. Use the former. [Vivix](https://vivix.ai/) distinguishes API Platform billing from Studio subscriptions. Verify the API workspace before interpreting credits.

| Step | Documented contract | Studio behavior |
|---|---|---|
| Read-only discovery | Bearer authentication at `https://api.vivix.ai`. [GET /v1/models](https://docs.vivix.ai/overview/models) returns enabled names and optional tags. | Check both HTTP status and envelope code. Require the exact bare `vivix-w1.2` entry for the initial operation. A tagged entry requires its own reviewed mapping. Treat empty, denied and unavailable as different states. |
| Read-only funding | [GET /v1/balance](https://docs.vivix.ai/billing/balance) reports available credit by ledger, including the effect of holds. | Read the W entry from data.balances. A credits cannot fund W video. Cache briefly per connection and key version. Respect Retry-After. Never poll balance for every progress update. Missing or stale funding evidence blocks the pilot. |
| Estimate | [W1.2 pricing and parameters](https://docs.vivix.ai/video-generation/w-video-generation) vary by speed, resolution, seconds and reference inputs. Public rates are marked promotional. | Verify a current rate and applicable credit conversion before enabling paid work. Use a dated rate card. Reject unknown or expired rates. The walkthrough's 5 × $0.005 = $0.025 is illustrative only. Job data provides billing inputs, not a settled dollar amount. |
| Submit | POST `/v1/videos/jobs` with one element in jobs. Read `data.results[0].job_id` on code zero. | Only base text mode for the pilot. Integer 5–15 seconds, aspect 16:9, 9:16, 1:1, 4:3 or 3:4, resolution 720p, 1080p or 1440p. First run fixes five seconds, 16:9, 720p. Missing ID after a possible acceptance is ambiguous. |
| Inspect | GET `/v1/videos/jobs/{job_id}`. Read data.status and data.error separately from the envelope. | Map queued and processing to active stages. On succeeded retrieve data.video_url privately. On failed show a normalized reason. Poll about every five seconds while active initially. No assumed webhook, cancel or server-side idempotency support. |
| Later uploads | The [video guide](https://docs.vivix.ai/video-generation/w-video-generation) documents file endpoints for images, audio and video plus rules for first and last frames. | Keep upload calls disabled in the pilot. Before adding them verify retention and deletion terms, accepted types, dimensions, totals, incompatible combinations and pricing. Never substitute a public project URL. |

**Proposed fixture for the first submission** after explicit paid approval, with no customer content.

```json
{
  "model": "vivix-w1.2",
  "jobs": [
    {
      "prompt": "A slow push toward a lighthouse at sunset. Small waves cross the water.",
      "duration": 5,
      "aspect_ratio": "16:9",
      "resolution": "720p"
    }
  ]
}
```

Normalize missing/invalid credentials (10001/10003), denied access (10009/10012), unavailable model or tag (10010/20019), billing (10004/10005), invalid input (20004), moderation (30001/30009), throttling or capacity (10008/30006/30008) and missing job (20005). Keep a safe request reference for support. A malformed response or 5xx during submission can be ambiguous. Do not auto-retry it. A missing job on read needs investigation before any new spend.

## 8. Migration and rollback

1. Ship tests and catalog aliases before switching traffic. Snapshot both the database and legacy ledger. Drain old in-memory jobs and stop older writers including stdio. Block concurrent upgrades. Historical remote IDs absent from storage cannot be reconstructed.
2. Under an upgrade lease, import `cloud-clips/spend.jsonl` with the original UTC day and estimate, using immutable snapshot ID plus line number to avoid duplicating a replay or collapsing identical real charges. Validate daily totals and count before marking complete in the same transaction. Quarantine malformed data and pause spending on uncertain totals. Preserve `cloud_clip_daily_ceiling_usd_v1` and the effective environment/default limit on initial migration. Archive the old ledger read-only. One writer thereafter.
3. Preserve the fal vault service `open-creator-studio-fal` and account `personal-key`. Disclose an existing FAL_KEY as externally managed. Legacy local-file credentials require explicit migration to verified secure storage. Never silently erase, copy into SQLite or reinstate them after removal. Block cloud operations until source conflicts are resolved. Keep external environment management distinct from removing a stored key.
4. Separate build switches for fixture mode, live checks and paid submit. Default new Vivix paths off. Require an explicit operator opt-in as well. Roll back by disabling new Vivix submissions while retaining retrieval and accounting for accepted work. A user-wide provider disable also pauses retrieval. Preserve ledger, key references and imported assets. Do not downgrade to a binary that only reads JSONL while SQLite has newer debits.

## Release tests

Use fake transports, fake vaults, fake clocks, temporary SQLite and a playable media fixture. Deny outbound traffic in automated tests. Extend [cloud security tests](../../tests/unit/cloud-clip-and-linked-folders-security.test.ts), [job tests](../../tests/unit/jobs-sse-and-boundaries.test.ts) and [packaged Studio QA](../../e2e/studio-qa.spec.ts).

| Gate | Required proof |
|---|---|
| Catalog and policy | Compare allowed operations in both composers, bootstrap and MCP. Test planned IDs, tag-only access, unsupported fields, fal aliases, custom price gaps and no local-to-cloud switch. Deny API and agent bypasses. |
| Key safety | Simulate secure stores on all supported platforms and perform OS smoke tests before platform release. Locked vault, failed rotate, failed delete and environment shadowing remain explicit. Scan logs, jobs, DB, MCP, support bundles, HTTP errors and exports for a synthetic canary. |
| Money | Race two $0.60 requests against $1 across processes. Exactly one is admitted. Replay identical intent returns one job. Test stale quote, changed asset, changed key, UTC rollover, sub-cent pricing, adjusted limit, 402 and duplicate ledger import. |
| Crash recovery | Kill the worker before dispatch, after send before acknowledgment, after saving ID, during transfer, after rename and after asset insertion. Verify no repeated paid POST, no accidental release of an ambiguous hold and one saved output. |
| Transport | Cover both error layers, malformed successes, throttling, blocked redirects, wrong media type, oversized stream, low disk, expired output URL and failed probe. Assert no API authorization header reaches media hosts. |
| Workflow | Both UI routes and operator-approved MCP feed the same task. Switch project, close UI, advance eight minutes and reopen. Preview the correct asset, place on timeline, undo, render and inspect export metadata. No unintended publication. Repeat with disabled credentials and offline local work. |
| Delivery | Run repository validation, desktop runtime build and packaged E2E per [AGENTS.md](../../AGENTS.md). Run migration and rollback on a previous-version fixture. Record the supported combinations in getting-started, MCP, security and contributor docs. |

**Live gate A — access only.** After offline tests pass, use the secure local operator dialog and a dedicated API key. Enable checks only. Confirm exactly the two read endpoints above, available W credit and the selected model. Stop on any surprise, including missing entitlement or a storage downgrade. No generation or uploads.

**Live gate B — one paid clip.** Require fresh pricing, sufficient W credits, explicit maximum estimate and a separate operator confirmation of the sample request. Limit the pilot to one admission. Record redacted job evidence, inspect provider activity and verify one playable local clip and timeline handoff. If any step is ambiguous, stop submission and reconcile. Disable paid pilot access after the run. Do not automate further paid testing.
