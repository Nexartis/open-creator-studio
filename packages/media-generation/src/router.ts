// SPDX-License-Identifier: MIT
// Pure side-effect-free intent router + cost estimator (absorbed from ClipSmith).

import { getClipModel } from './catalog.ts';

export type Intent = 'identity' | 'long' | 'dialogue' | 'cheap' | 'quality';

export const ROUTING: Record<Intent, string> = {
	identity: 'wan-3',
	long: 'seedance-2-5',
	dialogue: 'veo-3-1-fast',
	cheap: 'ltx-2-3-pro',
	quality: 'veo-3-1-fast'
};

const LIVE_FALLBACK: Record<Intent, string[]> = {
	identity: ['wan-3', 'veo-3-1-fast', 'kling-3-pro'],
	long: ['wan-3', 'veo-3-1-fast', 'kling-3-pro'],
	dialogue: ['veo-3-1-fast', 'kling-3-pro', 'ltx-2-3-pro'],
	cheap: ['ltx-2-3-pro', 'wan-3', 'veo-3-1-fast'],
	quality: ['veo-3-1-fast', 'kling-3-pro', 'ltx-2-3-pro']
};

function isUsable(id: string, onlyLive: boolean): boolean {
	const model = getClipModel(id);
	if (!model) return false;
	return onlyLive ? model.status === 'live' : true;
}

export function chooseModel(intent: Intent, opts?: { onlyLive?: boolean }): string {
	const onlyLive = opts?.onlyLive ?? false;
	const preferred = ROUTING[intent];
	if (isUsable(preferred, onlyLive)) return preferred;

	for (const candidate of LIVE_FALLBACK[intent]) {
		if (isUsable(candidate, onlyLive)) return candidate;
	}

	return LIVE_FALLBACK.identity.find((id) => isUsable(id, onlyLive)) ?? preferred;
}

const USD_PER_SECOND: Record<string, number> = {
	'kling-3-pro': 0.35,
	'veo-3-1-fast': 0.4,
	'wan-3': 0.1,
	'ltx-2-3-pro': 0.15
};

const DEFAULT_USD_PER_SECOND = 0.5;

function clampDuration(durationSec: number): number {
	if (!Number.isFinite(durationSec)) return 1;
	return Math.min(60, Math.max(1, durationSec));
}

export function estimateCost(modelId: string, durationSec: number): { usd: number; basis: string } {
	const rate = USD_PER_SECOND[modelId] ?? DEFAULT_USD_PER_SECOND;
	return { usd: Number((rate * clampDuration(durationSec)).toFixed(4)), basis: 'estimate/hint' };
}

export function routeJob(input: {
	intent?: Intent;
	modelId?: string;
	durationSec?: number;
	onlyLive?: boolean;
}): { modelId: string; reason: string; estimate: { usd: number; basis: string } } {
	const durationSec = input.durationSec ?? 5;

	if (input.modelId) {
		return {
			modelId: input.modelId,
			reason: `explicit model:${input.modelId}`,
			estimate: estimateCost(input.modelId, durationSec)
		};
	}

	const intent: Intent = input.intent ?? 'quality';
	const modelId = chooseModel(intent, { onlyLive: input.onlyLive });
	const preferred = ROUTING[intent];
	const reason =
		modelId === preferred
			? `intent:${intent}`
			: `intent:${intent} (fallback from planned ${preferred})`;

	return { modelId, reason, estimate: estimateCost(modelId, durationSec) };
}
