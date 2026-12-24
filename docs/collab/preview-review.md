<!-- SPDX-License-Identifier: MIT -->
# Review one preview before deploying a site

**Product proposal · 24 December 2026** · [Editor roadmap](roadmap.md) · [Current controls](agent-capabilities.md)

A director sends a rough cut to a vocalist. The vocalist replies, “Hold this shot until the second line.” The director sees exactly which frames they meant, even if the edit has moved on. Success means both people know which version they reviewed and what the director decided.

Start with asynchronous feedback. It works across time zones and gives us a way to test whether people finish a second round without chasing files or asking which version to watch. Live presence, paid rendering and a shared project drive can wait.

## What works in Studio today

The baseline is [dev at 586761f](https://github.com/Nexartis/open-creator-studio/tree/586761ff72ea1fb284955e81aeb754522ef3fc7c). The following exercises run on one workstation. The remote steps below are proposed.

| Try today | What it proves | Evidence |
| --- | --- | --- |
| Open a composition, select a range, save a private note and reopen it. | The notebook has its own revision. Adding a note checks the timeline revision and range. | [Storage](../../src/lib/server/editor-notes.ts) · [Conflict tests](../../tests/unit/editor-notes.test.ts) · [Browser flow](../../e2e/editor-collab.spec.ts) |
| Compare two finished cuts. Scrub, change the monitored mix and return to the editor. | Playback shares a clock and one audible mix. The mix selector does not lock the timeline's audio tracks. | [Player](../../src/lib/components/CompareCuts.svelte) · [Comparison tests](../../e2e/compare-cuts.spec.ts) |
| In a disposable project, propose a mute, refuse it, then approve a fresh proposal and undo it. | Reviewed clip adjustments check the revision and record an inverse. The batch schema has no shot replacement operation. | [Editor actions](../../src/lib/server/agent-os/editor.ts) · [Approval tests](../../tests/unit/editor-agent.test.ts) |
| Inspect room and invitation tools. | They call a trusted Creator site. The site-free review journey needs its own authorization path. | [Sync client](../../src/lib/server/actions/sync-actions.ts) · [Client tests](../../tests/unit/cubisync-mcp-actions.test.ts) |

## First experiment with two people

1. **Choose a cut.** The director selects a finished version and a range. Show the exact preview, included sound, recipient, allowed actions and expiry. Keep originals, paths, private notes, account details and adjoining footage out. Cancel leaves the machine untouched by network activity for this operation. A local-only project cannot start a transfer.
2. **Invite one reviewer.** The vocalist can decline without receiving media. Acceptance lets the intended account open that preview and reply. Keep access to other versions off. Neither participant needs a deployed Creator site. A forwarded invitation must fail for another person.
3. **Return a note.** Anchor the comment to the immutable preview, its source timeline revision and a frame or range. Preserve the time mapping for a trimmed preview. If the director has since edited the cut, reopen the original reference and offer an explicit re-anchor. Never move a note silently.
4. **Decide locally.** The director can acknowledge, request a change or close the note. A separate local approval applies a supported edit and records one undo step. A note is never a tool command. Close and reopen both apps to verify the decision and revision.
5. **Withdraw access.** Stop active streams and block the next read, seek, resume and reply after withdrawal. Explain any preview bytes already delivered and the limits of recall. Keep the director's local work usable when offline or when the service is unavailable.

Start with synthetic media and separate accounts. Pause the pilot on any access beyond the selected preview, wrong-version feedback, silent upload or repeated side effect. Test duplicates, a dropped connection, an unavailable grant service and a switch of account mid-transfer. A repeated delivery must produce one visible note. An interrupted transfer must stay unplayable until its size and digest match.

## Follow-up decisions

| Order | Outcome | Proof required |
| --- | --- | --- |
| 1 | The vocalist chooses to return one take. | A separate permission in the opposite direction names one contribution. Record who offered which version. Declining preserves the original review. |
| 2 | The director auditions an alternate picture against locked sound. | On a copy, approve a revision-checked shot replacement. Compare audio sources, timing, fades, routing and gain before and after. Undo restores the original cut. |
| 3 | Both contributors review a proposed split. | Give composition, sound recording and video independent versions and named revenue pools. Each pool totals exactly 10,000 basis points. Changes reopen only the affected decisions. Credit, rights grants and publication each need their own review. |
| 4 | The director pairs a Creator site later. | Verify the same account and ask for access to the selected version. A different account or a revoked grant gets no data. Connecting a site never initiates publication. |

## What to measure

Measure time from invitation acceptance to the director seeing the first correctly anchored note, manual resends, stale notes caught before edits and voluntary second rounds. Compare with each pair's usual file exchange. Ask both people privately which version they saw and what they believed they had shared. Stop and change the design if either answer differs from the recorded scope. Collect counts and elapsed times with consent. Exclude project text, paths, media and credentials.

Keep the MIT editor, local models, user-supplied connections, rights tools and exports independently useful. Evaluate optional managed delivery, version recovery and storage once pairs repeat the workflow. Test willingness to pay for saved coordination time before setting prices. Keep [cloud jobs](../cloud-media/README.md) separate. The existing [job service](../../src/lib/server/cloud-clip-service.ts) and [budget](../../src/lib/server/media-budget.ts) already reserve estimates and recover known jobs. A provider estimate cannot guarantee a maximum invoice.
