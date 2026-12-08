// SPDX-License-Identifier: MIT
// Unified Zod-validated Studio Action Registry for Agent OS Co-Drive & Streamable HTTP MCP.
// Enforces Observe Mode, Human Priority Law (`wheelHeldByOperator`), consent gates,
// single-use argument-bound approvals (`operator_confirm`), and L1/L2/L3 SHA-256 receipts.

import { z } from 'zod';
import { getStudioStore } from '$lib/server/studio-store';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	studioDevApplyPatch,
	studioDevCheckoutWorkspace,
	studioDevCommit,
	studioDevDiff,
	studioDevReadFile,
	studioDevSearchCode,
	studioDevStatus,
	studioDevVerify
} from '$lib/server/agent-os/self-evolution';
import {
	installExternalConnector,
	listExternalConnectors,
	type ExternalConnectorId
} from '$lib/server/agent-os/agent-connectors';
import type {
	AgentOsConsentStore,
	AgentOsSessionHub,
	ApprovalPrompt,
	ApprovalRiskLevel,
	ConsentCapability,
	OaeiReceipt
} from '../../../../packages/agent-os/src/index.ts';
import type { ScopedToolDescriptor } from '$lib/server/agent-os/agent-backend';

export type ActionAuthorityTier = 'observe' | 'codrive_safe' | 'operator_confirm';

export interface StudioActionDefinition<T extends z.ZodTypeAny = z.ZodTypeAny> extends ScopedToolDescriptor {
	schema: T;
	jsonSchema: Record<string, unknown>;
	authorityTier?: ActionAuthorityTier;
	riskLevel: ApprovalRiskLevel;
	requiredConsent?: ConsentCapability;
	alwaysConfirm?: boolean;
	spotlightTarget?: string;
	run: (args: z.infer<T>, ctx: ActionRunContext) => Promise<unknown> | unknown;
}

export interface ActionRunContext {
	hub: AgentOsSessionHub;
	consent: AgentOsConsentStore;
}

export interface StudioActionResult {
	ok: boolean;
	actionName: string;
	data?: unknown;
	error?: string;
	blockedBy?: 'human_wheel' | 'observe_mode' | 'approval_required' | 'approval_invalid' | 'consent_required' | 'validation_error';
	approvalPrompt?: ApprovalPrompt;
	receipt?: OaeiReceipt;
}

function defineAction<T extends z.ZodTypeAny>(def: StudioActionDefinition<T>): StudioActionDefinition<T> {
	return def;
}

export const STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	defineAction({
		name: 'studio_list_projects',
		description: 'List local Open Creator Studio projects, scenes, and revisions.',
		category: 'project',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({}),
		jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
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
		riskLevel: 'low',
		schema: z.object({ projectId: z.string().min(1) }),
		jsonSchema: {
			type: 'object',
			properties: { projectId: { type: 'string' } },
			required: ['projectId']
		},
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
		description: 'Navigate the active studio workspace to a station (lab, editor, audio, splits, publish).',
		category: 'navigation',
		mutates: false,
		riskLevel: 'low',
		spotlightTarget: 'station-nav',
		schema: z.object({
			station: z.enum(['lab', 'editor', 'audio', 'splits', 'publish'])
		}),
		jsonSchema: {
			type: 'object',
			properties: { station: { type: 'string', enum: ['lab', 'editor', 'audio', 'splits', 'publish'] } },
			required: ['station']
		},
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.navigateStation', { station: args.station });
			return { station: args.station };
		}
	}),
	defineAction({
		name: 'studio_switch_skin',
		description: 'Switch the hot-reloadable studio skin (midnight-console, analog-tape, cobalt-broadcast).',
		category: 'navigation',
		mutates: false,
		riskLevel: 'low',
		spotlightTarget: 'skin-picker',
		schema: z.object({
			skinId: z.enum(['midnight-console', 'analog-tape', 'cobalt-broadcast'])
		}),
		jsonSchema: {
			type: 'object',
			properties: { skinId: { type: 'string', enum: ['midnight-console', 'analog-tape', 'cobalt-broadcast'] } },
			required: ['skinId']
		},
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.setSkin', { skinId: args.skinId });
			return { skinId: args.skinId };
		}
	}),
	defineAction({
		name: 'studio_update_scene',
		description: 'Update a scene title, BPM, musical key, caption cue, or production notes with revision fencing.',
		category: 'project',
		mutates: true,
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
				productionNotes: z.string().max(1200).optional()
			})
		}),
		jsonSchema: {
			type: 'object',
			properties: {
				projectId: { type: 'string' },
				sceneId: { type: 'string' },
				expectedRevision: { type: 'integer' },
				patch: { type: 'object' }
			},
			required: ['projectId', 'sceneId', 'expectedRevision', 'patch']
		},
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
		description: 'Inspect detected external MCP desktop/CLI clients (Claude, Codex, Gemini, Cursor, Antigravity, Windsurf, VS Code).',
		category: 'connectors',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({}),
		jsonSchema: { type: 'object', properties: {} },
		run: () => listExternalConnectors()
	}),
	defineAction({
		name: 'studio_install_connector',
		description: 'Register Open Creator Studio MCP into an external agent client config with atomic .bak backup.',
		category: 'connectors',
		mutates: true,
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
		jsonSchema: {
			type: 'object',
			properties: {
				connectorId: {
					type: 'string',
					enum: [
						'claude-desktop',
						'claude-code',
						'gemini-cli',
						'codex-cli',
						'cursor',
						'antigravity',
						'windsurf',
						'vscode'
					]
				}
			},
			required: ['connectorId']
		},
		run: (args) => installExternalConnector(args.connectorId as ExternalConnectorId)
	}),
	defineAction({
		name: 'studio_dev_status',
		description: 'Inspect self-extensibility git branch, isolated worktrees, dirty files, and last verification receipt.',
		category: 'self-dev',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({ repoRoot: z.string().optional() }),
		jsonSchema: { type: 'object', properties: { repoRoot: { type: 'string' } } },
		run: (args) => studioDevStatus(args.repoRoot)
	}),
	defineAction({
		name: 'studio_dev_search_code',
		description: 'Search source code inside the repository or an isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({
			query: z.string().min(1).max(200),
			pathPrefix: z.string().optional(),
			maxResults: z.number().int().min(1).max(200).optional(),
			worktreePath: z.string().optional()
		}),
		jsonSchema: {
			type: 'object',
			properties: {
				query: { type: 'string' },
				pathPrefix: { type: 'string' },
				maxResults: { type: 'integer' },
				worktreePath: { type: 'string' }
			},
			required: ['query']
		},
		run: (args) => studioDevSearchCode(args)
	}),
	defineAction({
		name: 'studio_dev_read_file',
		description: 'Read a path-contained file slice from the repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({
			filePath: z.string().min(1),
			startLine: z.number().int().min(1).optional(),
			endLine: z.number().int().min(1).optional(),
			worktreePath: z.string().optional()
		}),
		jsonSchema: {
			type: 'object',
			properties: {
				filePath: { type: 'string' },
				startLine: { type: 'integer' },
				endLine: { type: 'integer' },
				worktreePath: { type: 'string' }
			},
			required: ['filePath']
		},
		run: (args) => studioDevReadFile(args)
	}),
	defineAction({
		name: 'studio_dev_diff',
		description: 'Show git status and unified diff for a repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		riskLevel: 'low',
		schema: z.object({ worktreePath: z.string().optional() }),
		jsonSchema: { type: 'object', properties: { worktreePath: { type: 'string' } } },
		run: (args) => studioDevDiff(args)
	}),
	defineAction({
		name: 'studio_dev_checkout_workspace',
		description: 'Create or attach an isolated git worktree on a non-protected feature branch.',
		category: 'self-dev',
		mutates: true,
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			branchName: z.string().min(2).max(64),
			baseRef: z.string().optional()
		}),
		jsonSchema: {
			type: 'object',
			properties: { branchName: { type: 'string' }, baseRef: { type: 'string' } },
			required: ['branchName']
		},
		run: (args) => studioDevCheckoutWorkspace(args)
	}),
	defineAction({
		name: 'studio_dev_apply_patch',
		description: 'Apply 2-stage atomically pre-validated edits with MIT SPDX and path containment gates in an isolated worktree.',
		category: 'self-dev',
		mutates: true,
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
		jsonSchema: {
			type: 'object',
			properties: {
				worktreePath: { type: 'string' },
				operations: { type: 'array' }
			},
			required: ['worktreePath', 'operations']
		},
		run: (args) => studioDevApplyPatch(args)
	}),
	defineAction({
		name: 'studio_dev_verify',
		description: 'Run audit:oss + check + test:unit in a self-dev worktree and produce a deterministic tree SHA-256 receipt.',
		category: 'self-dev',
		authorityTier: 'codrive_safe',
		mutates: true,
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({ worktreePath: z.string().min(1) }),
		jsonSchema: {
			type: 'object',
			properties: { worktreePath: { type: 'string' } },
			required: ['worktreePath']
		},
		run: (args) => studioDevVerify(args)
	}),
	defineAction({
		name: 'studio_dev_commit',
		description: 'Commit verified edits inside an isolated non-protected self-dev worktree.',
		category: 'self-dev',
		mutates: true,
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			worktreePath: z.string().min(1),
			message: z.string().min(4).max(200),
			expectedTreeSha256: z.string().length(64).optional()
		}),
		jsonSchema: {
			type: 'object',
			properties: {
				worktreePath: { type: 'string' },
				message: { type: 'string' },
				expectedTreeSha256: { type: 'string' }
			},
			required: ['worktreePath', 'message']
		},
		run: (args) => studioDevCommit(args)
	})
];

export function getStudioAction(name: string): StudioActionDefinition | undefined {
	return STUDIO_ACTIONS.find((a) => a.name === name);
}

export function listMcpToolDefinitions() {
	return STUDIO_ACTIONS.map((a) => ({
		name: a.name,
		description: a.description,
		inputSchema: a.jsonSchema
	}));
}

export async function executeStudioAction(
	actionName: string,
	rawArgs: Record<string, unknown>,
	options?: {
		hub?: AgentOsSessionHub;
		consent?: AgentOsConsentStore;
		approvalPromptId?: string;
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
	if (hub.isWheelHeldByOperator() && (def.mutates || def.category === 'navigation')) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Blocked by Human Priority Law (operator holds the wheel).`,
			input: validatedArgs,
			output: { blockedBy: 'human_wheel' },
			durationMs: performance.now() - t0
		});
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
		return {
			ok: false,
			actionName,
			blockedBy: 'observe_mode',
			error: 'Agent OS is in Observe mode (read-only). Switch to Co-Drive or Autopilot to run mutating actions.',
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
		return {
			ok: false,
			actionName,
			blockedBy: 'consent_required',
			error: `Explicit consent required for capability: ${def.requiredConsent}`,
			receipt
		};
	}

	// 5. Single-use argument-bound approval gate (`operator_confirm`)
	const needsApproval = def.mutates && (mode === 'codrive' || def.alwaysConfirm);
	if (needsApproval) {
		if (!options?.approvalPromptId) {
			const prompt = hub.requestApproval({
				actionName,
				summary: `${def.name}: ${def.description}`,
				args: validatedArgs,
				riskLevel: def.riskLevel
			});
			return {
				ok: false,
				actionName,
				blockedBy: 'approval_required',
				error: 'Operator confirmation required before executing this action.',
				approvalPrompt: prompt
			};
		}
		const consumed = hub.consumeApprovedPrompt(options.approvalPromptId, actionName, validatedArgs);
		if (!consumed.ok) {
			return {
				ok: false,
				actionName,
				blockedBy: 'approval_invalid',
				error: `Approval rejected: ${consumed.reason}`
			};
		}
	}

	// 6. Execute action with live presence + spotlight
	hub.updatePresence({ status: 'acting', activeTool: actionName, message: `Running ${actionName}` });
	if (def.spotlightTarget && consent.isGranted('live_telemetry_spotlight')) {
		hub.setSpotlight({ target: def.spotlightTarget, label: def.name, active: true });
	}
	hub.emitToolEvent('TOOL_CALL_START', { actionName, args: validatedArgs });

	try {
		const data = await def.run(validatedArgs, { hub, consent });
		const durationMs = performance.now() - t0;
		const receipt = hub.recordReceipt({
			actionName,
			ok: true,
			summary: `${actionName} completed cleanly.`,
			input: validatedArgs,
			output: data,
			durationMs,
			details: { actionName, riskLevel: def.riskLevel }
		});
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
		hub.emitToolEvent('TOOL_CALL_RESULT', { actionName, ok: false, error: message, receiptId: receipt.id });
		hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		hub.setSpotlight({ active: false });
		return { ok: false, actionName, error: message, receipt };
	}
}
