// SPDX-License-Identifier: MIT
import { SPOKEN_EDU_PROFILE } from '@open-creator-studio/media-engine/loudness';
import { z } from 'zod';
import { BRIEF_BYTE_LIMIT, BRIEF_CUTS, type BriefCut } from './local-project-brief';
import { measurements, sameMaster, type MasterMeasurements } from './supplied-master';
import type { ReviewSubject } from './rights-review';

// The source of a measurement is never authority to use a master.
export const measurementReport = z.strictObject({
	schema: z.literal('studio.sponsor-measurement/v1'),
	master: measurements,
	integratedLufs: z.number().finite().nullable(),
	truePeakDbtp: z.number().finite().nullable()
});
export type SponsorMeasurement = z.infer<typeof measurementReport>;
export type ReadMeasurement =
	{ status: 'match'; report: SponsorMeasurement } | { status: 'invalid' | 'different-file' };

export async function readMeasurement(input: Blob, actual: MasterMeasurements): Promise<ReadMeasurement> {
	if (!input.size || input.size > BRIEF_BYTE_LIMIT) return { status: 'invalid' };
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer());
		const report = measurementReport.parse(JSON.parse(text));
		return sameMaster(report.master, actual) ? { status: 'match', report } : { status: 'different-file' };
	} catch {
		return { status: 'invalid' };
	}
}

export function assessMaster(sheet: ReviewSubject, cut: BriefCut | '', report?: SponsorMeasurement) {
	const rendered = 'cues' in sheet;
	const duration = cut && BRIEF_CUTS[cut].seconds * 1000;
	const timing = Boolean(
		duration &&
			(rendered
				? sheet.plannedMs === duration && sheet.videoMs === duration && sheet.audioMs === duration
				: cut === sheet.cut && sheet.file.durationMs === duration)
	);
	const parsed = measurementReport.safeParse(report);
	const exact =
		parsed.success &&
		(rendered
			? parsed.data.master.sha256 === sheet.sha256 && parsed.data.master.durationMs === sheet.videoMs
			: sameMaster(parsed.data.master, sheet.file));
	const levels = parsed.success && exact ? parsed.data : undefined;
	const loudness = levels?.integratedLufs ?? null;
	const peak = levels?.truePeakDbtp ?? null;
	const { targetLufs, toleranceLu, maxTruePeakDbtp } = SPOKEN_EDU_PROFILE;
	const loudnessOk = loudness !== null && Math.abs(loudness - targetLufs) <= toleranceLu;
	const peakOk = peak !== null && peak <= maxTruePeakDbtp;
	return { timing, loudness, peak, loudnessOk, peakOk, inRange: timing && loudnessOk && peakOk };
}
