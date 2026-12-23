// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { buildProviderInput, cloudOperations } from '@open-creator-studio/media-generation';

it('maps every enabled fal preset to its reviewed image, duration and output fields', () => {
	const cases: Record<string, unknown[]> = {
		'kling-3-pro': ['start_image_url', '3'],
		'veo-3-1-fast': ['image_url', '4s', '16:9', '720p'],
		'wan-3': ['start_image_url', 2, '16:9', '480p'],
		'ltx-2-3-pro': ['image_url', 6, '16:9', '1080p'],
		'fal-kling-o3-std': ['image_url', '5'],
		'fal-kling-26-pro': ['start_image_url', '5'],
		'fal-kling-25-turbo': ['image_url', '5'],
		'fal-kling-21-master': ['image_url', '5'],
		'fal-kling-16-pro': ['image_url', '5', '16:9'],
		'fal-seedance-1-pro': ['image_url', '5', '16:9', '720p'],
		'fal-hailuo-23': ['image_url', '6'],
		'fal-hailuo-02': ['image_url', '6', undefined, '768P'],
		'fal-minimax-live': ['image_url'],
		'fal-wan-22-a14b': ['image_url', undefined, '16:9', '480p'],
		'fal-wan-25-preview': ['image_url', '5', undefined, '480p'],
		'fal-pixverse-v6': ['image_url', 5, undefined, '720p'],
		'fal-ovi-i2v': ['image_url']
	};
	const models = cloudOperations.filter((m) => m.provider === 'fal' && !m.blocked);
	expect(models.map((m) => m.id).sort()).toEqual(Object.keys(cases).sort());
	for (const model of models) {
		const [field, duration, aspect, resolution] = cases[model.id];
		const payload = buildProviderInput(
			{
				prompt: 'move',
				startImage: 'frame',
				duration: model.durations[0],
				aspect: model.aspects[0],
				resolution: model.resolutions[0]
			},
			model.id
		);
		expect(payload, model.id).toStrictEqual({
			prompt: 'move',
			[String(field)]: 'frame',
			...(duration ? { duration } : {}),
			...(aspect ? { aspect_ratio: aspect } : {}),
			...(resolution ? { resolution } : {})
		});
	}
});
