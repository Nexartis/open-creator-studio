<!-- SPDX-License-Identifier: MIT -->
# Phase 3 · Vivix W1.2 offline integration

**Phase 3 scope** — see [Phase 4](./phase-4.md) for the subsequent read-only implementation. The demo disables Vivix key entry, live traffic, uploads and paid work. A sample proves that Studio can process a job and play an asset. It cannot establish account access, price, output quality or latency.

## Try it without a key

From the repository root with dependencies installed, FFmpeg with libvpx-vp9 and ffprobe available, run `pnpm run demo:cloud`. This starts a disposable copy of Studio on loopback. Open the address printed by the launcher, normally [127.0.0.1:5195](http://127.0.0.1:5195). Use sample content only. The launcher creates a new database, configuration and media library each time and attempts to remove them on normal exit. Stop it with Ctrl+C. The simulation covers the cloud video workflow. Other Studio tools are outside its scope.

1. Choose **Generate Media → Cloud video → Media providers → Check Vivix demo access**. You can also start in **Model Lab**. Select **Vivix W1.2 · Demo** if more than one model is available.
2. Enter a prompt such as “A lighthouse at sunset”. Leave the default five seconds, 16:9 and 720p. **Review generation** shows an example $0.025 and approximately 8.333 W credits. Back out and try 1080p to see the estimate double. There is no image selector for this operation.
3. Choose **Simulate**. Follow **Active Tasks** and choose **View in Assets**. The playable 480 × 270 test pattern has the requested duration. It is independent of the prompt, aspect and resolution. Use **Enable fal demo** and choose a sample project image to exercise image-to-video.
4. Use **Disable Vivix demo** to pause an outstanding retrieval. Check demo access again, then choose **Retrieve again** on a paused job. A fresh check leaves consumed credits unchanged. Restarting the demo discards the temporary session and resets the sample balance.

## What runs

- [Catalog and sandbox](../../src/lib/server/cloud-sandbox.ts) supply the same model descriptors to project bootstrap, operator controls and MCP discovery. Only the disposable runtime projects `simulation` operations. The normal catalog keeps Vivix blocked. Both demo transports and media retrieval stay local. The [launcher](../../scripts/e2e-webserver.mjs) clears inherited media roots, disables OS keyring access and supplies a dummy fal connection. Demo key writes are refused.
- [Vivix protocol](../../src/lib/server/vivix.ts) validates [model access](https://docs.vivix.ai/overview/models), [W credits](https://docs.vivix.ai/billing/balance) and [W1.2 job envelopes](https://docs.vivix.ai/video-generation/w-video-generation). One prompt goes into one base-model job. Tagged and speed variants, references and arbitrary fields are rejected. A five-minute access check gates new quotes and admission. Expiry alone does not prevent retrieval.
- [Review and recovery](../../src/lib/server/cloud-clip-service.ts) reuse the operator approval, credential binding, daily limit, SQLite reservations, worker and staged video import. The demo starts with 100 W credits. Fixed example rates are $0.005, $0.010 and $0.015 per second for 720p, 1080p and 1440p. One sample credit represents $0.003. Only the demo deducts lifetime simulated allocations from this fixed starting balance. These figures cannot authorize any purchase.
- [MCP](../MCP_AND_AGENTS.md) uses the same validation. Call `studio_list_models`, choose a simulation operation in the sandbox, then propose `studio_generate_cloud_clip`. Omit `startAssetId` for text-to-video. A human must approve the exact request. Retry with the returned `retryWith` including the approval and review IDs.

## Advisor review and evidence

| Review | Change and evidence |
|---|---|
| CPO | Clarified simulation, prompt-only MCP instructions, sample size and temporary storage. Separated expired checks, insufficient credit for a draft and depleted demo funds. Refresh preserves a selected model. [Browser tests](../../e2e/cloud-video.spec.ts) exercise both Vivix composers, cost changes, deliberate approval and playback in Assets. |
| CTO | Cleared inherited media roots and rejected inconsistent sandbox configuration. Permanent job errors pause retrieval. Throttling preserves the retry time. [Contract and service tests](../../tests/unit/vivix.test.ts) exercise exact model access, W funding, both error layers, missing handles, approval, restart, disabled access and interrupted import with one submission. |

Both advisors cleared Phase 3 after a second source review. The CTO also confirmed that the final error handling preserves the disabled state while hiding unexpected transport details. The implementation checks ran separately on macOS arm64. Repository validation passed with 433 unit tests, 5 desktop tests, zero Svelte diagnostics and no dependency boundary violations. The packaged runtime passed 20 Playwright tests in Chrome. The Vivix test played samples from both surfaces. The fal test played a sample from Model Lab after checking the same estimate in Generate Media.

## Next gates

[Phase 4 read-only access](./phase-4.md) is implemented separately from this demo. The demo still cannot accept a real key.

**Phase 5** requires a current, expiring rate card, verified credit conversion and workspace permission, explicit spend cap and separate approval for a single five-second clip. Confirm the output host and retention rules, test unauthenticated retrieval and reconcile the provider's activity. See the [release tests](./architecture.md#release-tests). No live credential belongs in chat, a script, the fal field or Agent Settings.
