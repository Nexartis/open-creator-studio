<!-- SPDX-License-Identifier: MIT -->
# Rehearse a CH01 sponsor cut

Open **Human Creativity Studio**, choose a project and expand **Sponsor brief** below the launch artwork. You can use the checklist offline without an account or agent.

1. Choose **Birthday card** (6 seconds), **Series opener** (6 seconds) or **Closing spot** (15 seconds). If you have a production brief from Sponsor Studio, use **Open brief JSON** to select the matching cut.
2. Review the cut requirements, including the spoken and visible disclosure, captions and permission to use every asset in advertising.
3. Choose **Open editor** to work on your timeline. The checklist leaves its duration and content unchanged. If you already have a master, choose **I have a finished master** for the private file review.
4. Return to the same project in the same window to revisit the choice. **Clear brief** removes it for this project. Reloading or closing the window clears all choices.

## What stays local

Studio reads a single CH01 production brief JSON file up to 16 KiB. The supported schema is `ch01.production-brief/v1` with a local rehearsal purpose, required approval and upload disabled. Studio validates the cut, product and duration, then retains only the template choice in memory. The checklist comes from Studio. Imported text and file names are excluded from the project, agent prompts and media exports.

A saved Sponsor check has its own comparison button. A sidecar or order cannot be opened as a production brief. If a file cannot be opened, keep your current choice, select a cut manually or use the original production brief. No file upload, booking, rights clearance, purchase or publication occurs through this panel.

## Check a finished file

1. Select the matching birthday card, series opener or closing spot. Choose **I have a finished master**, then **Choose video**. Use a standalone MP4 or WebM up to 64 MiB in a codec supported by your browser. The preview uses a snapshot in memory. A file dropped on the private brief stays out of the project.
2. Read the dimensions and duration. Expand **SHA-256** for the complete digest. The video must have the chosen duration to the nearest millisecond. Unmute the preview to check the spoken disclosure. Check the visible label, captions, picture and sound independently.
3. If a partner used **Save local check** in Sponsor Studio, choose **Compare Sponsor check** and select that JSON file (up to 16 KiB). Studio compares the cut, product, duration, dimensions, byte count and digest. A mismatch blocks this review until you select the matching pair or start again. The report supplies no version, rights decision or proof that the file is still current.
4. Confirm the supplier’s version separately and enter its positive number using up to nine digits without a leading zero. Open **Check evidence** and reference all picture, recording and composition rights across the entire file, including underlying contributions. Keep the supplier’s cue sheet separately. Studio has no edit list for this file.
5. Changing the version, replacing the video or comparing another report clears the entries even when the bytes are identical. Choosing **Clear file** or **Hide master checklist**, collapsing **Sponsor brief**, changing the cut or project, or leaving this workspace clears the preview and notes. Reopen the file to check a later change on disk.

No file is uploaded or added to the asset library by these controls. Pasting a filename into the editor or dropping files elsewhere on the canvas is a separate workflow. Do not enter personal names or contact details.

## Existing installations

The application uses the Human Creativity Studio display name. Existing package names, project paths, plugin IDs, Vela aliases, MCP server name and export identifier `open-creator-studio` are unchanged. Keep your existing profile and media folders in place. The Linux menu shows Human Creativity Studio and keeps Open Creator Studio as a search keyword.

## Review the sources in a new render

Choose **Assemble & Master Timeline** and open **Review sources** below the editor. The sheet belongs to that render in the current window. It records the input revision and shows the beginning of the master’s SHA-256 digest. A recut needs a new render. Reloading clears the sheet.

- Read the source and master ranges in seconds. End times are exclusive. For example, a music clip trimmed to start at 3 seconds and requested for 8 seconds contributes 3–9 seconds of source to a 6-second picture. A dissolve can show two pictures at the same time. Music, voice and effects keep their own delays. Track numbers refer to positions in the picture or audio list.
- Compare the plan with both measured stream lengths. Check any unmeasured or different duration against the file. The plan describes editorial timing. It cannot detect shorter inputs, repeated frames, silent samples, encoding offsets or every loop. A still has no timed source range. Select **Keep clip audio** to include sound from each video as well as any selected soundtrack. Turn it off and mute or remove every other track to render a silent preview.
- **Import bytes match** means the observed source agrees with both the local asset and its import record. **No import record** leaves the cue visible for manual review. Resolve any conflicting or unavailable sources before attributing the master.

## Prepare a private advertising review

Choose **CH01 advertising** and expand **Check evidence**. Enter a client code, placement, territory and start and end dates. The end date must be today or later in UTC. Use a local reference of up to 80 characters to find the complete record you keep separately. Never shorten an issuer identifier to fit. If an entry exceeds its limit, the worksheet shows the whole entry and keeps the review incomplete until you correct it. Keep names, contact information and documents out of this window.

1. Enter the permission reference, credit and last covered day for each contribution. Use **No expiry** only when the record explicitly has no end date. A permission ending before the final day leaves the entry open. Verify the start date and all other terms against the original. Check each recording and its composition separately, even on a voice or effects track. Document the reason if a composition does not apply.
2. Check that the references cover this edit, advertising use, voices, likenesses and logos. The worksheet can be complete for independent review only when the timing and source checks also pass. Silent previews cannot establish audible clearance.
3. Mark a withdrawn permission to erase that entry. Changing any entry clears your confirmation. Changing the use details clears all entries. **Keep private**, leaving the editor, changing the cut or reloading clears the worksheet.
4. **Draft permission request** shows a template with placeholders. Nothing is sent. The worksheet stays out of the project, media metadata and agent requests.

A complete worksheet records what you checked in this window. It cannot verify a license, change split agreements, approve an ad or authorize delivery. Recheck the exact master and current permissions before any later use.

## Compare timing, loudness and playback

**For a Studio timeline**, select **−16 LUFS (CH01 sponsor · measure export)** in the master loudness menu and render. Open **Review sources**, select **CH01 advertising**, expand **Check master** and choose the placement. The timing check uses the edit and both encoded streams. A birthday card and a series opener each need exactly 6 seconds. A closing spot needs 15 seconds. Changing the placement clears the playback checks and permission entries.

On an eligible export, **Save measurements** downloads one small JSON file. It contains a schema name, the master’s SHA-256 digest, byte count, dimensions, duration and measured levels. Keep this file private. **Clear file** cannot remove copies you have saved.

**For a finished file**, enter the supplier version and expand **Check master**. Choose **Open measurements** and select that report. Studio accepts a UTF-8 `studio.sponsor-measurement/v1` file up to 16 KiB and compares every file property with the local video. A report can be edited outside Studio. Treat the readings as a claim until independently measured. The separate **Compare Sponsor check** button takes the partner’s cut report.

Check for integrated loudness from −17 through −15 LUFS and a true peak at or below −1.5 dBTP. Missing readings need further investigation. Listen to the entire file, look for the paid sponsorship label and compare captions with speech. These are human checks. Complete the separate rights worksheet for the same use. Local completion grants no rights, booking, delivery or approval.

### Measure an existing file from source

The optional command runs from a matching Studio source checkout with the frozen workspace dependencies installed, Node 22.17 or later, FFmpeg and FFprobe. Desktop packages do not install this command. Use a file inside a configured Studio media folder. The default folder is `~/Media/open-creator-studio`. The example writes the result only after a successful run. Choose a new private output name.

```sh
report=$(node scripts/check-sponsor-master.mjs "$HOME/Media/open-creator-studio/spot.mp4") &&
  (umask 077 && set -C && printf '%s\n' "$report" > spot-levels.json)
```

On Windows, save the report as UTF-8. Use a separate output file.

```powershell
$report = node scripts/check-sponsor-master.mjs "$HOME/Media/open-creator-studio/spot.mp4"
if ($LASTEXITCODE -eq 0 -and -not (Test-Path -LiteralPath .\spot-levels.json)) {
    $report | Set-Content -Encoding utf8 -LiteralPath .\spot-levels.json
}
```

Use a standalone MP4 or WebM up to 64 MiB with one picture track and at most one audio track. Extra streams, including separate subtitle tracks, require independent inspection. Container and track timestamps must describe the intended cut. Some encoders add padding. Verify timing and re-export if needed. The tool reads a bounded local snapshot in a temporary directory, removes it on normal exit and prints measurements without the source name or path. A missing or silent audio track produces unknown levels. Never overwrite the source with the report.

## How Studio checks a new master

A new timeline export writes the integrated loudness and true peak measured during optional final-file quality control. Unmeasured or silent files have null values for these fields. A preset describes an intended level. Older exports may show preset values instead of readings. Measure final files independently before delivery.

Studio streams each distinct contributing file before and after rendering. This adds local reads, particularly on large or linked media. No additional media copy is required. The observations can detect changes between reads. They do not freeze files during rendering or prove what every encoded frame contains.

Studio saves a local reference for the project and output location. It binds the saved revision and master digest to the contributing files, planned ranges and matching import evidence. Before automatic attribution, Studio reads the sources again and checks the current records. Changed or ambiguous evidence, an unavailable input or a superseded cut stops automatic attribution. Check the files and permissions and render again.

Older timing references still check only the cut and master. Copied files at new locations, supplied masters and files without a reference still use the external edit list. Verify these independently. If you return to an older build, it may reject a newer reference or lack these checks. Keep a profile backup and use the current build for attribution.
