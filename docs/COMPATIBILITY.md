<!-- SPDX-License-Identifier: MIT -->
# Human Creativity Studio compatibility

The product name changed. Existing installations still use several names from Open Creator Studio. Keep them when upgrading, writing plugins or connecting an agent. Avoid creating a second profile just to change the label.

| Surface | What to expect |
|---|---|
| Desktop | Human Creativity Studio appears in updated windows. Existing macOS installations use `Open Creator Studio.app`. Windows keeps the original install directory and shortcut names. Linux desktop search recognizes the old name. |
| Projects | Keep the existing profile, media roots, plugin IDs, SQLite databases and keyring service and account identifiers. A keyring display label can change without changing the lookup key. |
| Commands | Keep `open-creator-studio`, `@open-creator-studio/*` packages and existing `OPEN_CREATOR_*` settings. |
| Agent discovery | Vela identifies itself as `vela` with the display name **Vela — Human Creativity Studio**. The MCP server and application ID remain `open-creator-studio`. Older inbound `co-drive` and `studio-codrive` IDs remain readable. Emit `vela` on new handoffs. |
| Media | Keep the recorded C2PA generator, OTIO metadata, `omarchy.media-sidecar/v1` schema and filenames. Existing titles, Director Cut templates and their default HUD text are part of the rendered output. Review the text before exporting. Preserve prior signed evidence. |

## Before upgrading

1. Record your installed version and the release tag. Check the [change log](../CHANGELOG.md) for features still marked unreleased. The v0.5.0 desktop release predates the current sponsor tools, branding and [separate renewal choice](MCP_AND_AGENTS.md#registering-a-domain). A matching version number in a source checkout alone cannot identify the installed build.
2. Close Studio. When explicitly pairing an updated source or Windows installation, supply only the site URL. The installer replaces that setting and preserves other UTF-8 entries. Do not supply an example address. Keep the previous installer and a separate backup of your profile, projects and referenced originals. Protect private settings and use the OS keyring for credentials. Keep the playlist ledger with its profile. Do not put private files in an issue or support bundle.
3. Follow the [download checks](GETTING_STARTED.md). Verify the exact asset on your platform. Stop if the file differs, a required publisher check fails or the upgrade asks to replace the only copy of a project.
4. Open a copied project twice. Test a plugin, offline edits, export, reopening and the expected keyring prompt. On failure, close Studio and restore the known working installation and matching backup together. Keep newly edited files separate before restoring.

## Connected work

The [sponsor brief](SPONSOR_BRIEFS.md) and [playlist review](playlist-review.md) can be rehearsed locally. A matching digest identifies the file. It cannot establish authority to advertise, approve, spend or publish. A saved report can outlive the session that created it. Confirm the represented party, permissions and final destination separately before any connected handoff.
