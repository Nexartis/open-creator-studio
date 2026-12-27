// SPDX-License-Identifier: MIT
import type { RenderCueSheet } from './types';
import { BRIEF_CUTS } from './local-project-brief';
import type { SuppliedCut } from './supplied-master';

export type ReviewSubject = RenderCueSheet | SuppliedCut;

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
	through: string;
	noExpiry: boolean;
	withdrawn: boolean;
}

export const REVIEW_LIMITS = {
	client: 60,
	platform: 80,
	territory: 60,
	reference: 80,
	credit: 120
} as const;

function validText(field: keyof typeof REVIEW_LIMITS, value: string) {
	return value.length <= REVIEW_LIMITS[field] && value.trim().length > 0;
}

function validDate(day: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
	const time = Date.parse(day);
	return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}

export function scopeComplete(scope: ReviewScope, today = new Date().toISOString().slice(0, 10)) {
	const { client, platform, territory, from, until } = scope;
	return Boolean(
		validText('client', client) &&
			validText('platform', platform) &&
			validText('territory', territory) &&
			validDate(from) &&
			validDate(until) &&
			from <= until &&
			until >= today
	);
}

// One entry per occurrence. Music on a voice or effects track still needs a composition check.
export function evidenceRows(sheet: ReviewSubject) {
	if (!('cues' in sheet)) {
		// A supplied file has no trustworthy edit list. Review coverage of the entire file.
		return ['Picture', 'Recording', 'Composition'].map((right) => ({
			key: `master-${right}`,
			track: 'Whole master',
			right,
			startMs: 0,
			endMs: sheet.file.durationMs
		}));
	}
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

export function coversEnd(note: EvidenceNote, until: string) {
	return note.noExpiry || (validDate(note.through) && note.through >= until);
}

export function reviewProgress(
	sheet: ReviewSubject,
	notes: Record<string, EvidenceNote>,
	scope: ReviewScope,
	edits: boolean,
	today?: string
) {
	const rows = evidenceRows(sheet);
	const pending = rows.filter(({ key }) => {
		const note = notes[key];
		return (
			!note ||
			note.withdrawn ||
			!validText('reference', note.reference) ||
			!validText('credit', note.credit) ||
			!coversEnd(note, scope.until)
		);
	});
	const changed =
		'cues' in sheet &&
		sheet.cues.some((cue) => cue.rangeConflict || !['local', 'matched'].includes(cue.sourceCheck));
	const timing =
		'cues' in sheet
			? sheet.plannedMs !== sheet.videoMs || sheet.plannedMs !== sheet.audioMs
			: sheet.file.durationMs !== BRIEF_CUTS[sheet.cut].seconds * 1000;
	return {
		pending,
		changed,
		timing,
		complete:
			rows.length > 0 && scopeComplete(scope, today) && !pending.length && !changed && !timing && edits
	};
}
