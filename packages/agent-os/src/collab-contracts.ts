// SPDX-License-Identifier: MIT
/**
 * Collaboration metadata for display and configuration only. A profile, catalog
 * or thread banner never grants consent, establishes provenance or permits relay.
 * Parse decoded JSON here and render the returned strings as text.
 */

export const AGENT_COLLAB_PROFILE_SCHEMA_V1 = 'omarchy.agent-collab-profile/v1' as const;
export const TOOLBENCH_CATALOG_SCHEMA_V1 = 'omarchy.toolbench-catalog/v1' as const;
export const CUBICLE_THREAD_BANNER_SCHEMA_V1 = 'omarchy.cubicle-thread-banner/v1' as const;

export const COLLAB_INTENT_BRIEF_MAX_CHARS = 2048;
export const COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS = 4096;
export const COLLAB_HANDOFF_MAX_ITEMS = 100;

export const COLLAB_TARGET_APPS = [
	'squircle',
	'open-creator-studio',
	'showrunner-media-studio',
	'omarchy-rocks'
] as const;
export type CollabTargetApp = (typeof COLLAB_TARGET_APPS)[number];

export const COLLAB_SPECIALIST_INTENTS = [
	'master_video_dj_set',
	'trim_and_bumper',
	'generate_visuals_and_covers',
	'prepare_creator_upload',
	'assemble_show_wheel',
	'custom_review'
] as const;
export type CollabSpecialistIntent = (typeof COLLAB_SPECIALIST_INTENTS)[number];

export const COLLAB_ROLE_PRESETS = [
	'curator',
	'mastering_engineer',
	'creative_director',
	'showrunner',
	'reviewer',
	'operator',
	'custom'
] as const;
export type CollabRolePreset = (typeof COLLAB_ROLE_PRESETS)[number];

export const COLLAB_AUTONOMY_LEVELS = ['observe', 'codrive', 'autopilot'] as const;
export type CollabAutonomyLevel = (typeof COLLAB_AUTONOMY_LEVELS)[number];

export const COLLAB_PRIVACY_LEVELS = ['strict', 'standard', 'permissive'] as const;
export type CollabPrivacyLevel = (typeof COLLAB_PRIVACY_LEVELS)[number];

export const COLLAB_RECEIPT_DEPTHS = ['L1', 'L2', 'L3'] as const;
export type CollabReceiptDepth = (typeof COLLAB_RECEIPT_DEPTHS)[number];

export const COLLAB_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type CollabReasoningEffort = (typeof COLLAB_REASONING_EFFORTS)[number];

export const COLLAB_RISK_TIERS = ['read', 'write', 'publish', 'system'] as const;
export type CollabRiskTier = (typeof COLLAB_RISK_TIERS)[number];

export const COLLAB_ATTENTION_LEVELS = ['T0', 'T1', 'T2', 'T3'] as const;
export type CollabAttentionLevel = (typeof COLLAB_ATTENTION_LEVELS)[number];

export const COLLAB_BANNER_PRIVACY_TIERS = [
	'standard',
	'confidential',
	'local_only',
	'existence_hidden'
] as const;
export type CollabBannerPrivacyTier = (typeof COLLAB_BANNER_PRIVACY_TIERS)[number];

export interface AgentCollabCommunicationV1 {
	technical_depth: string;
	detail_level: string;
	evidence_detail: string;
	tone: string;
	action_style: string;
}

export interface AgentCollabProfileV1 {
	schema_version: typeof AGENT_COLLAB_PROFILE_SCHEMA_V1;
	app_id: CollabTargetApp;
	persona_id: string;
	persona_label: string;
	role_preset: CollabRolePreset;
	autonomy_level: CollabAutonomyLevel;
	privacy_level: CollabPrivacyLevel;
	receipt_depth: CollabReceiptDepth;
	harness_id: string;
	model_id: string;
	reasoning_effort: CollabReasoningEffort;
	communication: AgentCollabCommunicationV1;
	custom_instructions: string;
	workspace_overrides: Record<string, unknown>;
}

export interface ToolbenchCatalogEntryV1 {
	name: string;
	label: string;
	group: string;
	description: string;
	risk_tier: CollabRiskTier;
	supports_dry_run: boolean;
	enabled: boolean;
	taint_blocked: boolean;
}

export interface ToolbenchCatalogV1 {
	schema_version: typeof TOOLBENCH_CATALOG_SCHEMA_V1;
	app_id: CollabTargetApp;
	agent_id: string;
	specialty_title: string;
	tools: ToolbenchCatalogEntryV1[];
}

export interface CubicleThreadPendingHandoffV1 {
	handoff_id: string;
	source_app: CollabTargetApp;
	source_agent: string;
	playlist_title: string;
	item_count: number;
	total_bytes: number;
	specialist_intent: CollabSpecialistIntent;
	untrusted: true;
	handover_uri?: string;
}

export interface CubicleThreadBannerV1 {
	schema_version: typeof CUBICLE_THREAD_BANNER_SCHEMA_V1;
	thread_id: string;
	context_slug: string;
	attention_level: CollabAttentionLevel;
	privacy_tier: CollabBannerPrivacyTier;
	pending_handoffs: CubicleThreadPendingHandoffV1[];
}

// Match the playlist codec's treatment of untrusted display text without
// loading the playlist parser or any server code in the metadata entry point.
export function stripInvisibleControls(input: string): string {
	return input.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, '');
}

export function escapeUntrustedTags(input: string): string {
	return stripInvisibleControls(input)
		.replace(/<(?:\s*(\/))?\s*untrusted\b([^<>]*)>/gi, '&lt;$1untrusted$2&gt;')
		.replace(/<(?:\s*(\/))?\s*untrusted\b/gi, '&lt;$1untrusted');
}

export function wrapUntrusted(input: string): string {
	return `<untrusted>${escapeUntrustedTags(input)}</untrusted>`;
}

const TARGET_APP_SET = new Set<string>(COLLAB_TARGET_APPS);
const SPECIALIST_INTENT_SET = new Set<string>(COLLAB_SPECIALIST_INTENTS);
const ROLE_PRESET_SET = new Set<string>(COLLAB_ROLE_PRESETS);
const AUTONOMY_LEVEL_SET = new Set<string>(COLLAB_AUTONOMY_LEVELS);
const PRIVACY_LEVEL_SET = new Set<string>(COLLAB_PRIVACY_LEVELS);
const RECEIPT_DEPTH_SET = new Set<string>(COLLAB_RECEIPT_DEPTHS);
const REASONING_EFFORT_SET = new Set<string>(COLLAB_REASONING_EFFORTS);
const RISK_TIER_SET = new Set<string>(COLLAB_RISK_TIERS);
const ATTENTION_LEVEL_SET = new Set<string>(COLLAB_ATTENTION_LEVELS);
const BANNER_PRIVACY_TIER_SET = new Set<string>(COLLAB_BANNER_PRIVACY_TIERS);

const THREAD_ID_RE = /^thr_[A-Za-z0-9_-]{8,64}$/;
const HANDOFF_ID_RE = /^pho_[a-f0-9]{32}$/;
const HANDOVER_URI_RE = /^auris:\/\/handover\/ho_[a-f0-9]{32}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function asPlainObject(value: unknown, ctx: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error(`${ctx}: expected JSON object`);
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		throw new Error(`${ctx}: expected plain JSON object`);
	}
	for (const key of Reflect.ownKeys(value)) {
		const prop = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== 'string' || !prop?.enumerable || !('value' in prop)) {
			throw new Error(`${ctx}: expected JSON fields`);
		}
	}
	return value as Record<string, unknown>;
}

function readArray(value: unknown, max: number, ctx: string): unknown[] {
	if (!Array.isArray(value) || value.length > max) {
		throw new Error(`${ctx}: expected array of at most ${max} entries`);
	}
	// JSON arrays have only their indexed entries and length as own keys.
	if (Reflect.ownKeys(value).length !== value.length + 1) {
		throw new Error(`${ctx}: expected dense JSON array`);
	}
	const entries: unknown[] = [];
	for (let i = 0; i < value.length; ++i) {
		const prop = Object.getOwnPropertyDescriptor(value, i);
		if (!prop?.enumerable || !('value' in prop)) {
			throw new Error(`${ctx}: expected dense JSON array`);
		}
		entries.push(prop.value);
	}
	return entries;
}

function assertAllowedKeys(
	obj: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[],
	ctx: string
): void {
	const allowed = new Set<string>([...required, ...optional]);
	for (const k of Object.keys(obj)) {
		if (FORBIDDEN_OBJ_KEYS.has(k) || !allowed.has(k)) {
			throw new Error(`${ctx}: unknown key`);
		}
	}
	for (const k of required) {
		if (!Object.hasOwn(obj, k)) {
			throw new Error(`${ctx}: missing required key '${k}'`);
		}
	}
}

function hasDisallowedControlChars(value: string, allowMultiline = false): boolean {
	if (/[\ud800-\udfff]/u.test(value)) return true;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code >= 0x7f && code <= 0x9f) return true;
		if (code < 0x20) {
			if (allowMultiline && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
			return true;
		}
	}
	return false;
}

function readEnum<T extends string>(
	obj: Record<string, unknown>,
	key: string,
	allowed: Set<string>,
	ctx: string
): T {
	const val = obj[key];
	if (typeof val !== 'string' || !allowed.has(val)) {
		throw new Error(`${ctx}.${key}: invalid enum value`);
	}
	return val as T;
}

function readBoundedString(
	obj: Record<string, unknown>,
	key: string,
	maxLen: number,
	ctx: string,
	allowMultiline = false
): string {
	const val = obj[key];
	if (typeof val !== 'string' || val.length > maxLen) {
		throw new Error(`${ctx}.${key}: expected string (0..${maxLen})`);
	}
	if (hasDisallowedControlChars(val, allowMultiline)) {
		throw new Error(`${ctx}.${key}: disallowed control characters`);
	}
	return val;
}

function readText(
	obj: Record<string, unknown>,
	key: string,
	limit: number,
	ctx: string,
	allowMultiline = false
): string {
	const text = escapeUntrustedTags(readBoundedString(obj, key, limit, ctx, allowMultiline));
	if (!text.trim() || text.length > limit) {
		throw new Error(`${ctx}.${key}: invalid length after sanitization`);
	}
	return text;
}

function readIdentifier(obj: Record<string, unknown>, key: string, maxLen: number, ctx: string): string {
	const val = readBoundedString(obj, key, maxLen, ctx);
	if (!SAFE_ID_RE.test(val)) {
		throw new Error(`${ctx}.${key}: invalid identifier`);
	}
	return val;
}

function readSafeInt(
	obj: Record<string, unknown>,
	key: string,
	min: number,
	max: number,
	ctx: string
): number {
	const val = obj[key];
	if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
		throw new Error(`${ctx}.${key}: expected safe integer in [${min}, ${max}]`);
	}
	return val;
}

function readBool(obj: Record<string, unknown>, key: string, ctx: string): boolean {
	const val = obj[key];
	if (typeof val !== 'boolean') {
		throw new Error(`${ctx}.${key}: expected boolean`);
	}
	return val;
}

function sanitizeOverridesValue(value: unknown, ctx: string, depth: number): unknown {
	if (depth === 0 && (!value || typeof value !== 'object' || Array.isArray(value))) {
		throw new Error(`${ctx}: expected JSON object`);
	}
	if (depth > 4) {
		throw new Error(`${ctx}: workspace_overrides nesting depth exceeds limit`);
	}
	if (value === null || typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			throw new Error(`${ctx}: non-finite number rejected`);
		}
		return value;
	}
	if (typeof value === 'string') {
		if (value.length > COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS || hasDisallowedControlChars(value, true)) {
			throw new Error(`${ctx}: invalid string value in workspace_overrides`);
		}
		const text = escapeUntrustedTags(value);
		if (text.length > COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS) {
			throw new Error(`${ctx}: sanitized string too long in workspace_overrides`);
		}
		return text;
	}
	if (Array.isArray(value)) {
		return readArray(value, 64, ctx).map((item, idx) =>
			sanitizeOverridesValue(item, `${ctx}[${idx}]`, depth + 1)
		);
	}
	if (typeof value === 'object') {
		const rec = asPlainObject(value, ctx);
		const keys = Object.keys(rec);
		if (keys.length > 64) {
			throw new Error(`${ctx}: object has too many keys in workspace_overrides`);
		}
		const clean: Record<string, unknown> = {};
		for (const k of keys) {
			// Never rename override keys during normalization. Reject ambiguous names.
			if (
				FORBIDDEN_OBJ_KEYS.has(k) ||
				k.length > 128 ||
				!k.trim() ||
				hasDisallowedControlChars(k) ||
				escapeUntrustedTags(k) !== k
			) {
				throw new Error(`${ctx}: invalid key in workspace_overrides`);
			}
			clean[k] = sanitizeOverridesValue(rec[k], ctx, depth + 1);
		}
		return clean;
	}
	throw new Error(`${ctx}: unsupported value type in workspace_overrides`);
}

export function parseAgentCollabProfileV1(input: unknown): AgentCollabProfileV1 {
	const obj = asPlainObject(input, 'agent_collab_profile');
	assertAllowedKeys(
		obj,
		[
			'schema_version',
			'app_id',
			'persona_id',
			'persona_label',
			'role_preset',
			'autonomy_level',
			'privacy_level',
			'receipt_depth',
			'harness_id',
			'model_id',
			'reasoning_effort',
			'communication',
			'custom_instructions',
			'workspace_overrides'
		],
		[],
		'agent_collab_profile'
	);

	if (obj.schema_version !== AGENT_COLLAB_PROFILE_SCHEMA_V1) {
		throw new Error(`agent_collab_profile.schema_version: expected '${AGENT_COLLAB_PROFILE_SCHEMA_V1}'`);
	}

	const appId = readEnum<CollabTargetApp>(obj, 'app_id', TARGET_APP_SET, 'agent_collab_profile');
	const personaId = readIdentifier(obj, 'persona_id', 128, 'agent_collab_profile');
	const personaLabel = readText(obj, 'persona_label', 160, 'agent_collab_profile');
	const rolePreset = readEnum<CollabRolePreset>(obj, 'role_preset', ROLE_PRESET_SET, 'agent_collab_profile');
	const autonomyLevel = readEnum<CollabAutonomyLevel>(
		obj,
		'autonomy_level',
		AUTONOMY_LEVEL_SET,
		'agent_collab_profile'
	);
	const privacyLevel = readEnum<CollabPrivacyLevel>(
		obj,
		'privacy_level',
		PRIVACY_LEVEL_SET,
		'agent_collab_profile'
	);
	const receiptDepth = readEnum<CollabReceiptDepth>(
		obj,
		'receipt_depth',
		RECEIPT_DEPTH_SET,
		'agent_collab_profile'
	);
	const harnessId = readIdentifier(obj, 'harness_id', 128, 'agent_collab_profile');
	const modelId = readIdentifier(obj, 'model_id', 128, 'agent_collab_profile');
	const reasoningEffort = readEnum<CollabReasoningEffort>(
		obj,
		'reasoning_effort',
		REASONING_EFFORT_SET,
		'agent_collab_profile'
	);

	const commObj = asPlainObject(obj.communication, 'agent_collab_profile.communication');
	assertAllowedKeys(
		commObj,
		['technical_depth', 'detail_level', 'evidence_detail', 'tone', 'action_style'],
		[],
		'agent_collab_profile.communication'
	);
	const communication: AgentCollabCommunicationV1 = {
		technical_depth: readText(commObj, 'technical_depth', 64, 'agent_collab_profile.communication'),
		detail_level: readText(commObj, 'detail_level', 64, 'agent_collab_profile.communication'),
		evidence_detail: readText(commObj, 'evidence_detail', 64, 'agent_collab_profile.communication'),
		tone: readText(commObj, 'tone', 64, 'agent_collab_profile.communication'),
		action_style: readText(commObj, 'action_style', 64, 'agent_collab_profile.communication')
	};

	const customInstructions = escapeUntrustedTags(
		readBoundedString(
			obj,
			'custom_instructions',
			COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS,
			'agent_collab_profile',
			true
		)
	);
	if (customInstructions.length > COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS) {
		throw new Error(
			`agent_collab_profile.custom_instructions: sanitized length exceeds ${COLLAB_CUSTOM_INSTRUCTIONS_MAX_CHARS} chars`
		);
	}

	const workspaceOverrides = sanitizeOverridesValue(
		obj.workspace_overrides,
		'agent_collab_profile.workspace_overrides',
		0
	) as Record<string, unknown>;

	return {
		schema_version: AGENT_COLLAB_PROFILE_SCHEMA_V1,
		app_id: appId,
		persona_id: personaId,
		persona_label: personaLabel,
		role_preset: rolePreset,
		autonomy_level: autonomyLevel,
		privacy_level: privacyLevel,
		receipt_depth: receiptDepth,
		harness_id: harnessId,
		model_id: modelId,
		reasoning_effort: reasoningEffort,
		communication,
		custom_instructions: customInstructions,
		workspace_overrides: workspaceOverrides
	};
}

export function parseToolbenchCatalogV1(input: unknown): ToolbenchCatalogV1 {
	const obj = asPlainObject(input, 'toolbench_catalog');
	assertAllowedKeys(
		obj,
		['schema_version', 'app_id', 'agent_id', 'specialty_title', 'tools'],
		[],
		'toolbench_catalog'
	);

	if (obj.schema_version !== TOOLBENCH_CATALOG_SCHEMA_V1) {
		throw new Error(`toolbench_catalog.schema_version: expected '${TOOLBENCH_CATALOG_SCHEMA_V1}'`);
	}

	const appId = readEnum<CollabTargetApp>(obj, 'app_id', TARGET_APP_SET, 'toolbench_catalog');
	const agentId = readIdentifier(obj, 'agent_id', 64, 'toolbench_catalog');
	const specialtyTitle = readText(obj, 'specialty_title', 256, 'toolbench_catalog');
	const rawTools = readArray(obj.tools, 256, 'toolbench_catalog.tools');

	const seenNames = new Set<string>();
	const tools: ToolbenchCatalogEntryV1[] = rawTools.map((rawTool, idx) => {
		const ctx = `toolbench_catalog.tools[${idx}]`;
		const t = asPlainObject(rawTool, ctx);
		assertAllowedKeys(
			t,
			['name', 'label', 'group', 'description', 'risk_tier', 'supports_dry_run', 'enabled', 'taint_blocked'],
			[],
			ctx
		);
		const name = readIdentifier(t, 'name', 128, ctx);
		if (seenNames.has(name)) {
			throw new Error(`${ctx}.name: duplicate tool name`);
		}
		seenNames.add(name);
		return {
			name,
			label: readText(t, 'label', 160, ctx),
			group: readIdentifier(t, 'group', 64, ctx),
			description: readText(t, 'description', 1024, ctx, true),
			risk_tier: readEnum<CollabRiskTier>(t, 'risk_tier', RISK_TIER_SET, ctx),
			supports_dry_run: readBool(t, 'supports_dry_run', ctx),
			enabled: readBool(t, 'enabled', ctx),
			taint_blocked: readBool(t, 'taint_blocked', ctx)
		};
	});

	return {
		schema_version: TOOLBENCH_CATALOG_SCHEMA_V1,
		app_id: appId,
		agent_id: agentId,
		specialty_title: specialtyTitle,
		tools
	};
}

export function parseCubicleThreadBannerV1(input: unknown): CubicleThreadBannerV1 {
	const obj = asPlainObject(input, 'cubicle_thread_banner');
	assertAllowedKeys(
		obj,
		['schema_version', 'thread_id', 'context_slug', 'attention_level', 'privacy_tier', 'pending_handoffs'],
		[],
		'cubicle_thread_banner'
	);

	if (obj.schema_version !== CUBICLE_THREAD_BANNER_SCHEMA_V1) {
		throw new Error(`cubicle_thread_banner.schema_version: expected '${CUBICLE_THREAD_BANNER_SCHEMA_V1}'`);
	}

	const threadId = readBoundedString(obj, 'thread_id', 96, 'cubicle_thread_banner');
	if (!THREAD_ID_RE.test(threadId)) {
		throw new Error('cubicle_thread_banner.thread_id: expected thr_<8..64>');
	}
	const contextSlug = readIdentifier(obj, 'context_slug', 64, 'cubicle_thread_banner');
	const attentionLevel = readEnum<CollabAttentionLevel>(
		obj,
		'attention_level',
		ATTENTION_LEVEL_SET,
		'cubicle_thread_banner'
	);
	const privacyTier = readEnum<CollabBannerPrivacyTier>(
		obj,
		'privacy_tier',
		BANNER_PRIVACY_TIER_SET,
		'cubicle_thread_banner'
	);

	const pending = readArray(
		obj.pending_handoffs,
		COLLAB_HANDOFF_MAX_ITEMS,
		'cubicle_thread_banner.pending_handoffs'
	);
	if (pending.length && (privacyTier === 'local_only' || privacyTier === 'existence_hidden')) {
		throw new Error('cubicle_thread_banner.privacy_tier: pending handoffs are restricted');
	}

	const seenHandoffIds = new Set<string>();
	const pendingHandoffs: CubicleThreadPendingHandoffV1[] = pending.map((raw, idx) => {
		const ctx = `cubicle_thread_banner.pending_handoffs[${idx}]`;
		const h = asPlainObject(raw, ctx);
		assertAllowedKeys(
			h,
			[
				'handoff_id',
				'source_app',
				'source_agent',
				'playlist_title',
				'item_count',
				'total_bytes',
				'specialist_intent',
				'untrusted'
			],
			['handover_uri'],
			ctx
		);
		const handoffId = readBoundedString(h, 'handoff_id', 96, ctx);
		if (!HANDOFF_ID_RE.test(handoffId)) {
			throw new Error(`${ctx}.handoff_id: expected pho_<32 lowercase hex digits>`);
		}
		if (seenHandoffIds.has(handoffId)) {
			throw new Error(`${ctx}.handoff_id: duplicate handoff_id`);
		}
		seenHandoffIds.add(handoffId);

		if (h.untrusted !== true) {
			throw new Error(`${ctx}.untrusted: expected true`);
		}
		const entry: CubicleThreadPendingHandoffV1 = {
			handoff_id: handoffId,
			source_app: readEnum<CollabTargetApp>(h, 'source_app', TARGET_APP_SET, ctx),
			source_agent: readIdentifier(h, 'source_agent', 64, ctx),
			playlist_title: readText(h, 'playlist_title', 256, ctx),
			item_count: readSafeInt(h, 'item_count', 0, COLLAB_HANDOFF_MAX_ITEMS, ctx),
			total_bytes: readSafeInt(h, 'total_bytes', 0, Number.MAX_SAFE_INTEGER, ctx),
			specialist_intent: readEnum<CollabSpecialistIntent>(h, 'specialist_intent', SPECIALIST_INTENT_SET, ctx),
			untrusted: true
		};

		if (Object.hasOwn(h, 'handover_uri')) {
			const uri = readBoundedString(h, 'handover_uri', 256, ctx);
			if (!HANDOVER_URI_RE.test(uri)) {
				throw new Error(`${ctx}.handover_uri: expected auris://handover/ho_<32 lowercase hex digits>`);
			}
			entry.handover_uri = uri;
		}
		return entry;
	});

	return {
		schema_version: CUBICLE_THREAD_BANNER_SCHEMA_V1,
		thread_id: threadId,
		context_slug: contextSlug,
		attention_level: attentionLevel,
		privacy_tier: privacyTier,
		pending_handoffs: pendingHandoffs
	};
}
