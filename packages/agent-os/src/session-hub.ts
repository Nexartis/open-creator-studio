// SPDX-License-Identifier: MIT
// AgentOsSessionHub: OAEI Co-Drive state machine, Human Priority Law preemption,
// single-use argument-bound approval prompts, L1/L2/L3 SHA-256 receipts, and AG-UI SSE broadcast.

import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { STUDIO_AGENT_IDENTITY } from './agent-identity.ts';
import type {
	ActiveTurnState,
	AgentOsEvent,
	AgentOsEventType,
	AgentOsSnapshot,
	AgentPresence,
	AgentSpotlight,
	ApprovalPrompt,
	ApprovalRiskLevel,
	ApprovalScopeGrant,
	ApprovalScopeTarget,
	AutonomyMode,
	CoDriveMessage,
	DelegatedApprovalSummary,
	DeploymentWindow,
	DoorPresenceSummary,
	InteractiveChoiceOption,
	InteractiveChoicePrompt,
	OaeiReceipt,
	OperatorTelemetry,
	ReceiptDepth,
	StagedPlaylistReviewSummary,
	TurnPhase,
	TurnStepRecord
} from './types.ts';

export function stableJsonStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((k) => record[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(record[k])}`).join(',')}}`;
}

export function sha256Digest(value: unknown): string {
	const raw = typeof value === 'string' ? value : stableJsonStringify(value);
	return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export interface BuildOaeiReceiptInput {
	actionName: string;
	mode: AutonomyMode;
	depth: ReceiptDepth;
	ok: boolean;
	summary: string;
	input: unknown;
	output: unknown;
	durationMs: number;
	details?: Record<string, unknown>;
	rawTrace?: unknown;
}

export function buildOaeiReceipt(entry: BuildOaeiReceiptInput): OaeiReceipt {
	const base: OaeiReceipt = {
		id: `rcpt_${randomUUID().slice(0, 12)}`,
		depth: entry.depth,
		actionName: entry.actionName,
		mode: entry.mode,
		summary: entry.summary,
		ok: entry.ok,
		inputDigest: sha256Digest(entry.input),
		outputDigest: sha256Digest(entry.output),
		durationMs: Math.max(0, Math.round(entry.durationMs)),
		timestamp: new Date().toISOString()
	};

	if (entry.depth === 'L2' || entry.depth === 'L3') {
		base.details = entry.details ?? {
			action: entry.actionName,
			ok: entry.ok
		};
	}

	if (entry.depth === 'L3') {
		// Keep the verifiable digests but never mirror private tickets, inbox content or tokens into telemetry.
		base.rawTrace =
			/^(?:cubi_code_|cubicube_|studio_generate_cloud_clip$|studio_inspect_playlist_handoff$|studio_codrive_request_scope$)/.test(
				entry.actionName
			)
				? { redacted: true }
				: (entry.rawTrace ?? {
						input: entry.input,
						output: entry.output
					});
	}

	return base;
}

export function formatSseEvent(event: AgentOsEvent): string {
	return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export type AgentOsListener = (event: AgentOsEvent) => void;

export interface ApprovalConsumeResult {
	ok: boolean;
	reason?:
		| 'not_found'
		| 'not_approved'
		| 'already_consumed'
		| 'expired'
		| 'action_mismatch'
		| 'agent_mismatch'
		| 'args_digest_mismatch';
	prompt?: ApprovalPrompt;
}

export interface ApprovalScopeConsumeResult {
	ok: boolean;
	reason?:
		| 'not_found'
		| 'not_active'
		| 'expired'
		| 'budget_exhausted'
		| 'action_not_allowed'
		| 'agent_mismatch'
		| 'target_mismatch';
	scope?: ApprovalScopeGrant;
}

export interface PersistedHubState {
	mode: AutonomyMode;
	receiptDepth: ReceiptDepth;
	messages: CoDriveMessage[];
	receipts: OaeiReceipt[];
	approvals: ApprovalPrompt[];
	consumedPromptIds: Record<string, number>;
	approvalScopes?: ApprovalScopeGrant[];
}

export interface AgentOsPersistenceAdapter {
	load: () => PersistedHubState | null;
	save: (state: PersistedHubState) => void;
}

const CONSUMED_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PENDING_APPROVAL_TTL_MS = 30 * 60_000;
const MIN_PENDING_APPROVAL_TTL_MS = 15_000;
const MAX_PENDING_APPROVAL_TTL_MS = 60 * 60_000;
const DEFAULT_EXECUTION_APPROVAL_TTL_MS = 30 * 60_000;
const MIN_EXECUTION_APPROVAL_TTL_MS = 60_000;
const MAX_EXECUTION_APPROVAL_TTL_MS = 120 * 60_000;
const DEFAULT_SCOPE_PENDING_TTL_MS = 30 * 60_000;
const DEFAULT_SCOPE_DURATION_MS = 45 * 60_000;
const MIN_SCOPE_DURATION_MS = 5 * 60_000;
const MAX_SCOPE_DURATION_MS = 120 * 60_000;
export const MAX_DEPLOYMENT_MINUTES = 8 * 60;
export const deploymentWindowSchema = z.strictObject({
	controlPlaneUrl: z.enum(['https://cubicube.com', 'https://dev.cubicube.com']),
	domainIds: z
		.array(
			z
				.string()
				.max(120)
				.regex(/^[a-zA-Z0-9_-]+$/)
		)
		.min(1)
		.refine((ids) => new Set(ids).size === ids.length, 'Duplicate deployment target')
});

// A deployment window deliberately has no generic target. Older hubs discard high-risk
// grants with no target rather than treating an unknown allowlist as unrestricted.
function validateWindow(
	input: Pick<
		ApprovalScopeGrant,
		'allowedActions' | 'target' | 'includesHighRisk' | 'deploymentWindow' | 'agentId'
	> & { source?: ApprovalScopeGrant['source'] }
): DeploymentWindow | null {
	const parsed = deploymentWindowSchema.safeParse(input.deploymentWindow);
	if (
		!parsed.success ||
		input.source !== 'mcp' ||
		!input.agentId?.trim() ||
		input.target !== undefined ||
		input.includesHighRisk !== true ||
		input.allowedActions.length !== 1 ||
		input.allowedActions[0] !== 'cubicube_deploy_stack'
	)
		return null;
	return Object.freeze({ ...parsed.data, domainIds: Object.freeze(parsed.data.domainIds) });
}

function matchesDeploymentWindow(
	window: DeploymentWindow,
	args: Record<string, unknown>,
	action: string
): boolean {
	const domainId = getOwnProp(args, 'domainId');
	return (
		action === 'cubicube_deploy_stack' &&
		typeof domainId === 'string' &&
		window.domainIds.includes(domainId) &&
		args.controlPlaneUrl === window.controlPlaneUrl &&
		args.replaceConfirmed !== true &&
		args.platformDomain === undefined &&
		args.buildFlowSessionId === undefined &&
		args.flowSlug === undefined &&
		matchesScopeTarget({ domainId, controlPlaneUrl: window.controlPlaneUrl }, args, action)
	);
}

function clampNumber(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.round(value)));
}

function normalizeOriginSafe(raw: string): string | null {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		if (parsed.username || parsed.password) {
			return null;
		}
		return parsed.origin.toLowerCase();
	} catch {
		return null;
	}
}

export function canonicalizeScopeWorkspacePath(rawDir: string): string | null {
	if (typeof rawDir !== 'string') return null;
	const trimmed = rawDir.trim();
	if (!trimmed || trimmed.includes('\0')) return null;
	const home = homedir();
	const expanded =
		trimmed === '~'
			? home
			: trimmed.startsWith('~/') || trimmed.startsWith('~\\')
				? join(home, trimmed.slice(2))
				: trimmed;
	const abs = resolvePath(expanded);

	let probe = abs;
	while (!existsSync(probe)) {
		try {
			const st = lstatSync(probe);
			if (st.isSymbolicLink()) {
				return null;
			}
		} catch {
			// Non-existent path segment; continue walking up to existing ancestor
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	try {
		const realAnc = existsSync(probe) ? realpathSync(probe) : probe;
		return probe === abs ? realAnc : join(realAnc, relative(probe, abs));
	} catch {
		return null;
	}
}

export function hasConcreteScopeTarget(target?: ApprovalScopeTarget | null): boolean {
	if (!target) return false;
	return Boolean(
		target.domainId?.trim() ||
			target.domainName?.trim() ||
			target.siteUrl?.trim() ||
			target.projectId?.trim() ||
			target.workspaceDir?.trim()
	);
}

export function hasAnyScopeTargetField(target?: ApprovalScopeTarget | null): boolean {
	if (!target) return false;
	return Boolean(hasConcreteScopeTarget(target) || target.controlPlaneUrl?.trim());
}

export function sanitizeScopeTarget(raw?: ApprovalScopeTarget | null): ApprovalScopeTarget | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const target: ApprovalScopeTarget = {};
	if (typeof raw.domainId === 'string' && raw.domainId.trim()) {
		target.domainId = raw.domainId.trim();
	}
	if (typeof raw.domainName === 'string' && raw.domainName.trim()) {
		target.domainName = raw.domainName.trim().toLowerCase();
	}
	if (typeof raw.siteUrl === 'string' && raw.siteUrl.trim()) {
		const normOrigin = normalizeOriginSafe(raw.siteUrl.trim());
		if (normOrigin) target.siteUrl = normOrigin;
	}
	if (typeof raw.controlPlaneUrl === 'string' && raw.controlPlaneUrl.trim()) {
		const normCp = normalizeOriginSafe(raw.controlPlaneUrl.trim());
		if (normCp) target.controlPlaneUrl = normCp;
	}
	if (typeof raw.projectId === 'string' && raw.projectId.trim()) {
		target.projectId = raw.projectId.trim();
	}
	if (typeof raw.workspaceDir === 'string' && raw.workspaceDir.trim()) {
		const canonicalDir = canonicalizeScopeWorkspacePath(raw.workspaceDir);
		if (canonicalDir) target.workspaceDir = canonicalDir;
	}
	return Object.keys(target).length > 0 ? target : undefined;
}

export const SCOPE_TARGET_KEYS = [
	'domainId',
	'domainName',
	'siteUrl',
	'controlPlaneUrl',
	'projectId',
	'workspaceDir'
] as const;

const SCOPE_TARGET_KEY_SET = new Set<string>(SCOPE_TARGET_KEYS);

const PARENT_DOMAIN_ID_TARGET_ACTIONS = new Set(['cubicube_prepare_subdomain']);

const DOMAIN_ID_AUTHORITATIVE_ACTIONS = new Set([
	'cubi_code_pull',
	'cubi_code_push_preview',
	'cubi_code_promote_preview',
	'cubi_code_preview_ticket',
	'cubi_code_rollback',
	'cubicube_create_dns_record',
	'cubicube_delete_dns_record',
	'cubicube_manage_url_forward',
	'cubicube_enable_www',
	'cubicube_prepare_subdomain',
	'cubicube_start_flow_session',
	'cubicube_deploy_stack'
]);

function getOwnProp(obj: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function matchesScopeTarget(
	target: ApprovalScopeTarget | undefined,
	args: Record<string, unknown>,
	actionName?: string
): boolean {
	if (!args || typeof args !== 'object') return false;
	const isParentDomainIdAction = Boolean(actionName && PARENT_DOMAIN_ID_TARGET_ACTIONS.has(actionName));

	if (!target) {
		return !isParentDomainIdAction;
	}
	const targetRecord = target as Record<string, unknown>;
	const keys = Object.keys(targetRecord);
	if (keys.length === 0) {
		return !isParentDomainIdAction;
	}

	let recognizedFieldCount = 0;
	for (const key of keys) {
		if (!SCOPE_TARGET_KEY_SET.has(key)) {
			return false;
		}
		if (getOwnProp(targetRecord, key) !== undefined) {
			recognizedFieldCount += 1;
		}
	}
	if (recognizedFieldCount === 0) return false;

	const targetDomainId = getOwnProp(targetRecord, 'domainId');
	const targetDomainName = getOwnProp(targetRecord, 'domainName');
	const targetSiteUrl = getOwnProp(targetRecord, 'siteUrl');
	const targetControlPlaneUrl = getOwnProp(targetRecord, 'controlPlaneUrl');
	const targetProjectId = getOwnProp(targetRecord, 'projectId');
	const targetWorkspaceDir = getOwnProp(targetRecord, 'workspaceDir');

	if (isParentDomainIdAction && targetDomainId === undefined) {
		return false;
	}

	let domainIdMatched = false;
	if (targetDomainId !== undefined) {
		if (typeof targetDomainId !== 'string') return false;
		const expectedDomainId = targetDomainId.trim();
		if (!expectedDomainId) return false;
		const argDomainId = getOwnProp(args, 'domainId');
		if (isParentDomainIdAction) {
			const argParentDomainId = getOwnProp(args, 'parentDomainId');
			if (typeof argParentDomainId !== 'string' || argParentDomainId.trim() !== expectedDomainId) {
				return false;
			}
			if (
				argDomainId !== undefined &&
				(typeof argDomainId !== 'string' || argDomainId.trim() !== expectedDomainId)
			) {
				return false;
			}
			const argParentDomainName = getOwnProp(args, 'parentDomainName');
			if (argParentDomainName !== undefined) {
				if (
					typeof argParentDomainName !== 'string' ||
					typeof targetDomainName !== 'string' ||
					!targetDomainName.trim() ||
					argParentDomainName.trim().toLowerCase() !== targetDomainName.trim().toLowerCase()
				) {
					return false;
				}
			}
		} else {
			if (typeof argDomainId !== 'string' || argDomainId.trim() !== expectedDomainId) {
				return false;
			}
		}
		domainIdMatched = true;
	}

	const canOmitDomainMetadata =
		domainIdMatched && Boolean(actionName && DOMAIN_ID_AUTHORITATIVE_ACTIONS.has(actionName));

	if (targetDomainName !== undefined) {
		if (typeof targetDomainName !== 'string') return false;
		const expectedDomainName = targetDomainName.trim().toLowerCase();
		if (!expectedDomainName) return false;
		const argDomainName = getOwnProp(args, 'domainName');
		if (argDomainName !== undefined) {
			if (typeof argDomainName !== 'string' || argDomainName.trim().toLowerCase() !== expectedDomainName) {
				return false;
			}
		} else if (!canOmitDomainMetadata) {
			// Metadata domainName may only be omitted on allowlisted domainId-authoritative actions when target.domainId matched
			return false;
		}
	}

	if (targetSiteUrl !== undefined) {
		if (typeof targetSiteUrl !== 'string') return false;
		const expectedOrigin = normalizeOriginSafe(targetSiteUrl.trim());
		if (!expectedOrigin) return false;
		const argSiteUrl = getOwnProp(args, 'siteUrl');
		if (argSiteUrl !== undefined) {
			if (typeof argSiteUrl !== 'string') return false;
			const actualOrigin = normalizeOriginSafe(argSiteUrl.trim());
			if (!actualOrigin || actualOrigin !== expectedOrigin) {
				return false;
			}
		} else if (!canOmitDomainMetadata) {
			// Metadata siteUrl may only be omitted on allowlisted domainId-authoritative actions when target.domainId matched
			return false;
		}
	}

	const argControlPlaneUrl = getOwnProp(args, 'controlPlaneUrl');
	if (argControlPlaneUrl !== undefined) {
		if (typeof argControlPlaneUrl !== 'string' || !argControlPlaneUrl.trim()) {
			return false;
		}
		if (!normalizeOriginSafe(argControlPlaneUrl.trim())) {
			return false;
		}
	}
	if (targetControlPlaneUrl !== undefined) {
		if (typeof targetControlPlaneUrl !== 'string') return false;
		const expectedCp = normalizeOriginSafe(targetControlPlaneUrl.trim());
		if (!expectedCp) return false;
		if (typeof argControlPlaneUrl !== 'string' || !argControlPlaneUrl.trim()) {
			return false;
		}
		const actualCp = normalizeOriginSafe(argControlPlaneUrl.trim());
		if (!actualCp || actualCp !== expectedCp) {
			return false;
		}
	} else if (typeof argControlPlaneUrl === 'string') {
		// Prevent silent cross-environment controlPlaneUrl pivot when scope omitted controlPlaneUrl
		if (normalizeOriginSafe(argControlPlaneUrl.trim()) !== 'https://cubicube.com') {
			return false;
		}
	}

	if (targetProjectId !== undefined) {
		if (typeof targetProjectId !== 'string') return false;
		const expectedProjectId = targetProjectId.trim();
		if (!expectedProjectId) return false;
		const argProjectId = getOwnProp(args, 'projectId');
		if (typeof argProjectId !== 'string' || argProjectId.trim() !== expectedProjectId) {
			return false;
		}
	}

	if (targetWorkspaceDir !== undefined) {
		if (typeof targetWorkspaceDir !== 'string') return false;
		const argWorkspaceDir = getOwnProp(args, 'workspaceDir');
		if (typeof argWorkspaceDir !== 'string' || !argWorkspaceDir.trim()) return false;
		const actualPath = canonicalizeScopeWorkspacePath(argWorkspaceDir);
		const expectedPath = canonicalizeScopeWorkspacePath(targetWorkspaceDir);
		if (!actualPath || !expectedPath || actualPath !== expectedPath) {
			return false;
		}
	}

	// Block subdomain/parentDomain/domainId/domainName pivots inside cubicube_deploy_stack
	if (actionName === 'cubicube_deploy_stack') {
		const hasSubPivot =
			getOwnProp(args, 'subdomainName') !== undefined ||
			getOwnProp(args, 'parentDomainId') !== undefined ||
			getOwnProp(args, 'parentDomainName') !== undefined;
		const argDomainId = getOwnProp(args, 'domainId');
		const argDomainName = getOwnProp(args, 'domainName');
		if (targetDomainId !== undefined) {
			if (hasSubPivot) {
				return false;
			}
			if (targetDomainName === undefined && argDomainName !== undefined) {
				return false;
			}
		} else if (hasSubPivot || argDomainId !== undefined) {
			return false;
		}
	}

	return true;
}

function buildRedactedApprovalArgsPreview(
	actionName: string,
	rawArgs: Record<string, unknown>
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(rawArgs)
			.filter(([key]) => key !== 'agentToken')
			.map(([key, value]) => {
				if (actionName === 'cubicube_purchase_domain' && key === 'contact' && value !== undefined) {
					const contactObj =
						value && typeof value === 'object' && !Array.isArray(value)
							? (value as Record<string, unknown>)
							: null;
					return [
						key,
						{
							provided: true,
							...(typeof contactObj?.country === 'string' && contactObj.country.trim()
								? { country: contactObj.country.trim().toUpperCase() }
								: {})
						}
					];
				}
				return [key, value];
			})
	);
}

function redactPromptAgentId(prompt: ApprovalPrompt): ApprovalPrompt {
	const copy = { ...prompt };
	delete copy.agentId;
	return copy;
}

export function redactScopeAgentId(scope: ApprovalScopeGrant): ApprovalScopeGrant {
	const copy: ApprovalScopeGrant = {
		...scope,
		allowedActions: [...scope.allowedActions],
		...(scope.target ? { target: { ...scope.target } } : {})
	};
	delete copy.agentId;
	return copy;
}

export function redactSnapshotForClient(snap: AgentOsSnapshot): AgentOsSnapshot {
	return {
		...snap,
		presence: {
			...snap.presence,
			agentId: snap.presence.agentId.startsWith('ocs_mcp_') ? 'ocs_mcp' : snap.presence.agentId,
			spotlight: { ...snap.presence.spotlight }
		},
		activeTurn: snap.activeTurn
			? {
					...snap.activeTurn,
					agentId: snap.activeTurn.agentId.startsWith('ocs_mcp_') ? 'ocs_mcp' : snap.activeTurn.agentId,
					steps: snap.activeTurn.steps.map((s) => ({ ...s }))
				}
			: null,
		pendingApprovals: snap.pendingApprovals.map(redactPromptAgentId),
		...(snap.approvalScopes ? { approvalScopes: snap.approvalScopes.map(redactScopeAgentId) } : {})
	};
}

export function redactEventForClient(evt: AgentOsEvent): AgentOsEvent {
	const payload = { ...evt.payload };
	if (evt.type === 'SNAPSHOT' && payload.snapshot && typeof payload.snapshot === 'object') {
		payload.snapshot = redactSnapshotForClient(payload.snapshot as AgentOsSnapshot);
	}
	if (payload.prompt && typeof payload.prompt === 'object') {
		payload.prompt = redactPromptAgentId(payload.prompt as ApprovalPrompt);
	}
	if (payload.scope && typeof payload.scope === 'object') {
		payload.scope = redactScopeAgentId(payload.scope as ApprovalScopeGrant);
	}
	if (payload.presence && typeof payload.presence === 'object') {
		const pres = payload.presence as AgentPresence;
		payload.presence = {
			...pres,
			agentId: pres.agentId?.startsWith('ocs_mcp_') ? 'ocs_mcp' : pres.agentId,
			spotlight: pres.spotlight ? { ...pres.spotlight } : pres.spotlight
		};
	}
	if (payload.activeTurn && typeof payload.activeTurn === 'object') {
		const turn = payload.activeTurn as ActiveTurnState;
		payload.activeTurn = {
			...turn,
			agentId: turn.agentId?.startsWith('ocs_mcp_') ? 'ocs_mcp' : turn.agentId,
			steps: Array.isArray(turn.steps) ? turn.steps.map((s) => ({ ...s })) : []
		};
	}
	return {
		...evt,
		payload
	};
}

export class AgentOsSessionHub {
	readonly sessionId: string;
	private mode: AutonomyMode = 'codrive';
	private receiptDepth: ReceiptDepth = 'L2';
	private wheelHeldByOperator = false;
	private wheelReason: string | null = null;
	private autoYieldUntilMs: number | null = null;
	private seq = 0;

	private presence: AgentPresence;
	private telemetry: OperatorTelemetry;
	private activeTurn: ActiveTurnState | null = null;
	private activeTurnController: AbortController | null = null;
	private readonly approvals = new Map<string, ApprovalPrompt>();
	private readonly approvalCleanup = new WeakMap<
		ApprovalPrompt,
		{ dispose: () => void; timer: ReturnType<typeof setTimeout> }
	>();
	private readonly approvalScopes = new Map<string, ApprovalScopeGrant>();
	// Cross-app eligibility belongs to the originating live session. Never infer
	// it from a restored request or a later privacy change.
	private readonly shareableReviews = new WeakSet<ApprovalPrompt | ApprovalScopeGrant>();
	private readonly allowDesktopProjection: (() => boolean) | undefined;
	private readonly consumedPromptIds = new Map<string, number>();
	private readonly choices = new Map<string, InteractiveChoicePrompt>();
	private delegatedApprovalsProvider: (() => DelegatedApprovalSummary[]) | null = null;
	private stagedPlaylistReviewsProvider: (() => StagedPlaylistReviewSummary[]) | null = null;
	private doorPresenceProvider: (() => DoorPresenceSummary | null) | null = null;
	private readonly receipts: OaeiReceipt[] = [];
	private readonly messages: CoDriveMessage[] = [];
	private readonly eventHistory: AgentOsEvent[] = [];
	private readonly listeners = new Set<AgentOsListener>();
	private readonly persistence: AgentOsPersistenceAdapter | null;

	private readonly maxReceipts = 80;
	private readonly maxMessages = 100;
	private readonly maxEventHistory = 200;

	constructor(options?: {
		sessionId?: string;
		initialMode?: AutonomyMode;
		agentName?: string;
		persistence?: AgentOsPersistenceAdapter | null;
		allowDesktopProjection?: () => boolean;
	}) {
		const now = new Date().toISOString();
		this.sessionId = options?.sessionId ?? `oaei_${randomUUID().slice(0, 10)}`;
		if (options?.initialMode) this.mode = options.initialMode;
		this.persistence = options?.persistence ?? null;
		this.allowDesktopProjection = options?.allowDesktopProjection;

		this.presence = {
			agentId: STUDIO_AGENT_IDENTITY.id,
			name: options?.agentName ?? STUDIO_AGENT_IDENTITY.fullName,
			status: 'idle',
			activeTool: null,
			message: null,
			spotlight: {
				target: null,
				itemId: null,
				label: null,
				x: null,
				y: null,
				active: false,
				updatedAt: now
			},
			updatedAt: now
		};

		this.telemetry = {
			station: 'lab',
			projectId: null,
			sceneId: null,
			focusedTarget: null,
			focusedItemId: null,
			pointerX: null,
			pointerY: null,
			viewportWidth: null,
			viewportHeight: null,
			operatorActive: true,
			timestamp: now
		};

		this.hydrateFromPersistence();
	}

	private hydrateFromPersistence(): void {
		if (!this.persistence) return;
		try {
			const saved = this.persistence.load();
			if (!saved) return;
			if (saved.mode === 'observe' || saved.mode === 'codrive' || saved.mode === 'autopilot') {
				this.mode = saved.mode;
			}
			if (saved.receiptDepth === 'L1' || saved.receiptDepth === 'L2' || saved.receiptDepth === 'L3') {
				this.receiptDepth = saved.receiptDepth;
			}
			if (Array.isArray(saved.messages)) {
				this.messages.push(...saved.messages.slice(-this.maxMessages));
			}
			if (Array.isArray(saved.receipts)) {
				this.receipts.push(
					...saved.receipts
						.slice(0, this.maxReceipts)
						.map((receipt) =>
							receipt.actionName === 'studio_codrive_request_scope' && receipt.rawTrace !== undefined
								? { ...receipt, rawTrace: { redacted: true } }
								: receipt
						)
				);
			}
			const now = Date.now();
			if (saved.consumedPromptIds && typeof saved.consumedPromptIds === 'object') {
				for (const [id, ts] of Object.entries(saved.consumedPromptIds)) {
					if (typeof ts === 'number' && now - ts < CONSUMED_REPLAY_TTL_MS) {
						this.consumedPromptIds.set(id, ts);
					}
				}
			}
			if (Array.isArray(saved.approvals)) {
				const validPromptStatuses = new Set(['pending', 'approved', 'rejected', 'consumed', 'expired']);
				const validRisks = new Set(['low', 'medium', 'high', 'critical']);
				for (const rawPrompt of saved.approvals) {
					if (!rawPrompt || typeof rawPrompt !== 'object' || typeof rawPrompt.id !== 'string') continue;
					if (typeof rawPrompt.actionName !== 'string' || !rawPrompt.actionName.trim()) continue;
					const createdMs = Date.parse(String(rawPrompt.createdAt ?? ''));
					const expiresMs = Date.parse(String(rawPrompt.expiresAt ?? ''));
					if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs)) continue;
					let status = validPromptStatuses.has(rawPrompt.status) ? rawPrompt.status : 'expired';
					if (this.consumedPromptIds.has(rawPrompt.id)) {
						status = 'consumed';
					}
					this.approvals.set(rawPrompt.id, {
						...rawPrompt,
						riskLevel: validRisks.has(rawPrompt.riskLevel) ? rawPrompt.riskLevel : 'medium',
						source: rawPrompt.source === 'mcp' ? 'mcp' : 'ui',
						status,
						argsPreview:
							rawPrompt.argsPreview &&
							typeof rawPrompt.argsPreview === 'object' &&
							!Array.isArray(rawPrompt.argsPreview)
								? buildRedactedApprovalArgsPreview(
										rawPrompt.actionName,
										rawPrompt.argsPreview as Record<string, unknown>
									)
								: {}
					});
				}
			}
			if (Array.isArray(saved.approvalScopes)) {
				const validScopeStatuses = new Set(['pending', 'active', 'rejected', 'revoked', 'expired']);
				const validRisks = new Set(['low', 'medium', 'high', 'critical']);
				for (const rawScope of saved.approvalScopes) {
					if (!rawScope || typeof rawScope !== 'object' || typeof rawScope.id !== 'string') continue;
					if (typeof rawScope.label !== 'string' || !rawScope.label.trim()) continue;
					if (!Array.isArray(rawScope.allowedActions)) continue;
					const allowedActions = Array.from(
						new Set(
							rawScope.allowedActions
								.filter((a): a is string => typeof a === 'string')
								.map((a) => a.trim())
								.filter(Boolean)
						)
					);
					if (allowedActions.length === 0) continue;
					if (rawScope.source !== 'ui' && rawScope.source !== 'mcp') continue;
					if (
						rawScope.source === 'mcp' &&
						(typeof rawScope.agentId !== 'string' || !rawScope.agentId.trim())
					) {
						continue;
					}
					const createdMs = Date.parse(String(rawScope.createdAt ?? ''));
					const pendingExpMs = Date.parse(String(rawScope.pendingExpiresAt ?? ''));
					if (!Number.isFinite(createdMs) || !Number.isFinite(pendingExpMs)) continue;
					const status = validScopeStatuses.has(rawScope.status) ? rawScope.status : 'expired';
					const expMs = rawScope.expiresAt ? Date.parse(String(rawScope.expiresAt)) : Number.NaN;
					if (status === 'active' && !Number.isFinite(expMs)) continue;

					const maxCalls =
						typeof rawScope.maxCalls === 'number' && Number.isFinite(rawScope.maxCalls)
							? clampNumber(rawScope.maxCalls, 1, 100)
							: 25;
					const usedCalls =
						typeof rawScope.usedCalls === 'number' &&
						Number.isFinite(rawScope.usedCalls) &&
						rawScope.usedCalls >= 0
							? Math.min(maxCalls, Math.floor(rawScope.usedCalls))
							: maxCalls;
					const deploymentWindow = validateWindow(rawScope);
					if (rawScope.deploymentWindow !== undefined && !deploymentWindow) continue;
					const maxDuration = deploymentWindow ? MAX_DEPLOYMENT_MINUTES * 60_000 : MAX_SCOPE_DURATION_MS;
					const ttlMs =
						typeof rawScope.ttlMs === 'number' && Number.isFinite(rawScope.ttlMs)
							? clampNumber(rawScope.ttlMs, MIN_SCOPE_DURATION_MS, maxDuration)
							: DEFAULT_SCOPE_DURATION_MS;
					const sanitizedTarget = sanitizeScopeTarget(rawScope.target);
					const includesHighRisk = Boolean(rawScope.includesHighRisk);
					if (includesHighRisk && !deploymentWindow && !hasConcreteScopeTarget(sanitizedTarget)) continue;
					if (deploymentWindow) {
						if (
							!Number.isInteger(rawScope.maxCalls) ||
							rawScope.maxCalls !== maxCalls ||
							!Number.isInteger(rawScope.usedCalls) ||
							rawScope.usedCalls !== usedCalls ||
							!Number.isInteger(rawScope.ttlMs) ||
							rawScope.ttlMs !== ttlMs ||
							pendingExpMs < createdMs ||
							createdMs > Date.now()
						)
							continue;
						if ((status === 'active' || status === 'pending') && rawScope.revokedAt != null) continue;
						if (
							status === 'pending' &&
							(rawScope.decidedAt != null || rawScope.expiresAt != null || usedCalls !== 0)
						)
							continue;
						if (status === 'active') {
							const decided = Date.parse(String(rawScope.decidedAt));
							if (
								!Number.isFinite(decided) ||
								decided < createdMs ||
								decided > pendingExpMs ||
								decided > Date.now() ||
								expMs !== decided + ttlMs
							)
								continue;
						}
					}

					this.approvalScopes.set(rawScope.id, {
						id: rawScope.id,
						...(deploymentWindow ? { deploymentWindow } : {}),
						label: rawScope.label.trim(),
						summary: typeof rawScope.summary === 'string' ? rawScope.summary.trim() : rawScope.label.trim(),
						allowedActions,
						...(sanitizedTarget ? { target: sanitizedTarget } : {}),
						maxRiskLevel: validRisks.has(rawScope.maxRiskLevel) ? rawScope.maxRiskLevel : 'high',
						includesHighRisk,
						maxCalls,
						usedCalls,
						ttlMs,
						source: rawScope.source,
						...(typeof rawScope.agentId === 'string' && rawScope.agentId.trim()
							? { agentId: rawScope.agentId.trim() }
							: {}),
						status,
						createdAt: rawScope.createdAt,
						pendingExpiresAt: rawScope.pendingExpiresAt,
						decidedAt: typeof rawScope.decidedAt === 'string' ? rawScope.decidedAt : null,
						expiresAt: typeof rawScope.expiresAt === 'string' ? rawScope.expiresAt : null,
						revokedAt: typeof rawScope.revokedAt === 'string' ? rawScope.revokedAt : null
					});
				}
			}
		} catch {
			// Corrupt or empty persisted hub state falls back cleanly to defaults
		}
	}

	private persistState(): void {
		if (!this.persistence) return;
		try {
			const now = Date.now();
			const consumedRecord: Record<string, number> = {};
			for (const [id, ts] of this.consumedPromptIds.entries()) {
				if (now - ts < CONSUMED_REPLAY_TTL_MS) {
					consumedRecord[id] = ts;
				} else {
					this.consumedPromptIds.delete(id);
				}
			}
			this.persistence.save({
				mode: this.mode,
				receiptDepth: this.receiptDepth,
				messages: this.messages.slice(-this.maxMessages),
				receipts: this.receipts.slice(0, this.maxReceipts),
				approvals: Array.from(this.approvals.values()).slice(-60),
				consumedPromptIds: consumedRecord,
				approvalScopes: Array.from(this.approvalScopes.values()).slice(-40)
			});
		} catch {
			// Persistence is best-effort and never throws into live SSE/tool loops
		}
	}

	private emit(type: AgentOsEventType, payload: Record<string, unknown>): AgentOsEvent {
		this.seq += 1;
		const event: AgentOsEvent = {
			type,
			sessionId: this.sessionId,
			seq: this.seq,
			timestamp: new Date().toISOString(),
			payload
		};
		this.eventHistory.push(event);
		if (this.eventHistory.length > this.maxEventHistory) {
			this.eventHistory.splice(0, this.eventHistory.length - this.maxEventHistory);
		}
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// isolate failing SSE subscribers
			}
		}
		return event;
	}

	getLatestSeq(): number {
		return this.seq;
	}

	getSubscriberCount(): number {
		return this.listeners.size;
	}

	getEventsSince(lastSeq: number): AgentOsEvent[] {
		if (!Number.isFinite(lastSeq) || lastSeq < 0) return [];
		return this.eventHistory.filter((evt) => evt.seq > lastSeq);
	}

	subscribe(listener: AgentOsListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	getMode(): AutonomyMode {
		return this.mode;
	}

	setMode(mode: AutonomyMode): AgentOsSnapshot {
		this.mode = mode;
		this.persistState();
		this.emit('MODE_CHANGED', { mode });
		return this.getSnapshot();
	}

	getReceiptDepth(): ReceiptDepth {
		return this.receiptDepth;
	}

	setReceiptDepth(depth: ReceiptDepth): AgentOsSnapshot {
		this.receiptDepth = depth;
		this.persistState();
		this.emit('MODE_CHANGED', { mode: this.mode, receiptDepth: depth });
		return this.getSnapshot();
	}

	isWheelHeldByOperator(): boolean {
		if (this.wheelHeldByOperator && this.autoYieldUntilMs !== null && Date.now() >= this.autoYieldUntilMs) {
			this.resumeAgentDriving();
			return false;
		}
		return this.wheelHeldByOperator;
	}

	/**
	 * Human Priority Law: operator immediately preempts any autonomous agent action
	 * and aborts any in-flight Co-Drive turn.
	 */
	takeTheWheel(reason = 'operator_preemption', autoYieldMs?: number): AgentOsSnapshot {
		const now = new Date().toISOString();
		this.wheelHeldByOperator = true;
		this.wheelReason = reason;
		this.autoYieldUntilMs =
			typeof autoYieldMs === 'number' && Number.isFinite(autoYieldMs) && autoYieldMs > 0
				? Date.now() + Math.min(60_000, Math.max(500, Math.round(autoYieldMs)))
				: null;

		if (this.activeTurn) {
			this.abortTurn(reason);
		}

		this.presence = {
			...this.presence,
			status: 'paused_for_human',
			activeTool: null,
			message:
				this.autoYieldUntilMs !== null
					? 'Paused (auto-yield) — operator has the wheel'
					: 'Paused — operator has the wheel',
			spotlight: {
				target: null,
				itemId: null,
				label: null,
				x: null,
				y: null,
				active: false,
				updatedAt: now
			},
			updatedAt: now
		};
		this.emit('WHEEL_STATE', {
			wheelHeldByOperator: true,
			wheelReason: reason,
			autoYieldUntil: this.autoYieldUntilMs ? new Date(this.autoYieldUntilMs).toISOString() : null
		});
		this.emit('PRESENCE_UPDATE', { presence: this.presence });
		return this.getSnapshot();
	}

	resumeAgentDriving(): AgentOsSnapshot {
		const now = new Date().toISOString();
		this.wheelHeldByOperator = false;
		this.wheelReason = null;
		this.autoYieldUntilMs = null;
		this.presence = {
			...this.presence,
			status: 'idle',
			message: 'Co-Drive ready',
			updatedAt: now
		};
		this.emit('WHEEL_STATE', {
			wheelHeldByOperator: false,
			wheelReason: null,
			autoYieldUntil: null
		});
		this.emit('PRESENCE_UPDATE', { presence: this.presence });
		return this.getSnapshot();
	}

	getActiveTurn(): ActiveTurnState | null {
		if (!this.activeTurn) return null;
		return {
			...this.activeTurn,
			steps: this.activeTurn.steps.map((s) => ({ ...s }))
		};
	}

	getActiveTurnSignal(): AbortSignal | null {
		return this.activeTurnController?.signal ?? null;
	}

	/**
	 * Single-flight Co-Drive turn mutex. Rejects concurrent turns with `turn_busy`
	 * so two LLM loops never interleave mutations or corrupt history.
	 */
	beginTurn(options?: {
		agentId?: string;
		maxSteps?: number;
		detail?: string;
	}):
		| { ok: true; turn: ActiveTurnState; signal: AbortSignal }
		| { ok: false; reason: 'turn_busy'; activeTurn: ActiveTurnState } {
		if (this.activeTurn) {
			return {
				ok: false,
				reason: 'turn_busy',
				activeTurn: this.getActiveTurn()!
			};
		}
		const now = new Date().toISOString();
		const controller = new AbortController();
		this.activeTurnController = controller;
		this.activeTurn = {
			turnId: `turn_${randomUUID().slice(0, 10)}`,
			agentId: options?.agentId ?? this.presence.agentId,
			phase: 'thinking',
			stepIndex: 0,
			maxSteps: Math.max(1, Math.min(12, options?.maxSteps ?? 5)),
			detail: options?.detail ?? 'Thinking...',
			steps: [],
			startedAt: now,
			updatedAt: now
		};
		this.emit('TURN_STATE', { activeTurn: this.getActiveTurn() });
		return { ok: true, turn: this.getActiveTurn()!, signal: controller.signal };
	}

	updateTurn(
		turnId: string,
		patch: { phase?: TurnPhase; stepIndex?: number; detail?: string }
	): ActiveTurnState | null {
		if (!this.activeTurn || this.activeTurn.turnId !== turnId) return null;
		this.activeTurn = {
			...this.activeTurn,
			...(patch.phase !== undefined ? { phase: patch.phase } : {}),
			...(patch.stepIndex !== undefined ? { stepIndex: patch.stepIndex } : {}),
			...(patch.detail !== undefined ? { detail: patch.detail } : {}),
			updatedAt: new Date().toISOString()
		};
		const snapshot = this.getActiveTurn()!;
		this.emit('TURN_STATE', { activeTurn: snapshot });
		return snapshot;
	}

	recordTurnStepStart(turnId: string, name: string): TurnStepRecord | null {
		if (!this.activeTurn || this.activeTurn.turnId !== turnId) return null;
		const now = new Date().toISOString();
		const step: TurnStepRecord = {
			id: `step_${randomUUID().slice(0, 8)}`,
			index: this.activeTurn.steps.length + 1,
			name,
			status: 'running',
			startedAt: now
		};
		this.activeTurn.steps.push(step);
		this.activeTurn.stepIndex = step.index;
		this.activeTurn.phase = 'calling_tool';
		this.activeTurn.detail = `Running ${name}`;
		this.activeTurn.updatedAt = now;
		this.emit('TURN_STATE', { activeTurn: this.getActiveTurn() });
		return { ...step };
	}

	recordTurnStepEnd(
		turnId: string,
		stepId: string,
		status: 'ok' | 'blocked' | 'failed',
		summary?: string,
		durationMs?: number
	): TurnStepRecord | null {
		if (!this.activeTurn || this.activeTurn.turnId !== turnId) return null;
		const step = this.activeTurn.steps.find((s) => s.id === stepId);
		if (!step) return null;
		const now = new Date().toISOString();
		step.status = status;
		if (summary !== undefined) step.summary = summary;
		if (durationMs !== undefined) step.durationMs = Math.max(0, Math.round(durationMs));
		step.finishedAt = now;
		this.activeTurn.updatedAt = now;
		this.emit('TURN_STATE', { activeTurn: this.getActiveTurn() });
		return { ...step };
	}

	finishTurn(turnId: string): void {
		if (!this.activeTurn || this.activeTurn.turnId !== turnId) return;
		this.activeTurn = null;
		this.activeTurnController = null;
		this.emit('TURN_STATE', { activeTurn: null });
	}

	abortTurn(reason = 'operator_abort'): { aborted: boolean; turnId?: string } {
		if (!this.activeTurn) return { aborted: false };
		const turnId = this.activeTurn.turnId;
		this.activeTurn.phase = 'aborted';
		this.activeTurn.detail = `Aborted (${reason})`;
		this.activeTurn.updatedAt = new Date().toISOString();
		const controller = this.activeTurnController;
		this.emit('TURN_STATE', { activeTurn: this.getActiveTurn(), reason });
		this.activeTurn = null;
		this.activeTurnController = null;
		try {
			controller?.abort(new Error(reason));
		} catch {
			// ignore abort listener errors
		}
		this.emit('TURN_STATE', { activeTurn: null, abortedTurnId: turnId, reason });
		this.updatePresence({ status: 'idle', activeTool: null, message: 'Turn stopped' });
		return { aborted: true, turnId };
	}

	clearHistory(): AgentOsSnapshot {
		this.messages.length = 0;
		this.persistState();
		this.emit('HISTORY_CLEARED', { clearedAt: new Date().toISOString() });
		return this.getSnapshot();
	}

	requestChoice(input: { question: string; options: InteractiveChoiceOption[] }): InteractiveChoicePrompt {
		const prompt: InteractiveChoicePrompt = {
			id: `chc_${randomUUID().slice(0, 10)}`,
			question: input.question,
			options: input.options,
			status: 'pending',
			createdAt: new Date().toISOString()
		};
		this.choices.set(prompt.id, prompt);
		this.emit('CHOICE_REQUESTED', { choice: prompt });
		return prompt;
	}

	answerChoice(choiceId: string, optionId: string): InteractiveChoicePrompt | null {
		const choice = this.choices.get(choiceId);
		if (!choice) return null;
		if (choice.status !== 'pending') return choice;
		const validOption = choice.options.find((o) => o.id === optionId);
		if (!validOption && optionId !== 'dismiss') return null;
		choice.status = optionId === 'dismiss' ? 'dismissed' : 'answered';
		choice.selectedOptionId = optionId;
		choice.answeredAt = new Date().toISOString();
		this.emit('CHOICE_ANSWERED', { choice, selectedOption: validOption ?? null });
		return choice;
	}

	listPendingChoices(): InteractiveChoicePrompt[] {
		const out: InteractiveChoicePrompt[] = [];
		for (const choice of this.choices.values()) {
			if (choice.status === 'pending') out.push(choice);
		}
		return out;
	}

	emitSignal(signal: string, payload: Record<string, unknown> = {}): AgentOsEvent {
		return this.emit('SIGNAL', { signal, ...payload });
	}

	waitForSignal(options?: {
		timeoutMs?: number;
		types?: AgentOsEventType[];
		sinceSeq?: number;
		signal?: AbortSignal;
	}): Promise<{ timedOut: boolean; events: AgentOsEvent[]; latestSeq: number }> {
		const timeoutMs = Math.max(250, Math.min(120_000, options?.timeoutMs ?? 10_000));
		const typeFilter = options?.types && options.types.length > 0 ? new Set(options.types) : null;
		const sinceSeq = typeof options?.sinceSeq === 'number' ? options.sinceSeq : this.seq;

		if (options?.signal?.aborted) {
			return Promise.resolve({ timedOut: true, events: [], latestSeq: this.seq });
		}

		const existing = this.getEventsSince(sinceSeq).filter((evt) =>
			typeFilter ? typeFilter.has(evt.type) : true
		);
		if (existing.length > 0) {
			return Promise.resolve({ timedOut: false, events: existing, latestSeq: this.seq });
		}

		return new Promise((resolve) => {
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				unsubscribe();
				options?.signal?.removeEventListener('abort', onAbort);
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut: true, events: [], latestSeq: this.seq });
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut: true, events: [], latestSeq: this.seq });
			}, timeoutMs);

			const unsubscribe = this.subscribe((evt) => {
				if (settled) return;
				if (evt.seq <= sinceSeq) return;
				if (typeFilter && !typeFilter.has(evt.type)) return;
				settled = true;
				cleanup();
				resolve({ timedOut: false, events: [evt], latestSeq: this.seq });
			});

			options?.signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	waitForPrompt(promptId: string, timeoutMs = 15_000): Promise<ApprovalPrompt | null> {
		const existing = this.approvals.get(promptId);
		if (!existing) return Promise.resolve(null);
		if (existing.status !== 'pending') return Promise.resolve(existing);

		const clampedMs = Math.max(250, Math.min(30_000, timeoutMs));
		return new Promise((resolve) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				unsubscribe();
				resolve(this.approvals.get(promptId) ?? null);
			}, clampedMs);

			const unsubscribe = this.subscribe((evt) => {
				if (settled) return;
				if (evt.type !== 'APPROVAL_DECIDED') return;
				const prompt = evt.payload.prompt as ApprovalPrompt | undefined;
				if (!prompt || prompt.id !== promptId) return;
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve(prompt);
			});
		});
	}

	updatePresence(patch: Partial<Omit<AgentPresence, 'spotlight' | 'updatedAt'>>): AgentPresence {
		const now = new Date().toISOString();
		// Human Priority Law: while operator holds the wheel, NEVER overwrite paused_for_human status or paused message
		if (this.isWheelHeldByOperator()) {
			this.presence = {
				...this.presence,
				...patch,
				status: 'paused_for_human',
				activeTool: null,
				message: this.presence.message || 'Paused — operator has the wheel',
				updatedAt: now
			};
			this.emit('PRESENCE_UPDATE', { presence: this.presence });
			return this.presence;
		}
		this.presence = {
			...this.presence,
			...patch,
			status: patch.status ?? this.presence.status,
			updatedAt: now
		};
		this.emit('PRESENCE_UPDATE', { presence: this.presence });
		return this.presence;
	}

	setSpotlight(spotlight: Partial<Omit<AgentSpotlight, 'updatedAt'>>): AgentSpotlight {
		const now = new Date().toISOString();
		const next: AgentSpotlight = {
			...this.presence.spotlight,
			...spotlight,
			active: this.isWheelHeldByOperator() ? false : (spotlight.active ?? Boolean(spotlight.target)),
			updatedAt: now
		};
		this.presence = {
			...this.presence,
			spotlight: next,
			updatedAt: now
		};
		this.emit('SPOTLIGHT_UPDATE', { spotlight: next });
		return next;
	}

	updateTelemetry(patch: Partial<OperatorTelemetry>): OperatorTelemetry {
		const now = new Date().toISOString();
		this.telemetry = {
			...this.telemetry,
			...patch,
			timestamp: now
		};
		this.emit('TELEMETRY_UPDATE', { telemetry: this.telemetry });
		return this.telemetry;
	}

	canProjectReview(item: { id: string; createdAt: string }): boolean {
		const current = this.approvals.get(item.id) ?? this.approvalScopes.get(item.id);
		return Boolean(current && current.createdAt === item.createdAt && this.shareableReviews.has(current));
	}

	requestApproval(input: {
		actionName: string;
		summary: string;
		args: Record<string, unknown>;
		riskLevel?: ApprovalRiskLevel;
		source?: 'ui' | 'mcp';
		agentId?: string;
		ttlMs?: number;
	}): ApprovalPrompt {
		const nowMs = Date.now();
		const ttlMs = clampNumber(
			input.ttlMs ?? DEFAULT_PENDING_APPROVAL_TTL_MS,
			MIN_PENDING_APPROVAL_TTL_MS,
			MAX_PENDING_APPROVAL_TTL_MS
		);
		const argsPreview = buildRedactedApprovalArgsPreview(input.actionName, input.args);
		const prompt: ApprovalPrompt = {
			id: `apr_${randomUUID().slice(0, 12)}`,
			actionName: input.actionName,
			summary: input.summary,
			argsDigest: sha256Digest(input.args),
			argsPreview,
			riskLevel: input.riskLevel ?? 'medium',
			source: input.source ?? 'ui',
			...(input.agentId ? { agentId: input.agentId } : {}),
			status: 'pending',
			createdAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
			executionExpiresAt: null,
			decidedAt: null
		};
		if (this.allowDesktopProjection?.() === true) this.shareableReviews.add(prompt);
		this.approvals.set(prompt.id, prompt);
		this.persistState();
		this.emit('APPROVAL_REQUESTED', { prompt });
		return prompt;
	}

	// Keep private, process-local input only for the lifetime of a live prompt.
	// Approval replaces the pending deadline with a separate execution deadline.
	trackApprovalLifetime(prompt: ApprovalPrompt, onClose?: () => void): void {
		const previous = this.approvalCleanup.get(prompt);
		const dispose = previous?.dispose ?? onClose;
		if (!dispose) return;
		if (previous) clearTimeout(previous.timer);
		const expire = () => {
			this.approvalCleanup.delete(prompt);
			dispose();
		};
		const remaining = Date.parse(prompt.executionExpiresAt ?? prompt.expiresAt) - Date.now();
		if (
			(prompt.status !== 'pending' && prompt.status !== 'approved') ||
			!Number.isFinite(remaining) ||
			remaining <= 0
		) {
			expire();
			return;
		}
		const timer = setTimeout(expire, remaining);
		timer.unref?.();
		this.approvalCleanup.set(prompt, { dispose, timer });
	}

	decideApproval(
		promptId: string,
		decision: 'approved' | 'rejected',
		options?: { executionTtlMs?: number; domainRenewalAccepted?: boolean }
	): ApprovalPrompt | null {
		const prompt = this.approvals.get(promptId);
		if (!prompt) return null;
		if (prompt.status !== 'pending') return prompt;
		const nowMs = Date.now();
		const pendingDeadlineMs = Date.parse(prompt.expiresAt);
		if (!Number.isFinite(pendingDeadlineMs) || pendingDeadlineMs < nowMs) {
			prompt.status = 'expired';
			prompt.decidedAt = new Date(nowMs).toISOString();
			this.trackApprovalLifetime(prompt);
			this.persistState();
			this.emit('APPROVAL_DECIDED', { prompt });
			return prompt;
		}
		prompt.status = decision;
		prompt.decidedAt = new Date(nowMs).toISOString();
		if (decision === 'approved') {
			if (
				prompt.actionName === 'cubicube_purchase_domain' &&
				prompt.argsPreview.renewalTerms &&
				prompt.argsPreview.mode !== 'preview'
			) {
				prompt.domainRenewalAccepted = options?.domainRenewalAccepted === true;
			}
			const execTtlMs = clampNumber(
				options?.executionTtlMs ?? DEFAULT_EXECUTION_APPROVAL_TTL_MS,
				MIN_EXECUTION_APPROVAL_TTL_MS,
				MAX_EXECUTION_APPROVAL_TTL_MS
			);
			const execDeadlineIso = new Date(nowMs + execTtlMs).toISOString();
			prompt.executionExpiresAt = execDeadlineIso;
			prompt.expiresAt = execDeadlineIso;
		}
		this.trackApprovalLifetime(prompt);
		this.persistState();
		this.emit('APPROVAL_DECIDED', { prompt });
		return prompt;
	}

	/**
	 * Single-use, argument-bound approval consumption.
	 * Verifies actionName + optional agentId + canonical SHA-256 argsDigest + 24h replay guard +
	 * post-approval execution expiry (`executionExpiresAt ?? expiresAt`), then marks `consumed`.
	 */
	consumeApprovedPrompt(
		promptId: string,
		actionName: string,
		args: Record<string, unknown>,
		expectedAgentId?: string
	): ApprovalConsumeResult {
		if (this.consumedPromptIds.has(promptId)) {
			return { ok: false, reason: 'already_consumed', prompt: this.approvals.get(promptId) };
		}
		const prompt = this.approvals.get(promptId);
		if (!prompt) return { ok: false, reason: 'not_found' };
		if (prompt.status === 'consumed') return { ok: false, reason: 'already_consumed', prompt };
		if (prompt.status === 'expired') return { ok: false, reason: 'expired', prompt };
		if (prompt.status !== 'approved') return { ok: false, reason: 'not_approved', prompt };
		const deadlineMs = Date.parse(prompt.executionExpiresAt ?? prompt.expiresAt);
		if (!Number.isFinite(deadlineMs) || deadlineMs < Date.now()) {
			prompt.status = 'expired';
			this.trackApprovalLifetime(prompt);
			this.persistState();
			return { ok: false, reason: 'expired', prompt };
		}
		if (prompt.actionName !== actionName) {
			return { ok: false, reason: 'action_mismatch', prompt };
		}
		if (prompt.agentId && expectedAgentId && prompt.agentId !== expectedAgentId) {
			return { ok: false, reason: 'agent_mismatch', prompt };
		}
		const actualDigest = sha256Digest(args);
		if (actualDigest !== prompt.argsDigest) {
			return { ok: false, reason: 'args_digest_mismatch', prompt };
		}
		prompt.status = 'consumed';
		this.trackApprovalLifetime(prompt);
		this.consumedPromptIds.set(promptId, Date.now());
		this.persistState();
		this.emit('APPROVAL_DECIDED', { prompt });
		return { ok: true, prompt };
	}

	getApproval(promptId: string): ApprovalPrompt | null {
		return this.approvals.get(promptId) ?? null;
	}

	listPendingApprovals(): ApprovalPrompt[] {
		const now = Date.now();
		const out: ApprovalPrompt[] = [];
		let changed = false;
		for (const p of this.approvals.values()) {
			const deadline =
				p.status === 'approved' ? Date.parse(p.executionExpiresAt ?? p.expiresAt) : Date.parse(p.expiresAt);
			if (
				(p.status === 'pending' || p.status === 'approved') &&
				(!Number.isFinite(deadline) || deadline < now)
			) {
				p.status = 'expired';
				this.trackApprovalLifetime(p);
				changed = true;
			}
			if (p.status === 'pending' || p.status === 'approved') {
				out.push(p);
			}
		}
		if (changed) this.persistState();
		return out;
	}

	requestApprovalScope(input: {
		label: string;
		summary: string;
		allowedActions: string[];
		target?: ApprovalScopeTarget;
		deploymentWindow?: DeploymentWindow;
		maxRiskLevel: ApprovalRiskLevel;
		includesHighRisk: boolean;
		maxCalls?: number;
		ttlMs?: number;
		source?: 'ui' | 'mcp';
		agentId?: string;
		pendingTtlMs?: number;
	}): ApprovalScopeGrant {
		const deploymentWindow = validateWindow(input);
		if (input.deploymentWindow !== undefined && !deploymentWindow)
			throw new Error('invalid_deployment_window');
		const nowMs = Date.now();
		const ttlMs = clampNumber(
			input.ttlMs ?? DEFAULT_SCOPE_DURATION_MS,
			MIN_SCOPE_DURATION_MS,
			deploymentWindow ? MAX_DEPLOYMENT_MINUTES * 60_000 : MAX_SCOPE_DURATION_MS
		);
		const pendingTtlMs = clampNumber(
			input.pendingTtlMs ?? DEFAULT_SCOPE_PENDING_TTL_MS,
			MIN_PENDING_APPROVAL_TTL_MS,
			MAX_PENDING_APPROVAL_TTL_MS
		);
		const maxCalls = clampNumber(input.maxCalls ?? 25, 1, 100);
		const allowedActions = Array.from(new Set(input.allowedActions.map((a) => a.trim()).filter(Boolean)));
		const target = sanitizeScopeTarget(input.target);
		if (input.includesHighRisk && !deploymentWindow && !hasConcreteScopeTarget(target)) {
			throw new Error('high_risk_scope_requires_target');
		}
		const scope: ApprovalScopeGrant = {
			id: `scp_${randomUUID().slice(0, 12)}`,
			label: input.label.trim(),
			summary: input.summary.trim(),
			allowedActions,
			...(target ? { target } : {}),
			...(deploymentWindow ? { deploymentWindow } : {}),
			maxRiskLevel: input.maxRiskLevel,
			includesHighRisk: input.includesHighRisk,
			maxCalls,
			usedCalls: 0,
			ttlMs,
			source: input.source ?? 'ui',
			...(input.agentId ? { agentId: input.agentId } : {}),
			status: 'pending',
			createdAt: new Date(nowMs).toISOString(),
			pendingExpiresAt: new Date(nowMs + pendingTtlMs).toISOString(),
			decidedAt: null,
			expiresAt: null,
			revokedAt: null
		};
		if (this.allowDesktopProjection?.() === true) this.shareableReviews.add(scope);
		this.approvalScopes.set(scope.id, scope);
		this.persistState();
		this.emit('APPROVAL_SCOPE_REQUESTED', { scope: { ...scope } });
		return { ...scope };
	}

	/**
	 * Operator-only direct grant used when the operator upgrades a single approval card
	 * to an active time-bounded workflow scope (`Approve + Allow Xm`).
	 */
	grantScopeDirect(input: {
		label: string;
		summary: string;
		allowedActions: string[];
		target?: ApprovalScopeTarget;
		maxRiskLevel: ApprovalRiskLevel;
		includesHighRisk: boolean;
		maxCalls?: number;
		ttlMs?: number;
		source?: 'ui' | 'mcp';
		agentId?: string;
	}): ApprovalScopeGrant {
		const nowMs = Date.now();
		const ttlMs = clampNumber(
			input.ttlMs ?? DEFAULT_SCOPE_DURATION_MS,
			MIN_SCOPE_DURATION_MS,
			MAX_SCOPE_DURATION_MS
		);
		const maxCalls = clampNumber(input.maxCalls ?? 25, 1, 100);
		const allowedActions = Array.from(new Set(input.allowedActions.map((a) => a.trim()).filter(Boolean)));
		const target = sanitizeScopeTarget(input.target);
		if (input.includesHighRisk && !hasConcreteScopeTarget(target)) {
			throw new Error('high_risk_scope_requires_target');
		}
		const nowIso = new Date(nowMs).toISOString();
		const scope: ApprovalScopeGrant = {
			id: `scp_${randomUUID().slice(0, 12)}`,
			label: input.label.trim(),
			summary: input.summary.trim(),
			allowedActions,
			...(target ? { target } : {}),
			maxRiskLevel: input.maxRiskLevel,
			includesHighRisk: input.includesHighRisk,
			maxCalls,
			usedCalls: 0,
			ttlMs,
			source: input.source ?? 'ui',
			...(input.agentId ? { agentId: input.agentId } : {}),
			status: 'active',
			createdAt: nowIso,
			pendingExpiresAt: nowIso,
			decidedAt: nowIso,
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
			revokedAt: null
		};
		this.approvalScopes.set(scope.id, scope);
		this.persistState();
		this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
		return { ...scope };
	}

	decideApprovalScope(
		scopeId: string,
		decision: 'approved' | 'rejected',
		options?: { ttlMs?: number; maxCalls?: number }
	): ApprovalScopeGrant | null {
		const scope = this.approvalScopes.get(scopeId);
		if (!scope) return null;
		if (scope.status !== 'pending') return { ...scope };
		const nowMs = Date.now();
		const pendingExpMs = Date.parse(scope.pendingExpiresAt);
		if (!Number.isFinite(pendingExpMs) || pendingExpMs < nowMs) {
			scope.status = 'expired';
			scope.decidedAt = new Date(nowMs).toISOString();
			this.persistState();
			this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
			return { ...scope };
		}
		scope.decidedAt = new Date(nowMs).toISOString();
		if (decision === 'rejected') {
			scope.status = 'rejected';
			this.persistState();
			this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
			return { ...scope };
		}
		const effectiveTtlMs = clampNumber(
			options?.ttlMs ?? scope.ttlMs ?? DEFAULT_SCOPE_DURATION_MS,
			MIN_SCOPE_DURATION_MS,
			scope.deploymentWindow ? scope.ttlMs : MAX_SCOPE_DURATION_MS
		);
		if (typeof options?.maxCalls === 'number' && Number.isFinite(options.maxCalls)) {
			scope.maxCalls = clampNumber(options.maxCalls, 1, scope.deploymentWindow ? scope.maxCalls : 100);
		}
		scope.ttlMs = effectiveTtlMs;
		scope.status = 'active';
		scope.expiresAt = new Date(nowMs + effectiveTtlMs).toISOString();
		this.persistState();
		this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
		return { ...scope };
	}

	revokeApprovalScope(scopeId: string): ApprovalScopeGrant | null {
		const scope = this.approvalScopes.get(scopeId);
		if (!scope) return null;
		if (scope.status !== 'pending' && scope.status !== 'active') {
			return { ...scope };
		}
		scope.status = 'revoked';
		scope.revokedAt = new Date().toISOString();
		this.persistState();
		this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
		return { ...scope };
	}

	getApprovalScope(scopeId: string): ApprovalScopeGrant | null {
		const s = this.approvalScopes.get(scopeId);
		return s ? { ...s } : null;
	}

	consumeApprovalScope(
		actionName: string,
		args: Record<string, unknown>,
		options?: { scopeId?: string; agentId?: string }
	): ApprovalScopeConsumeResult {
		const nowMs = Date.now();

		const validateCandidate = (
			scope: ApprovalScopeGrant
		): { ok: true } | { ok: false; reason: ApprovalScopeConsumeResult['reason'] } => {
			if (scope.status === 'expired') return { ok: false, reason: 'expired' };
			if (scope.status !== 'active') return { ok: false, reason: 'not_active' };
			const expiryMs = scope.expiresAt ? Date.parse(scope.expiresAt) : Number.NaN;
			if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) {
				scope.status = 'expired';
				this.persistState();
				this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...scope } });
				return { ok: false, reason: 'expired' };
			}
			if (scope.usedCalls >= scope.maxCalls) {
				return { ok: false, reason: 'budget_exhausted' };
			}
			if (!scope.allowedActions.includes(actionName)) {
				return { ok: false, reason: 'action_not_allowed' };
			}
			// Fail-closed agent session binding: MCP callers MUST present matching agentId for MCP-bound scopes,
			// and may never hijack a scope issued to another session.
			if (scope.source === 'mcp') {
				if (!scope.agentId || !options?.agentId || scope.agentId !== options.agentId) {
					return { ok: false, reason: 'agent_mismatch' };
				}
			} else if (options?.agentId && scope.agentId && scope.agentId !== options.agentId) {
				return { ok: false, reason: 'agent_mismatch' };
			} else if (options?.agentId && scope.source === 'ui' && !scope.agentId) {
				// Pure UI-created scopes without agentId may not be invoked implicitly by arbitrary external MCP agents
				return { ok: false, reason: 'agent_mismatch' };
			}
			const matches = scope.deploymentWindow
				? matchesDeploymentWindow(scope.deploymentWindow, args, actionName)
				: matchesScopeTarget(scope.target, args, actionName);
			if (!matches) {
				return { ok: false, reason: 'target_mismatch' };
			}
			return { ok: true };
		};

		if (options?.scopeId) {
			const explicit = this.approvalScopes.get(options.scopeId);
			if (!explicit) return { ok: false, reason: 'not_found' };
			const check = validateCandidate(explicit);
			if (!check.ok) return { ok: false, reason: check.reason, scope: { ...explicit } };
			explicit.usedCalls += 1;
			this.persistState();
			this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...explicit } });
			return { ok: true, scope: { ...explicit } };
		}

		// Auto-match newest active matching scope when no explicit scopeId was passed
		const candidates = Array.from(this.approvalScopes.values())
			.filter((s) => s.status === 'active')
			.sort((a, b) => Date.parse(b.decidedAt ?? b.createdAt) - Date.parse(a.decidedAt ?? a.createdAt));

		for (const candidate of candidates) {
			const check = validateCandidate(candidate);
			if (check.ok) {
				candidate.usedCalls += 1;
				this.persistState();
				this.emit('APPROVAL_SCOPE_UPDATED', { scope: { ...candidate } });
				return { ok: true, scope: { ...candidate } };
			}
		}

		return { ok: false, reason: 'not_found' };
	}

	listVisibleApprovalScopes(): ApprovalScopeGrant[] {
		const nowMs = Date.now();
		const out: ApprovalScopeGrant[] = [];
		let changed = false;
		for (const s of this.approvalScopes.values()) {
			if (s.status === 'pending') {
				const pendingMs = Date.parse(s.pendingExpiresAt);
				if (!Number.isFinite(pendingMs) || pendingMs < nowMs) {
					s.status = 'expired';
					changed = true;
				}
			} else if (s.status === 'active') {
				const expMs = s.expiresAt ? Date.parse(s.expiresAt) : Number.NaN;
				if (!Number.isFinite(expMs) || expMs <= nowMs) {
					s.status = 'expired';
					changed = true;
				}
			}
			if (s.status === 'pending' || s.status === 'active') {
				out.push({
					...s,
					allowedActions: [...s.allowedActions],
					...(s.target ? { target: { ...s.target } } : {})
				});
			}
		}
		if (changed) this.persistState();
		return out;
	}

	recordReceipt(
		entry: Omit<BuildOaeiReceiptInput, 'mode' | 'depth'> & { depth?: ReceiptDepth }
	): OaeiReceipt {
		const receipt = buildOaeiReceipt({
			...entry,
			mode: this.mode,
			depth: entry.depth ?? this.receiptDepth
		});
		this.receipts.unshift(receipt);
		if (this.receipts.length > this.maxReceipts) {
			this.receipts.length = this.maxReceipts;
		}
		this.persistState();
		this.emit('RECEIPT', { receipt });
		return receipt;
	}

	addMessage(msg: Omit<CoDriveMessage, 'id' | 'timestamp'>): CoDriveMessage {
		const full: CoDriveMessage = {
			id: `msg_${randomUUID().slice(0, 10)}`,
			timestamp: new Date().toISOString(),
			...msg
		};
		this.messages.push(full);
		if (this.messages.length > this.maxMessages) {
			this.messages.shift();
		}
		this.persistState();
		this.emit('TEXT_MESSAGE', { message: full });
		return full;
	}

	emitToolEvent(
		kind: 'TOOL_CALL_START' | 'TOOL_CALL_RESULT',
		payload: Record<string, unknown>
	): AgentOsEvent {
		return this.emit(kind, payload);
	}

	emitUiCommand(command: string, args: Record<string, unknown> = {}): AgentOsEvent {
		return this.emit('UI_COMMAND', { command, args });
	}

	emitHeartbeat(): AgentOsEvent {
		return this.emit('HEARTBEAT', {
			mode: this.mode,
			wheelHeldByOperator: this.isWheelHeldByOperator()
		});
	}

	setLiveContextProviders(providers: {
		delegatedApprovals?: () => DelegatedApprovalSummary[];
		stagedPlaylistReviews?: () => StagedPlaylistReviewSummary[];
		doorPresence?: () => DoorPresenceSummary | null;
	}): void {
		if (providers.delegatedApprovals) {
			this.delegatedApprovalsProvider = providers.delegatedApprovals;
		}
		if (providers.stagedPlaylistReviews) {
			this.stagedPlaylistReviewsProvider = providers.stagedPlaylistReviews;
		}
		if (providers.doorPresence) {
			this.doorPresenceProvider = providers.doorPresence;
		}
	}

	emitDoorEvent(
		kind: 'DOOR_PRESENCE_UPDATE' | 'DELEGATED_APPROVAL_UPDATED' | 'PLAYLIST_REVIEW_UPDATED',
		payload: Record<string, unknown>
	): AgentOsEvent {
		return this.emit(kind, payload);
	}

	getSnapshot(): AgentOsSnapshot {
		const wheelHeld = this.isWheelHeldByOperator();
		const delegatedApprovals = this.delegatedApprovalsProvider?.() ?? [];
		const stagedPlaylistReviews = this.stagedPlaylistReviewsProvider?.() ?? [];
		const doorPresence = this.doorPresenceProvider?.() ?? null;
		return {
			sessionId: this.sessionId,
			mode: this.mode,
			wheelHeldByOperator: wheelHeld,
			wheelReason: this.wheelReason,
			autoYieldUntil: this.autoYieldUntilMs ? new Date(this.autoYieldUntilMs).toISOString() : null,
			receiptDepth: this.receiptDepth,
			presence: {
				...this.presence,
				spotlight: { ...this.presence.spotlight }
			},
			telemetry: { ...this.telemetry },
			activeTurn: this.getActiveTurn(),
			pendingApprovals: this.listPendingApprovals(),
			approvalScopes: this.listVisibleApprovalScopes(),
			delegatedApprovals,
			stagedPlaylistReviews,
			doorPresence,
			pendingChoices: this.listPendingChoices(),
			recentReceipts: [...this.receipts],
			messages: [...this.messages]
		};
	}
}
