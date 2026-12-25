// SPDX-License-Identifier: MIT
// Persistent configurable AgentCollabProfileV1 store for Open Creator Studio.
// Stored in SQLite studio_meta with strict contract validation and untrusted-text sanitization.

import {
	AGENT_COLLAB_PROFILE_SCHEMA_V1,
	createDefaultOcsCollabProfile,
	escapeUntrustedTags,
	validateAgentCollabProfileV1,
	type AgentCollabProfileV1,
	type RolePreset
} from '@open-creator-studio/agent-os/collab-contracts';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import { getStudioStore } from '$lib/server/studio-store';

const COLLAB_PROFILE_META_KEY = 'agent_collab_profile_v1';

export interface PersonaPresetDescriptor {
	id: Extract<RolePreset, 'creative_director' | 'curator' | 'reviewer' | 'operator' | 'custom'>;
	personaId: string;
	label: string;
	description: string;
	defaultInstructions: string;
}

export const OCS_PERSONA_PRESETS: readonly PersonaPresetDescriptor[] = [
	{
		id: 'creative_director',
		personaId: 'ocs-creative-director',
		label: 'Creative Director',
		description: 'Cover art, 4K audio-reactive visualizers, social promos, bumpers & creator packages.',
		defaultInstructions:
			'Focus on visual direction, cover art, 4K audio-reactive visuals, promos, contact sheets, and creator packages.'
	},
	{
		id: 'curator',
		personaId: 'ocs-curator',
		label: 'Curator',
		description: 'Triage incoming playlists, screening markers, take bins, and visual continuity.',
		defaultInstructions:
			'Organize takes by screening verdict, preserve marker timecodes, and flag incomplete metadata before assembly.'
	},
	{
		id: 'reviewer',
		personaId: 'ocs-reviewer',
		label: 'Reviewer',
		description: 'Packet-exact QC, contact sheet inspection, loudness & licensing verification.',
		defaultInstructions:
			'Audit renders for visual defects, loudness compliance, attribution splits, and commercial-safe licensing.'
	},
	{
		id: 'operator',
		personaId: 'ocs-operator',
		label: 'Operator',
		description: 'Deterministic studio automation, CubiCube fleet deploys, and sidecar packaging.',
		defaultInstructions:
			'Prefer dry-run previews, verify local paths and SHA-256 digests, and require explicit approval before publish.'
	},
	{
		id: 'custom',
		personaId: 'ocs-custom',
		label: 'Custom Persona',
		description: 'Tailor persona label, instructions, model routing, and receipt depth freely.',
		defaultInstructions: ''
	}
] as const;

export function loadCollabProfile(): AgentCollabProfileV1 {
	try {
		const raw = getStudioStore().getMeta(COLLAB_PROFILE_META_KEY);
		if (raw) {
			const parsed = JSON.parse(raw) as unknown;
			const validated = validateAgentCollabProfileV1(parsed);
			if (validated.ok) return validated.value;
		}
	} catch {
		// Fall back to default profile if store unavailable or corrupted
	}
	return createDefaultOcsCollabProfile();
}

export function saveCollabProfile(
	patch: Partial<Omit<AgentCollabProfileV1, 'schema_version' | 'app_id'>> & {
		schema_version?: typeof AGENT_COLLAB_PROFILE_SCHEMA_V1;
		app_id?: AgentCollabProfileV1['app_id'];
	}
): { ok: true; profile: AgentCollabProfileV1 } | { ok: false; error: string } {
	const current = loadCollabProfile();

	// If switching role_preset without explicit persona_label/persona_id, populate preset defaults
	const presetMatch =
		patch.role_preset && patch.role_preset !== current.role_preset
			? OCS_PERSONA_PRESETS.find((p) => p.id === patch.role_preset)
			: undefined;

	const candidate: AgentCollabProfileV1 = {
		schema_version: AGENT_COLLAB_PROFILE_SCHEMA_V1,
		app_id: 'open-creator-studio',
		persona_id: patch.persona_id ?? presetMatch?.personaId ?? current.persona_id,
		persona_label: escapeUntrustedTags(
			patch.persona_label ??
				(presetMatch ? `${presetMatch.label} · Open Creator Studio` : current.persona_label)
		),
		role_preset: patch.role_preset ?? current.role_preset,
		autonomy_level: patch.autonomy_level ?? current.autonomy_level,
		privacy_level: patch.privacy_level ?? current.privacy_level,
		receipt_depth: patch.receipt_depth ?? current.receipt_depth,
		harness_id: patch.harness_id ?? current.harness_id,
		model_id: patch.model_id ?? current.model_id,
		reasoning_effort: patch.reasoning_effort ?? current.reasoning_effort,
		communication: {
			...current.communication,
			...(patch.communication ?? {})
		},
		custom_instructions: escapeUntrustedTags(
			patch.custom_instructions ?? current.custom_instructions
		),
		workspace_overrides: {
			...current.workspace_overrides,
			...(patch.workspace_overrides ?? {})
		}
	};

	const validated = validateAgentCollabProfileV1(candidate);
	if (!validated.ok) {
		return { ok: false, error: validated.error };
	}

	getStudioStore().setMeta(COLLAB_PROFILE_META_KEY, JSON.stringify(validated.value));

	// Keep live OAEI Co-Drive hub synchronized with persisted autonomy & receipt depth
	try {
		const hub = getAgentOsHub();
		if (hub.getMode() !== validated.value.autonomy_level) {
			hub.setMode(validated.value.autonomy_level);
		}
		if (hub.getReceiptDepth() !== validated.value.receipt_depth) {
			hub.setReceiptDepth(validated.value.receipt_depth);
		}
	} catch {
		// best effort in isolated tests
	}

	return { ok: true, profile: validated.value };
}
