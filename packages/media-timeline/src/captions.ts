// SPDX-License-Identifier: MIT
// Multilingual (EN/ES) chapter metadata and WebVTT (.vtt) / SubRip (.srt) caption export helpers.

export interface TimelineChapter {
	title: string;
	startMs: number;
	endMs: number;
	moduleType?: string;
	language?: string;
}

export interface TimelineCaptionCue {
	startMs: number;
	endMs: number;
	text: string;
	language?: string;
	speaker?: string;
}

function pad2(n: number): string {
	return String(Math.floor(n)).padStart(2, '0');
}

function pad3(n: number): string {
	return String(Math.floor(n)).padStart(3, '0');
}

function splitMs(rawMs: number): { hours: number; minutes: number; seconds: number; millis: number } {
	const clamped = Math.max(0, Math.round(rawMs));
	const hours = Math.floor(clamped / 3_600_000);
	const minutes = Math.floor((clamped % 3_600_000) / 60_000);
	const seconds = Math.floor((clamped % 60_000) / 1_000);
	const millis = clamped % 1_000;
	return { hours, minutes, seconds, millis };
}

export function formatVttTimestamp(ms: number): string {
	const { hours, minutes, seconds, millis } = splitMs(ms);
	return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
}

export function formatSrtTimestamp(ms: number): string {
	const { hours, minutes, seconds, millis } = splitMs(ms);
	return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
}

function sanitizeCueText(raw: string): string {
	return raw
		.replace(/\r\n?/g, '\n')
		.replaceAll('-->', '->')
		.replace(/\n{2,}/g, '\n')
		.trim();
}

function normalizeLangTag(lang?: string): string | null {
	if (!lang?.trim()) return null;
	return lang.trim().toLowerCase().split(/[-_]/)[0] || null;
}

export function normalizeTimelineChapters(chapters: readonly TimelineChapter[] | undefined): TimelineChapter[] {
	if (!Array.isArray(chapters) || chapters.length === 0) return [];
	const normalized: TimelineChapter[] = [];
	for (const ch of chapters) {
		if (!ch || typeof ch.title !== 'string') continue;
		const title = ch.title.trim();
		if (!title) continue;
		if (!Number.isFinite(ch.startMs) || !Number.isFinite(ch.endMs)) continue;
		const startMs = Math.max(0, Math.round(ch.startMs));
		const endMs = Math.max(startMs + 1, Math.round(ch.endMs));
		normalized.push({
			title,
			startMs,
			endMs,
			...(ch.moduleType?.trim() ? { moduleType: ch.moduleType.trim() } : {}),
			...(ch.language?.trim() ? { language: ch.language.trim() } : {})
		});
	}
	return normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function normalizeCaptionCues(
	cues: readonly TimelineCaptionCue[],
	language?: string
): TimelineCaptionCue[] {
	const targetLang = normalizeLangTag(language);
	const valid: TimelineCaptionCue[] = [];
	for (const cue of cues) {
		if (!cue || typeof cue.text !== 'string') continue;
		if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs)) continue;
		const cueLang = normalizeLangTag(cue.language);
		if (targetLang && cueLang && cueLang !== targetLang) continue;
		const text = sanitizeCueText(cue.text);
		if (!text) continue;
		const startMs = Math.max(0, Math.round(cue.startMs));
		const endMs = Math.max(startMs + 100, Math.round(cue.endMs));
		valid.push({
			startMs,
			endMs,
			text,
			...(cue.language?.trim() ? { language: cue.language.trim() } : {}),
			...(cue.speaker?.trim() ? { speaker: cue.speaker.trim() } : {})
		});
	}
	return valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function exportCaptionsToVtt(
	cues: readonly TimelineCaptionCue[],
	options?: { language?: string; title?: string }
): string {
	const normalized = normalizeCaptionCues(cues, options?.language);
	const headerLines = ['WEBVTT'];
	const lang = options?.language?.trim();
	if (lang) {
		headerLines.push(`Language: ${lang}`);
	}
	if (options?.title?.trim()) {
		headerLines.push(`Note: ${options.title.trim().replace(/[\r\n]+/g, ' ')}`);
	}
	const blocks = normalized.map((cue, idx) => {
		const speakerPrefix = cue.speaker ? `<v ${cue.speaker}>` : '';
		return `${idx + 1}\n${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(cue.endMs)}\n${speakerPrefix}${cue.text}`;
	});
	return blocks.length > 0 ? `${headerLines.join('\n')}\n\n${blocks.join('\n\n')}\n` : `${headerLines.join('\n')}\n\n`;
}

export function exportCaptionsToSrt(
	cues: readonly TimelineCaptionCue[],
	options?: { language?: string }
): string {
	const normalized = normalizeCaptionCues(cues, options?.language);
	const blocks = normalized.map((cue, idx) => {
		const text = cue.speaker ? `[${cue.speaker}] ${cue.text}` : cue.text;
		return `${idx + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${text}`;
	});
	return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

export function buildFfmetadataChapters(chapters: readonly TimelineChapter[], title?: string): string {
	const normalized = normalizeTimelineChapters(chapters);
	const lines = [';FFMETADATA1'];
	if (title?.trim()) {
		lines.push(`title=${title.trim().replace(/[\r\n]+/g, ' ')}`);
	}
	for (const ch of normalized) {
		lines.push(
			'[CHAPTER]',
			'TIMEBASE=1/1000',
			`START=${ch.startMs}`,
			`END=${ch.endMs}`,
			`title=${ch.title.replace(/[\r\n]+/g, ' ')}`
		);
	}
	return `${lines.join('\n')}\n`;
}
