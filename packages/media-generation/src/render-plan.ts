// SPDX-License-Identifier: MIT
// Pure batch shot planner (absorbed from ClipSmith).

import type { Intent } from './router.ts';

export interface ShotSpec {
	board?: string;
	prompt: string;
	intent?: Intent;
	modelId?: string;
	duration?: number;
	resolution?: string;
	aspect?: string;
	startImage?: string;
	endImage?: string;
	refs?: string[];
	audioUrl?: string;
	negative?: string;
	seed?: number;
}

export const DEFAULT_MODEL_ID = 'ltx-2-3-pro';

export type RenderPlan =
	| { ok: true; shots: ShotSpec[]; defaultModelId: string }
	| { ok: false; class: string; message: string };

export function planRender(input: { shots?: ShotSpec[] } | ShotSpec[]): RenderPlan {
	const shots: ShotSpec[] = Array.isArray(input) ? input : (input?.shots ?? []);

	if (shots.length === 0) {
		return { ok: false, class: 'no_shots', message: 'At least one shot is required.' };
	}

	for (let i = 0; i < shots.length; i++) {
		const shot = shots[i];
		const prompt = shot && typeof shot.prompt === 'string' ? shot.prompt.trim() : '';
		if (!prompt) {
			return {
				ok: false,
				class: 'shot_prompt_required',
				message: `Shot ${i + 1} is missing a prompt.`
			};
		}
	}

	const planned = shots.map((shot) => ({
		...shot,
		modelId: shot.modelId ?? DEFAULT_MODEL_ID
	}));

	return { ok: true, shots: planned, defaultModelId: planned[0].modelId as string };
}
