<!-- SPDX-License-Identifier: MIT -->
# Collab studio • from idea to approved cut

The primary workspace is the composition. A director can bring a rough idea, select two bars on the timeline, ask for alternatives, listen to the same mix against two renders and leave a precise revision request. The editor should still do useful work offline. This release targets one operator and an assistant on a workstation. Remote multi-user presence is a later milestone.

**Planning update · 24 December 2026.** [Review one preview](preview-review.md) defines the proposed next experiment and its release gates. Asynchronous feedback comes first. The table below keeps the broader production backlog. The local pilot remains usable independently.

## Product decisions

| Reviewed pattern | Decision for video |
| --- | --- |
| ABI Chat SDK separates participants, messages, runs, proposals and reviews | Keep creative conversation separate from edit authority. An approval refers to specific arguments and a revision. Preserve the current tool registry and consent store. |
| Showrunner keeps the shared proposal distinct from the production state | Sketch a beat sheet without touching a timeline. Reject stale edits. A comparison can play completed renders without changing either project. |
| CubiCube separates owners from invited collaborators | A reviewer should be able to comment without access to media storage, credentials, publishing or spend. Add roles before remote sharing. |
| OzzyDev separates the visible conversation from the worker and approvals | Keep a pending action reachable when the companion is minimized. Ensure stopping a local view never silently resubmits a paid job. |
| [Frame.io comparison](https://help.frame.io/en/articles/9952618-comparison-viewer) and [Premiere comment markers](https://helpx.adobe.com/premiere/desktop/collaborate-with-others/share-for-review-using-frame-io/import-comments-as-markers.html) | Side-by-side or split wipe, shared scrub and a single soundtrack. Review feedback belongs at a time or on a range, with a jump back to the cut. |
| [MCP tool interaction guidance](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) | Make tool names, targets and denials inspectable. The operator can refuse a command regardless of model confidence. |

These are design references. The desktop editor runs without a hosted chat dependency. No proprietary SDK or third-party product assets are bundled.

## Now · workstation pilot

1. **Find the first action.** Offer an original motion introduction, reduced motion, replay, active project, file import and direct entry into the editor. Returning editors can skip the intro immediately.
2. **Compose with the agent.** Start locally. Ask for a storyboard, inspect the timeline and check usable media engines. Select a clip or drag across the notes lane. Use a point note for a single frame and a range for pacing. Keep the playhead, selection, project and revision visible. Let the operator send selected context explicitly. Support keyboard access to the same feedback workflow.
3. **Protect the cut.** Save project notes with optimistic concurrency. Check the revision before applying an edit. Preserve undo and redo. Keep consent, agent connection and pending approvals accessible. Embedded chat, external MCP tools and the managed chat gateway have different permissions.
4. **Judge alternatives.** Compare two finished timeline renders, including different projects. Use one time origin, clamp to the shorter duration, play one audio source, allow scrubbing and swapping. Keep the existing same-project packet diff for technical review. Never duplicate a generation to compare takes.
5. **Start with sound.** Launch the local song composer from Home, the editor or a local `/song` brief. Use the active cut’s tempo and offer its duration. Preview before placing on A1. Keep reusable takes independent of the edit. Keep the cloud quote in a separate provider view. See [local song workflow](local-songs.md).

**Exit checks.** Launch without account setup. Save a note, reload and reopen it on the right cut. Test a conflict from two sessions. Verify a rejected edit leaves the revision unchanged. Verify play, pause, seeking, changing the mix and closing comparison stop or synchronize both streams. Test one real media pair with matching sound and an isolated pair in CI. Keep the narrow viewport usable without hiding the submit control.

## Architecture and boundaries

```text
Home → project → multitrack editor ↔ time selection + note book
                       │                      │
                       │            explicit message context
                       │                      ↓
               render receipts       local router / BYOK / gateway chat
                       │                      │
             paired local player        proposals + consent ← MCP clients
                       │                      ↓
                    monitor        action registry → revision check → store
                                                     │
                                            render / asset / job
```

- A timeline is authoritative for clip paths, trim, timing, buses and gain. A receipt identifies a finished export. The comparison references receipts and streams local files on demand. Do not preload the whole library. Two decoders are the cost of instant comparisons. Defer proxy creation until playback drift or device load warrants it.
- A note references a project, source revision and time bounds. Resolve or remove it explicitly. A later edit can invalidate the original time range. Prefer a visible stale marker over silently relocating feedback.
- Use Studio's operator session, local database and registry for writes. A provider response is untrusted. Never pass local file paths or full note history as automatic remote context. A model connection does not supply access to a separate media provider.
- A managed gateway profile has exactly one authority. Set GEN_AI_GATEWAY_URL, GEN_AI_GATEWAY_MODEL, GEN_AI_GATEWAY_ID, GEN_AI_TENANT_ID and GEN_AI_API_TOKEN together in the server process environment. Prefer a secret manager at launch. Desktop can also load a complete owner-only Unix Studio profile. An incomplete process override blocks file fallback. Restart and test capabilities before selecting the gateway. The token stays server-side.
- The local router and external clients use the registered actions. The Nexartis chat transport is advisory until a structured proposal can be validated, reviewed and committed via the same registry. Avoid translating free-form model output directly into mutations.

## Next · production handoffs

| Priority and owner | Dependency and implementation | Acceptance gate |
| --- | --- | --- |
| Later · Media platform | Evaluate paid Vivix only after a dated rate card, balance check and exact per-job consent. Extend the existing durable job ledger. Keep uploads separately gated. | Rehydrate an accepted job after restart, reconcile actual credits, retrieve once and avoid automatic paid retries. |
| P0 · Editor | Version stacks with independent picture, locked sound and per-shot alternatives. Attach notes to media time plus edit time and a source hash. | Swap one shot in a duplicated cut, undo it and prove the original audio and video remain intact. |
| P0 · Agent platform | Register each new edit once. Add scoped capability declarations and tool result previews for gateway and BYOK chat. | Compare the actual tool list across transports, reject forged capability requests and test stale approval replay. |
| P1 · Design | Add frame drawing, lasso regions, thumbnail storyboards and prompt chips for angle, motion, length, mood and continuity. | Select a region by mouse or keyboard, preview what leaves the machine, then cancel with no network transfer. |
| P0 · Collaboration | Separate reviewer, editor and owner. Bind a preview and response to one cut version. Defer live presence and any optional adapter until the review flow works. | Two users can discuss an offline edit, reconnect and resolve conflicting changes without sharing credentials. |

## Media readiness and later bets

Keep discovery distinct from execution. Confirm a supported engine, licensed weights, memory budget, a compatible input mapping and an output validation test before advertising a model as runnable. Track release evidence separately from hardware readiness.

| Workload | Verification target |
| --- | --- |
| Frames and motion | [Z-Image](https://github.com/Tongyi-MAI/Z-Image), Wan and [LTX-2](https://github.com/Lightricks/LTX-2) need per-runtime test fixtures. Verify shape, duration and use of reference frames. |
| Sound and songs | Keep offline synthesis available. Use [ACE-Music Flash](local-songs.md) or a configured [ACE-Step](https://github.com/ACE-Music/ACE-Step-1.5) engine. Test each backend separately. Add stem timing and loudness checks. |
| Narration and dialogue | Probe installed system voices and Kokoro. Test [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) and [Dia2](https://github.com/nari-labs/dia2) with licensed voices, speaker boundaries and per-speaker timing. Never infer permission to clone a voice. |
| Cloud video | Recheck [Vivix W1.2 billing](https://docs.vivix.ai/video-generation/w-video-generation) and [fal pricing](https://fal.ai/docs/platform-apis/v1/models/pricing) before a paid pilot. A successful discovery response does not prove generation rights. |

Later, evaluate distributed rendering, real-time voice direction and shared sessions after independent device recovery and authorization tests. Measure time to first editable cut, stale-note recovery, playback drift and consent failures with local diagnostics. Never include project text, raw media paths, credentials or signed URLs in telemetry.
