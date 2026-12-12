// SPDX-License-Identifier: MIT
// Unified Zod-validated Studio Action Registry for Agent OS Co-Drive, Streamable HTTP MCP (`/api/mcp`),
// and Stdio MCP (`mcp/server.ts`).
// Enforces Observe Mode, Human Priority Law (`wheelHeldByOperator`), consent gates,
// single-use argument-bound approvals (`operator_confirm`), and SQLite + hub L1/L2/L3 SHA-256 receipts.

import { createHash } from 'node:crypto';
import type {
	AgentOsConsentStore,
	AgentOsSessionHub,
	ApprovalPrompt,
	OaeiReceipt
} from '@open-creator-studio/agent-os';
import { z } from 'zod';
import { CREATIVE_STUDIO_ACTIONS } from '$lib/server/actions/creative-actions';
import {
	type ActionAuthorityTier,
	type ActionRunContext,
	defineAction,
	type StudioActionDefinition,
	type StudioActionSpec
} from '$lib/server/actions/define-action';
import {
	type ExternalConnectorId,
	installExternalConnector,
	listExternalConnectors
} from '$lib/server/agent-os/agent-connectors';
import { collectStudioLiveContext } from '$lib/server/agent-os/context-builder';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	studioDevApplyPatch,
	studioDevCheckoutWorkspace,
	studioDevCommit,
	studioDevDiff,
	studioDevReadFile,
	studioDevSearchCode,
	studioDevStatus,
	studioDevVerifyAsync
} from '$lib/server/agent-os/self-evolution';
import { listActiveCopilotSkills } from '$lib/server/plugins/manager';
import { getStudioStore } from '$lib/server/studio-store';

export {
	type ActionAuthorityTier,
	type ActionRunContext,
	defineAction,
	type StudioActionDefinition,
	type StudioActionSpec
};

export interface StudioActionResult {
	ok: boolean;
	actionName: string;
	data?: unknown;
	error?: string;
	blockedBy?:
		| 'human_wheel'
		| 'observe_mode'
		| 'approval_required'
		| 'approval_invalid'
		| 'consent_required'
		| 'validation_error';
	approvalPrompt?: ApprovalPrompt;
	retryWith?: Record<string, unknown>;
	receipt?: OaeiReceipt;
}

const CORE_STUDIO_ACTIONS: StudioActionDefinition[] = [
	defineAction({
		name: 'studio_list_projects',
		description: 'List local Open Creator Studio projects, scenes, and revisions.',
		category: 'project',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => {
			const projects = getStudioStore().listProjects();
			return projects.map((p) => ({
				id: p.id,
				slug: p.slug,
				title: p.title,
				revision: p.revision,
				sceneCount: p.scenes.length,
				targetLufs: p.targetLufs
			}));
		}
	}),
	defineAction({
		name: 'studio_get_project',
		description: 'Get full project details including scenes, splits, and timeline summary.',
		category: 'project',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ projectId: z.string().min(1) }),
		run: (args) => {
			const store = getStudioStore();
			const project = store.getProject(args.projectId);
			if (!project) throw new Error(`project_not_found:${args.projectId}`);
			const timeline = store.getTimeline(project.id);
			return { project, timeline };
		}
	}),
	defineAction({
		name: 'studio_navigate_station',
		description:
			'Navigate the active studio workspace to a station (lab, editor, audio, splits, publish, or plugin station ID).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'station-nav',
		schema: z.object({
			station: z.string().min(1).max(64)
		}),
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.navigateStation', { station: args.station });
			return { station: args.station };
		}
	}),
	defineAction({
		name: 'studio_switch_skin',
		description:
			'Switch the hot-reloadable studio skin (midnight-console, analog-tape, cobalt-broadcast, or custom skin ID).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'skin-picker',
		schema: z.object({
			skinId: z.string().min(1).max(64)
		}),
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.setSkin', { skinId: args.skinId });
			return { skinId: args.skinId };
		}
	}),
	defineAction({
		name: 'studio_codrive_get_state',
		description:
			'Inspect live OAEI 2.0 Co-Drive state: autonomy mode, operator wheel lock, station, active project, pending approvals, pending choices, and active add-on skills.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: (_args, { hub }) => ({
			...collectStudioLiveContext(hub),
			activeSkills: listActiveCopilotSkills().map((s) => ({
				id: s.id,
				name: s.name,
				description: s.description
			}))
		})
	}),
	defineAction({
		name: 'studio_codrive_wait_signal',
		description:
			'Wait for the next Co-Drive operator event, approval decision, choice answer, or UI signal (long-poll up to 25s).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			timeoutMs: z.number().int().min(250).max(25_000).optional(),
			sinceSeq: z.number().int().min(0).optional(),
			types: z
				.array(
					z.enum([
						'APPROVAL_DECIDED',
						'CHOICE_ANSWERED',
						'TEXT_MESSAGE',
						'WHEEL_STATE',
						'MODE_CHANGED',
						'TELEMETRY_UPDATE',
						'SIGNAL'
					])
				)
				.optional()
		}),
		run: (args, { hub }) =>
			hub.waitForSignal({
				timeoutMs: args.timeoutMs ?? 10_000,
				sinceSeq: args.sinceSeq,
				types: args.types
			})
	}),
	defineAction({
		name: 'studio_codrive_point',
		description:
			'Point the Co-Drive presence spotlight at a UI target anchor (e.g., station-nav, scene-inspector, timeline-workbench, station-cubicubes) with an optional label.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		requiredConsent: 'live_telemetry_spotlight',
		schema: z.object({
			target: z.string().min(1).max(80),
			label: z.string().max(120).optional(),
			itemId: z.string().max(80).optional(),
			active: z.boolean().optional()
		}),
		run: (args, { hub }) => {
			const spotlight = hub.setSpotlight({
				target: args.target,
				label: args.label ?? args.target,
				itemId: args.itemId ?? null,
				active: args.active ?? true
			});
			return { spotlight };
		}
	}),
	defineAction({
		name: 'studio_codrive_player',
		description:
			'Control the studio timeline preview transport (play, pause, toggle, stop, or seek to timeSec).',
		category: 'timeline',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'timeline-workbench',
		schema: z.object({
			action: z.enum(['play', 'pause', 'toggle', 'stop', 'seek']),
			timeSec: z.number().min(0).max(86_400).optional()
		}),
		run: (args, { hub }) => {
			if (hub.isWheelHeldByOperator()) {
				throw new Error('operator_holds_wheel');
			}
			hub.emitUiCommand('studio.player', {
				action: args.action,
				...(typeof args.timeSec === 'number' ? { timeSec: args.timeSec } : {})
			});
			return { action: args.action, timeSec: args.timeSec ?? null };
		}
	}),
	defineAction({
		name: 'studio_codrive_say',
		description: 'Post a concise message directly into the Co-Drive thread for the operator.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			text: z.string().min(1).max(2000)
		}),
		run: (args, { hub }) => {
			const message = hub.addMessage({ role: 'agent', text: args.text.trim() });
			return { messageId: message.id, timestamp: message.timestamp };
		}
	}),
	defineAction({
		name: 'studio_codrive_ask',
		description:
			'Ask the operator a structured multiple-choice question with clickable option buttons in Co-Drive.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			question: z.string().min(1).max(400),
			options: z
				.array(
					z.object({
						id: z.string().min(1).max(64),
						label: z.string().min(1).max(120),
						description: z.string().max(240).optional(),
						value: z.string().max(240).optional()
					})
				)
				.min(2)
				.max(6)
		}),
		run: (args, { hub }) => {
			const choice = hub.requestChoice({
				question: args.question,
				options: args.options
			});
			return { choice };
		}
	}),
	defineAction({
		name: 'studio_search_tools',
		description:
			'Search all registered core and add-on studio tools and Copilot skills by keyword or category.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			query: z.string().max(120).optional(),
			category: z.string().max(40).optional()
		}),
		run: (args) => {
			const q = (args.query ?? '').trim().toLowerCase();
			const cat = (args.category ?? '').trim().toLowerCase();
			const tools = listAllStudioActions()
				.filter((t) => {
					if (cat && t.category.toLowerCase() !== cat) return false;
					if (!q) return true;
					return (
						t.name.toLowerCase().includes(q) ||
						t.description.toLowerCase().includes(q) ||
						t.category.toLowerCase().includes(q)
					);
				})
				.map((t) => ({
					name: t.name,
					category: t.category,
					mutates: t.mutates,
					authorityTier: t.authorityTier,
					riskLevel: t.riskLevel,
					description: t.description
				}));
			const skills = listActiveCopilotSkills()
				.filter((s) => {
					if (!q) return true;
					return (
						s.id.toLowerCase().includes(q) ||
						s.name.toLowerCase().includes(q) ||
						s.description.toLowerCase().includes(q)
					);
				})
				.map((s) => ({
					id: s.id,
					name: s.name,
					description: s.description
				}));
			return { toolCount: tools.length, tools, skills };
		}
	}),
	defineAction({
		name: 'studio_update_scene',
		description:
			'Update a scene title, BPM, musical key, caption cue, or production notes with revision fencing.',
		category: 'project',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'scene-inspector',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			expectedRevision: z.number().int().positive(),
			patch: z.object({
				title: z.string().min(1).max(160).optional(),
				bpm: z.number().min(40).max(240).optional(),
				musicalKey: z.string().max(24).optional(),
				captionCue: z.string().max(320).optional(),
				productionNotes: z.string().max(1200).optional(),
				paletteId: z.string().max(64).optional()
			})
		}),
		run: (args) => {
			const res = getStudioStore().updateScene(
				args.projectId,
				args.sceneId,
				args.expectedRevision,
				args.patch
			);
			if (!res.ok) throw new Error(`scene_update_failed:${res.status}`);
			return { revision: res.project.revision, sceneId: args.sceneId };
		}
	}),
	defineAction({
		name: 'studio_list_connectors',
		description:
			'Inspect detected external MCP desktop/CLI clients (Claude, Codex, Gemini, Cursor, Antigravity, Windsurf, VS Code).',
		category: 'connectors',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => listExternalConnectors()
	}),
	defineAction({
		name: 'studio_install_connector',
		description:
			'Register Open Creator Studio MCP into an external agent client config with atomic .bak backup.',
		category: 'connectors',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'external_mcp_register',
		schema: z.object({
			connectorId: z.enum([
				'claude-desktop',
				'claude-code',
				'gemini-cli',
				'codex-cli',
				'cursor',
				'antigravity',
				'windsurf',
				'vscode'
			])
		}),
		run: (args) => installExternalConnector(args.connectorId as ExternalConnectorId)
	}),
	defineAction({
		name: 'studio_dev_status',
		description:
			'Inspect self-extensibility git branch, isolated worktrees, dirty files, and last verification receipt.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ repoRoot: z.string().optional() }),
		run: (args) => studioDevStatus(args.repoRoot)
	}),
	defineAction({
		name: 'studio_dev_search_code',
		description: 'Search source code inside the repository or an isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			query: z.string().min(1).max(200),
			pathPrefix: z.string().optional(),
			maxResults: z.number().int().min(1).max(200).optional(),
			worktreePath: z.string().optional()
		}),
		run: (args) => studioDevSearchCode(args)
	}),
	defineAction({
		name: 'studio_dev_read_file',
		description: 'Read a path-contained file slice from the repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			filePath: z.string().min(1),
			startLine: z.number().int().min(1).optional(),
			endLine: z.number().int().min(1).optional(),
			worktreePath: z.string().optional()
		}),
		run: (args) => studioDevReadFile(args)
	}),
	defineAction({
		name: 'studio_dev_diff',
		description: 'Show git status and unified diff for a repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ worktreePath: z.string().optional() }),
		run: (args) => studioDevDiff(args)
	}),
	defineAction({
		name: 'studio_dev_checkout_workspace',
		description: 'Create or attach an isolated git worktree on a non-protected feature branch.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			branchName: z.string().min(2).max(64),
			baseRef: z.string().optional()
		}),
		run: (args) => studioDevCheckoutWorkspace(args)
	}),
	defineAction({
		name: 'studio_dev_apply_patch',
		description:
			'Apply 2-stage atomically pre-validated edits with MIT SPDX and path containment gates in an isolated worktree.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			worktreePath: z.string().min(1),
			operations: z
				.array(
					z.discriminatedUnion('kind', [
						z.object({ kind: z.literal('write'), filePath: z.string().min(1), content: z.string() }),
						z.object({
							kind: z.literal('replace'),
							filePath: z.string().min(1),
							target: z.string().min(1),
							replacement: z.string()
						}),
						z.object({ kind: z.literal('delete'), filePath: z.string().min(1) })
					])
				)
				.min(1)
		}),
		run: (args) => studioDevApplyPatch(args)
	}),
	defineAction({
		name: 'studio_dev_verify',
		description:
			'Run audit:oss + check + test:unit in a self-dev worktree and produce a deterministic tree SHA-256 receipt.',
		category: 'self-dev',
		authorityTier: 'codrive_safe',
		mutates: true,
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({ worktreePath: z.string().min(1) }),
		run: (args) => studioDevVerifyAsync(args)
	}),
	defineAction({
		name: 'studio_dev_commit',
		description: 'Commit verified edits inside an isolated non-protected self-dev worktree.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			worktreePath: z.string().min(1),
			message: z.string().min(4).max(200),
			expectedTreeSha256: z.string().length(64).optional()
		}),
		run: (args) => studioDevCommit(args)
	})
];

const dynamicPluginActions: StudioActionDefinition[] = [];

export const STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	...CORE_STUDIO_ACTIONS,
	...CREATIVE_STUDIO_ACTIONS
];

export function listAllStudioActions(): readonly StudioActionDefinition[] {
	return [...STUDIO_ACTIONS, ...dynamicPluginActions];
}

export function registerStudioAction<T extends z.ZodTypeAny>(spec: StudioActionSpec<T>): void {
	const idx = dynamicPluginActions.findIndex((a) => a.name === spec.name);
	const built = defineAction(spec);
	if (idx >= 0) dynamicPluginActions[idx] = built;
	else dynamicPluginActions.push(built);
}

export function unregisterStudioAction(name: string): void {
	const idx = dynamicPluginActions.findIndex((a) => a.name === name);
	if (idx >= 0) dynamicPluginActions.splice(idx, 1);
}

export function getStudioAction(name: string): StudioActionDefinition | undefined {
	return listAllStudioActions().find((a) => a.name === name);
}

export interface StudioMcpToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

export interface StudioMcpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations: StudioMcpToolAnnotations;
}

export interface StudioToolSurfaceFingerprint {
	spec: 'ozzydev-tool-fingerprint/v1';
	toolCount: number;
	surfaceSha256: string;
	tools: Record<string, string>;
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function sha256Hex(input: string): string {
	return createHash('sha256').update(input, 'utf8').digest('hex');
}

const FORBIDDEN_MCP_TOOL_PATTERNS: readonly RegExp[] = [
	/^.*_(commit|approve)_proposal$/i,
	/decide_approval/i
];

export function assertNoForbiddenMcpTools(actions: ReadonlyArray<{ name: string }>): void {
	for (const action of actions) {
		if (FORBIDDEN_MCP_TOOL_PATTERNS.some((re) => re.test(action.name))) {
			throw new Error(`forbidden_mcp_tool_exposed:${action.name}`);
		}
	}
}

const UI_SIDE_EFFECT_TOOLS = new Set([
	'studio_codrive_say',
	'studio_codrive_ask',
	'studio_codrive_player',
	'studio_navigate_station',
	'studio_switch_skin',
	'studio_codrive_point'
]);

const OPEN_WORLD_TOOLS = new Set([
	'studio_aethr_status',
	'studio_aethr_quote',
	'studio_search_creators',
	'studio_resend_collab_invites',
	'studio_search_ocme_catalog',
	'studio_import_ocme_asset',
	'cubi_code_pull',
	'cubi_code_push_preview',
	'cubi_code_preview_status',
	'cubi_code_promote_preview',
	'cubi_code_status',
	'cubi_code_rollback'
]);

const LOCAL_ONLY_TOOLS = new Set([
	'studio_list_connectors',
	'studio_usb_volumes',
	'studio_usb_plan',
	'studio_usb_apply',
	'cubi_code_validate'
]);

const DESTRUCTIVE_TOOLS = new Set(['studio_gc_media']);

export function deriveMcpToolAnnotations(action: StudioActionDefinition): StudioMcpToolAnnotations {
	const isUiSideEffect = UI_SIDE_EFFECT_TOOLS.has(action.name);
	const isLocalOnly = LOCAL_ONLY_TOOLS.has(action.name) || action.name.startsWith('studio_usb_');
	const defaultReadOnly = isUiSideEffect ? false : !action.mutates;
	const defaultDestructive =
		DESTRUCTIVE_TOOLS.has(action.name) || action.riskLevel === 'high' || action.riskLevel === 'critical';
	const defaultIdempotent = !action.mutates && !isUiSideEffect;
	const defaultOpenWorld = isLocalOnly
		? false
		: action.name.startsWith('cubicube_') ||
			action.name.startsWith('studio_aethr_') ||
			OPEN_WORLD_TOOLS.has(action.name) ||
			action.category === 'publish' ||
			action.category === 'connectors';

	return {
		readOnlyHint: action.annotations?.readOnlyHint ?? defaultReadOnly,
		destructiveHint: action.annotations?.destructiveHint ?? defaultDestructive,
		idempotentHint: action.annotations?.idempotentHint ?? defaultIdempotent,
		openWorldHint: action.annotations?.openWorldHint ?? defaultOpenWorld
	};
}

export function listMcpToolDefinitions(): StudioMcpToolDefinition[] {
	const actions = [...listAllStudioActions()].sort((a, b) => a.name.localeCompare(b.name));
	assertNoForbiddenMcpTools(actions);
	return actions.map((a) => {
		let inputSchema = a.jsonSchema;
		if (a.mutates && inputSchema && typeof inputSchema === 'object') {
			const existingProps =
				inputSchema.properties && typeof inputSchema.properties === 'object'
					? (inputSchema.properties as Record<string, unknown>)
					: {};
			inputSchema = {
				...inputSchema,
				properties: {
					...existingProps,
					_approvalPromptId: {
						type: 'string',
						description:
							'Optional single-use approval prompt ID returned after operator confirmation in Studio Co-Drive.'
					}
				}
			};
		}
		return {
			name: a.name,
			description: a.description,
			inputSchema,
			annotations: deriveMcpToolAnnotations(a)
		};
	});
}

export function computeStudioToolSurfaceFingerprint(
	definitions: readonly StudioMcpToolDefinition[] = listMcpToolDefinitions()
): StudioToolSurfaceFingerprint {
	assertNoForbiddenMcpTools(definitions);
	const sorted = [...definitions].sort((a, b) => a.name.localeCompare(b.name));
	const tools: Record<string, string> = {};
	for (const d of sorted) {
		tools[d.name] = sha256Hex(
			canonicalJson({
				name: d.name,
				description: d.description,
				inputSchema: d.inputSchema
			})
		);
	}
	return {
		spec: 'ozzydev-tool-fingerprint/v1',
		toolCount: sorted.length,
		surfaceSha256: sha256Hex(canonicalJson(tools)),
		tools
	};
}

function persistReceiptBestEffort(receipt: OaeiReceipt): void {
	try {
		getStudioStore().saveAgentReceipt({
			id: receipt.id,
			actionName: receipt.actionName,
			status: receipt.ok ? 'ok' : 'failed',
			payload: receipt,
			createdAt: receipt.timestamp
		});
	} catch {
		// Never break action execution if SQLite receipt mirror is unavailable in mocked unit tests
	}
}

export async function executeStudioAction(
	actionName: string,
	rawArgs: Record<string, unknown>,
	options?: {
		hub?: AgentOsSessionHub;
		consent?: AgentOsConsentStore;
		approvalPromptId?: string;
		approvalSource?: 'ui' | 'mcp';
		agentId?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
	}
): Promise<StudioActionResult> {
	const hub = options?.hub ?? getAgentOsHub();
	const consent = options?.consent ?? getAgentOsConsentStore();
	const def = getStudioAction(actionName);
	if (!def) {
		return { ok: false, actionName, error: `unknown_action:${actionName}` };
	}

	const t0 = performance.now();

	// 1. Validate arguments with Zod
	const parsed = def.schema.safeParse(rawArgs ?? {});
	if (!parsed.success) {
		return {
			ok: false,
			actionName,
			blockedBy: 'validation_error',
			error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
		};
	}
	const validatedArgs = parsed.data as Record<string, unknown>;

	// 2. Human Priority Law: operator wheel preemption blocks mutating & UI-driving actions
	const isUiDrivingAction =
		actionName === 'studio_navigate_station' ||
		actionName === 'studio_switch_skin' ||
		actionName === 'studio_codrive_point' ||
		actionName === 'studio_codrive_player';
	if (hub.isWheelHeldByOperator() && (def.mutates || isUiDrivingAction)) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Blocked by Human Priority Law (operator holds the wheel).`,
			input: validatedArgs,
			output: { blockedBy: 'human_wheel' },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'human_wheel',
			error: 'Operator currently holds the wheel. Resume agent driving first.',
			receipt
		};
	}

	// 3. Observe Mode blocks all mutations
	const mode = hub.getMode();
	if (mode === 'observe' && def.mutates) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Blocked in Observe mode (read-only).`,
			input: validatedArgs,
			output: { blockedBy: 'observe_mode' },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'observe_mode',
			error:
				'Agent OS is in Observe mode (read-only). Switch to Co-Drive or Autopilot to run mutating actions.',
			receipt
		};
	}

	// 4. Consent gate
	if (def.requiredConsent && !consent.isGranted(def.requiredConsent)) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Consent required: ${def.requiredConsent}.`,
			input: validatedArgs,
			output: { blockedBy: 'consent_required', capability: def.requiredConsent },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'consent_required',
			error: `Explicit consent required for capability: ${def.requiredConsent}`,
			receipt
		};
	}

	// 5. Single-use argument-bound approval gate (`operator_confirm`)
	const needsApproval =
		def.mutates && (mode === 'codrive' || def.alwaysConfirm || def.authorityTier === 'operator_confirm');
	if (needsApproval) {
		if (!options?.approvalPromptId) {
			const prompt = hub.requestApproval({
				actionName,
				summary: `${def.name}: ${def.description}`,
				args: validatedArgs,
				riskLevel: def.riskLevel,
				source: options?.approvalSource ?? 'ui',
				agentId: options?.agentId
			});
			return {
				ok: false,
				actionName,
				blockedBy: 'approval_required',
				error:
					'Operator confirmation required before executing this action. After the operator approves the card in Studio Co-Drive, retry this exact tool call with `_approvalPromptId`.',
				approvalPrompt: prompt,
				retryWith: {
					...validatedArgs,
					_approvalPromptId: prompt.id
				}
			};
		}
		const consumed = hub.consumeApprovedPrompt(
			options.approvalPromptId,
			actionName,
			validatedArgs,
			options?.agentId
		);
		if (!consumed.ok) {
			return {
				ok: false,
				actionName,
				blockedBy: 'approval_invalid',
				error: `Approval rejected: ${consumed.reason}`
			};
		}
	}

	// 6. Execute action with live presence, spotlight, and per-tool timeout/abort guard
	hub.updatePresence({ status: 'acting', activeTool: actionName, message: `Running ${actionName}` });
	if (def.spotlightTarget && consent.isGranted('live_telemetry_spotlight')) {
		hub.setSpotlight({ target: def.spotlightTarget, label: def.name, active: true });
	}
	hub.emitToolEvent('TOOL_CALL_START', { actionName, args: validatedArgs });

	const maxTimeoutCeiling = Math.max(
		30_000,
		Math.min(600_000, def.maxTimeoutMs ?? Math.max(180_000, def.defaultTimeoutMs ?? 180_000))
	);
	const requestedTimeoutMs = options?.timeoutMs ?? def.defaultTimeoutMs ?? 30_000;
	const timeoutMs = Math.max(250, Math.min(maxTimeoutCeiling, requestedTimeoutMs));
	const runWithGuards = async (): Promise<unknown> => {
		if (options?.signal?.aborted) {
			throw new Error('action_aborted');
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | null = null;
		let abortHandler: (() => void) | null = null;
		const guardPromise = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				const timeoutError = new Error(`tool_timeout:${actionName}:${timeoutMs}ms`);
				controller.abort(timeoutError);
				reject(timeoutError);
			}, timeoutMs);
			if (options?.signal) {
				abortHandler = () => {
					const abortError = new Error('action_aborted');
					controller.abort(abortError);
					reject(abortError);
				};
				options.signal.addEventListener('abort', abortHandler, { once: true });
			}
		});
		try {
			return await Promise.race([
				Promise.resolve(def.run(validatedArgs, { hub, consent, signal: controller.signal })),
				guardPromise
			]);
		} finally {
			if (timer) clearTimeout(timer);
			if (abortHandler && options?.signal) {
				options.signal.removeEventListener('abort', abortHandler);
			}
		}
	};

	try {
		const data = await runWithGuards();
		const durationMs = performance.now() - t0;
		const receipt = hub.recordReceipt({
			actionName,
			ok: true,
			summary: `${actionName} completed cleanly.`,
			input: validatedArgs,
			output: data,
			durationMs,
			details: { actionName, riskLevel: def.riskLevel, authorityTier: def.authorityTier }
		});
		persistReceiptBestEffort(receipt);
		hub.emitToolEvent('TOOL_CALL_RESULT', { actionName, ok: true, receiptId: receipt.id });
		hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		hub.setSpotlight({ active: false });
		return { ok: true, actionName, data, receipt };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const durationMs = performance.now() - t0;
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `${actionName} failed: ${message}`,
			input: validatedArgs,
			output: { error: message },
			durationMs
		});
		persistReceiptBestEffort(receipt);
		hub.emitToolEvent('TOOL_CALL_RESULT', { actionName, ok: false, error: message, receiptId: receipt.id });
		hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		hub.setSpotlight({ active: false });
		return { ok: false, actionName, error: message, receipt };
	}
}
