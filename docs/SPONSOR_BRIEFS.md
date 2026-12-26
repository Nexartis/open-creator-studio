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
4. Confirm the supplier’s version separately and enter its positive number. Open **Check evidence** and reference all picture, recording and composition rights across the entire file, including underlying contributions. Keep the supplier’s cue sheet separately. Studio has no edit list for this file.
5. Changing the version, replacing the video or comparing another report clears the entries even when the bytes are identical. Choosing **Clear file** or **Hide master checklist**, collapsing **Sponsor brief**, changing the cut or project, or leaving this workspace clears the preview and notes. Reopen the file to check a later change on disk.

No file is uploaded or added to the asset library by these controls. Pasting a filename into the editor or dropping files elsewhere on the canvas is a separate workflow. Do not enter personal names or contact details.

## Existing installations

The application uses the Human Creativity Studio display name. Existing package names, project paths, plugin IDs, Vela aliases, MCP server name and export identifier `open-creator-studio` are unchanged. Keep your existing profile and media folders in place. Updated Linux menu entries also include Open Creator Studio as a search keyword.

## Review the sources in a new render

Choose **Assemble & Master Timeline** and open **Review sources** below the editor. The sheet belongs to that render in the current window. It records the input revision and shows the beginning of the master’s SHA-256 digest. A recut needs a new render. Reloading clears the sheet.

- Read the source and master ranges in seconds. End times are exclusive. For example, a music clip trimmed to start at 3 seconds and requested for 8 seconds contributes 3–9 seconds of source to a 6-second picture. A dissolve can show two pictures at the same time. Music, voice and effects keep their own delays. Track numbers refer to positions in the picture or audio list.
- Compare the plan with both measured stream lengths. Check any unmeasured or different duration against the file. The plan describes editorial timing. It cannot detect shorter inputs, repeated frames, silent samples, encoding offsets or every loop. A still has no timed source range. If every audio clip is muted or removed, Studio generates a fallback bed.
- **Import bytes match** means the observed source agrees with both the local asset and its import record. **No import record** leaves the cue visible for manual review. Resolve any conflicting or unavailable sources before attributing the master.

## Prepare a private advertising review

Choose **CH01 advertising** and expand **Check evidence**. Enter a client code, placement, territory and start and end dates. The end date must be today or later in UTC. Use short references to evidence you keep separately. Keep names, contact information and documents out of this window.

1. Enter the permission reference, credit and last covered day for each contribution. Use **No expiry** only when the record explicitly has no end date. A permission ending before the final day leaves the entry open. Verify the start date and all other terms against the original. Check each recording and its composition separately, even on a voice or effects track. Document the reason if a composition does not apply.
2. Check that the references cover this edit, advertising use, voices, likenesses and logos. The worksheet can be complete for independent review only when the timing and source checks also pass. A generated fallback bed needs separate review.
3. Mark a withdrawn permission to erase that entry. Changing any entry clears your confirmation. Changing the use details clears all entries. **Keep private**, leaving the editor, changing the cut or reloading clears the worksheet.
4. **Draft permission request** shows a template with placeholders. Nothing is sent. The worksheet stays out of the project, media metadata and agent requests.

A complete worksheet records what you checked in this window. It cannot verify a license, change split agreements, approve an ad or authorize delivery. Recheck the exact master and current permissions before any later use.

## How Studio checks a new master

A new timeline export writes the integrated loudness and true peak measured during optional final-file quality control. Unmeasured or silent files have null values for these fields. A preset describes an intended level. Older exports may show preset values instead of readings. Measure final files independently before delivery.

Studio streams each distinct contributing file before and after rendering. This adds local reads, particularly on large or linked media. No additional media copy is required. The observations can detect changes between reads. They do not freeze files during rendering or prove what every encoded frame contains.

Studio saves a local reference for the project and output location. It binds the saved revision and master digest to the contributing files, planned ranges and matching import evidence. Before automatic attribution, Studio reads the sources again and checks the current records. Changed or ambiguous evidence, an unavailable input or a superseded cut stops automatic attribution. Check the files and permissions and render again.

Older timing references still check only the cut and master. Copied files at new locations, supplied masters and files without a reference still use the external edit list. Verify these independently. If you return to an older build, it may reject a newer reference or lack these checks. Keep a profile backup and use the current build for attribution.
