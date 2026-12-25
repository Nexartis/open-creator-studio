// SPDX-License-Identifier: MIT
// Adapter-derived Creative Director Toolbench endpoint (`GET /api/local/agent-os/toolbench`).
// Groups registered Studio actions into Open Creator Studio's Creative Director capabilities.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	TOOLBENCH_CATALOG_SCHEMA_V1,
	type ToolbenchCatalogV1,
	type ToolbenchToolItemV1,
	type ToolRiskTier
} from '@open-creator-studio/agent-os/collab-contracts';
import {
	listAllStudioActions,
	type StudioActionDefinition
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';

export const CREATIVE_DIRECTOR_TOOLBENCH_GROUPS = [
	'Cover Art & Thumbnails',
	'4K Audio-Reactive Visualizers',
	'Social Promos & Bumpers',
	'3×3 Contact Sheets',
	'Creator Packages & Sidecars',
	'CubiCube Fleet'
] as const;

type CreativeDirectorGroup = (typeof CREATIVE_DIRECTOR_TOOLBENCH_GROUPS)[number];

interface ToolGroupMapping {
	group: CreativeDirectorGroup;
	label: string;
	supportsDryRun?: boolean;
	taintBlocked?: boolean;
}

const TOOLBENCH_MAPPINGS: Record<string, ToolGroupMapping> = {
	// 1. Cover Art & Thumbnails
	studio_generate_image: {
		group: 'Cover Art & Thumbnails',
		label: 'Generate Cover Art Still'
	},
	studio_animate_still: {
		group: 'Cover Art & Thumbnails',
		label: 'Animate Cover Still'
	},
	studio_generate_video: {
		group: 'Cover Art & Thumbnails',
		label: 'Generate Keyframe Video'
	},
	studio_list_models: {
		group: 'Cover Art & Thumbnails',
		label: 'Inspect Local Image & Video Models'
	},

	// 2. 4K Audio-Reactive Visualizers
	studio_list_shaders: {
		group: '4K Audio-Reactive Visualizers',
		label: 'List Audio-Reactive Shaders'
	},
	studio_render_proof: {
		group: '4K Audio-Reactive Visualizers',
		label: 'Render 5s Visualizer Proof'
	},
	studio_render_timeline: {
		group: '4K Audio-Reactive Visualizers',
		label: 'Render 4K BT.709 Timeline Master'
	},
	studio_enhance_video: {
		group: '4K Audio-Reactive Visualizers',
		label: 'Upscale & Enhance 4K Video'
	},

	// 3. Social Promos & Bumpers
	studio_list_director_presets: {
		group: 'Social Promos & Bumpers',
		label: 'List Director Cut Presets'
	},
	studio_render_director_cut: {
		group: 'Social Promos & Bumpers',
		label: 'Render Social Promo / Director Cut'
	},
	studio_sketch_storyboard: {
		group: 'Social Promos & Bumpers',
		label: 'Sketch Bumper Storyboard'
	},
	studio_generate_foley_tangoflux: {
		group: 'Social Promos & Bumpers',
		label: 'Generate Bumper Foley & Risers'
	},
	studio_generate_voice: {
		group: 'Social Promos & Bumpers',
		label: 'Generate Promo Voiceover'
	},

	// 4. 3×3 Contact Sheets
	studio_verify_master_pack: {
		group: '3×3 Contact Sheets',
		label: 'Verify Master Pack & 3×3 Contact Sheet',
		supportsDryRun: true
	},
	studio_review_layers: {
		group: '3×3 Contact Sheets',
		label: 'Inspect Packet-Exact Layer Review'
	},
	studio_archive_analyze: {
		group: '3×3 Contact Sheets',
		label: 'Analyze Visual Frames & Scenes'
	},
	studio_list_incoming_handoffs: {
		group: '3×3 Contact Sheets',
		label: 'List Incoming Playlist Handoffs'
	},

	// 5. Creator Packages & Sidecars
	studio_allocate_splits: {
		group: 'Creator Packages & Sidecars',
		label: 'Allocate 10,000-bps Split Sheet',
		supportsDryRun: true
	},
	studio_verify_ocme_release: {
		group: 'Creator Packages & Sidecars',
		label: 'Verify OCME Release & Sidecar'
	},
	studio_stage_playlist_handoff: {
		group: 'Creator Packages & Sidecars',
		label: 'Stage Playlist Handoff for Review',
		supportsDryRun: true
	},
	studio_ocme_upload_publish: {
		group: 'Creator Packages & Sidecars',
		label: 'Upload & Publish OCME Creator Package',
		taintBlocked: true
	},
	studio_publish_showrunner: {
		group: 'Creator Packages & Sidecars',
		label: 'Dispatch Package to Showrunner',
		taintBlocked: true
	},

	// 6. CubiCube Fleet
	studio_cubi_probe: {
		group: 'CubiCube Fleet',
		label: 'Probe CubiCube Creator Site'
	},
	studio_cloud_snapshot: {
		group: 'CubiCube Fleet',
		label: 'Inspect CubiCube Cloud Snapshot'
	},
	cubi_code_status: {
		group: 'CubiCube Fleet',
		label: 'CubiCube Workspace Sync Status'
	},
	cubi_code_push_preview: {
		group: 'CubiCube Fleet',
		label: 'Build CubiCube Preview',
		supportsDryRun: true,
		taintBlocked: true
	},
	cubi_code_promote_preview: {
		group: 'CubiCube Fleet',
		label: 'Promote CubiCube Live Release',
		taintBlocked: true
	}
};

function deriveRiskTier(action: StudioActionDefinition): ToolRiskTier {
	if (!action.mutates) return 'read';
	if (
		action.category === 'publish' ||
		action.name.includes('publish') ||
		action.name.includes('promote') ||
		action.name.includes('deploy')
	) {
		return 'publish';
	}
	if (action.category === 'self-dev' || action.riskLevel === 'critical') {
		return 'system';
	}
	return 'write';
}

export function buildCreativeDirectorToolbench(): ToolbenchCatalogV1 {
	const actions = listAllStudioActions();
	const byName = new Map(actions.map((a) => [a.name, a]));
	const tools: ToolbenchToolItemV1[] = [];

	// Deterministic grouped order matching CREATIVE_DIRECTOR_TOOLBENCH_GROUPS
	for (const group of CREATIVE_DIRECTOR_TOOLBENCH_GROUPS) {
		for (const [actionName, meta] of Object.entries(TOOLBENCH_MAPPINGS)) {
			if (meta.group !== group) continue;
			const action = byName.get(actionName);
			if (!action) continue;
			const riskTier = deriveRiskTier(action);
			tools.push({
				name: action.name,
				label: meta.label,
				group: meta.group,
				description: action.description,
				risk_tier: riskTier,
				supports_dry_run: Boolean(meta.supportsDryRun),
				enabled: true,
				taint_blocked: Boolean(meta.taintBlocked ?? (riskTier === 'publish' || riskTier === 'system'))
			});
		}

		// Also include any dynamically activated CubiCube Fleet add-on actions
		if (group === 'CubiCube Fleet') {
			for (const action of actions) {
				if (!action.name.startsWith('cubicube_')) continue;
				if (TOOLBENCH_MAPPINGS[action.name]) continue;
				const riskTier = deriveRiskTier(action);
				tools.push({
					name: action.name,
					label: action.name
						.replace(/^cubicube_/, 'CubiCube ')
						.replace(/_/g, ' ')
						.replace(/\b\w/g, (c) => c.toUpperCase()),
					group,
					description: action.description,
					risk_tier: riskTier,
					supports_dry_run: action.name.includes('preview'),
					enabled: true,
					taint_blocked: riskTier === 'publish' || riskTier === 'system'
				});
			}
		}
	}

	return {
		schema_version: TOOLBENCH_CATALOG_SCHEMA_V1,
		app_id: 'open-creator-studio',
		agent_id: 'ocs-creative-director',
		specialty_title: 'Creative Director Toolbench',
		tools
	};
}

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/toolbench' });
	if (blocked) return blocked;

	const catalog = buildCreativeDirectorToolbench();
	const groups = CREATIVE_DIRECTOR_TOOLBENCH_GROUPS.map((name) => ({
		name,
		tools: catalog.tools.filter((t) => t.group === name)
	}));

	return json(
		{
			ok: true,
			catalog,
			groups
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
};
