<!-- SPDX-License-Identifier: MIT -->
# Rehearse a CH01 sponsor cut

Open **Human Creativity Studio**, choose a project and expand **Sponsor brief** below the launch artwork. You can use the checklist offline without an account or agent.

1. Choose **Birthday card** (6 seconds), **Series opener** (6 seconds) or **Closing spot** (15 seconds). If you have a production brief from Sponsor Studio, use **Open brief JSON** to select the matching cut.
2. Review the cut requirements, including the spoken and visible disclosure, captions and permission to use every asset in advertising.
3. Choose **Open editor** to work on your timeline. The checklist leaves its duration and content unchanged. If you already have a master, choose **I have a finished master** for the manual review steps.
4. Return to the same project in the same window to revisit the choice. **Clear brief** removes it for this project. Reloading or closing the window clears all choices.

## What stays local

Studio reads a single CH01 production brief JSON file up to 16 KiB. The supported schema is `ch01.production-brief/v1` with a local rehearsal purpose, required approval and upload disabled. Studio validates the cut, product and duration, then retains only the template choice in memory. The checklist comes from Studio. Imported text and file names are excluded from the project, agent prompts and media exports.

A completed media check, sidecar or order is a different document. If a file cannot be opened, keep your current choice, select a cut manually or use the original production brief. No file upload, booking, rights clearance, purchase or publication occurs through this panel.

## Existing installations

The application uses the Human Creativity Studio display name. Existing package names, project paths, plugin IDs, Vela aliases, MCP server name and export identifier `open-creator-studio` are unchanged. Keep your existing profile and media folders in place.

## Review the sources in a new render

Choose **Assemble & Master Timeline** and open **Review sources** below the editor. The sheet belongs to that render in the current window. It records the input revision and shows the beginning of the master’s SHA-256 digest. A recut needs a new render. Reloading clears the sheet.

- Read the source and master ranges in seconds. End times are exclusive. For example, a music clip trimmed to start at 3 seconds and requested for 8 seconds contributes 3–9 seconds of source to a 6-second picture. A dissolve can show two pictures at the same time. Music, voice and effects keep their own delays. Track numbers refer to positions in the picture or audio list.
- Compare the plan with both measured stream lengths. Check any unmeasured or different duration against the file. The plan describes editorial timing. It cannot detect shorter inputs, repeated frames, silent samples, file replacement, encoding offsets or every loop. A still has no timed source range. If every audio clip is muted or removed, Studio generates a fallback bed.
- A local record indicates a path match to an imported asset. Verify the actual source bytes and all required credits independently. A missing path match leaves the cue visible. Resolve conflicting bounds or multiple matches before attributing a source.
- Choose **CH01 advertising** to see the rights checklist. **Draft permission request** opens a template in this window. Fill in the recipient, client, source, territory, term and permitted edits separately before any contact. **Keep private** dismisses it. The review and use choice stay out of media metadata and agent requests.

Studio saves a local timing reference alongside each new timeline receipt, keyed to the project and output location. Automatic attribution at that location checks the revision and file digest. A changed cut or file needs a new render. Files copied to a different location, supplied masters and older releases without a timing reference still use the project’s external edit list. Verify those independently.

The sheet applies to the local editor’s timeline master. It does not certify a supplied file, change split agreements, issue rights or approve a campaign. Compare any later publication against the exact master and current permissions.
