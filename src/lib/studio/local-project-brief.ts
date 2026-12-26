// SPDX-License-Identifier: MIT
import { z } from 'zod';

// These are local editorial prompts. An imported document cannot supply instructions,
// rights, recipients or authority to an agent, the editor, or a connected service.
export const BRIEF_CUTS = {
	wish: {
		title: 'Birthday card',
		seconds: 6,
		product: 'wish',
		guidance: 'Use a consenting adult’s chosen nickname. Keep dates, age, links and photos out of the cut.'
	},
	open: {
		title: 'Series opener',
		seconds: 6,
		product: 'series',
		guidance: 'Introduce the sponsor with a cleared logo. Avoid implying an artist endorsement.'
	},
	close: {
		title: 'Closing spot',
		seconds: 15,
		product: 'series',
		guidance: 'End with one clear message between videos. Prepare the opener as a separate cut.'
	}
} as const;

export type BriefCut = keyof typeof BRIEF_CUTS;
export const BRIEF_BYTE_LIMIT = 16 * 1024;

export const briefEnvelope = z.strictObject({
	schema: z.literal('ch01.production-brief/v1'),
	channel: z.literal('CH01'),
	cut: z.enum(['wish', 'open', 'close']),
	name: z.string().trim().min(1).max(100),
	seconds: z.union([z.literal(6), z.literal(15)]),
	product: z.enum(['wish', 'series']),
	brief: z.string().trim().min(1).max(2048),
	disclosure: z.string().trim().min(1).max(2048),
	purpose: z.literal('local rehearsal'),
	approval: z.literal('required'),
	upload: z.literal(false)
});

// Return only a closed-set template key. Free text is discarded even for a valid document.
export async function readLocalBrief(file: Blob): Promise<BriefCut | null> {
	if (!file.size || file.size > BRIEF_BYTE_LIMIT) return null;
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
		const result = briefEnvelope.safeParse(JSON.parse(text));
		if (!result.success) return null;
		const { cut, product, seconds } = result.data;
		const preset = BRIEF_CUTS[cut];
		return preset.product === product && preset.seconds === seconds ? cut : null;
	} catch {
		return null;
	}
}
