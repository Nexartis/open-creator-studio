// SPDX-License-Identifier: MIT
import type { RenderCueSheet } from './types';

export interface ReviewScope {
	client: string;
	platform: string;
	territory: string;
	from: string;
	until: string;
}

export interface EvidenceNote {
	reference: string;
	credit: string;
	withdrawn: boolean;
}

function validDate(day: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
	const time = Date.parse(day);
	return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}

export function scopeComplete(scope: ReviewScope, today = new Date().toISOString().slice(0, 10)) {
	const { client, platform, territory, from, until } = scope;
	return Boolean(
		client.trim() &&
			platform.trim() &&
			territory.trim() &&
			validDate(from) &&
			validDate(until) &&
			from <= until &&
			until >= today
	);
}

// One entry per occurrence. Music on a voice or effects track still needs a composition check.
export function evidenceRows(sheet: RenderCueSheet) {
	return sheet.cues.flatMap((cue, i) => {
		const picture = cue.lane === 'image' || cue.lane === 'video';
		const rights = picture ? ['Picture'] : ['Recording', 'Composition'];
		const track = cue.lane === 'generated' ? 'Generated bed' : `${cue.lane} ${cue.index + 1}`;
		return rights.map((right) => ({
			key: `${i}-${right}`,
			track,
			right,
			startMs: cue.startMs,
			endMs: cue.endMs
		}));
	});
}

export function reviewProgress(
	sheet: RenderCueSheet,
	notes: Record<string, EvidenceNote>,
	scope: ReviewScope,
	edits: boolean,
	today?: string
) {
	const rows = evidenceRows(sheet);
	const pending = rows.filter(({ key }) => {
		const note = notes[key];
		return !note || note.withdrawn || !note.reference.trim() || !note.credit.trim();
	});
	const changed = sheet.cues.some(
		(cue) => cue.rangeConflict || !['local', 'matched'].includes(cue.sourceCheck)
	);
	const timing = sheet.plannedMs !== sheet.videoMs || sheet.plannedMs !== sheet.audioMs;
	return {
		pending,
		changed,
		timing,
		complete:
			rows.length > 0 && scopeComplete(scope, today) && !pending.length && !changed && !timing && edits
	};
}
