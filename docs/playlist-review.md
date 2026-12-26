<!-- SPDX-License-Identifier: MIT -->
# Review a Bezz playlist

Open the timeline editor, press **Ctrl+K**, and choose **Open Co-Drive Agent Rail**. Under **Review a Bezz playlist**, choose a small playlist JSON exported for Human Creativity Studio. Keep the original recording in its library.

1. Select a clip. The displayed range and screening marks use time in the source file. **Reported screening** is the sender's label. Rights and sender identity are unverified.
2. Expand **Check file and selection digests** to compare the claimed file hash with an independent inventory and the selection hash with the sender's receipt. Studio has only the JSON and cannot verify the underlying media.
3. For a single eligible Rocks selection, choose **Add a timecoded note**. Enter seconds from the clip start and check the displayed source time. The in-point is inclusive and the out-point is exclusive. A 12.5 second offset from 00:01:30 becomes 00:01:42.500.
4. **Download note for Rocks** writes a JSON draft through the browser. Store it in a private directory. The draft contains the note, source digest, clip metadata, revision and time. Nothing is delivered automatically. Keep private paths and personal data out of the note.
5. **Clear review** removes the current selection and unsaved note from the panel. The browser controls copies already downloaded.

On the receiving device, use an opt-in Rocks build with the note checker available. Select the current original each time.

```sh
omarchy-rocks-review --check-note /absolute/current-selection.json < /absolute/note.json
```

A match reports the source position, reply digest and an unverified state. It applies no edit. Select a new original after a recut. This check cannot discover an independent change in the player library.

## Recover a lost local decision

If a reply was interrupted or Studio restarted, reopen **Review a Bezz playlist** in the same local Studio profile. Choose the original pathless selection. Studio refuses new ledger entries when text cleanup would change the selection. Export a clean selection from Rocks if needed. Picking a file performs no lookup. Choose **Check local receipt** to compare that selection’s metadata with the operator ledger on this device. Media, draft notes and file paths stay out of this request.

A matching result reports the local status at the time of the check. Approved, rejected and cancelled decisions remain terminal. Pending means the ledger recorded no final answer at that time. The lookup cannot restore an inbox, consume consent or execute a decision. A missing result, different selection or changed privacy context must be resolved with the original operator. Do not repeat an action based on an unavailable reply.

The operator-only `POST /api/local/agent-os/playlist-review` request uses `action` set to `status` and the original `handoff` object. The local runtime checks its own principal and privacy policy. The handoff ID alone is insufficient. The response never establishes sender identity, an active external grant, delivery to a peer or authority to use the media. Local lookup does not expose a new agent tool.

## Scope and interoperability

- The offline reader accepts up to 65,536 bytes and 100 items addressed from `omarchy-rocks/bezz` to `open-creator-studio/co-drive` under `omarchy.playlist-handoff/v1`. Sender-controlled text stays inert. A raw document with local paths, duplicate keys, invalid totals or out-of-bounds selections fails. The file picker reads on-device and does not call the agent.
- A note requires the single-clip Rocks export with its minimal metadata, exact millisecond duration, explicit bounds and an unreviewed or needs-fix status. Studio rejects a single custom review if text cleanup changes its clip title. The playlist ID is `pl_` plus the canonical original item's SHA-256. The draft retains that revision, reverses the route, creates fresh request identifiers and attaches one unreviewed screening marker. Extra destination, thread, handover, descriptive or existing marker fields prevent return drafts.
- The Agent OS catalog exposes `studio_inspect_playlist_handoff` to MCP in Observe mode. It accepts a single `document` string and returns counts, the canonical digest, `untrusted: true` and `executed: false`. Supply only authorized metadata to an agent. The action redacts document arguments from its tool-start event and detailed receipt. A transport or external caller may maintain separate logs.
- No file resolution, project load, signed peer admission, consent consumption, upload or registration occurs. Identity and approval must come from a trusted host before an operation with effects.

## Verification

Use the pinned package manager and an isolated test environment.

```sh
corepack pnpm exec vitest run tests/unit/playlist-handoff.test.ts tests/unit/middleware-and-mcp-parity.test.ts
corepack pnpm run desktop:runtime
corepack pnpm exec playwright test e2e/playlist-review.spec.ts
```
