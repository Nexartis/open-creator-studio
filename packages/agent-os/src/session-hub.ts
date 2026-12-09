// SPDX-License-Identifier: MIT
// AgentOsSessionHub: OAEI Co-Drive state machine, Human Priority Law preemption,
// single-use argument-bound approval prompts, L1/L2/L3 SHA-256 receipts, and AG-UI SSE broadcast.

import { createHash, randomUUID } from 'node:crypto';
import type {
	AgentOsEvent,
	AgentOsEventType,
	AgentOsSnapshot,
	AgentPresence,
	AgentSpotlight,
	ApprovalPrompt,
	ApprovalRiskLevel,
	AutonomyMode,
	CoDriveMessage,
	OaeiReceipt,
	OperatorTelemetry,
	ReceiptDepth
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
		base.rawTrace = entry.rawTrace ?? {
			input: entry.input,
			output: entry.output
		};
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
		| 'args_digest_mismatch';
	prompt?: ApprovalPrompt;
}

export class AgentOsSessionHub {
	readonly sessionId: string;
	private mode: AutonomyMode = 'codrive';
	private receiptDepth: ReceiptDepth = 'L2';
	private wheelHeldByOperator = false;
	private wheelReason: string | null = null;
	private seq = 0;

	private presence: AgentPresence;
	private telemetry: OperatorTelemetry;
	private readonly approvals = new Map<string, ApprovalPrompt>();
	private readonly receipts: OaeiReceipt[] = [];
	private readonly messages: CoDriveMessage[] = [];
	private readonly eventHistory: AgentOsEvent[] = [];
	private readonly listeners = new Set<AgentOsListener>();

	private readonly maxReceipts = 80;
	private readonly maxMessages = 100;
	private readonly maxEventHistory = 200;

	constructor(options?: { sessionId?: string; initialMode?: AutonomyMode; agentName?: string }) {
		const now = new Date().toISOString();
		this.sessionId = options?.sessionId ?? `oaei_${randomUUID().slice(0, 10)}`;
		if (options?.initialMode) this.mode = options.initialMode;

		this.presence = {
			agentId: 'studio-codrive',
			name: options?.agentName ?? 'Studio Co-Drive',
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
		this.emit('MODE_CHANGED', { mode });
		return this.getSnapshot();
	}

	getReceiptDepth(): ReceiptDepth {
		return this.receiptDepth;
	}

	setReceiptDepth(depth: ReceiptDepth): AgentOsSnapshot {
		this.receiptDepth = depth;
		this.emit('MODE_CHANGED', { mode: this.mode, receiptDepth: depth });
		return this.getSnapshot();
	}

	isWheelHeldByOperator(): boolean {
		return this.wheelHeldByOperator;
	}

	/**
	 * Human Priority Law: operator immediately preempts any autonomous agent action.
	 */
	takeTheWheel(reason = 'operator_preemption'): AgentOsSnapshot {
		const now = new Date().toISOString();
		this.wheelHeldByOperator = true;
		this.wheelReason = reason;
		this.presence = {
			...this.presence,
			status: 'paused_for_human',
			activeTool: null,
			message: 'Paused — operator has the wheel',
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
			wheelReason: reason
		});
		this.emit('PRESENCE_UPDATE', { presence: this.presence });
		return this.getSnapshot();
	}

	resumeAgentDriving(): AgentOsSnapshot {
		const now = new Date().toISOString();
		this.wheelHeldByOperator = false;
		this.wheelReason = null;
		this.presence = {
			...this.presence,
			status: 'idle',
			message: 'Co-Drive ready',
			updatedAt: now
		};
		this.emit('WHEEL_STATE', {
			wheelHeldByOperator: false,
			wheelReason: null
		});
		this.emit('PRESENCE_UPDATE', { presence: this.presence });
		return this.getSnapshot();
	}

	updatePresence(patch: Partial<Omit<AgentPresence, 'spotlight' | 'updatedAt'>>): AgentPresence {
		const now = new Date().toISOString();
		// Human Priority Law: while operator holds the wheel, NEVER overwrite paused_for_human status or paused message
		if (this.wheelHeldByOperator) {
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
			active: this.wheelHeldByOperator ? false : (spotlight.active ?? Boolean(spotlight.target)),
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

	requestApproval(input: {
		actionName: string;
		summary: string;
		args: Record<string, unknown>;
		riskLevel?: ApprovalRiskLevel;
		source?: 'ui' | 'mcp';
		ttlMs?: number;
	}): ApprovalPrompt {
		const nowMs = Date.now();
		const ttlMs = Math.max(15_000, Math.min(15 * 60_000, input.ttlMs ?? 5 * 60_000));
		const prompt: ApprovalPrompt = {
			id: `apr_${randomUUID().slice(0, 12)}`,
			actionName: input.actionName,
			summary: input.summary,
			argsDigest: sha256Digest(input.args),
			argsPreview: input.args,
			riskLevel: input.riskLevel ?? 'medium',
			source: input.source ?? 'ui',
			status: 'pending',
			createdAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
			decidedAt: null
		};
		this.approvals.set(prompt.id, prompt);
		this.emit('APPROVAL_REQUESTED', { prompt });
		return prompt;
	}

	decideApproval(promptId: string, decision: 'approved' | 'rejected'): ApprovalPrompt | null {
		const prompt = this.approvals.get(promptId);
		if (!prompt) return null;
		if (prompt.status !== 'pending') return prompt;
		if (Date.parse(prompt.expiresAt) < Date.now()) {
			prompt.status = 'expired';
			prompt.decidedAt = new Date().toISOString();
			this.emit('APPROVAL_DECIDED', { prompt });
			return prompt;
		}
		prompt.status = decision;
		prompt.decidedAt = new Date().toISOString();
		this.emit('APPROVAL_DECIDED', { prompt });
		return prompt;
	}

	/**
	 * Single-use, argument-bound approval consumption.
	 * Verifies actionName + canonical SHA-256 argsDigest + expiry, then immediately marks `consumed`.
	 */
	consumeApprovedPrompt(
		promptId: string,
		actionName: string,
		args: Record<string, unknown>
	): ApprovalConsumeResult {
		const prompt = this.approvals.get(promptId);
		if (!prompt) return { ok: false, reason: 'not_found' };
		if (prompt.status === 'consumed') return { ok: false, reason: 'already_consumed', prompt };
		if (prompt.status !== 'approved') return { ok: false, reason: 'not_approved', prompt };
		if (Date.parse(prompt.expiresAt) < Date.now()) {
			prompt.status = 'expired';
			return { ok: false, reason: 'expired', prompt };
		}
		if (prompt.actionName !== actionName) {
			return { ok: false, reason: 'action_mismatch', prompt };
		}
		const actualDigest = sha256Digest(args);
		if (actualDigest !== prompt.argsDigest) {
			return { ok: false, reason: 'args_digest_mismatch', prompt };
		}
		prompt.status = 'consumed';
		this.emit('APPROVAL_DECIDED', { prompt });
		return { ok: true, prompt };
	}

	getApproval(promptId: string): ApprovalPrompt | null {
		return this.approvals.get(promptId) ?? null;
	}

	listPendingApprovals(): ApprovalPrompt[] {
		const now = Date.now();
		const out: ApprovalPrompt[] = [];
		for (const p of this.approvals.values()) {
			if (p.status === 'pending' && Date.parse(p.expiresAt) < now) {
				p.status = 'expired';
			}
			if (p.status === 'pending' || p.status === 'approved') {
				out.push(p);
			}
		}
		return out;
	}

	recordReceipt(entry: Omit<BuildOaeiReceiptInput, 'mode' | 'depth'> & { depth?: ReceiptDepth }): OaeiReceipt {
		const receipt = buildOaeiReceipt({
			...entry,
			mode: this.mode,
			depth: entry.depth ?? this.receiptDepth
		});
		this.receipts.unshift(receipt);
		if (this.receipts.length > this.maxReceipts) {
			this.receipts.length = this.maxReceipts;
		}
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
		this.emit('TEXT_MESSAGE', { message: full });
		return full;
	}

	emitToolEvent(kind: 'TOOL_CALL_START' | 'TOOL_CALL_RESULT', payload: Record<string, unknown>): AgentOsEvent {
		return this.emit(kind, payload);
	}

	emitUiCommand(command: string, args: Record<string, unknown> = {}): AgentOsEvent {
		return this.emit('UI_COMMAND', { command, args });
	}

	emitHeartbeat(): AgentOsEvent {
		return this.emit('HEARTBEAT', {
			mode: this.mode,
			wheelHeldByOperator: this.wheelHeldByOperator
		});
	}

	getSnapshot(): AgentOsSnapshot {
		return {
			sessionId: this.sessionId,
			mode: this.mode,
			wheelHeldByOperator: this.wheelHeldByOperator,
			wheelReason: this.wheelReason,
			receiptDepth: this.receiptDepth,
			presence: {
				...this.presence,
				spotlight: { ...this.presence.spotlight }
			},
			telemetry: { ...this.telemetry },
			pendingApprovals: this.listPendingApprovals(),
			recentReceipts: [...this.receipts],
			messages: [...this.messages]
		};
	}
}
