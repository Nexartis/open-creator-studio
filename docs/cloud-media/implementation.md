<!-- SPDX-License-Identifier: MIT -->
# Cloud media foundation · implementation review

**Decision** — the [Phase 3 Vivix demo](./phase-3.md) is implemented. For opt-in read-only access see [Phase 4](./phase-4.md). Vivix uploads and paid requests remain disabled. Never put a Vivix key in the fal field or Agent Settings.

## Using this build

Open **Generate Media → Cloud video** or **Model Lab → Cloud video**. Both use the same composer. **Media providers** manages the fal connection on this computer, including storage, replacement, removal, enablement, external credential selection and the estimate limit. Image-to-video requires an explicit project image. The Vivix demo accepts only text. Both require a prompt and review. Closing review keeps the draft. A saved credential indicates local availability only.

Use **Active Tasks** to follow work. **View in Assets** opens the local clip in its original project. A paused job can retrieve the same remote result. An uncertain submission retains the estimated amount. Check the provider account before closing it and counting the estimate. That action neither refunds nor resubmits the job.

## Implementation and review record

| Area | Implemented and verified offline |
|---|---|
| Catalog | [One cloud catalog](../../packages/media-generation/src/cloud-models.ts) supplies the picker, project bootstrap, MCP discovery and server validation. Planned and unpriced operations are blocked. |
| Administration | [Connection service](../../src/lib/server/media-connections.ts) uses strict OS storage for new fal keys. Locked storage cannot auto-select the environment. Replacement preserves disabled status. Previous credentials are retired after the new pointer commits. A cleanup failure is visible and retryable. |
| Spend | [Local budget](../../src/lib/server/media-budget.ts) counts estimates and holds by UTC admission date. A single-use, five-minute review binds the actual content, provider, settings, credential and policy to the request. SQLite reserves the estimate before submission. This is an estimate limit on this installation. Other applications and actual provider prices can change the invoice. |
| Recovery | [Generation service](../../src/lib/server/cloud-clip-service.ts) saves jobs and remote handles. It scans on server requests and admission, leases work across processes and never replays ambiguous generation POSTs. A single download deadline covers redirects. Only the current lease holder publishes the staged file. |
| CPO review | Initial concerns covered ambiguous payer selection, disabled connections, mismatched approval expiry and inaccessible results. The follow-up review cleared offline adapter work. [Packaged browser coverage](../../e2e/cloud-video.spec.ts) checks both creation surfaces, including prompt-only Vivix playback. |
| CTO review | Initial blockers covered stale worker publication, credential cleanup order and recovery without an open page. The follow-up review cleared offline adapter work. [Regression tests](../../tests/unit/cloud-clip-and-linked-folders-security.test.ts) exercise secure-store errors, account selection, concurrent admission, restart, approval, error redaction and retrieval of an FFmpeg fixture using mocked HTTP. |

## Upgrade and compatibility

- Stop older Studio and stdio processes after their pending cloud jobs finish. Pre-upgrade in-memory work cannot be reconstructed. Back up the Studio data directory. [Migration 0002](../../drizzle/0002_cloud_media.sql) adds five tables without replacing projects or local assets.
- First budget access imports the legacy cloud-clips ledger once. Keep that source unchanged. Changed file metadata or malformed rows stop admission for inspection. Do not run an older writer alongside this build or downgrade and rely on the old ledger.
- The existing fal OS credential location is recognized. A legacy plaintext key requires explicit migration or cleanup. An external FAL_KEY requires selection. If storage is unavailable, unlock it before editing the connection. Removing a credential in Studio does not revoke it at fal.
- Use **Check fal access** to send a read-only [pricing request](https://fal.ai/docs/platform-apis/v1/models/pricing) for Kling V3. This checks pricing permissions only. Estimates use local rates and actual charges can vary. Unavailable fal presets retain their IDs for history and are blocked before review. Shape and resolution controls reflect each endpoint’s supported fields. Arbitrary custom endpoints remain blocked until they have a reviewed mapping and rate. Only one active submission per provider is admitted at a time.
- The shared service uses the existing operator-guarded `/api/cloud-clips` route. POST `{action: "quote", draft}` then `{action: "submit", draft, reviewId}`. Old clients submitting without review receive `review_required`. The review ID doubles as the replay identifier. The [architecture](./architecture.md) describes longer-term route separation and accounting goals.
- For MCP use `studio_list_models`, an enabled live or simulation operation and `studio_generate_cloud_clip`. Include projectId, modelId, prompt, durationSeconds, aspect, resolution and the selected startAssetId for image mode. After approval use the exact returned `retryWith` payload, including reviewId and _approvalPromptId. Approval bundles cannot authorize this spend.

## Before a Vivix key

Follow the [Phase 4 setup and verification guide](./phase-4.md). Key entry is off by default. The disposable simulation uses no account secrets.
