// SPDX-License-Identifier: MIT
// OpenTimelineIO (OTIO v1) JSON interchange serializer and importer for Open Creator Studio.
// Interoperates with DaVinci Resolve, Adobe Premiere, Kdenlive, and Python opentimelineio.

import {
	normalizeCaptionCues,
	normalizeTimelineChapters,
	type TimelineCaptionCue,
	type TimelineChapter
} from './captions.ts';

export type { TimelineCaptionCue, TimelineChapter };

export interface OtioRationalTime {
	OTIO_SCHEMA: 'RationalTime.1';
	value: number;
	rate: number;
}

export interface OtioTimeRange {
	OTIO_SCHEMA: 'TimeRange.1';
	start_time: OtioRationalTime;
	duration: OtioRationalTime;
}

export interface OtioExternalReference {
	OTIO_SCHEMA: 'ExternalReference.1';
	name: string;
	target_url: string;
	available_range?: OtioTimeRange | null;
	metadata: Record<string, unknown>;
}

export interface OtioClip {
	OTIO_SCHEMA: 'Clip.2';
	name: string;
	source_range: OtioTimeRange;
	media_reference: OtioExternalReference;
	metadata: Record<string, unknown>;
}

export interface OtioGap {
	OTIO_SCHEMA: 'Gap.1';
	name: string;
	source_range: OtioTimeRange;
	metadata: Record<string, unknown>;
}

export interface OtioTrack {
	OTIO_SCHEMA: 'Track.1';
	name: string;
	kind: 'Video' | 'Audio';
	children: Array<OtioClip | OtioGap>;
	metadata: Record<string, unknown>;
}

export interface OtioStack {
	OTIO_SCHEMA: 'Stack.1';
	name: string;
	children: OtioTrack[];
	metadata: Record<string, unknown>;
}

export interface OtioTimeline {
	OTIO_SCHEMA: 'Timeline.1';
	name: string;
	global_start_time: OtioRationalTime;
	tracks: OtioStack;
	metadata: Record<string, unknown>;
}

export interface PortableVideoClip {
	id: string;
	label: string;
	sourcePath: string;
	kind: 'video' | 'image';
	startSeconds: number;
	durationSeconds: number;
	trimStartSeconds?: number;
	speed?: number;
	fx?: string;
	transitionIn: string;
	caption: string;
	subcaption?: string;
	captionStyle?: string;
}

export interface PortableAudioClip {
	id: string;
	bus: 'music' | 'voice' | 'sfx';
	label: string;
	sourcePath: string;
	startSeconds: number;
	durationSeconds: number;
	trimStartSeconds?: number;
	gainDb: number;
	fadeInSeconds?: number;
	fadeOutSeconds?: number;
	muted: boolean;
}

export interface PortableTimeline {
	id: string;
	projectId: string;
	bpm: number;
	fps: number;
	width: number;
	height: number;
	targetLufs: number;
	shaderPreset?: string | null;
	videoClips: PortableVideoClip[];
	audioClips: PortableAudioClip[];
	chapters?: TimelineChapter[];
	captionCues?: TimelineCaptionCue[];
	lastMasterPath: string | null;
	updatedAt: string;
}

export function extractCaptionCuesFromTimeline(
	timeline: Pick<PortableTimeline, 'videoClips' | 'captionCues'>,
	language?: string
): TimelineCaptionCue[] {
	if (Array.isArray(timeline.captionCues) && timeline.captionCues.length > 0) {
		return normalizeCaptionCues(timeline.captionCues, language);
	}
	const derived: TimelineCaptionCue[] = [];
	for (const clip of timeline.videoClips) {
		const text = clip.caption?.trim();
		if (!text) continue;
		const startMs = Math.max(0, Math.round(clip.startSeconds * 1000));
		const endMs = startMs + Math.max(100, Math.round(clip.durationSeconds * 1000));
		derived.push({
			startMs,
			endMs,
			text: clip.subcaption?.trim() ? `${text}\n${clip.subcaption.trim()}` : text
		});
	}
	return normalizeCaptionCues(derived, language);
}

export function rationalTime(seconds: number, rate: number): OtioRationalTime {
	const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 30;
	const safeSec = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
	return {
		OTIO_SCHEMA: 'RationalTime.1',
		value: Number((safeSec * safeRate).toFixed(4)),
		rate: safeRate
	};
}

export function rationalTimeToSeconds(rt: OtioRationalTime | undefined | null): number {
	if (!rt || !Number.isFinite(rt.value) || !Number.isFinite(rt.rate) || rt.rate <= 0) return 0;
	return Math.max(0, Number((rt.value / rt.rate).toFixed(4)));
}

function buildTrackChildren<T extends { startSeconds: number; durationSeconds: number }>(
	clips: readonly T[],
	fps: number,
	toClip: (clip: T) => OtioClip
): Array<OtioClip | OtioGap> {
	const sorted = [...clips].sort((a, b) => a.startSeconds - b.startSeconds);
	const children: Array<OtioClip | OtioGap> = [];
	let cursor = 0;

	for (const clip of sorted) {
		const start = Math.max(0, clip.startSeconds);
		if (start - cursor > 0.005) {
			children.push({
				OTIO_SCHEMA: 'Gap.1',
				name: 'Gap',
				source_range: {
					OTIO_SCHEMA: 'TimeRange.1',
					start_time: rationalTime(0, fps),
					duration: rationalTime(start - cursor, fps)
				},
				metadata: {}
			});
			cursor = start;
		}
		children.push(toClip(clip));
		cursor = Math.max(cursor, start + Math.max(0.1, clip.durationSeconds));
	}
	return children;
}

export function exportTimelineToOtio(timeline: PortableTimeline, name?: string): OtioTimeline {
	const fps = Math.max(12, Math.min(120, Math.round(timeline.fps || 30)));

	const videoTrack: OtioTrack = {
		OTIO_SCHEMA: 'Track.1',
		name: 'V1 Main Video',
		kind: 'Video',
		metadata: { openCreatorStudio: { role: 'primary-video' } },
		children: buildTrackChildren(timeline.videoClips, fps, (c) => ({
			OTIO_SCHEMA: 'Clip.2',
			name: c.label || c.id,
			source_range: {
				OTIO_SCHEMA: 'TimeRange.1',
				start_time: rationalTime(c.trimStartSeconds ?? 0, fps),
				duration: rationalTime(c.durationSeconds, fps)
			},
			media_reference: {
				OTIO_SCHEMA: 'ExternalReference.1',
				name: c.label || c.id,
				target_url: c.sourcePath,
				metadata: {}
			},
			metadata: {
				openCreatorStudio: {
					id: c.id,
					kind: c.kind,
					startSeconds: c.startSeconds,
					speed: c.speed ?? 1,
					fx: c.fx ?? 'clean',
					transitionIn: c.transitionIn ?? 'cut',
					caption: c.caption ?? '',
					subcaption: c.subcaption,
					captionStyle: c.captionStyle ?? 'none'
				}
			}
		}))
	};

	const audioBuses: Array<'music' | 'voice' | 'sfx'> = ['music', 'voice', 'sfx'];
	const audioTracks: OtioTrack[] = audioBuses.map((bus, idx) => ({
		OTIO_SCHEMA: 'Track.1',
		name: `A${idx + 1} ${bus.toUpperCase()}`,
		kind: 'Audio',
		metadata: { openCreatorStudio: { bus } },
		children: buildTrackChildren(
			timeline.audioClips.filter((a) => a.bus === bus),
			fps,
			(a) => ({
				OTIO_SCHEMA: 'Clip.2',
				name: a.label || a.id,
				source_range: {
					OTIO_SCHEMA: 'TimeRange.1',
					start_time: rationalTime(a.trimStartSeconds ?? 0, fps),
					duration: rationalTime(a.durationSeconds, fps)
				},
				media_reference: {
					OTIO_SCHEMA: 'ExternalReference.1',
					name: a.label || a.id,
					target_url: a.sourcePath,
					metadata: {}
				},
				metadata: {
					openCreatorStudio: {
						id: a.id,
						bus: a.bus,
						startSeconds: a.startSeconds,
						gainDb: a.gainDb,
						fadeInSeconds: a.fadeInSeconds ?? 0,
						fadeOutSeconds: a.fadeOutSeconds ?? 0,
						muted: a.muted
					}
				}
			})
		)
	}));

	return {
		OTIO_SCHEMA: 'Timeline.1',
		name: name || timeline.id,
		global_start_time: rationalTime(0, fps),
		tracks: {
			OTIO_SCHEMA: 'Stack.1',
			name: 'Tracks',
			children: [videoTrack, ...audioTracks],
			metadata: {}
		},
		metadata: {
			openCreatorStudio: {
				schemaVersion: '1.0',
				id: timeline.id,
				projectId: timeline.projectId,
				bpm: timeline.bpm,
				fps,
				width: timeline.width,
				height: timeline.height,
				targetLufs: timeline.targetLufs,
				shaderPreset: timeline.shaderPreset ?? null,
				...(timeline.chapters?.length
					? { chapters: normalizeTimelineChapters(timeline.chapters) }
					: {}),
				...(timeline.captionCues?.length
					? { captionCues: normalizeCaptionCues(timeline.captionCues) }
					: {})
			}
		}
	};
}

export function importTimelineFromOtio(
	otio: OtioTimeline,
	defaults: { projectId: string; id?: string }
): PortableTimeline {
	if (otio?.OTIO_SCHEMA !== 'Timeline.1' || !otio.tracks || !Array.isArray(otio.tracks.children)) {
		throw new Error('invalid_otio_timeline');
	}

	const meta = ((otio.metadata?.openCreatorStudio as Record<string, unknown> | undefined) ?? {});
	const fps = Number(meta.fps) || Number(otio.global_start_time?.rate) || 30;
	const videoClips: PortableVideoClip[] = [];
	const audioClips: PortableAudioClip[] = [];

	let vIdx = 0;
	let aIdx = 0;

	for (const track of otio.tracks.children) {
		if (track?.OTIO_SCHEMA !== 'Track.1' || !Array.isArray(track.children)) continue;
		const trackMeta = ((track.metadata?.openCreatorStudio as Record<string, unknown> | undefined) ?? {});
		let cursor = 0;

		for (const item of track.children) {
			if (!item) continue;
			const dur = Math.max(0.1, rationalTimeToSeconds(item.source_range?.duration));
			if (item.OTIO_SCHEMA === 'Gap.1') {
				cursor += dur;
				continue;
			}
			if (item.OTIO_SCHEMA !== 'Clip.2') continue;

			const clipMeta = ((item.metadata?.openCreatorStudio as Record<string, unknown> | undefined) ?? {});
			const sourcePath = String(item.media_reference?.target_url || '').trim();
			const trimStartSeconds = rationalTimeToSeconds(item.source_range?.start_time);
			const startSeconds =
				typeof clipMeta.startSeconds === 'number' && Number.isFinite(clipMeta.startSeconds)
					? Math.max(0, clipMeta.startSeconds)
					: Number(cursor.toFixed(4));

			if (track.kind === 'Video') {
				vIdx += 1;
				if (sourcePath) {
					videoClips.push({
						id: typeof clipMeta.id === 'string' && clipMeta.id ? clipMeta.id : `vclip-${vIdx}`,
						label: item.name || `Clip ${vIdx}`,
						sourcePath,
						kind: clipMeta.kind === 'image' ? 'image' : 'video',
						startSeconds,
						durationSeconds: dur,
						trimStartSeconds,
						speed: typeof clipMeta.speed === 'number' ? clipMeta.speed : 1,
						fx: typeof clipMeta.fx === 'string' ? clipMeta.fx : 'clean',
						transitionIn: typeof clipMeta.transitionIn === 'string' ? clipMeta.transitionIn : 'cut',
						caption: typeof clipMeta.caption === 'string' ? clipMeta.caption : '',
						subcaption: typeof clipMeta.subcaption === 'string' ? clipMeta.subcaption : undefined,
						captionStyle: typeof clipMeta.captionStyle === 'string' ? clipMeta.captionStyle : 'none'
					});
				}
			} else if (track.kind === 'Audio') {
				aIdx += 1;
				const rawBus = clipMeta.bus ?? trackMeta.bus;
				const bus: 'music' | 'voice' | 'sfx' =
					rawBus === 'voice' || rawBus === 'sfx' ? rawBus : 'music';
				if (sourcePath) {
					audioClips.push({
						id: typeof clipMeta.id === 'string' && clipMeta.id ? clipMeta.id : `aclip-${aIdx}`,
						bus,
						label: item.name || `Audio ${aIdx}`,
						sourcePath,
						startSeconds,
						durationSeconds: dur,
						trimStartSeconds,
						gainDb: typeof clipMeta.gainDb === 'number' ? clipMeta.gainDb : 0,
						fadeInSeconds: typeof clipMeta.fadeInSeconds === 'number' ? clipMeta.fadeInSeconds : 0,
						fadeOutSeconds: typeof clipMeta.fadeOutSeconds === 'number' ? clipMeta.fadeOutSeconds : 0,
						muted: Boolean(clipMeta.muted)
					});
				}
			}
			cursor += dur;
		}
	}

	const restoredChapters = Array.isArray(meta.chapters)
		? normalizeTimelineChapters(meta.chapters as TimelineChapter[])
		: undefined;
	const restoredCues = Array.isArray(meta.captionCues)
		? normalizeCaptionCues(meta.captionCues as TimelineCaptionCue[])
		: undefined;

	return {
		id: defaults.id || (typeof meta.id === 'string' && meta.id ? meta.id : `tl-${defaults.projectId}`),
		projectId: defaults.projectId,
		bpm: Number(meta.bpm) || 120,
		fps,
		width: Number(meta.width) || 1280,
		height: Number(meta.height) || 720,
		targetLufs: Number(meta.targetLufs) || -14,
		shaderPreset: typeof meta.shaderPreset === 'string' ? meta.shaderPreset : null,
		videoClips,
		audioClips,
		...(restoredChapters && restoredChapters.length > 0 ? { chapters: restoredChapters } : {}),
		...(restoredCues && restoredCues.length > 0 ? { captionCues: restoredCues } : {}),
		lastMasterPath: null,
		updatedAt: new Date().toISOString()
	};
}
