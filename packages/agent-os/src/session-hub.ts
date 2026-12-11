// SPDX-License-Identifier: MIT
// AgentOsSessionHub: OAEI Co-Drive state machine, Human Priority Law preemption,
// single-use argument-bound approval prompts, L1/L2/L3 SHA-256 receipts, and AG-UI SSE broadcast.

import { createHash, randomUUID } from 'node:crypto';
import type {
	ActiveTurnState,
	AgentOsEvent,
	AgentOsEventType,
	AgentOsSnapshot,
	AgentPresence,
	AgentSpotlight,
	ApprovalPrompt,
	ApprovalRiskLevel,
	AutonomyMode,
	CoDriveMessage,
	InteractiveChoiceOption,
	InteractiveChoicePrompt,
	OaeiReceipt,
	OperatorTelemetry,
	ReceiptDepth,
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
		| 'agent_mismatch'
		| 'args_digest_mismatch';
	prompt?: ApprovalPrompt;
}

export interface PersistedHubState {
	mode: AutonomyMode;
	receiptDepth: ReceiptDepth;
	messages: CoDriveMessage[];
	receipts: OaeiReceipt[];
	approvals: ApprovalPrompt[];
	consumedPromptIds: Record<string, number>;
}

export interface AgentOsPersistenceAdapter {
	load: () => PersistedHubState | null;
	save: (state: PersistedHubState) => void;
}

const CONSUMED_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;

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
	private readonly consumedPromptIds = new Map<string, number>();
	private readonly choices = new Map<string, InteractiveChoicePrompt>();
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
	}) {
		const now = new Date().toISOString();
		this.sessionId = options?.sessionId ?? `oaei_${randomUUID().slice(0, 10)}`;
		if (options?.initialMode) this.mode = options.initialMode;
		this.persistence = options?.persistence ?? null;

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
				this.receipts.push(...saved.receipts.slice(0, this.maxReceipts));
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
				for (const p of saved.approvals) {
					if (p && typeof p.id === 'string') {
						if (this.consumedPromptIds.has(p.id)) {
							p.status = 'consumed';
						}
						this.approvals.set(p.id, p);
					}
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
				consumedPromptIds: consumedRecord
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
		if (
			this.wheelHeldByOperator &&
			this.autoYieldUntilMs !== null &&
			Date.now() >= this.autoYieldUntilMs
		) {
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

	requestChoice(input: {
		question: string;
		options: InteractiveChoiceOption[];
	}): InteractiveChoicePrompt {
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
	}): Promise<{ timedOut: boolean; events: AgentOsEvent[]; latestSeq: number }> {
		const timeoutMs = Math.max(250, Math.min(30_000, options?.timeoutMs ?? 10_000));
		const typeFilter = options?.types && options.types.length > 0 ? new Set(options.types) : null;
		const sinceSeq = typeof options?.sinceSeq === 'number' ? options.sinceSeq : this.seq;

		const existing = this.getEventsSince(sinceSeq).filter((evt) =>
			typeFilter ? typeFilter.has(evt.type) : true
		);
		if (existing.length > 0) {
			return Promise.resolve({ timedOut: false, events: existing, latestSeq: this.seq });
		}

		return new Promise((resolve) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				unsubscribe();
				resolve({ timedOut: true, events: [], latestSeq: this.seq });
			}, timeoutMs);

			const unsubscribe = this.subscribe((evt) => {
				if (settled) return;
				if (evt.seq <= sinceSeq) return;
				if (typeFilter && !typeFilter.has(evt.type)) return;
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve({ timedOut: false, events: [evt], latestSeq: this.seq });
			});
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
		const ttlMs = Math.max(15_000, Math.min(15 * 60_000, input.ttlMs ?? 5 * 60_000));
		const prompt: ApprovalPrompt = {
			id: `apr_${randomUUID().slice(0, 12)}`,
			actionName: input.actionName,
			summary: input.summary,
			argsDigest: sha256Digest(input.args),
			argsPreview: input.args,
			riskLevel: input.riskLevel ?? 'medium',
			source: input.source ?? 'ui',
			...(input.agentId ? { agentId: input.agentId } : {}),
			status: 'pending',
			createdAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
			decidedAt: null
		};
		this.approvals.set(prompt.id, prompt);
		this.persistState();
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
			this.persistState();
			this.emit('APPROVAL_DECIDED', { prompt });
			return prompt;
		}
		prompt.status = decision;
		prompt.decidedAt = new Date().toISOString();
		this.persistState();
		this.emit('APPROVAL_DECIDED', { prompt });
		return prompt;
	}

	/**
	 * Single-use, argument-bound approval consumption.
	 * Verifies actionName + optional agentId + canonical SHA-256 argsDigest + 24h replay guard + expiry,
	 * then immediately marks `consumed` and persists.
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
		if (prompt.status !== 'approved') return { ok: false, reason: 'not_approved', prompt };
		if (Date.parse(prompt.expiresAt) < Date.now()) {
			prompt.status = 'expired';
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

	emitToolEvent(kind: 'TOOL_CALL_START' | 'TOOL_CALL_RESULT', payload: Record<string, unknown>): AgentOsEvent {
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

	getSnapshot(): AgentOsSnapshot {
		const wheelHeld = this.isWheelHeldByOperator();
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
			pendingChoices: this.listPendingChoices(),
			recentReceipts: [...this.receipts],
			messages: [...this.messages]
		};
	}
}
