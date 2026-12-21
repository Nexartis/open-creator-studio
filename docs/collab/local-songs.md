<!-- SPDX-License-Identifier: MIT -->
# Create a song on your device

In Home, choose a project and **Create song**. In the Collab editor, click the music note or enter `/song velvet synth bass, crisp hats, wide dawn chorus` in Chat. Studio opens a local draft. The slash command stays on the device even when chat uses an external model. For a saved note, **Draft in chat** always starts a read-only review.

1. Pick **ACE-Music V1 Flash**. The readiness check looks for an existing local service or the command-line program and model files. The first generation may need to load several gigabytes into memory.
2. Choose **Instrumental** or **With vocals**. For vocals, add your own words and section labels such as `[Chorus]`. Use a short caption for genre, rhythm, instruments, arrangement and voice.
3. Set the length and tempo. **Fit cut** rounds up to whole seconds for supported lengths. Move the playhead into the cut to use **Fit remaining** from that position to the end. For example, six bars in 4/4 at 96 BPM last 15 seconds. Tempo and length guide the model. Check the actual downbeat by ear.
4. Click **Generate song**. Leave Studio running. The progress panel can close while the job runs. Reopen it from the music note in the same editor. If you switched projects, find the completed take in the original project's Assets before submitting again.
5. Preview the audio. Move the playhead to your intended starting point and check the displayed time. **Add to A1** inserts a clip. Existing music is preserved and plays alongside the new clip. To compare arrangements, mute the existing music or work on a copy. Press **Play** in **Live Cut** to audition the mix, even before adding pictures. You can hear trims, gain, mutes and fades. Render a new master to check final loudness and picture.

**Model Lab → Song studio** also exposes key, seed, whole-song rendering and ABC notation. The **AethrMusik** option uses a separate cloud account. A quote sends the description and any lyrics to that provider. Review the quoted credit cost before approving. Changing the inputs or key clears the quote. If submission is unconfirmed, check your provider account before requesting another take. Local generation never falls back to a paid provider.

## Install ACE-Music V1 Flash

Follow the upstream [installation guide](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/v0.3.2/docs/INSTALL.md) and review the [model terms](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash). Studio does not bundle the model or its runtime. The [v0.3.2 release](https://github.com/ACE-Music/ACE-Music-V1-Flash/releases/tag/v0.3.2) includes a Mac arm64 CLI archive and a SHA-256 file. Verify the archive before extracting it. Studio looks in its toolbox, the user's local bin directory and the executable search path.

With the CLI installed, run these commands in order. The preview shows the download size before any weights are fetched.

```sh
acemusic hardware
acemusic setup
acemusic download --dry-run
acemusic download
acemusic service start --model flash
```

The service is optional for a supported CLI install. On Apple Silicon, allow space for the MLX language model, drafter, diffusion model, decoder and Python environment. Use the default model directory or the same configured model location for the CLI and Studio. When using a custom runtime, start its loopback service first. Keep other generation services on separate ports. A service running a different model can prevent Flash discovery.

Use **Recheck** in the composer or **Refresh Probe** in Model Lab after installation. A file check alone cannot verify inference, available memory or performance. If startup fails, check `acemusic ps`, finish any partial download, and verify a small instrumental before a full song. To release memory when all songs finish, run `acemusic service stop`.

**ACE-Step 1.5** in this editor uses the separate acestep.cpp adapter. It requires both ace-lm and ace-synth, plus compatible GGUF files for the language model, DiT, encoder and VAE. The standalone Flash install does not provide those binaries.

## Use MCP

Call `studio_media_capabilities`, then `studio_get_timeline` and inspect the project and scene. A tool-capable client can request `studio_generate_song_acemusic` with these example arguments after substituting real IDs.

```json
{
  "projectId": "your-project-id",
  "sceneId": "your-scene-id",
  "caption": "Synthwave, bright analog arpeggios over a dry kick, six bars with a resolved ending",
  "bpm": 96,
  "durationSeconds": 15,
  "wholeSong": true
}
```

The tool follows local write consent and review settings. A successful call saves a stereo audio take in the project. Audition it before requesting `studio_add_timeline_clip`. Check the actual start, duration, bus and gain with `studio_get_timeline`. Never resubmit an uncertain request before checking `studio_list_assets`. See [agent controls](agent-capabilities.md).
