// SPDX-License-Identifier: MIT
// Generates a copy-paste / downloadable skill file (`open-creator-studio-skill.md`)
// and one-click prompt so any external AI agent (Claude, ChatGPT, Antigravity, Cursor, Codex)
// can immediately drive this local Human Creativity Studio desktop instance over MCP.

export interface StudioAgentSkillInput {
	mcpEndpointUrl?: string | null;
	cubiDomain?: string | null;
	cubiEmail?: string | null;
	projectTitle?: string | null;
	userRequest?: string | null;
}

function cleanText(value: string | null | undefined, fallback: string): string {
	const trimmed = (value ?? '').trim();
	return trimmed || fallback;
}

export function buildDesktopAgentSkillMarkdown(input: StudioAgentSkillInput = {}): string {
	const endpoint = cleanText(input.mcpEndpointUrl, 'http://127.0.0.1:5185/api/mcp');
	const domain = cleanText(input.cubiDomain, 'your-creator-cubi-domain');
	const email = cleanText(input.cubiEmail, 'your-sentinel-email');
	const project = cleanText(input.projectTitle, 'active Studio project');

	return [
		'# Human Creativity Studio — Desktop Agent Skill',
		'',
		'Use this skill to drive the creator’s local **Human Creativity Studio** desktop app directly over MCP so they never have to babysit uploads, encoding, or Showrunner distribution pipelines manually.',
		'',
		'## Local Studio Connection',
		`- **Local MCP Endpoint (Streamable HTTP):** \`${endpoint}\``,
		`- **Connected Creator Cubi Domain:** \`${domain}\``,
		`- **Owner / Sentinel Account:** \`${email}\``,
		`- **Active Project:** \`${project}\``,
		'',
		'## What You Can Do Immediately Over MCP',
		'1. **Upload local videos / CapCut / Suno folders to OCME & Showrunners:**',
		'   - Single/multi-file upload & registration: `studio_ocme_upload_publish` (defaults splits to 100% owner unless collaborators are specified).',
		'   - Whole desktop folder / series import: `studio_bulk_port_folder` + `studio_cloud_upsert_collection`.',
		'   - Broadcast to Showrunner channels (e.g., AI Music Video Show): `studio_cloud_snapshot` (discover active Showrunners) → `studio_batch_publish_showrunners` or `studio_publish_showrunner` (zero media re-uploads).',
		'2. **Assemble, stitch & enhance local videos and audio:**',
		'   - Inspect local files: `studio_list_assets`, `studio_scan_media_assets`, `studio_get_timeline`.',
		'   - Auto-edit / render BT.709 master: `studio_render_director_cut`, `studio_render_timeline`.',
		'   - Enhance & master: `studio_enhance_video`, `studio_upscale_audio_48k`, `studio_separate_stems`.',
		'3. **Manage the creator’s CubiCube domains:**',
		'   - Hydrate & inspect all owned domains: `cubicube_hydrate_fleet`, `cubicube_list_fleet`, `cubicube_inspect_stack`.',
		'   - Use `cubi_code_status` to verify the managed site, then `cubi_code_pull`, `cubi_code_push_preview` and `cubi_code_promote_preview` for reviewed edits.',
		'   - For maintenance, verify that `cubicube_deploy_stack` supports `incremental` and `clientOperationId`. Refresh stale discovery before continuing. Send only `incremental: true`, the exact `controlPlaneUrl`, the existing `domainId` and a fresh UUIDv4 `clientOperationId`. Keep the same session for approval and reuse that ID only for an identical retry. Check `cubicube_get_deployment_status` and the live revision.',
		'',
		'## Example Natural-Language Commands',
		'- *"Upload the new videos in my `~/Desktop/CapCut Exports` folder as a series to OCME on my Cubi and send them to AI Music Video Show."*',
		'- *"Stitch my latest clips with my mastered track, render a BT.709 MP4, register it on OCME at 100% ownership, and publish it to my connected Showrunners."*',
		'- *"Sync all my Cubi domains and show me which releases haven’t been sent to Showrunners yet."*',
		'',
		'## Rules',
		'- Always verify health first via `studio_health` and check existing cloud releases/Showrunners via `studio_cloud_snapshot` before re-uploading.',
		'- Never ask the user to paste API tokens into chat — authentication lives in their local OS Keyring via Sentinel / 1-Click Pairing.'
	].join('\n');
}

export function buildDesktopAgentHandoffPrompt(input: StudioAgentSkillInput = {}): string {
	const endpoint = cleanText(input.mcpEndpointUrl, 'http://127.0.0.1:5185/api/mcp');
	const domain = cleanText(input.cubiDomain, 'my connected Creator Cubi');
	const request = (input.userRequest ?? '').trim();

	const lines = [
		`Connect to my local Human Creativity Studio MCP server at ${endpoint} (connected domain: ${domain}).`,
		'First call `studio_health` and `studio_cloud_snapshot` (or `cubicube_list_fleet`) so you know my local assets, connected Cubi domains, and available Showrunner channels.'
	];

	if (request) {
		lines.push('', 'Please take over this request:', request);
	} else {
		lines.push(
			'From there, wait for my instructions — for example uploading a local folder of videos/music to OCME as a series, stitching/enhancing clips, or sending releases straight to a Showrunner channel like AI Music Video Show.'
		);
	}

	return lines.join('\n');
}
