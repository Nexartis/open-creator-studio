// SPDX-License-Identifier: MIT
import { computeTotalDuration } from '$lib/studio/timeline-helpers';
import { z } from 'zod';
import { getStudioStore } from '../studio-store';
import type { StudioTimeline } from '$lib/studio/types';

const projectId = z.string().trim().min(1).max(120);
const seconds = z.number().min(0).max(86400);
const revision = z.number().int().positive();
const clipId = z.string().min(1).max(80);
const selection = z.strictObject({
	projectId,
	revision,
	startSeconds: seconds,
	endSeconds: seconds,
	clipId: clipId.optional()
});
export type EditorContext = z.infer<typeof selection>;

function read(project: string) {
	const store = getStudioStore();
	if (!store.getProject(project)) throw Error('project_not_found');
	return store.getTimeline(project, { initialize: false });
}
const duration = (t: StudioTimeline) =>
	[...t.videoClips, ...t.audioClips].reduce(
		(last, c) => Math.max(last, c.startSeconds + c.durationSeconds),
		0
	);

export function checkedSelection(raw: unknown): EditorContext | null {
	const parsed = selection.safeParse(raw);
	if (!parsed.success) return null;
	const s = parsed.data;
	if (s.endSeconds < s.startSeconds) return null;
	const t = read(s.projectId);
	if (t.revision !== s.revision || s.endSeconds > computeTotalDuration(t)) return null;
	if (s.clipId && ![...t.videoClips, ...t.audioClips].some((c) => c.id === s.clipId)) return null;
	return s;
}

export function selectedAudio(s: EditorContext) {
	const t = read(s.projectId);
	if (t.revision !== s.revision) return null;
	const clip = t.audioClips.find((c) => c.id === s.clipId);
	return clip ? { id: clip.id, label: clip.label, muted: clip.muted } : null;
}

export const inspectSchema = z.strictObject({
	projectId,
	startSeconds: seconds.optional(),
	endSeconds: seconds.optional(),
	offset: z.number().int().min(0).max(1000).default(0),
	limit: z.number().int().min(1).max(60).default(20)
});
export function inspectTimeline(args: z.infer<typeof inspectSchema>) {
	const t = read(args.projectId);
	const from = args.startSeconds ?? 0,
		to = args.endSeconds ?? Infinity;
	if (to < from) throw Error('invalid_timeline_range');
	const all = [...t.videoClips, ...t.audioClips]
		.filter(
			(c) =>
				c.startSeconds + c.durationSeconds > from &&
				(from === to ? c.startSeconds <= to : c.startSeconds < to)
		)
		.sort((a, b) => a.startSeconds - b.startSeconds);
	const clips = all.slice(args.offset, args.offset + args.limit).map((c) => ({
		id: c.id,
		label: c.label,
		startSeconds: c.startSeconds,
		durationSeconds: c.durationSeconds,
		trimStartSeconds: c.trimStartSeconds ?? 0,
		...('bus' in c
			? {
					track: c.bus,
					gainDb: c.gainDb,
					muted: c.muted,
					fadeInSeconds: c.fadeInSeconds,
					fadeOutSeconds: c.fadeOutSeconds
				}
			: {
					track: 'video',
					kind: c.kind,
					transitionIn: c.transitionIn,
					caption: c.caption,
					captionStyle: c.captionStyle,
					fx: c.fx,
					speed: c.speed
				})
	}));
	return {
		projectId: t.projectId,
		revision: t.revision,
		bpm: t.bpm,
		fps: t.fps,
		width: t.width,
		height: t.height,
		durationSeconds: duration(t),
		total: all.length,
		clips,
		nextOffset: args.offset + clips.length < all.length ? args.offset + clips.length : null
	};
}

export const sketchSchema = z.strictObject({
	projectId,
	idea: z.string().trim().max(500).optional(),
	startSeconds: seconds.default(0),
	endSeconds: seconds.optional(),
	shots: z.number().int().min(1).max(12).default(3)
});
const moves = [
	[
		'Establish',
		'Open wide on the setting and introduce a color motif.',
		'Let the ambience lead into the first downbeat.'
	],
	[
		'Reveal',
		'Track the subject at eye level and reveal a second plane of motion.',
		'Bring the lead instrument forward.'
	],
	[
		'Detail',
		'Cut tight on one texture or gesture, matching the direction of motion.',
		'Isolate a percussive accent.'
	],
	['Reverse', 'Cross to a reverse angle and shift the light.', 'Hold the vocal through the cut.'],
	[
		'Release',
		'Pull back to a silhouette and return to the opening color.',
		'Leave a short tail for the next phrase.'
	]
];
export function sketchStoryboard(args: z.infer<typeof sketchSchema>) {
	const t = read(args.projectId);
	const first = args.startSeconds;
	const beat = 60 / t.bpm;
	const end = args.endSeconds ?? first + args.shots * 8 * beat;
	if (end - first < args.shots / t.fps || end > 86400) throw Error('range_too_short_or_out_of_bounds');
	const span = end - first;
	const wholeBeats = Math.floor(span / beat + 1e-7);
	const boundary = (i: number) =>
		Number(
			(i === args.shots
				? end
				: first +
					(wholeBeats >= args.shots
						? Math.round((wholeBeats * i) / args.shots) * beat
						: (i * span) / args.shots)
			).toFixed(4)
		);
	const shots = Array.from({ length: args.shots }, (_, i) => {
		const [label, visual, audio] = moves[i === 0 ? 0 : i === args.shots - 1 ? 4 : 1 + ((i - 1) % 3)];
		const startSeconds = boundary(i),
			endSeconds = boundary(i + 1);
		const clip = t.videoClips.find(
			(c) => c.startSeconds < endSeconds && c.startSeconds + c.durationSeconds > startSeconds
		);
		return {
			startSeconds,
			endSeconds,
			label,
			visual: args.idea ? args.idea + ' — ' + visual : visual,
			audio,
			clipId: clip?.id
		};
	});
	return { projectId: t.projectId, revision: t.revision, bpm: t.bpm, proposalOnly: true, shots };
}

const edit = z.strictObject({
	clipId,
	label: z.string().trim().min(1).max(160).optional(),
	gainDb: z.number().min(-60).max(12).optional(),
	muted: z.boolean().optional(),
	fadeInSeconds: z.number().min(0).max(3).optional(),
	fadeOutSeconds: z.number().min(0).max(3).optional(),
	caption: z.string().max(240).optional(),
	captionStyle: z.enum(['none', 'impact', 'hud', 'lyric']).optional(),
	fx: z.enum(['clean', 'beat-zoom', 'neon-grade', 'glitch-rgb']).optional(),
	transitionIn: z.enum(['cut', 'fade', 'flash']).optional()
});
export const editSchema = z.strictObject({
	projectId,
	expectedRevision: revision,
	edits: z.array(edit).min(1).max(12)
});
export function applyTimelineEdits({ projectId, expectedRevision, edits }: z.infer<typeof editSchema>) {
	const store = getStudioStore();
	return store.runTransaction(() => {
		const t = read(projectId);
		if (expectedRevision !== t.revision) throw Error('timeline_revision_conflict');
		const next = structuredClone(t);
		const seen = new Set<string>();
		for (const { clipId, ...patch } of edits) {
			if (seen.has(clipId) || !Object.keys(patch).length) throw Error('duplicate_or_empty_edit');
			seen.add(clipId);
			const targets = [...next.videoClips, ...next.audioClips].filter((c) => c.id === clipId);
			if (targets.length !== 1) throw Error('missing_or_ambiguous_clip');
			const c = targets[0];
			const audio = 'bus' in c;
			const allowed = audio
				? ['gainDb', 'muted', 'fadeInSeconds', 'fadeOutSeconds']
				: ['caption', 'captionStyle', 'fx', 'transitionIn'];
			if (Object.keys(patch).some((k) => k !== 'label' && !allowed.includes(k)))
				throw Error('edit_track_mismatch');
			if (
				audio &&
				((patch.fadeInSeconds ?? 0) > c.durationSeconds || (patch.fadeOutSeconds ?? 0) > c.durationSeconds)
			)
				throw Error('fade_exceeds_clip');
			Object.assign(c, patch);
		}
		const saved = store.saveTimeline({ ...next, lastMasterPath: null }, { expectedRevision });
		store.appendProjectEvent({
			projectId,
			entityKind: 'timeline',
			action: 'update',
			revision: saved.revision!,
			payload: saved,
			inverse: t
		});
		return { projectId, revision: saved.revision, updated: [...seen], renderRequired: true };
	});
}
