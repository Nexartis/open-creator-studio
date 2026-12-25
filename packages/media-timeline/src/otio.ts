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

const OTIO_ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;

/**
 * Safely decodes an OTIO ExternalReference `target_url`.
 * Converts local `file://` URIs (including percent-encoded spaces) to normalized filesystem paths,
 * rejecting remote hosts (`file://evil.example/...`), non-`file:` URI schemes, ASCII control chars, or malformed escapes.
 */
export function decodeOtioTargetUrl(rawUrl: string): string {
	const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
	if (!trimmed) return '';
	if (OTIO_ASCII_CONTROL_RE.test(trimmed)) {
		throw new Error('invalid_otio_target_url_control_chars');
	}
	if (/^file:\/\//i.test(trimmed)) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error(`invalid_otio_file_uri:${trimmed}`);
		}
		if (parsed.protocol !== 'file:') {
			throw new Error(`invalid_otio_file_uri:${trimmed}`);
		}
		const host = parsed.hostname.toLowerCase();
		if (host && host !== 'localhost') {
			throw new Error(`remote_otio_file_uri_refused:${host}`);
		}
		let decoded: string;
		try {
			decoded = decodeURIComponent(parsed.pathname);
		} catch {
			throw new Error(`malformed_otio_file_uri_encoding:${trimmed}`);
		}
		if (!decoded || OTIO_ASCII_CONTROL_RE.test(decoded)) {
			throw new Error(`invalid_otio_file_uri:${trimmed}`);
		}
		// Strip leading slash before Windows drive letter (`/C:/...` -> `C:/...`)
		if (/^\/[A-Za-z]:\//.test(decoded)) {
			return decoded.slice(1);
		}
		return decoded;
	}
	// Reject non-file URI schemes (http:, https:, smb:, data:, etc.) while allowing Windows drive paths (C:\ or C:/).
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
		throw new Error(`unsupported_otio_uri_scheme:${trimmed.split(':')[0]}`);
	}
	return trimmed;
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

	const normalizedChapters = timeline.chapters?.length
		? normalizeTimelineChapters(timeline.chapters)
		: [];
	const normalizedCues = timeline.captionCues?.length
		? normalizeCaptionCues(timeline.captionCues)
		: [];

	const overlayTracks: OtioTrack[] = [];
	if (normalizedChapters.length > 0 || normalizedCues.length > 0) {
		const overlayItems: Array<{
			startSeconds: number;
			durationSeconds: number;
			kind: 'chapter' | 'caption';
			title: string;
			meta: Record<string, unknown>;
		}> = [
			...normalizedChapters.map((ch) => ({
				startSeconds: ch.startMs / 1000,
				durationSeconds: Math.max(0.1, (ch.endMs - ch.startMs) / 1000),
				kind: 'chapter' as const,
				title: ch.title,
				meta: {
					overlayKind: 'chapter',
					title: ch.title,
					startMs: ch.startMs,
					endMs: ch.endMs,
					...(ch.moduleType ? { moduleType: ch.moduleType } : {}),
					...(ch.language ? { language: ch.language } : {})
				}
			})),
			...normalizedCues.map((cue) => ({
				startSeconds: cue.startMs / 1000,
				durationSeconds: Math.max(0.1, (cue.endMs - cue.startMs) / 1000),
				kind: 'caption' as const,
				title: cue.text,
				meta: {
					overlayKind: 'lower_third',
					text: cue.text,
					startMs: cue.startMs,
					endMs: cue.endMs,
					...(cue.language ? { language: cue.language } : {}),
					...(cue.speaker ? { speaker: cue.speaker } : {})
				}
			}))
		];
		overlayTracks.push({
			OTIO_SCHEMA: 'Track.1',
			name: 'V2 Overlays & Lower-Thirds',
			kind: 'Video',
			metadata: {
				openCreatorStudio: {
					role: 'overlay-lower-third',
					trackRole: 'v2_overlay'
				}
			},
			children: buildTrackChildren(overlayItems, fps, (ov) => ({
				OTIO_SCHEMA: 'Clip.2',
				name: ov.title.slice(0, 120),
				source_range: {
					OTIO_SCHEMA: 'TimeRange.1',
					start_time: rationalTime(0, fps),
					duration: rationalTime(ov.durationSeconds, fps)
				},
				media_reference: {
					OTIO_SCHEMA: 'ExternalReference.1',
					name: ov.title.slice(0, 120),
					target_url: '',
					metadata: {}
				},
				metadata: {
					openCreatorStudio: ov.meta
				}
			}))
		});
	}

	return {
		OTIO_SCHEMA: 'Timeline.1',
		name: name || timeline.id,
		global_start_time: rationalTime(0, fps),
		tracks: {
			OTIO_SCHEMA: 'Stack.1',
			name: 'Tracks',
			children: [videoTrack, ...overlayTracks, ...audioTracks],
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
				...(normalizedChapters.length > 0 ? { chapters: normalizedChapters } : {}),
				...(normalizedCues.length > 0 ? { captionCues: normalizedCues } : {})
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
	const v2Chapters: TimelineChapter[] = [];
	const v2Cues: TimelineCaptionCue[] = [];

	let vIdx = 0;
	let aIdx = 0;

	for (const track of otio.tracks.children) {
		if (track?.OTIO_SCHEMA !== 'Track.1' || !Array.isArray(track.children)) continue;
		const trackMeta = ((track.metadata?.openCreatorStudio as Record<string, unknown> | undefined) ?? {});
		const isOverlayTrack =
			track.kind === 'Video' &&
			(trackMeta.role === 'overlay-lower-third' ||
				trackMeta.trackRole === 'v2_overlay' ||
				/^v2\b|overlay|lower[- ]?third|text/i.test(track.name || ''));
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
			const squircleMeta = ((item.metadata?.squircle as Record<string, unknown> | undefined) ?? {});
			const rawTargetUrl = String(item.media_reference?.target_url || '').trim();
			const sourcePath = rawTargetUrl ? decodeOtioTargetUrl(rawTargetUrl) : '';
			const trimStartSeconds = rationalTimeToSeconds(item.source_range?.start_time);
			const startSeconds =
				typeof clipMeta.startSeconds === 'number' && Number.isFinite(clipMeta.startSeconds)
					? Math.max(0, clipMeta.startSeconds)
					: Number(cursor.toFixed(4));

			// A V2 or text-named track can mix footage with pathless overlay cues.
			if (isOverlayTrack && !sourcePath) {
				const startMs =
					typeof clipMeta.startMs === 'number' && Number.isFinite(clipMeta.startMs)
						? Math.max(0, Math.round(clipMeta.startMs))
						: Math.round(startSeconds * 1000);
				const endMs =
					typeof clipMeta.endMs === 'number' && Number.isFinite(clipMeta.endMs)
						? Math.max(startMs + 100, Math.round(clipMeta.endMs))
						: Math.round((startSeconds + dur) * 1000);
				if (clipMeta.overlayKind === 'chapter') {
					const title = String(clipMeta.title ?? item.name ?? '').trim();
					if (title) {
						v2Chapters.push({
							title,
							startMs,
							endMs,
							...(typeof clipMeta.moduleType === 'string' ? { moduleType: clipMeta.moduleType } : {}),
							...(typeof clipMeta.language === 'string' ? { language: clipMeta.language } : {})
						});
					}
				} else {
					const text = String(
						clipMeta.text ?? squircleMeta.text ?? squircleMeta.caption ?? item.name ?? ''
					).trim();
					if (text) {
						v2Cues.push({
							startMs,
							endMs,
							text,
							...(typeof clipMeta.language === 'string' ? { language: clipMeta.language } : {}),
							...(typeof clipMeta.speaker === 'string' ? { speaker: clipMeta.speaker } : {})
						});
					}
				}
				cursor += dur;
				continue;
			}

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

	const restoredChapters =
		Array.isArray(meta.chapters) && meta.chapters.length > 0
			? normalizeTimelineChapters(meta.chapters as TimelineChapter[])
			: v2Chapters.length > 0
				? normalizeTimelineChapters(v2Chapters)
				: undefined;
	const restoredCues =
		Array.isArray(meta.captionCues) && meta.captionCues.length > 0
			? normalizeCaptionCues(meta.captionCues as TimelineCaptionCue[])
			: v2Cues.length > 0
				? normalizeCaptionCues(v2Cues)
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
