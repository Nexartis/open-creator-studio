// SPDX-License-Identifier: MIT
// Shared TypeScript contracts for the Open Creator Studio Agent OS (OAEI / AG-UI Co-Drive).

export type AutonomyMode = 'observe' | 'codrive' | 'autopilot';

export type ReceiptDepth = 'L1' | 'L2' | 'L3';

export type ConsentCapability =
	| 'os_agent_acp'
	| 'external_mcp_register'
	| 'live_telemetry_spotlight'
	| 'safe_local_writes';

export const ALL_CONSENT_CAPABILITIES: readonly ConsentCapability[] = [
	'os_agent_acp',
	'external_mcp_register',
	'live_telemetry_spotlight',
	'safe_local_writes'
] as const;

export interface ConsentEntry {
	capability: ConsentCapability;
	granted: boolean;
	updatedAt: string;
	grantedBy: string;
}

export type ConsentState = Record<ConsentCapability, ConsentEntry>;

export interface OperatorTelemetry {
	station: string;
	projectId: string | null;
	sceneId: string | null;
	focusedTarget: string | null;
	focusedItemId: string | null;
	pointerX: number | null;
	pointerY: number | null;
	viewportWidth: number | null;
	viewportHeight: number | null;
	operatorActive: boolean;
	timestamp: string;
}

export interface AgentSpotlight {
	target: string | null;
	itemId: string | null;
	label: string | null;
	x: number | null;
	y: number | null;
	active: boolean;
	updatedAt: string;
}

export type AgentPresenceStatus =
	| 'idle'
	| 'listening'
	| 'thinking'
	| 'acting'
	| 'paused_for_human';

export interface AgentPresence {
	agentId: string;
	name: string;
	status: AgentPresenceStatus;
	activeTool: string | null;
	message: string | null;
	spotlight: AgentSpotlight;
	updatedAt: string;
}

export type ApprovalRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';
export type ApprovalScopeStatus = 'pending' | 'active' | 'rejected' | 'revoked' | 'expired';

export interface ApprovalPrompt {
	id: string;
	actionName: string;
	summary: string;
	argsDigest: string;
	argsPreview: Record<string, unknown>;
	riskLevel: ApprovalRiskLevel;
	source?: 'ui' | 'mcp';
	agentId?: string;
	status: ApprovalStatus;
	createdAt: string;
	expiresAt: string;
	executionExpiresAt?: string | null;
	decidedAt: string | null;
}

export interface ApprovalScopeTarget {
	domainId?: string;
	domainName?: string;
	siteUrl?: string;
	controlPlaneUrl?: string;
	projectId?: string;
	workspaceDir?: string;
}

export interface DeploymentWindow {
	controlPlaneUrl: 'https://cubicube.com' | 'https://dev.cubicube.com';
	domainIds: readonly string[];
}

export interface ApprovalScopeGrant {
	deploymentWindow?: DeploymentWindow;
	id: string;
	label: string;
	summary: string;
	allowedActions: string[];
	target?: ApprovalScopeTarget;
	maxRiskLevel: ApprovalRiskLevel;
	includesHighRisk: boolean;
	maxCalls: number;
	usedCalls: number;
	ttlMs: number;
	source: 'ui' | 'mcp';
	agentId?: string;
	status: ApprovalScopeStatus;
	createdAt: string;
	pendingExpiresAt: string;
	decidedAt: string | null;
	expiresAt: string | null;
	revokedAt?: string | null;
}

export type TurnPhase =
	| 'idle'
	| 'thinking'
	| 'calling_tool'
	| 'awaiting_approval'
	| 'synthesizing'
	| 'retrying'
	| 'aborted';

export interface TurnStepRecord {
	id: string;
	index: number;
	name: string;
	status: 'running' | 'ok' | 'blocked' | 'failed';
	summary?: string;
	durationMs?: number;
	startedAt: string;
	finishedAt?: string;
}

export interface ActiveTurnState {
	turnId: string;
	agentId: string;
	phase: TurnPhase;
	stepIndex: number;
	maxSteps: number;
	detail: string;
	steps: TurnStepRecord[];
	startedAt: string;
	updatedAt: string;
}

export interface InteractiveChoiceOption {
	id: string;
	label: string;
	description?: string;
	value?: string;
}

export interface InteractiveChoicePrompt {
	id: string;
	question: string;
	options: InteractiveChoiceOption[];
	status: 'pending' | 'answered' | 'dismissed';
	selectedOptionId?: string;
	createdAt: string;
	answeredAt?: string;
}

export interface OaeiReceipt {
	id: string;
	schemaVersion?: 'ho-resumable/v1';
	requestId?: string;
	depth: ReceiptDepth;
	actionName: string;
	mode: AutonomyMode;
	summary: string;
	ok: boolean;
	inputDigest: string;
	outputDigest: string;
	durationMs: number;
	timestamp: string;
	details?: Record<string, unknown>;
	rawTrace?: unknown;
}

export interface CoDriveMessage {
	/** Editor messages belong to the cut that was open when the turn began. */
	projectId?: string;
	reviewOnly?: boolean;
	id: string;
	role: 'operator' | 'agent' | 'system';
	text: string;
	timestamp: string;
	receiptId?: string;
	toolCalls?: Array<{
		name: string;
		ok: boolean;
		summary: string;
	}>;
}

export type AgentOsEventType =
	| 'SNAPSHOT'
	| 'MODE_CHANGED'
	| 'WHEEL_STATE'
	| 'PRESENCE_UPDATE'
	| 'SPOTLIGHT_UPDATE'
	| 'TELEMETRY_UPDATE'
	| 'APPROVAL_REQUESTED'
	| 'APPROVAL_DECIDED'
	| 'APPROVAL_SCOPE_REQUESTED'
	| 'APPROVAL_SCOPE_UPDATED'
	| 'CHOICE_REQUESTED'
	| 'CHOICE_ANSWERED'
	| 'TURN_STATE'
	| 'HISTORY_CLEARED'
	| 'SIGNAL'
	| 'RECEIPT'
	| 'TEXT_MESSAGE'
	| 'TOOL_CALL_START'
	| 'TOOL_CALL_RESULT'
	| 'UI_COMMAND'
	| 'HEARTBEAT';

export interface AgentOsEvent {
	type: AgentOsEventType;
	sessionId: string;
	seq: number;
	timestamp: string;
	payload: Record<string, unknown>;
}

export interface AgentOsSnapshot {
	sessionId: string;
	mode: AutonomyMode;
	wheelHeldByOperator: boolean;
	wheelReason: string | null;
	autoYieldUntil?: string | null;
	receiptDepth: ReceiptDepth;
	presence: AgentPresence;
	telemetry: OperatorTelemetry;
	activeTurn: ActiveTurnState | null;
	pendingApprovals: ApprovalPrompt[];
	approvalScopes?: ApprovalScopeGrant[];
	pendingChoices: InteractiveChoicePrompt[];
	recentReceipts: OaeiReceipt[];
	messages: CoDriveMessage[];
}
