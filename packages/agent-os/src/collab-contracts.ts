// SPDX-License-Identifier: MIT
// Shared MIT agent collaboration contracts: untrusted-text sanitization, AgentCollabProfileV1,
// ToolbenchCatalogV1, and CubicleThreadBannerV1. Pure browser/server safe (zero node:* imports).

export const AGENT_COLLAB_PROFILE_SCHEMA_V1 = 'omarchy.agent-collab-profile/v1' as const;
export const TOOLBENCH_CATALOG_SCHEMA_V1 = 'omarchy.toolbench-catalog/v1' as const;
export const CUBICLE_THREAD_BANNER_SCHEMA_V1 = 'omarchy.cubicle-thread-banner/v1' as const;

export const COLLAB_LIMITS = {
	PLAYLIST_HANDOFF_MAX_BYTES: 65_536,
	PLAYLIST_HANDOFF_MAX_ITEMS: 100,
	PLAYLIST_HANDOFF_MAX_MARKERS_PER_ITEM: 20,
	INTENT_BRIEF_MAX_CHARS: 2048,
	CUSTOM_INSTRUCTIONS_MAX_CHARS: 4096
} as const;

export const TARGET_APPS = [
	'squircle',
	'open-creator-studio',
	'showrunner-media-studio',
	'omarchy-rocks'
] as const;
export type TargetApp = (typeof TARGET_APPS)[number];

export const SPECIALIST_INTENTS = [
	'master_video_dj_set',
	'trim_and_bumper',
	'generate_visuals_and_covers',
	'prepare_creator_upload',
	'assemble_show_wheel',
	'custom_review'
] as const;
export type SpecialistIntent = (typeof SPECIALIST_INTENTS)[number];

export const PLAYLIST_SCREENING_VERDICTS = [
	'approved',
	'needs_fix',
	'rejected',
	'unreviewed'
] as const;
export type PlaylistScreeningVerdict = (typeof PLAYLIST_SCREENING_VERDICTS)[number];

export const PLAYLIST_MEDIA_TYPES = ['video', 'audio', 'image'] as const;
export type PlaylistMediaType = (typeof PLAYLIST_MEDIA_TYPES)[number];

export const ROLE_PRESETS = [
	'curator',
	'mastering_engineer',
	'creative_director',
	'showrunner',
	'reviewer',
	'operator',
	'custom'
] as const;
export type RolePreset = (typeof ROLE_PRESETS)[number];

export const AUTONOMY_LEVELS = ['observe', 'codrive', 'autopilot'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const PRIVACY_LEVELS = ['strict', 'standard', 'permissive'] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];

export const RECEIPT_DEPTHS = ['L1', 'L2', 'L3'] as const;
export type CollabReceiptDepth = (typeof RECEIPT_DEPTHS)[number];

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const TOOL_RISK_TIERS = ['read', 'write', 'publish', 'system'] as const;
export type ToolRiskTier = (typeof TOOL_RISK_TIERS)[number];

export const ATTENTION_LEVELS = ['T0', 'T1', 'T2', 'T3'] as const;
export type AttentionLevel = (typeof ATTENTION_LEVELS)[number];

// Strip BiDi controls (U+202A-202E, U+2066-2069, U+200E-200F),
// zero-width characters (U+200B-200D, U+FEFF), and Unicode Tags block (U+E0000-E007F).
const STRIP_INVISIBLE_BIDI_TAG_RE =
	/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

// Escape any `<untrusted...>` or `</untrusted...>` delimiters (case-insensitive) so untrusted
// peer text cannot break out of `<untrusted>...</untrusted>` prompt fences.
const UNTRUSTED_TAG_RE = /<(\s*\/?\s*untrusted(?:\s[^>]*)?)>/giu;

/**
 * Sanitizes untrusted peer text before display or prompt embedding:
 * 1. Strips BiDi overrides/isolates/marks (U+202A-202E, U+2066-2069, U+200E-200F),
 *    zero-width characters (U+200B-200D, U+FEFF), and Unicode Tag characters (U+E0000-E007F).
 * 2. Escapes `<untrusted>` / `</untrusted>` tags to `&lt;...&gt;` (iterated until fixed-point
 *    to defeat nested/reconstructed sequences).
 */
export function escapeUntrustedTags(input: string): string {
	if (typeof input !== 'string' || input.length === 0) return '';
	let out = input.replace(STRIP_INVISIBLE_BIDI_TAG_RE, '');
	let prev = '';
	let passes = 0;
	while (out !== prev && passes < 4) {
		prev = out;
		out = out.replace(UNTRUSTED_TAG_RE, '&lt;$1&gt;');
		passes += 1;
	}
	return out;
}

export function wrapUntrustedText(input: string): string {
	return `<untrusted>${escapeUntrustedTags(input)}</untrusted>`;
}

export interface AgentCommunicationPrefsV1 {
	technical_depth: 'low' | 'medium' | 'high';
	detail_level: 'concise' | 'balanced' | 'detailed';
	evidence_detail: 'minimal' | 'receipts' | 'full_trace';
	tone: 'direct' | 'collaborative' | 'editorial';
	action_style: 'propose_then_run' | 'run_safe_then_report' | 'ask_every_step';
}

export interface AgentCollabProfileV1 {
	schema_version: typeof AGENT_COLLAB_PROFILE_SCHEMA_V1;
	app_id: TargetApp;
	persona_id: string;
	persona_label: string;
	role_preset: RolePreset;
	autonomy_level: AutonomyLevel;
	privacy_level: PrivacyLevel;
	receipt_depth: CollabReceiptDepth;
	harness_id: string;
	model_id: string;
	reasoning_effort: ReasoningEffort;
	communication: AgentCommunicationPrefsV1;
	custom_instructions: string;
	workspace_overrides: Record<string, unknown>;
}

export interface ToolbenchToolItemV1 {
	name: string;
	label: string;
	group: string;
	description: string;
	risk_tier: ToolRiskTier;
	supports_dry_run: boolean;
	enabled: boolean;
	taint_blocked: boolean;
}

export interface ToolbenchCatalogV1 {
	schema_version: typeof TOOLBENCH_CATALOG_SCHEMA_V1;
	app_id: TargetApp;
	agent_id: string;
	specialty_title: string;
	tools: ToolbenchToolItemV1[];
}

export interface PendingHandoffBannerItemV1 {
	handoff_id: string;
	source_app: TargetApp;
	source_agent: string;
	playlist_title: string;
	item_count: number;
	total_bytes: number;
	specialist_intent: SpecialistIntent;
	untrusted: true;
	handover_uri?: string;
}

export interface CubicleThreadBannerV1 {
	schema_version: typeof CUBICLE_THREAD_BANNER_SCHEMA_V1;
	thread_id: string;
	context_slug: string;
	attention_level: AttentionLevel;
	privacy_tier: PrivacyLevel;
	pending_handoffs: PendingHandoffBannerItemV1[];
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const TARGET_APP_SET = new Set<string>(TARGET_APPS);
const SPECIALIST_INTENT_SET = new Set<string>(SPECIALIST_INTENTS);
const ROLE_PRESET_SET = new Set<string>(ROLE_PRESETS);
const AUTONOMY_LEVEL_SET = new Set<string>(AUTONOMY_LEVELS);
const PRIVACY_LEVEL_SET = new Set<string>(PRIVACY_LEVELS);
const RECEIPT_DEPTH_SET = new Set<string>(RECEIPT_DEPTHS);
const REASONING_EFFORT_SET = new Set<string>(REASONING_EFFORTS);
const TOOL_RISK_TIER_SET = new Set<string>(TOOL_RISK_TIERS);
const ATTENTION_LEVEL_SET = new Set<string>(ATTENTION_LEVELS);

const TECH_DEPTH_SET = new Set<string>(['low', 'medium', 'high']);
const DETAIL_LEVEL_SET = new Set<string>(['concise', 'balanced', 'detailed']);
const EVIDENCE_DETAIL_SET = new Set<string>(['minimal', 'receipts', 'full_trace']);
const TONE_SET = new Set<string>(['direct', 'collaborative', 'editorial']);
const ACTION_STYLE_SET = new Set<string>(['propose_then_run', 'run_safe_then_report', 'ask_every_step']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isNonEmptyString(value: unknown, maxLen: number): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

export function isTargetApp(value: unknown): value is TargetApp {
	return typeof value === 'string' && TARGET_APP_SET.has(value);
}

export function isSpecialistIntent(value: unknown): value is SpecialistIntent {
	return typeof value === 'string' && SPECIALIST_INTENT_SET.has(value);
}

export function createDefaultOcsCollabProfile(): AgentCollabProfileV1 {
	return {
		schema_version: AGENT_COLLAB_PROFILE_SCHEMA_V1,
		app_id: 'open-creator-studio',
		persona_id: 'ocs-creative-director',
		persona_label: 'Creative Director · Open Creator Studio',
		role_preset: 'creative_director',
		autonomy_level: 'codrive',
		privacy_level: 'strict',
		receipt_depth: 'L2',
		harness_id: 'local-offline',
		model_id: 'default',
		reasoning_effort: 'high',
		communication: {
			technical_depth: 'high',
			detail_level: 'concise',
			evidence_detail: 'receipts',
			tone: 'direct',
			action_style: 'propose_then_run'
		},
		custom_instructions:
			'Focus on visual direction, cover art, 4K audio-reactive visuals, promos, contact sheets, and creator packages.',
		workspace_overrides: {}
	};
}

export function validateAgentCollabProfileV1(raw: unknown): ValidationResult<AgentCollabProfileV1> {
	if (!isPlainObject(raw)) return { ok: false, error: 'profile_not_object' };
	if (raw.schema_version !== AGENT_COLLAB_PROFILE_SCHEMA_V1) {
		return { ok: false, error: 'invalid_schema_version' };
	}
	if (!isTargetApp(raw.app_id)) return { ok: false, error: 'invalid_app_id' };
	if (!isNonEmptyString(raw.persona_id, 128)) return { ok: false, error: 'invalid_persona_id' };
	if (!isNonEmptyString(raw.persona_label, 160)) return { ok: false, error: 'invalid_persona_label' };
	if (typeof raw.role_preset !== 'string' || !ROLE_PRESET_SET.has(raw.role_preset)) {
		return { ok: false, error: 'invalid_role_preset' };
	}
	if (typeof raw.autonomy_level !== 'string' || !AUTONOMY_LEVEL_SET.has(raw.autonomy_level)) {
		return { ok: false, error: 'invalid_autonomy_level' };
	}
	if (typeof raw.privacy_level !== 'string' || !PRIVACY_LEVEL_SET.has(raw.privacy_level)) {
		return { ok: false, error: 'invalid_privacy_level' };
	}
	if (typeof raw.receipt_depth !== 'string' || !RECEIPT_DEPTH_SET.has(raw.receipt_depth)) {
		return { ok: false, error: 'invalid_receipt_depth' };
	}
	if (!isNonEmptyString(raw.harness_id, 128)) return { ok: false, error: 'invalid_harness_id' };
	if (!isNonEmptyString(raw.model_id, 200)) return { ok: false, error: 'invalid_model_id' };
	if (typeof raw.reasoning_effort !== 'string' || !REASONING_EFFORT_SET.has(raw.reasoning_effort)) {
		return { ok: false, error: 'invalid_reasoning_effort' };
	}
	if (!isPlainObject(raw.communication)) return { ok: false, error: 'invalid_communication' };
	const comm = raw.communication;
	if (
		typeof comm.technical_depth !== 'string' ||
		!TECH_DEPTH_SET.has(comm.technical_depth) ||
		typeof comm.detail_level !== 'string' ||
		!DETAIL_LEVEL_SET.has(comm.detail_level) ||
		typeof comm.evidence_detail !== 'string' ||
		!EVIDENCE_DETAIL_SET.has(comm.evidence_detail) ||
		typeof comm.tone !== 'string' ||
		!TONE_SET.has(comm.tone) ||
		typeof comm.action_style !== 'string' ||
		!ACTION_STYLE_SET.has(comm.action_style)
	) {
		return { ok: false, error: 'invalid_communication_fields' };
	}
	if (
		typeof raw.custom_instructions !== 'string' ||
		raw.custom_instructions.length > COLLAB_LIMITS.CUSTOM_INSTRUCTIONS_MAX_CHARS
	) {
		return { ok: false, error: 'invalid_custom_instructions' };
	}
	if (!isPlainObject(raw.workspace_overrides)) {
		return { ok: false, error: 'invalid_workspace_overrides' };
	}

	return {
		ok: true,
		value: {
			schema_version: AGENT_COLLAB_PROFILE_SCHEMA_V1,
			app_id: raw.app_id,
			persona_id: raw.persona_id.trim(),
			persona_label: escapeUntrustedTags(raw.persona_label.trim()),
			role_preset: raw.role_preset as RolePreset,
			autonomy_level: raw.autonomy_level as AutonomyLevel,
			privacy_level: raw.privacy_level as PrivacyLevel,
			receipt_depth: raw.receipt_depth as CollabReceiptDepth,
			harness_id: raw.harness_id.trim(),
			model_id: raw.model_id.trim(),
			reasoning_effort: raw.reasoning_effort as ReasoningEffort,
			communication: {
				technical_depth: comm.technical_depth as AgentCommunicationPrefsV1['technical_depth'],
				detail_level: comm.detail_level as AgentCommunicationPrefsV1['detail_level'],
				evidence_detail: comm.evidence_detail as AgentCommunicationPrefsV1['evidence_detail'],
				tone: comm.tone as AgentCommunicationPrefsV1['tone'],
				action_style: comm.action_style as AgentCommunicationPrefsV1['action_style']
			},
			custom_instructions: escapeUntrustedTags(raw.custom_instructions),
			workspace_overrides: { ...raw.workspace_overrides }
		}
	};
}

export function validateToolbenchCatalogV1(raw: unknown): ValidationResult<ToolbenchCatalogV1> {
	if (!isPlainObject(raw)) return { ok: false, error: 'toolbench_not_object' };
	if (raw.schema_version !== TOOLBENCH_CATALOG_SCHEMA_V1) {
		return { ok: false, error: 'invalid_schema_version' };
	}
	if (!isTargetApp(raw.app_id)) return { ok: false, error: 'invalid_app_id' };
	if (!isNonEmptyString(raw.agent_id, 128)) return { ok: false, error: 'invalid_agent_id' };
	if (!isNonEmptyString(raw.specialty_title, 160)) return { ok: false, error: 'invalid_specialty_title' };
	if (!Array.isArray(raw.tools)) return { ok: false, error: 'invalid_tools_array' };

	const tools: ToolbenchToolItemV1[] = [];
	for (let i = 0; i < raw.tools.length; i++) {
		const item = raw.tools[i];
		if (!isPlainObject(item)) return { ok: false, error: `invalid_tool_${i}` };
		if (!isNonEmptyString(item.name, 128)) return { ok: false, error: `invalid_tool_name_${i}` };
		if (!isNonEmptyString(item.label, 160)) return { ok: false, error: `invalid_tool_label_${i}` };
		if (!isNonEmptyString(item.group, 128)) return { ok: false, error: `invalid_tool_group_${i}` };
		if (!isNonEmptyString(item.description, 512)) {
			return { ok: false, error: `invalid_tool_description_${i}` };
		}
		if (typeof item.risk_tier !== 'string' || !TOOL_RISK_TIER_SET.has(item.risk_tier)) {
			return { ok: false, error: `invalid_tool_risk_tier_${i}` };
		}
		if (
			typeof item.supports_dry_run !== 'boolean' ||
			typeof item.enabled !== 'boolean' ||
			typeof item.taint_blocked !== 'boolean'
		) {
			return { ok: false, error: `invalid_tool_flags_${i}` };
		}
		tools.push({
			name: item.name.trim(),
			label: escapeUntrustedTags(item.label.trim()),
			group: escapeUntrustedTags(item.group.trim()),
			description: escapeUntrustedTags(item.description.trim()),
			risk_tier: item.risk_tier as ToolRiskTier,
			supports_dry_run: item.supports_dry_run,
			enabled: item.enabled,
			taint_blocked: item.taint_blocked
		});
	}

	return {
		ok: true,
		value: {
			schema_version: TOOLBENCH_CATALOG_SCHEMA_V1,
			app_id: raw.app_id,
			agent_id: raw.agent_id.trim(),
			specialty_title: escapeUntrustedTags(raw.specialty_title.trim()),
			tools
		}
	};
}

export function validateCubicleThreadBannerV1(raw: unknown): ValidationResult<CubicleThreadBannerV1> {
	if (!isPlainObject(raw)) return { ok: false, error: 'banner_not_object' };
	if (raw.schema_version !== CUBICLE_THREAD_BANNER_SCHEMA_V1) {
		return { ok: false, error: 'invalid_schema_version' };
	}
	if (!isNonEmptyString(raw.thread_id, 128)) return { ok: false, error: 'invalid_thread_id' };
	if (!isNonEmptyString(raw.context_slug, 128)) return { ok: false, error: 'invalid_context_slug' };
	if (typeof raw.attention_level !== 'string' || !ATTENTION_LEVEL_SET.has(raw.attention_level)) {
		return { ok: false, error: 'invalid_attention_level' };
	}
	if (typeof raw.privacy_tier !== 'string' || !PRIVACY_LEVEL_SET.has(raw.privacy_tier)) {
		return { ok: false, error: 'invalid_privacy_tier' };
	}
	if (!Array.isArray(raw.pending_handoffs)) {
		return { ok: false, error: 'invalid_pending_handoffs' };
	}

	const pending_handoffs: PendingHandoffBannerItemV1[] = [];
	for (let i = 0; i < raw.pending_handoffs.length; i++) {
		const entry = raw.pending_handoffs[i];
		if (!isPlainObject(entry)) return { ok: false, error: `invalid_pending_handoff_${i}` };
		if (!isNonEmptyString(entry.handoff_id, 128)) return { ok: false, error: `invalid_handoff_id_${i}` };
		if (!isTargetApp(entry.source_app)) return { ok: false, error: `invalid_source_app_${i}` };
		if (!isNonEmptyString(entry.source_agent, 128)) {
			return { ok: false, error: `invalid_source_agent_${i}` };
		}
		if (!isNonEmptyString(entry.playlist_title, 256)) {
			return { ok: false, error: `invalid_playlist_title_${i}` };
		}
		if (
			typeof entry.item_count !== 'number' ||
			!Number.isSafeInteger(entry.item_count) ||
			entry.item_count < 0 ||
			entry.item_count > COLLAB_LIMITS.PLAYLIST_HANDOFF_MAX_ITEMS
		) {
			return { ok: false, error: `invalid_item_count_${i}` };
		}
		if (
			typeof entry.total_bytes !== 'number' ||
			!Number.isSafeInteger(entry.total_bytes) ||
			entry.total_bytes < 0
		) {
			return { ok: false, error: `invalid_total_bytes_${i}` };
		}
		if (!isSpecialistIntent(entry.specialist_intent)) {
			return { ok: false, error: `invalid_specialist_intent_${i}` };
		}
		if (entry.untrusted !== true) {
			return { ok: false, error: `untrusted_flag_required_${i}` };
		}
		if (
			entry.handover_uri !== undefined &&
			(typeof entry.handover_uri !== 'string' || entry.handover_uri.length > 512)
		) {
			return { ok: false, error: `invalid_handover_uri_${i}` };
		}

		pending_handoffs.push({
			handoff_id: entry.handoff_id.trim(),
			source_app: entry.source_app,
			source_agent: escapeUntrustedTags(entry.source_agent.trim()),
			playlist_title: escapeUntrustedTags(entry.playlist_title.trim()),
			item_count: entry.item_count,
			total_bytes: entry.total_bytes,
			specialist_intent: entry.specialist_intent,
			untrusted: true,
			...(entry.handover_uri ? { handover_uri: entry.handover_uri.trim() } : {})
		});
	}

	return {
		ok: true,
		value: {
			schema_version: CUBICLE_THREAD_BANNER_SCHEMA_V1,
			thread_id: raw.thread_id.trim(),
			context_slug: raw.context_slug.trim(),
			attention_level: raw.attention_level as AttentionLevel,
			privacy_tier: raw.privacy_tier as PrivacyLevel,
			pending_handoffs
		}
	};
}
