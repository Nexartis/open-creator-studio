// SPDX-License-Identifier: MIT
// Browser-safe operator telemetry collector tracking [data-oaei-target] & [data-oaei-item-id]
// while strictly ignoring any DOM subtree marked [data-oaei-ignore="true"].

import type { OperatorTelemetry } from './types.ts';

export interface TelemetryControllerOptions {
	onEmit: (telemetry: OperatorTelemetry) => void;
	onHumanActivity?: (source: 'pointer' | 'keyboard' | 'focus') => void;
	throttleMs?: number;
	initialContext?: {
		station?: string;
		projectId?: string | null;
		sceneId?: string | null;
	};
}

export interface OperatorTelemetryController {
	start(): void;
	stop(): void;
	setContext(ctx: { station?: string; projectId?: string | null; sceneId?: string | null }): void;
	emitNow(): OperatorTelemetry;
}

export function resolveOaeiTargetFromNode(node: EventTarget | null): {
	ignored: boolean;
	target: string | null;
	itemId: string | null;
} {
	if (!node || typeof (node as Element).closest !== 'function') {
		return { ignored: false, target: null, itemId: null };
	}
	const el = node as Element;
	if (el.closest('[data-oaei-ignore="true"]')) {
		return { ignored: true, target: null, itemId: null };
	}
	const targetEl = el.closest('[data-oaei-target]');
	const itemEl = el.closest('[data-oaei-item-id]');
	return {
		ignored: false,
		target: targetEl?.getAttribute('data-oaei-target') ?? null,
		itemId: itemEl?.getAttribute('data-oaei-item-id') ?? null
	};
}

export function createOperatorTelemetryController(
	options: TelemetryControllerOptions
): OperatorTelemetryController {
	const throttleMs = Math.max(50, options.throttleMs ?? 180);
	let active = false;
	let lastEmitMs = 0;
	let pendingTimer: ReturnType<typeof setTimeout> | null = null;

	const state: OperatorTelemetry = {
		station: options.initialContext?.station ?? 'lab',
		projectId: options.initialContext?.projectId ?? null,
		sceneId: options.initialContext?.sceneId ?? null,
		focusedTarget: null,
		focusedItemId: null,
		pointerX: null,
		pointerY: null,
		viewportWidth: typeof window !== 'undefined' ? window.innerWidth : null,
		viewportHeight: typeof window !== 'undefined' ? window.innerHeight : null,
		operatorActive: true,
		timestamp: new Date().toISOString()
	};

	const emitNow = (): OperatorTelemetry => {
		if (pendingTimer !== null) {
			clearTimeout(pendingTimer);
			pendingTimer = null;
		}
		lastEmitMs = Date.now();
		state.timestamp = new Date().toISOString();
		if (typeof window !== 'undefined') {
			state.viewportWidth = window.innerWidth;
			state.viewportHeight = window.innerHeight;
		}
		const snapshot = { ...state };
		options.onEmit(snapshot);
		return snapshot;
	};

	const scheduleEmit = () => {
		const elapsed = Date.now() - lastEmitMs;
		if (elapsed >= throttleMs) {
			emitNow();
			return;
		}
		if (pendingTimer === null) {
			pendingTimer = setTimeout(() => {
				pendingTimer = null;
				emitNow();
			}, throttleMs - elapsed);
		}
	};

	const onPointerMove = (e: PointerEvent) => {
		const resolved = resolveOaeiTargetFromNode(e.target);
		if (resolved.ignored) return;
		state.pointerX = Math.round(e.clientX);
		state.pointerY = Math.round(e.clientY);
		if (resolved.target) state.focusedTarget = resolved.target;
		if (resolved.itemId !== null) state.focusedItemId = resolved.itemId;
		state.operatorActive = true;
		scheduleEmit();
	};

	const onPointerDown = (e: PointerEvent) => {
		const resolved = resolveOaeiTargetFromNode(e.target);
		if (resolved.ignored) return;
		state.pointerX = Math.round(e.clientX);
		state.pointerY = Math.round(e.clientY);
		state.focusedTarget = resolved.target;
		state.focusedItemId = resolved.itemId;
		state.operatorActive = true;
		options.onHumanActivity?.('pointer');
		scheduleEmit();
	};

	const onFocusIn = (e: FocusEvent) => {
		const resolved = resolveOaeiTargetFromNode(e.target);
		if (resolved.ignored) return;
		state.focusedTarget = resolved.target;
		state.focusedItemId = resolved.itemId;
		state.operatorActive = true;
		options.onHumanActivity?.('focus');
		scheduleEmit();
	};

	const onKeyDown = (e: KeyboardEvent) => {
		const resolved = resolveOaeiTargetFromNode(e.target);
		if (resolved.ignored) return;
		state.operatorActive = true;
		options.onHumanActivity?.('keyboard');
		scheduleEmit();
	};

	return {
		start() {
			if (active || typeof document === 'undefined') return;
			active = true;
			document.addEventListener('pointermove', onPointerMove, { passive: true });
			document.addEventListener('pointerdown', onPointerDown, { passive: true });
			document.addEventListener('focusin', onFocusIn, { passive: true });
			document.addEventListener('keydown', onKeyDown, { passive: true });
		},
		stop() {
			if (!active || typeof document === 'undefined') return;
			active = false;
			document.removeEventListener('pointermove', onPointerMove);
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('focusin', onFocusIn);
			document.removeEventListener('keydown', onKeyDown);
			if (pendingTimer !== null) {
				clearTimeout(pendingTimer);
				pendingTimer = null;
			}
		},
		setContext(ctx) {
			if (ctx.station !== undefined) state.station = ctx.station;
			if (ctx.projectId !== undefined) state.projectId = ctx.projectId;
			if (ctx.sceneId !== undefined) state.sceneId = ctx.sceneId;
			scheduleEmit();
		},
		emitNow
	};
}
