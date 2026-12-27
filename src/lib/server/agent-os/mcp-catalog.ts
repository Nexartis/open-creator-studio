// SPDX-License-Identifier: MIT
// Static MCP discovery is shared. Each transport retains its own resource reader.

export const MCP_CATALOG_CAPABILITIES = {
	resources: { subscribe: false, listChanged: false },
	prompts: { listChanged: false }
} as const;

export const MCP_RESOURCES = [
	{
		uri: 'studio://codrive/state',
		name: 'Co-Drive Live State',
		description:
			'Live OAEI 2.0 session snapshot: autonomy mode, wheel lock, active project, telemetry, pending approvals, and choices.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://codrive/receipts',
		name: 'Co-Drive Receipts',
		description: 'Recent L1/L2/L3 SHA-256 execution receipts recorded by Human Creativity Studio.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://plugins/skills',
		name: 'Installed Plugins & Copilot Skills',
		description: 'Active external/default add-on packages and their registered Copilot skill instructions.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://cubicubes/fleet',
		name: 'CubiCube Fleet Snapshot',
		description:
			'Current status of the CubiCube Full-Stack Manager add-on and hydrated CubiCube fleet (when activated).',
		mimeType: 'application/json'
	}
] as const;

const MCP_PROMPTS = [
	{
		name: 'plan_music_video',
		description:
			'Plan a beat-locked music video project with scenes, visual director preset, and audio/video generation sequence.',
		arguments: [
			{ name: 'concept', description: 'Creative concept or song mood', required: false },
			{ name: 'bpm', description: 'Target tempo in BPM (e.g. 124)', required: false },
			{
				name: 'styleTheme',
				description: 'Director style preset (cyber, noir, goldcel, etc.)',
				required: false
			}
		],
		build: (args: Record<string, string>) =>
			[
				'Inspect active projects (`studio_list_projects`) and local engines (`studio_model_registry`, `studio_list_director_presets`).',
				`Plan a beat-locked music video${args.concept ? ` for "${args.concept}"` : ''}${args.bpm ? ` at ${args.bpm} BPM` : ''}${args.styleTheme ? ` using the "${args.styleTheme}" director preset` : ''}.`,
				'Propose scene breakdowns, keyframe/video generation passes, and audio mastering steps before mutating.'
			].join(' ')
	},
	{
		name: 'master_and_qc',
		description:
			'Render the active timeline or director cut and verify broadcast Master QC (BT.709, EBU R128 loudness, A/V sync).',
		arguments: [
			{ name: 'projectId', description: 'Studio project ID', required: false },
			{ name: 'targetLufs', description: 'Target integrated loudness in LUFS (e.g. -14)', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				`Inspect project state${args.projectId ? ` for ${args.projectId}` : ' via studio_codrive_get_state'}.`,
				'Render the timeline (`studio_render_timeline`) or verify an existing render (`studio_verify_master_pack`)' +
					`${args.targetLufs ? ` targeting ${args.targetLufs} LUFS` : ''}, and report loudness, BT.709 color tags, and SHA-256 receipt.`
			].join(' ')
	},
	{
		name: 'publish_to_cubi',
		description:
			'Validate 10,000-bps splits, probe paired Creator Cubi v2, and prepare a resumable OCME release pipeline.',
		arguments: [
			{ name: 'projectId', description: 'Studio project ID', required: false },
			{ name: 'collectionSlug', description: 'Target Creator Cubi collection slug', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				'First run `studio_cubi_probe` and `studio_cloud_snapshot` to verify Sentinel auth and cloud collections.',
				`Confirm exact 10,000-bps splits via \`studio_allocate_splits\`${args.projectId ? ` for project ${args.projectId}` : ''}.`,
				`Stage publication with \`studio_publish_release_pipeline\`${args.collectionSlug ? ` targeting collection "${args.collectionSlug}"` : ''}, honoring operator approval cards.`
			].join(' ')
	},
	{
		name: 'inspect_cubicube_fleet',
		description:
			'Inspect connected CubiCube full-stack sites, readiness, archetypes, and pending human-approval proposals.',
		arguments: [
			{ name: 'siteUrl', description: 'Optional specific CubiCube origin URL to hydrate', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				'Read `studio://cubicubes/fleet` or call `cubicube_list_fleet` to inspect your hydrated CubiCubes.',
				args.siteUrl
					? `Hydrate ${args.siteUrl} and summarize its stack role, readiness, archetype modules, and any pending proposals.`
					: 'Summarize each site stack role, health readiness, archetype modules, and pending proposal approval links.'
			].join(' ')
	}
] as const;

export function listMcpPrompts() {
	return {
		prompts: MCP_PROMPTS.map(({ name, description, arguments: args }) => ({
			name,
			description,
			arguments: args
		}))
	};
}

export function getMcpPrompt(params: Record<string, unknown>) {
	const name = typeof params.name === 'string' ? params.name.trim() : '';
	if (!name) return { ok: false as const, error: 'Invalid params: prompt name required' };
	const prompt = MCP_PROMPTS.find((p) => p.name === name);
	if (!prompt) return { ok: false as const, error: `Unknown prompt: ${name}` };

	const args: Record<string, string> = {};
	if (params.arguments && typeof params.arguments === 'object') {
		for (const [key, value] of Object.entries(params.arguments)) {
			if (typeof value === 'string' && value.trim()) {
				args[key] = value.trim();
			} else if (typeof value === 'number' || typeof value === 'boolean') {
				args[key] = String(value);
			}
		}
	}
	return {
		ok: true as const,
		result: {
			description: prompt.description,
			messages: [{ role: 'user' as const, content: { type: 'text' as const, text: prompt.build(args) } }]
		}
	};
}
