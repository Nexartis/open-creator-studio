<!-- SPDX-License-Identifier: MIT -->
# Collab editor and agent controls

Open a composition and select a clip or highlight a time range. These commands run in the **editor** even when no chat provider is connected. They use the same action registry, consent checks and receipts as the rest of Studio.

| Message | Result |
| --- | --- |
| `/song gliding analog bass and soft arpeggios` | Opens the [local song composer](local-songs.md) with a brief. No chat request is sent. Press **Generate song** to run it. |
| `inspect timeline` | Lists timing, track and label for up to eight clips. A highlighted range filters the cut. |
| `sketch storyboard: street lights after rain` | Suggests three shots with camera movement and sound cues. The local template uses the project tempo, fits the highlighted range and defaults to eight beats per shot. It produces text only. |
| `show generators` | Checks built-in tools, local model files, ACE-Music loopback status and cloud presets without submitting a job. |
| `mute selected audio` or `unmute selected audio` | Proposes one change to the attached audio clip. Check the project, revision, clip and new state in Co-Drive. Approve to apply, or reject to keep the current mix. |

An edit requires local write consent and individual approval. If the timeline changes while a proposal is waiting, refresh the selection and propose the change again. A successful batch adds one undo step, clears the previous master reference and asks the editor to reload. Use **Live Cut** to preview the edits. Render again for the finished master. If an earlier render finishes after an edit, Studio keeps its receipt for comparison and leaves the newer cut in the monitor.

## MCP and tool-capable chat

Use `studio_search_tools` to discover the active installation. A reference installation reported 110 core actions and 146 after the bundled plug-ins initialized. The visible subset varies with installed extensions, current mode and chat request. General MCP clients retain the original single-clip tools. Embedded editor chat uses the reviewed batch action for clip adjustments.

| Tool | Contract |
| --- | --- |
| `studio_get_timeline` | Pass `projectId`, optional `startSeconds` and `endSeconds`, and optionally `offset` and `limit` (default 20, maximum 60). Use `nextOffset` for another page. The result includes the timeline revision and clip IDs. Source files and note contents are omitted. |
| `studio_sketch_storyboard` | Pass `projectId`, optional `idea`, timing bounds and `shots` (1–12). Each timed proposal identifies an overlapping video clip when available. |
| `studio_media_capabilities` | Pass `{}`. Check the status for each candidate before selecting a generator. |
| `studio_apply_timeline_edits` | Pass `projectId`, `expectedRevision` and 1–12 edits. Use each clip ID once. Audio supports gain, mute and fades. Video supports captions, style, transition and effects. Either track supports labels. A missing target, invalid field or stale revision rejects the entire transaction. |

Example arguments for a single reviewed change, using IDs and the revision from a prior inspection.

```json
{
  "projectId": "example-cut",
  "expectedRevision": 7,
  "edits": [
    { "clipId": "picture-01", "caption": "First light", "captionStyle": "lyric" },
    { "clipId": "music-01", "gainDb": -8 }
  ]
}
```

## What leaves the workstation

- Saving a note keeps it in the project. To ask for feedback, choose **Draft in chat**, check the text, then send it. The submitted text and response become part of the shared Co-Drive session. A note review cannot execute commands, invoke tools or use the OS agent. These exchanges are excluded from later model history. There is no MCP tool to enumerate private notes.
- Editor messages carry a project ID. The editor and its chat history filter by project. The full Co-Drive rail is a shared workstation view. This is a single-operator session, without separate reviewer accounts or access control between people at the same workstation.
- Connect Agent can select loopback Ollama, a supported bring-your-own-key provider, an external MCP client or Nexartis AI Gateway. Tool-capable chat can receive project and selection context, same-project conversation and tool results. Check the provider and permissions before sharing sensitive material. Chat credentials and media provider credentials are separate.
- Nexartis AI Gateway provides text advice only. It receives the current scrubbed message, selected times when available and a short instruction describing its role. Studio withholds prior turns, project context and tool definitions from this transport. The local commands above still work.

## Nexartis gateway configuration

Provision all five values together in the server's process environment. On desktop, an owner-only Unix profile can supply the complete set if no process override is present. A partial override disables fallback. Never put the bearer into browser settings, a prompt or source control.

| Variable | Required value |
| --- | --- |
| `GEN_AI_GATEWAY_URL` | Trusted public HTTPS origin, optionally ending in `/api/gen-ai/v1`. No embedded credentials, query or fragment. |
| `GEN_AI_GATEWAY_ID` | A non-default gateway identifier using lowercase letters, digits and hyphens. |
| `GEN_AI_GATEWAY_MODEL` | The provisioned `@cf/…` model. |
| `GEN_AI_TENANT_ID` | Tenant expected in capability and completion responses. |
| `GEN_AI_API_TOKEN` | Server-only bearer for that destination. |

Restart Studio and test the connection in Connect Agent. A test reads capabilities only. An advisory message also invokes the pinned model and may incur usage charges. Studio checks DNS, refuses redirects and validates the completed response, tenant, gateway, model and stream terminator before showing text. The contract tests use synthetic fixtures. A production profile still requires a live connection check.

## Interpreting generator readiness

- `catalog_only` means Studio has no registered execution tool for that entry. `files_detected` is a file check. Test inference separately on the target machine. `missing_files` includes a next step.
- For ACE-Music V1 Flash, discovery requests the [local service identity and state](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/main/docs/API.md) without loading models. `service_ready` indicates a loaded service. `service_warming` means the models need to load before use. A standalone CLI requires its own compatible weights. Run `studio_toolbox_status` to investigate a failed check.
- For a song, use `studio_generate_song_acemusic` with the active project and scene IDs, a caption and a duration in seconds. Add lyrics for vocals or omit them for an instrumental. The result is an audio asset in the Take Bin. Generation requires local write consent. Adding the asset to the timeline is a separate action.
- On macOS, system speech requires available English voices, FFmpeg and FFprobe. Procedural images, still animation and synthesized sound have independent readiness checks.
- A cloud preset may be disabled, simulated or pending operator verification. Visit **Media providers** for account checks. Discovery never tests keys, uploads files or spends credits. Live Vivix generation from Studio is a [separate roadmap item](roadmap.md#next--production-handoffs).

See [MCP and agents](../MCP_AND_AGENTS.md) for connection instructions.
