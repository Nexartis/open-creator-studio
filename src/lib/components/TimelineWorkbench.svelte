<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { CANONICAL_MASTERING_PROFILES, SPOKEN_EDU_PROFILE } from '@open-creator-studio/media-engine/loudness';
	import type {AgentOsSnapshot} from '@open-creator-studio/agent-os/types';
	import type {EditorNotebook,TimeAnchor} from '$lib/studio/editor-notes';
	import { timelineAudioClips } from '$lib/studio/timeline-windows';
	import LiveAudioClip from './LiveAudioClip.svelte';
	import SongComposer from './SongComposer.svelte';
	import ShotStrip from './ShotStrip.svelte';
	import EditorCompanion from './EditorCompanion.svelte';
	import EditorNoteTrack from './EditorNoteTrack.svelte';
	import type {
		CaptionStyle,
		LocalAssetRecord,
		StudioScene,
		StudioTimeline,
		TimelineAudioClip,
		TimelineVideoClip,
		VideoFxPreset,
		VideoTransition
	} from '$lib/studio/types';
	import { isInteractiveControlTarget, mediaUrl } from '$lib/studio/format';
	import SplitHandle from '$lib/components/ui/SplitHandle.svelte';
	import {
		clampBpm,
		clampClipDuration,
		computeBarBeat,
		computeClipLayoutPercent,
		computeTotalDuration,
		computeWaveformPeaksFromSamples,
		findActiveVideoClipAt,
		generateBeatGridMarkers,
		reflowVideoClips,
		reorderVideoClips,
		snapSecondsToBeat
	} from '$lib/studio/timeline-helpers';

	const waveformCache = new Map<string, number[]>();
	const waveformInFlight = new Set<string>();

	let {
		timeline,
		assets,
		projectName,
		activeScene,
		onAssetCreated,
		snapshot,
		pendingCount,
		backend,
		connected,
		onConnect,
		onReview,
		onSnapshot,
		onOpenLab,
		fallbackVideoPath = null,
		rendering = false,
		onSaveTimeline,
		onRenderTimeline,
		onUndo,
		onRedo,
		onExportOtio,
		onImportOtio
	}: {
		timeline: StudioTimeline | null;
		assets: LocalAssetRecord[];
		projectName: string;
		activeScene: StudioScene;
		onAssetCreated: (asset: LocalAssetRecord) => void;
		snapshot: AgentOsSnapshot | null;
		pendingCount: number;
		backend: string;
		connected: boolean;
		onConnect: () => void;
		onReview: () => void;
		onSnapshot: (value: AgentOsSnapshot) => void;
		onOpenLab: () => void;
		fallbackVideoPath?: string | null;
		rendering?: boolean;
		onSaveTimeline: (next: StudioTimeline) => void;
		onRenderTimeline: (next: StudioTimeline) => void;
		onUndo?: () => void;
		onRedo?: () => void;
		onExportOtio?: () => void;
		onImportOtio?: (file: File) => void;
	} = $props();

	let otioFileInput = $state<HTMLInputElement | undefined>(undefined);

	let hasPicture = $derived(!!timeline?.videoClips.length);
	let hasSound = $derived(!!timeline?.audioClips.length || Boolean(timeline?.keepClipAudio && hasPicture));
	let monitorVideoPath = $derived(timeline?.lastMasterPath ?? (hasPicture || hasSound ? null : fallbackVideoPath));
	let monitorMode = $state<'live' | 'master'>('master');
	let effectiveMonitorMode = $derived(monitorVideoPath ? monitorMode : 'live');
	let audioContext = $state.raw<AudioContext>();
	let playbackError = $state('');
	function reportAudioError() {
		playbackError = 'An audio clip could not play. Check its source in Assets and try Play again.';
	}
	let selectedVideoId = $state<string | null>(null);
	let selectedAudioId = $state<string | null>(null);
	let playheadSec = $state(0);
	let isPlaying = $state(false);
	let snapEnabled = $state(true);
	let videoEl = $state<HTMLVideoElement | undefined>(undefined);
	let liveVideoEl = $state<HTMLVideoElement | undefined>(undefined);
	let addDrawerOpen = $state(false);
	let monitorHeight = $state(310);
	let expanded = $state(true);
	let book = $state<EditorNotebook>({ revision: 0, notes: [] });
	let selection = $state<TimeAnchor | null>(null);
	let companion = $state<EditorCompanion>();
	let songComposer = $state<SongComposer>();
	let songState = $state<'idle' | 'running' | 'ready' | 'failed'>('idle');
	let audioDropTime = $derived(snapEnabled ? snapSec(playheadSec) : Number(playheadSec.toFixed(2)));

	export function openSong(idea?: string) {
		pauseAndSeek();
		songComposer?.open(idea);
	}

	export function pauseAndSeek(seconds?: number) {
		isPlaying = false;
		videoEl?.pause();
		liveVideoEl?.pause();
		if (seconds !== undefined) seekTo(seconds);
		return playheadSec;
	}

	onMount(() => {
		try {
			const saved = Number(localStorage.getItem('ocs.layout.monitorHeight'));
			if (Number.isFinite(saved) && saved >= 160 && saved <= 540) {
				monitorHeight = saved;
			}
		} catch {
			// Ignore storage errors
		}
		const onVisibility = () => {
			if (document.hidden && effectiveMonitorMode === 'live') pauseAndSeek();
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => {
			document.removeEventListener('visibilitychange', onVisibility);
			void audioContext?.close().catch(() => {});
		};
	});

	function setMonitorHeight(next: number) {
		monitorHeight = next;
		try {
			localStorage.setItem('ocs.layout.monitorHeight', String(next));
		} catch {
			// Ignore storage errors
		}
	}

	// Drag-to-reorder & pointer scrub/trim state
	let draggingVideoIdx = $state<number | null>(null);
	let dragOverVideoIdx = $state<number | null>(null);
	let rulerScrubbing = $state(false);
	let trimPreview = $state<{ kind: 'video' | 'audio'; id: string; durationSeconds: number } | null>(null);
	let audioMovePreview = $state<{ id: string; startSeconds: number } | null>(null);
	let waveformMap = $state<Record<string, number[]>>({});

	let safeBpm = $derived(clampBpm(timeline?.bpm));
	let beatDurationSec = $derived(60 / safeBpm);

	let effectiveVideoClips = $derived.by(() => {
		if (!timeline) return [];
		const patched = timeline.videoClips.map((c) =>
			trimPreview?.kind === 'video' && trimPreview.id === c.id
				? { ...c, durationSeconds: trimPreview.durationSeconds }
				: c
		);
		return reflowVideoClips(patched);
	});

	let effectiveAudioClips = $derived.by(() => {
		if (!timeline) return [];
		return timeline.audioClips.map((c) => {
			let next = c;
			if (trimPreview?.kind === 'audio' && trimPreview.id === c.id) {
				next = { ...next, durationSeconds: trimPreview.durationSeconds };
			}
			if (audioMovePreview && audioMovePreview.id === c.id) {
				next = { ...next, startSeconds: audioMovePreview.startSeconds };
			}
			return next;
		});
	});

	let totalDuration = $derived.by(() => {
		if (!timeline) return 10;
		const finalPicture = effectiveVideoClips.at(-1);
		if (finalPicture) return finalPicture.startSeconds + finalPicture.durationSeconds;
		return computeTotalDuration({
			...timeline,
			videoClips: effectiveVideoClips,
			audioClips: effectiveAudioClips
		});
	});

	let playheadRatio = $derived(Math.max(0, Math.min(1, playheadSec / Math.max(0.1, totalDuration))));
	let barBeat = $derived(computeBarBeat(playheadSec, safeBpm));
	let beatGridMarkers = $derived(generateBeatGridMarkers(totalDuration, safeBpm));
	let activeVideoFrame = $derived(findActiveVideoClipAt(effectiveVideoClips, playheadSec));

	let selectedVideo = $derived(effectiveVideoClips.find((c) => c.id === selectedVideoId) ?? null);
	let selectedAudio = $derived(effectiveAudioClips.find((c) => c.id === selectedAudioId) ?? null);
	let hasPreviewableMedia = $derived(Boolean(monitorVideoPath || hasPicture || hasSound));
	// Only stream clips that are playing or about to enter the mix.
	let previewAudio = $derived(timelineAudioClips({
		keepClipAudio: timeline?.keepClipAudio,
		videoClips: effectiveVideoClips,
		audioClips: effectiveAudioClips
	}));
	let audition = $derived(isPlaying && effectiveMonitorMode === 'live'
		? previewAudio.filter((clip) => !clip.muted && clip.startSeconds <= playheadSec + 1 &&
			playheadSec < clip.startSeconds + clip.durationSeconds)
		: []);

	$effect(() => {
		// Stop the previous source before switching from a master to an edited cut.
		const source = effectiveMonitorMode === 'master' ? monitorVideoPath : hasPreviewableMedia;
		if (!source || untrack(() => isPlaying)) untrack(() => pauseAndSeek());
	});

	$effect(() => {
		if (timeline && !selectedVideoId && !selectedAudioId && timeline.videoClips.length > 0) {
			selectedVideoId = timeline.videoClips[0].id;
		}
	});

	// Live Cut RAF playback clock when playing without master video
	$effect(() => {
		if (!isPlaying || effectiveMonitorMode !== 'live') return;
		let rafId = 0;
		let lastTs = performance.now();

		const tick = (now: number) => {
			const dt = Math.max(0, (now - lastTs) / 1000);
			lastTs = now;
			const nextSec = playheadSec + dt;
			if (nextSec >= totalDuration) {
				playheadSec = Number(totalDuration.toFixed(2));
				isPlaying = false;
				return;
			}
			playheadSec = nextSec;
			rafId = requestAnimationFrame(tick);
		};

		rafId = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(rafId);
	});

	// Keep Live Cut video element synced to active frame sourceTimeSec
	$effect(() => {
		if (effectiveMonitorMode !== 'live') return;
		const frame = activeVideoFrame;
		const el = liveVideoEl;
		if (!el || !frame || frame.clip.kind !== 'video') return;
		const target = Math.max(0, frame.sourceTimeSec);
		if (Number.isFinite(el.duration) && el.duration > 0) {
			const clamped = Math.min(el.duration, target);
			if (Math.abs(el.currentTime - clamped) > 0.14) {
				el.currentTime = clamped;
			}
		}
		el.playbackRate = frame.clip.speed ?? 1;
		if (isPlaying && el.paused) {
			void el.play().catch(() => {});
		} else if (!isPlaying && !el.paused) {
			el.pause();
		}
	});

	// Decode Web Audio waveforms for unique audio clips (cached, graceful fallback)
	$effect(() => {
		if (typeof window === 'undefined' || !timeline) return;
		const AudioCtx =
			window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!AudioCtx) return;

		const paths = Array.from(new Set(timeline.audioClips.map((c) => c.sourcePath).filter(Boolean)));
		const existingWaveforms = untrack(() => waveformMap);
		for (const sourcePath of paths) {
			const cached = waveformCache.get(sourcePath);
			if (cached) {
				if (!existingWaveforms[sourcePath]) {
					waveformMap = { ...untrack(() => waveformMap), [sourcePath]: cached };
				}
				continue;
			}
			if (waveformInFlight.has(sourcePath)) continue;
			waveformInFlight.add(sourcePath);

			void (async () => {
				let ctx: AudioContext | null = null;
				try {
					const res = await fetch(mediaUrl(sourcePath));
					if (!res.ok) return;
					const buf = await res.arrayBuffer();
					ctx = new AudioCtx();
					const decoded = await ctx.decodeAudioData(buf);
					const channel = decoded.getChannelData(0);
					const peaks = computeWaveformPeaksFromSamples(channel, 48);
					waveformCache.set(sourcePath, peaks);
					waveformMap = { ...waveformMap, [sourcePath]: peaks };
				} catch {
					// Graceful fallback when headless or unsupported codec
				} finally {
					waveformInFlight.delete(sourcePath);
					if (ctx) void ctx.close().catch(() => {});
				}
			})();
		}
	});

	function updateVideoClip(id: string, patch: Partial<TimelineVideoClip>) {
		if (!timeline) return;
		const nextClips = reflowVideoClips(
			timeline.videoClips.map((c) => (c.id === id ? { ...c, ...patch } : c))
		);
		onSaveTimeline({ ...timeline, videoClips: nextClips });
	}

	function updateAudioClip(id: string, patch: Partial<TimelineAudioClip>) {
		if (!timeline) return;
		onSaveTimeline({
			...timeline,
			audioClips: timeline.audioClips.map((c) => (c.id === id ? { ...c, ...patch } : c))
		});
	}

	function moveVideo(idx: number, delta: -1 | 1) {
		if (!timeline) return;
		const target = idx + delta;
		if (target < 0 || target >= timeline.videoClips.length) return;
		onSaveTimeline({ ...timeline, videoClips: reorderVideoClips(timeline.videoClips, idx, target) });
	}

	function handleVideoDragStart(idx: number, e: DragEvent) {
		draggingVideoIdx = idx;
		dragOverVideoIdx = idx;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', String(idx));
		}
	}

	function handleVideoDragOver(idx: number, e: DragEvent) {
		if (draggingVideoIdx === null) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
		dragOverVideoIdx = idx;
	}

	function handleVideoDrop(idx: number, e: DragEvent) {
		e.preventDefault();
		if (timeline && draggingVideoIdx !== null && draggingVideoIdx !== idx) {
			onSaveTimeline({
				...timeline,
				videoClips: reorderVideoClips(timeline.videoClips, draggingVideoIdx, idx)
			});
		}
		draggingVideoIdx = null;
		dragOverVideoIdx = null;
	}

	function handleVideoDragEnd() {
		draggingVideoIdx = null;
		dragOverVideoIdx = null;
	}

	function duplicateVideo(clip: TimelineVideoClip) {
		if (!timeline) return;
		const dup: TimelineVideoClip = {
			...clip,
			id: `v-${Date.now().toString(36)}`,
			label: `${clip.label} (copy)`
		};
		onSaveTimeline({ ...timeline, videoClips: reflowVideoClips([...timeline.videoClips, dup]) });
		selectedVideoId = dup.id;
		selectedAudioId = null;
	}

	function removeVideo(id: string) {
		if (!timeline) return;
		const rest = reflowVideoClips(timeline.videoClips.filter((c) => c.id !== id));
		if (selectedVideoId === id) selectedVideoId = rest[0]?.id ?? null;
		onSaveTimeline({ ...timeline, videoClips: rest });
	}

	function removeAudio(id: string) {
		if (!timeline) return;
		const rest = timeline.audioClips.filter((c) => c.id !== id);
		if (selectedAudioId === id) selectedAudioId = null;
		onSaveTimeline({ ...timeline, audioClips: rest });
	}

	function snapSec(sec: number): number {
		return snapSecondsToBeat(sec, safeBpm);
	}

	function addAsset(asset: LocalAssetRecord) {
		if (!timeline || asset.projectId !== timeline.projectId) return;
		if (asset.kind === 'video' || asset.kind === 'image') {
			const clip: TimelineVideoClip = {
				id: `v-${Date.now().toString(36)}`,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				kind: asset.kind,
				startSeconds: 0,
				durationSeconds: asset.durationSeconds > 0.5 ? Math.min(12, asset.durationSeconds) : 4.0,
				trimStartSeconds: 0,
				speed: 1,
				fx: 'beat-zoom',
				transitionIn: timeline.videoClips.length === 0 ? 'cut' : 'fade',
				caption: '',
				captionStyle: 'none'
			};
			onSaveTimeline({ ...timeline, videoClips: reflowVideoClips([...timeline.videoClips, clip]) });
			selectedVideoId = clip.id;
			selectedAudioId = null;
		} else {
			const bus: 'music' | 'sfx' | 'voice' =
				asset.kind === 'voice' || /kokoro|qwen|dia|chatterbox/i.test(asset.engine)
					? 'voice'
					: /tangoflux|sfx/i.test(asset.engine)
						? 'sfx'
						: 'music';
			const clip: TimelineAudioClip = {
				id: `a-${Date.now().toString(36)}`,
				bus,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: audioDropTime,
				durationSeconds: Math.max(2, asset.durationSeconds || 6),
				trimStartSeconds: 0,
				gainDb: bus === 'voice' ? 2 : 0,
				fadeInSeconds: 0.03,
				fadeOutSeconds: 0.12,
				muted: false
			};
			onSaveTimeline({ ...timeline, audioClips: [...timeline.audioClips, clip] });
			selectedAudioId = clip.id;
			selectedVideoId = null;
		}
		addDrawerOpen = false;
	}

	function seekTo(sec: number, applySnap = false) {
		const raw = Math.max(0, Math.min(totalDuration, sec));
		const nextSec = applySnap && snapEnabled ? Math.min(totalDuration, snapSec(raw)) : Number(raw.toFixed(2));
		playheadSec = nextSec;
		if (effectiveMonitorMode === 'master' && videoEl && Number.isFinite(videoEl.duration)) {
			videoEl.currentTime = Math.min(videoEl.duration, nextSec);
		}
	}

	function togglePlay() {
		if (!hasPreviewableMedia) return;
		if (effectiveMonitorMode === 'master') {
			if (!videoEl) return;
			if (videoEl.paused) {
				playbackError = '';
				void videoEl.play().catch(() => { playbackError = 'Unable to play the master. Try Live Cut.'; });
			}
			else videoEl.pause();
			return;
		}
		if (playheadSec >= totalDuration - 0.05) {
			playheadSec = 0;
		}
		if (!isPlaying) {
			playbackError = '';
			if (hasSound && window.AudioContext) {
				try {
					audioContext ??= new AudioContext();
					void audioContext.resume().catch(reportAudioError);
				} catch {
					// Standard media playback still works when Web Audio is unavailable.
					audioContext = undefined;
				}
			}
		}
		isPlaying = !isPlaying;
	}

	function scrubRulerFromPointer(e: PointerEvent) {
		const el = e.currentTarget as HTMLElement;
		const rect = el.getBoundingClientRect();
		const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
		seekTo(ratio * totalDuration, true);
	}

	function handleRulerPointerDown(e: PointerEvent) {
		if (e.button !== 0) return;
		rulerScrubbing = true;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		scrubRulerFromPointer(e);
	}

	function handleRulerPointerMove(e: PointerEvent) {
		if (!rulerScrubbing) return;
		scrubRulerFromPointer(e);
	}

	function handleRulerPointerUp(e: PointerEvent) {
		if (!rulerScrubbing) return;
		rulerScrubbing = false;
		if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
			(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
		}
	}

	function startRightEdgeTrim(
		kind: 'video' | 'audio',
		id: string,
		initialDuration: number,
		e: PointerEvent
	) {
		if (e.button !== 0 || !timeline) return;
		e.stopPropagation();
		e.preventDefault();

		const handleEl = e.currentTarget as HTMLElement;
		const laneEl = handleEl.closest('[data-timeline-lane]') as HTMLElement | null;
		const laneWidth = Math.max(120, laneEl?.getBoundingClientRect().width ?? 600);
		const startX = e.clientX;
		const maxDur = kind === 'video' ? 180 : 600;
		let latestDuration = initialDuration;

		handleEl.setPointerCapture(e.pointerId);
		trimPreview = { kind, id, durationSeconds: initialDuration };

		const onMove = (moveEvent: PointerEvent) => {
			const dx = moveEvent.clientX - startX;
			const deltaSec = (dx / laneWidth) * totalDuration;
			latestDuration = clampClipDuration(
				initialDuration + deltaSec,
				snapEnabled,
				safeBpm,
				0.5,
				maxDur
			);
			trimPreview = { kind, id, durationSeconds: latestDuration };
		};

		const onEnd = () => {
			handleEl.removeEventListener('pointermove', onMove);
			handleEl.removeEventListener('pointerup', onEnd);
			handleEl.removeEventListener('pointercancel', onEnd);
			trimPreview = null;
			if (Math.abs(latestDuration - initialDuration) >= 0.05) {
				if (kind === 'video') {
					updateVideoClip(id, { durationSeconds: latestDuration });
				} else {
					updateAudioClip(id, { durationSeconds: latestDuration });
				}
			}
		};

		handleEl.addEventListener('pointermove', onMove);
		handleEl.addEventListener('pointerup', onEnd);
		handleEl.addEventListener('pointercancel', onEnd);
	}

	function startAudioClipDrag(clip: TimelineAudioClip, e: PointerEvent) {
		if (e.button !== 0 || !timeline) return;
		const btnEl = e.currentTarget as HTMLElement;
		const laneEl = btnEl.closest('[data-timeline-lane]') as HTMLElement | null;
		const laneWidth = Math.max(120, laneEl?.getBoundingClientRect().width ?? 600);
		const startX = e.clientX;
		const initialStart = clip.startSeconds;
		let moved = false;
		let latestStart = initialStart;

		const onMove = (moveEvent: PointerEvent) => {
			const dx = moveEvent.clientX - startX;
			if (!moved && Math.abs(dx) < 5) return;
			moved = true;
			const rawStart = Math.max(0, initialStart + (dx / laneWidth) * totalDuration);
			latestStart = snapEnabled ? snapSec(rawStart) : Number(rawStart.toFixed(2));
			audioMovePreview = { id: clip.id, startSeconds: latestStart };
		};

		const onEnd = () => {
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onEnd);
			window.removeEventListener('pointercancel', onEnd);
			audioMovePreview = null;
			if (moved && Math.abs(latestStart - initialStart) >= 0.05) {
				updateAudioClip(clip.id, { startSeconds: latestStart });
			}
		};

		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onEnd);
		window.addEventListener('pointercancel', onEnd);
	}

	function handleWorkbenchKeydown(e: KeyboardEvent) {
		if (e.altKey || e.ctrlKey || e.metaKey) return;
		if (isInteractiveControlTarget(e.target)) return;
		if (e.key === ' ') {
			e.preventDefault();
			togglePlay();
		} else if (e.key === 'ArrowLeft') {
			e.preventDefault();
			const step = e.shiftKey ? beatDurationSec * 4 : beatDurationSec;
			seekTo(playheadSec - step, false);
		} else if (e.key === 'ArrowRight') {
			e.preventDefault();
			const step = e.shiftKey ? beatDurationSec * 4 : beatDurationSec;
			seekTo(playheadSec + step, false);
		} else if (e.key === 'Home') {
			e.preventDefault();
			seekTo(0, false);
		} else if (e.key === 's' || e.key === 'S') {
			e.preventDefault();
			snapEnabled = !snapEnabled;
		}
	}

	function busClips(bus: 'music' | 'sfx' | 'voice'): TimelineAudioClip[] {
		return effectiveAudioClips.filter((c) => c.bus === bus);
	}

	function fxPreviewFilter(fx: VideoFxPreset | undefined): string {
		if (fx === 'neon-grade') return 'saturate(1.35) contrast(1.12)';
		if (fx === 'glitch-rgb') return 'contrast(1.18) hue-rotate(-14deg)';
		return 'none';
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
	class="studio-panel focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent-primary)]"
	data-testid="nle-timeline-editor"
	role="region"
	aria-label="Nonlinear timeline workbench"
	tabindex="0"
	onkeydown={handleWorkbenchKeydown}
>
	{#each audition as clip (JSON.stringify([clip.id, clip.sourcePath]))}
		<LiveAudioClip {clip} position={playheadSec} context={audioContext} onFault={reportAudioError} />
	{/each}
	{#if playbackError}<p role="alert" class="studio-alert studio-alert-danger">{playbackError}</p>{/if}
	<div class={['collab-room', { 'compact': !expanded }]} style:--collab-height={monitorHeight+16+'px'}>
	<!-- Dual-Mode Monitor: Live Cut Pre-Master Scrubber + Assembled Master Monitor -->
	{#if hasPicture || monitorVideoPath}
		<div class="relative flex min-w-0 flex-col items-center justify-center px-1 pt-2 pb-1">
			<div
				class="relative aspect-video w-full overflow-hidden rounded-[5px] border border-[var(--border-subtle)] bg-black"
				style="max-width: {Math.round((monitorHeight * 16) / 9)}px;"
			>
				{#if effectiveMonitorMode === 'master' && monitorVideoPath}
					<video
						bind:this={videoEl}
						controls
						playsinline
						preload="metadata"
						onloadedmetadata={(event) => {
							event.currentTarget.currentTime = Math.min(playheadSec, event.currentTarget.duration);
						}}
						ontimeupdate={() => {
							if (videoEl) playheadSec = Number(videoEl.currentTime.toFixed(2));
						}}
						onplay={() => (isPlaying = true)}
						onpause={() => (isPlaying = false)}
						src={`/api/media?path=${encodeURIComponent(monitorVideoPath)}`}
						class="h-full w-full object-contain"
					>
						<track kind="captions" />
					</video>
				{:else if activeVideoFrame}
					{const frameClip = $derived(activeVideoFrame.clip)}
					{#if frameClip.kind === 'image'}
						<img
							src={`/api/media?path=${encodeURIComponent(frameClip.sourcePath)}`}
							alt={frameClip.label}
							class="h-full w-full object-contain transition-transform duration-150"
							style="filter: {fxPreviewFilter(frameClip.fx)}; transform: {frameClip.fx === 'beat-zoom' ? `scale(${1 + (barBeat.beat === 1 ? 0.03 : 0)})` : 'none'};"
						/>
					{:else}
						<video
							bind:this={liveVideoEl}
							onloadedmetadata={(event) => {
								event.currentTarget.currentTime = Math.min(activeVideoFrame?.sourceTimeSec ?? 0, event.currentTarget.duration);
							}}
							muted
							playsinline
							preload="auto"
							src={`/api/media?path=${encodeURIComponent(frameClip.sourcePath)}`}
							class="h-full w-full object-contain"
							style="filter: {fxPreviewFilter(frameClip.fx)};"
						>
							<track kind="captions" />
						</video>
					{/if}

					<!-- Live Burned-In Caption Overlay Preview -->
					{#if frameClip.caption && frameClip.captionStyle !== 'none'}
						{#if frameClip.captionStyle === 'impact'}
							<div class="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center">
								<span class="rounded bg-black/65 px-3 py-1.5 text-[16px] font-black tracking-wider text-white uppercase shadow">
									{frameClip.caption}
								</span>
							</div>
						{:else if frameClip.captionStyle === 'hud'}
							<div class="pointer-events-none absolute top-8 left-2.5 rounded border border-white/20 bg-black/75 px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-primary-ink)]">
								{frameClip.caption}
							</div>
						{:else}
							<div class="pointer-events-none absolute right-3 bottom-3 left-3 flex justify-center">
								<span class="rounded bg-black/75 px-3 py-1 text-[12px] font-semibold text-white">
									{frameClip.caption}
								</span>
							</div>
						{/if}
					{/if}

					<!-- Top-left Active Clip HUD -->
					<div class="pointer-events-none absolute top-2 left-2 rounded border border-white/10 bg-black/75 px-2 py-0.5 font-mono text-[9px] text-[var(--ink-bright)] tabular-nums">
						V1 #{activeVideoFrame.index + 1} · {frameClip.label} · {activeVideoFrame.localOffsetSec.toFixed(2)}s / {frameClip.durationSeconds.toFixed(1)}s
					</div>
				{:else}
					<div class="flex h-full w-full items-center justify-center font-mono text-[10px] text-[var(--ink-label)]">
						Playhead past last V1 clip ({playheadSec.toFixed(2)}s)
					</div>
				{/if}

				<!-- Top-right Monitor Mode Badge -->
				<div
					class="pointer-events-none absolute top-2 right-2 max-w-[48%] truncate rounded border border-white/10 bg-black/75 px-2 py-0.5 font-mono text-[9px] font-bold {effectiveMonitorMode === 'master'
						? 'text-[var(--accent-ready-ink)]'
						: 'text-[var(--accent-primary-ink)]'}"
				>
					{effectiveMonitorMode === 'master' ? 'MASTER MONITOR' : 'LIVE CUT PREVIEW'} · {timeline?.width ?? 1280}×{timeline?.height ?? 720} · {timeline?.fps ?? 30}fps
				</div>
			</div>
			<div class="mt-1 flex w-full justify-center border-b border-[var(--border-subtle)]">
				<SplitHandle
					orientation="horizontal"
					label="Resize timeline preview monitor height"
					value={monitorHeight}
					min={160}
					max={520}
					onChange={setMonitorHeight}
					onReset={() => setMonitorHeight(310)}
				/>
			</div>
		</div>
	{:else}
		<div class="first-shot">
			<svg viewBox="0 0 280 76" aria-hidden="true" width="228" height="62">
				{#each Array.from({ length: 49 }, (_, i) => i) as i (i)}
					{const amplitude = $derived(4 + (1 + Math.sin(i * .42)) * (7 + Math.cos(i * 2) * 5) * Math.sin(i / 48 * Math.PI))}
					<path d={`M ${20+i*5} ${38-amplitude} v ${2*amplitude}`} stroke={i>23?'#91dddf':'#b2a4ff'} stroke-linecap="round" stroke-width="2.7"/>
				{/each}
			</svg>
			<strong>{hasSound ? 'Audio preview' : 'Start a new cut'}</strong>
			<span>{hasSound ? 'Press Play to hear the mix. Add a visual to render a video.' : 'Sketch a storyboard with Collab, or bring in your first shot.'}</span>
			<button type="button" class="studio-btn" onclick={onOpenLab}>Bring in media</button>
		</div>
	{/if}
	{#if timeline}
		<EditorCompanion
			bind:this={companion}
			bind:expanded
			bind:book
			bind:selection
			{projectName} {timeline} {snapshot} {pendingCount} {backend} {connected} {onConnect} {onReview} {onSnapshot}
			playhead={playheadSec}
			duration={totalDuration}
			selected={selectedAudio ?? selectedVideo}
			onSeek={pauseAndSeek}
			{songState}
			onCompose={openSong}
		/>
	{/if}
	</div>

	<!-- Precision Transport & Mastering Bar -->
	<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-panel)] bg-[var(--bg-toolbar)] px-3 py-2">
		<div class="flex flex-wrap items-center gap-1.5">
			<button
				type="button"
				onclick={() => seekTo(0, false)}
				disabled={!hasPreviewableMedia}
				class="studio-btn studio-btn-sm"
				title="Jump to Start (Home)"
				aria-label="Jump to start"
			>
				|◀
			</button>
			<button
				type="button"
				onclick={() => seekTo(playheadSec - beatDurationSec, false)}
				disabled={!hasPreviewableMedia}
				class="studio-btn studio-btn-sm"
				title="Step Back 1 Beat (Left Arrow)"
				aria-label="Step back one beat"
			>
				◀
			</button>
			<button
				type="button"
				onclick={togglePlay}
				disabled={!hasPreviewableMedia}
				class="studio-btn studio-btn-sm"
				title="Play / Pause (Space)"
				aria-label={isPlaying ? 'Pause' : 'Play'}
			>
				{isPlaying ? '❚❚' : '▶'}
			</button>
			<button
				type="button"
				onclick={() => seekTo(playheadSec + beatDurationSec, false)}
				disabled={!hasPreviewableMedia}
				class="studio-btn studio-btn-sm"
				title="Step Forward 1 Beat (Right Arrow)"
				aria-label="Step forward one beat"
			>
				▶|
			</button>

			<span class="ml-1 font-mono text-[11px] font-semibold text-[var(--ink-bright)] tabular-nums">
				{playheadSec.toFixed(2)}s <span class="text-[var(--ink-dim)]">/ {totalDuration.toFixed(1)}s</span>
			</span>
			<span class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-0.5 font-mono text-[10px] text-[var(--accent-primary-ink)] tabular-nums">
				BAR {String(barBeat.bar).padStart(2, '0')} · B{barBeat.beat}.{barBeat.sub}
			</span>

			{#if timeline}
				<label class="flex items-center gap-1 font-mono text-[10px] text-[var(--ink-label)]">
					<span>BPM</span>
					<input
						type="number"
						min="60"
						max="200"
						value={timeline.bpm}
						onchange={(e) =>
							onSaveTimeline({
								...timeline,
								bpm: clampBpm(Number((e.currentTarget as HTMLInputElement).value))
							})}
						class="studio-input !w-[62px] !px-1.5 !py-0.5 text-center font-mono tabular-nums"
					/>
				</label>

				<button
					type="button"
					aria-pressed={snapEnabled}
					onclick={() => (snapEnabled = !snapEnabled)}
					class="studio-btn studio-btn-sm {snapEnabled ? 'studio-btn-accent' : ''}"
					title="Toggle Beat-Grid Snap (S)"
					data-testid="timeline-snap-toggle"
				>
					SNAP: {snapEnabled ? 'ON' : 'OFF'}
				</button>

				{#if monitorVideoPath && effectiveVideoClips.length > 0}
					<div class="studio-seg" role="group" aria-label="Monitor source mode">
						<button
							type="button"
							onclick={() => {
								isPlaying = false;
								monitorMode = 'live';
							}}
							class="studio-seg-btn !h-[20px] !px-2 !text-[10px] {effectiveMonitorMode === 'live' ? 'active' : ''}"
						>
							Live Cut
						</button>
						<button
							type="button"
							onclick={() => {
								isPlaying = false;
								monitorMode = 'master';
							}}
							class="studio-seg-btn !h-[20px] !px-2 !text-[10px] {effectiveMonitorMode === 'master' ? 'active' : ''}"
						>
							Master
						</button>
					</div>
				{/if}
			{/if}
		</div>

		{#if timeline}
			<div class="flex flex-wrap items-center gap-1.5">
				<select
					aria-label="Output resolution"
					value={`${timeline.width}x${timeline.height}`}
					onchange={(e) => {
						const [w, h] = (e.currentTarget as HTMLSelectElement).value.split('x').map(Number);
						onSaveTimeline({ ...timeline, width: w, height: h });
					}}
					class="studio-select"
				>
					<option value="1280x720">720p Fast</option>
					<option value="1920x1080">1080p Full HD</option>
				</select>
				<select
					aria-label="Vulkan GLSL shader look"
					data-testid="timeline-shader-select"
					value={timeline.shaderPreset ?? ''}
					onchange={(e) => {
						const next = (e.currentTarget as HTMLSelectElement).value || null;
						onSaveTimeline({ ...timeline, shaderPreset: next });
					}}
					class="studio-select"
				>
					<option value="">Shader: Clean (None)</option>
					<option value="noir-warmth-35mm">Noir Warmth 35mm</option>
					<option value="vhs-16mm-skate">VHS / 16mm Skate</option>
					<option value="gold-cel">Astrolabe Gold Cel</option>
					<option value="lunar-v5">Lunar Gold v5</option>
					<option value="boiler-cyber-v3">Boiler Cyber v3</option>
					<option value="monochrome-spot">Monochrome Spot</option>
				</select>
				<label class="flex items-center gap-1 text-[12px]">
					<input type="checkbox" checked={timeline.keepClipAudio ?? false}
						onchange={(e) => onSaveTimeline({ ...timeline, keepClipAudio: e.currentTarget.checked })} />
					Keep clip audio
				</label>
				<select
					aria-label="Output frame rate"
					value={String(timeline.fps)}
					onchange={(e) => onSaveTimeline({ ...timeline, fps: Number((e.currentTarget as HTMLSelectElement).value) })}
					class="studio-select"
				>
					<option value="30">30 fps</option>
					<option value="60">60 fps</option>
				</select>
				<select
					aria-label="Master loudness target"
					value={String(timeline.targetLufs)}
					onchange={(e) =>
						onSaveTimeline({ ...timeline, targetLufs: Number((e.currentTarget as HTMLSelectElement).value) })}
					class="studio-select"
				>
					<option value="-14">-14 LUFS (Web / CubiCube)</option>
					<option value={String(SPOKEN_EDU_PROFILE.targetLufs)}>{SPOKEN_EDU_PROFILE.targetLufs} LUFS (CH01 sponsor · measure export)</option>
					<option value="-23">-23 LUFS (Broadcast TV)</option>
					<option value="-12">-12 LUFS (Social Punch)</option>
					<option value="-9">-9 LUFS (Club / DJ)</option>
					{#if !CANONICAL_MASTERING_PROFILES.some((p) => p.targetLufs === timeline.targetLufs)}
						<option value={String(timeline.targetLufs)}>{timeline.targetLufs} LUFS (Custom)</option>
					{/if}
				</select>
				{#if onUndo}
					<button
						type="button"
						onclick={() => onUndo?.()}
						class="studio-btn studio-btn-sm"
						title="Undo timeline edit (Ctrl+Z)"
						data-testid="timeline-undo-btn"
					>
						Undo
					</button>
				{/if}
				{#if onRedo}
					<button
						type="button"
						onclick={() => onRedo?.()}
						class="studio-btn studio-btn-sm"
						title="Redo timeline edit (Ctrl+Shift+Z / Ctrl+Y)"
						data-testid="timeline-redo-btn"
					>
						Redo
					</button>
				{/if}
				{#if onExportOtio}
					<button
						type="button"
						onclick={() => onExportOtio?.()}
						class="studio-btn studio-btn-sm"
						title="Export timeline as OpenTimelineIO (.otio)"
						data-testid="timeline-export-otio-btn"
					>
						Export .otio
					</button>
				{/if}
				{#if onImportOtio}
					<input
						bind:this={otioFileInput}
						type="file"
						accept=".otio,.json,application/json"
						class="hidden"
						onchange={(e) => {
							const input = e.currentTarget as HTMLInputElement;
							const file = input.files?.[0];
							if (file) onImportOtio?.(file);
							input.value = '';
						}}
					/>
					<button
						type="button"
						onclick={() => otioFileInput?.click()}
						class="studio-btn studio-btn-sm"
						title="Import OpenTimelineIO (.otio) cut"
						data-testid="timeline-import-otio-btn"
					>
						Import .otio
					</button>
				{/if}
				<button
					type="button"
					onclick={() => (addDrawerOpen = !addDrawerOpen)}
					class="studio-btn studio-btn-sm"
				>
					+ Add Clip ({assets.length})
				</button>
				<button
					type="button"
					disabled={rendering || timeline.videoClips.length === 0}
					onclick={() => onRenderTimeline(timeline)}
					class="studio-btn studio-btn-sm studio-btn-primary"
				>
					{rendering ? 'Rendering & Mastering…' : 'Assemble & Master Timeline'}
				</button>
			</div>
		{/if}
	</div>

	<!-- Add Clip Library Picker Drawer -->
	{#if addDrawerOpen && timeline}
		<div class="border-b border-[var(--border-panel)] bg-[var(--bg-inspector)] p-2.5">
			<div class="mb-1.5 flex items-center justify-between text-[10px]">
				<span class="font-semibold text-[var(--ink-bright)]">Insert Clip from Take Bin ({assets.length})</span>
				<button type="button" onclick={() => (addDrawerOpen = false)} class="studio-btn studio-btn-sm studio-btn-ghost">Close</button>
			</div>
			{#if assets.length === 0}
				<div class="text-[11px] text-[var(--ink-label)]">No assets yet — generate music, keyframes, or import files in Station 1.</div>
			{:else}
				<div class="grid max-h-36 gap-1.5 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
					{#each assets as a (a.id)}
						<button
							type="button"
							onclick={() => addAsset(a)}
							class="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-left hover:bg-[var(--state-active)]"
						>
							<div class="min-w-0">
								<div class="truncate text-[10px] font-medium text-[var(--ink-bright)]">{a.prompt.slice(0, 38)}</div>
								<div class="font-mono text-[9px] text-[var(--ink-label)]">{a.kind.toUpperCase()} · {a.engine} · {a.durationSeconds > 0 ? `${a.durationSeconds}s` : 'still'}</div>
							</div>
							<span class="font-mono text-[10px] text-[var(--accent-primary-ink)]">+ Add</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- 4-Lane Interactive NLE Timeline with Beat-Grid Snap Lines & Waveforms -->
	{#if timeline}
		<EditorNoteTrack
			duration={totalDuration}
			notes={book.notes}
			playhead={playheadSec}
			{selection}
			onMark={(anchor) => companion?.mark(anchor)}
			onReview={(note) => void companion?.review(note)}
		/>
		<div class="relative bg-[var(--bg-timeline)] select-none">
			<!-- Vertical Beat & Bar Grid Lines across all lanes -->
			<div class="pointer-events-none absolute top-6 right-0 bottom-0 left-[108px] z-0 overflow-hidden" aria-hidden="true">
				{#each beatGridMarkers as marker (marker.sec)}
					<div
						class="absolute top-0 bottom-0 w-px"
						style="left: {marker.ratio * 100}%; background: {marker.isBar ? 'var(--border-track)' : 'var(--border-subtle)'}; opacity: {marker.isBar ? (snapEnabled ? 0.72 : 0.42) : (snapEnabled ? 0.45 : 0.2)};"
					></div>
				{/each}
			</div>

			<!-- Playhead needle + ruler cap -->
			<div
				class="pointer-events-none absolute top-0 bottom-0 z-30 w-px bg-[var(--ink-bright)]"
				style="left: calc(108px + (100% - 108px) * {playheadRatio});"
			>
				<div
					class="absolute top-0 -left-[4px] h-0 w-0 border-x-[4.5px] border-t-[6px] border-x-transparent border-t-[var(--ink-bright)]"
				></div>
			</div>

			<!-- Scrubbable Time / Beat Ruler -->
			<div class="grid h-6 grid-cols-[108px_1fr] border-b border-[var(--border-track)] bg-[var(--bg-sidebar)]">
				<div class="flex items-center justify-between border-r border-[var(--border-panel)] px-2 font-mono text-[9px] font-bold text-[var(--ink-dim)] uppercase">
					<span>BEAT RULER</span>
					<span class="text-[8px] text-[var(--ink-label)]">{safeBpm}</span>
				</div>
				<div
					role="slider"
					tabindex="0"
					aria-label="Scrub timeline playhead"
					aria-valuemin={0}
					aria-valuemax={totalDuration}
					aria-valuenow={playheadSec}
					onpointerdown={handleRulerPointerDown}
					onpointermove={handleRulerPointerMove}
					onpointerup={handleRulerPointerUp}
					onpointercancel={handleRulerPointerUp}
					onkeydown={(e) => {
						if (e.key === 'ArrowLeft') {
							e.preventDefault();
							seekTo(playheadSec - beatDurationSec, false);
						} else if (e.key === 'ArrowRight') {
							e.preventDefault();
							seekTo(playheadSec + beatDurationSec, false);
						}
					}}
					class="relative h-full w-full cursor-ew-resize overflow-hidden"
				>
					{#each beatGridMarkers as marker (marker.sec)}
						<div
							class="pointer-events-none absolute bottom-0 w-px"
							style="left: {marker.ratio * 100}%; height: {marker.isBar ? '100%' : '35%'}; background: {marker.isBar ? 'var(--border-track)' : 'var(--border-subtle)'};"
						>
							{#if marker.isBar && marker.ratio < 0.89}
								<span class="absolute top-0.5 left-1 font-mono text-[8px] text-[var(--ink-label)] tabular-nums">
									B{marker.barNumber}
								</span>
							{/if}
						</div>
					{/each}
					<span class="pointer-events-none absolute top-0.5 right-1 rounded bg-[var(--bg-sidebar)]/90 px-1 font-mono text-[8px] text-[var(--ink-label)] tabular-nums">
						{totalDuration.toFixed(1)}s
					</span>
				</div>
			</div>

			<!-- V1 VIDEO / STILLS Lane (Proportional, Drag-to-Reorder, Right-Edge Trim) -->
			<div class="relative z-10 grid min-h-[60px] grid-cols-[108px_1fr] border-b border-[var(--border-subtle)]">
				<div class="flex items-center gap-1.5 border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] px-2 font-mono text-[10px] font-semibold text-[var(--ink-bright)]">
					<span class="h-3 w-1.5 rounded-sm" style="background: var(--track-v1)"></span>
					<span>V1 VIDEO</span>
				</div>
				<div class="relative h-[60px] overflow-hidden" role="list" aria-label="V1 video track clips" data-timeline-lane="v1">
					{#if effectiveVideoClips.length === 0}
						<div class="m-1.5 rounded border border-dashed border-[var(--border-panel)] py-2.5 text-center text-[11px] text-[var(--ink-label)]">
							Click <strong>+ Add Clip</strong> or drop keyframes/videos from Station 1 onto V1.
						</div>
					{:else}
						{#each effectiveVideoClips as clip, idx (clip.id)}
							{const layout = $derived(computeClipLayoutPercent(clip.startSeconds, clip.durationSeconds, totalDuration))}
							{const isSelected = $derived(selectedVideoId === clip.id)}
							{const isDropTarget = $derived(dragOverVideoIdx === idx && draggingVideoIdx !== null && draggingVideoIdx !== idx)}
							<div
								draggable="true"
								role="listitem"
								ondragstart={(e) => handleVideoDragStart(idx, e)}
								ondragover={(e) => handleVideoDragOver(idx, e)}
								ondrop={(e) => handleVideoDrop(idx, e)}
								ondragend={handleVideoDragEnd}
								class="group absolute top-1.5 bottom-1.5 flex overflow-hidden rounded-[4px] border transition-opacity {isSelected
									? 'z-20 ring-2 ring-white'
									: 'z-10 opacity-90 hover:opacity-100'} {draggingVideoIdx === idx ? 'opacity-50' : ''} {isDropTarget
									? 'ring-2 ring-[var(--accent-primary)]'
									: ''}"
								style="left: {layout.leftPct}%; width: {layout.widthPct}%; background: var(--clip-v1-bg); border-color: var(--clip-v1-bd);"
							>
								<ShotStrip {clip} />
								<button
									type="button"
									onclick={() => {
										selectedVideoId = clip.id;
										selectedAudioId = null;
									}}
									class="relative flex h-full min-w-0 flex-1 cursor-grab flex-col justify-between px-2 py-1 text-left active:cursor-grabbing"
									title="Click to inspect · Drag to reorder V1 · Drag right edge to trim"
								>
									<div class="flex items-center justify-between gap-1 font-mono text-[10px] font-semibold text-white">
										<span class="truncate">{idx + 1}. {clip.label}</span>
										<span class="shrink-0 tabular-nums">{clip.durationSeconds.toFixed(1)}s</span>
									</div>
									<div class="flex items-center justify-between gap-1 font-mono text-[9px] text-white/80">
										<span class="truncate">{clip.kind.toUpperCase()} · {clip.fx ?? 'clean'} · {clip.transitionIn}</span>
										{#if clip.caption}
											<span class="shrink-0 rounded bg-black/40 px-1">CC</span>
										{/if}
									</div>
								</button>

								<!-- Right-edge pointer trim handle (WCAG 2.5.7 alternative: Duration input in inspector) -->
								<div
									role="separator"
									aria-orientation="vertical"
									aria-label={`Trim ${clip.label} duration`}
									onpointerdown={(e) => startRightEdgeTrim('video', clip.id, clip.durationSeconds, e)}
									class="relative flex w-2 shrink-0 cursor-ew-resize items-center justify-center bg-black/20 hover:bg-white/30"
									title="Drag right edge to trim duration"
								>
									<span class="h-4 w-[2px] rounded-full bg-white/60"></span>
								</div>
							</div>
						{/each}
					{/if}
				</div>
			</div>

			<!-- A1 MUSIC, A2 SFX, A3 VOICE Lanes (Proportional + Inline Web Audio Waveforms + Drag/Trim) -->
			{#each [
				{ bus: 'music' as const, name: 'A1 MUSIC', track: 'var(--track-a1)', bg: 'var(--clip-a1-bg)', bd: 'var(--clip-a1-bd)' },
				{ bus: 'sfx' as const, name: 'A2 SFX', track: 'var(--track-a3)', bg: 'var(--clip-a3-bg)', bd: 'var(--clip-a3-bd)' },
				{ bus: 'voice' as const, name: 'A3 VOICE', track: 'var(--track-a2)', bg: 'var(--clip-a2-bg)', bd: 'var(--clip-a2-bd)' }
			] as lane (lane.bus)}
				{const laneClips = $derived(busClips(lane.bus))}
				<div class="relative z-10 grid min-h-[44px] grid-cols-[108px_1fr] border-b border-[var(--border-subtle)]">
					<div class="flex items-center gap-1.5 border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] px-2 font-mono text-[10px] font-semibold text-[var(--ink-main)]">
						<span class="h-3 w-1.5 rounded-sm" style="background: {lane.track}"></span>
						<span>{lane.name}</span>
					</div>
					<div class="relative h-[44px] overflow-hidden" data-timeline-lane={lane.bus}>
						{#if laneClips.length === 0}
							<div class="flex h-full items-center px-2 font-mono text-[9px] text-[var(--ink-dim)]">Empty lane</div>
						{:else}
							{#each laneClips as clip (clip.id)}
								{const layout = $derived(computeClipLayoutPercent(clip.startSeconds, clip.durationSeconds, totalDuration))}
								{const peaks = $derived(waveformMap[clip.sourcePath])}
								<div
									class="absolute top-1.5 bottom-1.5 flex overflow-hidden rounded-[4px] border {selectedAudioId === clip.id
										? 'z-20 ring-2 ring-white'
										: 'z-10'} {clip.muted ? 'opacity-45' : ''}"
									style="left: {layout.leftPct}%; width: {layout.widthPct}%; background: {lane.bg}; border-color: {lane.bd};"
								>
									<!-- Inline Web Audio RMS Waveform Bars -->
									{#if peaks && peaks.length > 0}
										<svg
											viewBox="0 0 {peaks.length * 2} 24"
											preserveAspectRatio="none"
											aria-hidden="true"
											class="pointer-events-none absolute inset-0 h-full w-full opacity-35"
										>
											{#each peaks as amp, i (i)}
												{const barH = $derived(Math.max(2, amp * 20))}
												<rect
													x={i * 2 + 0.3}
													y={(24 - barH) / 2}
													width="1.3"
													height={barH}
													rx="0.5"
													fill="white"
												/>
											{/each}
										</svg>
									{/if}

									<button
										type="button"
										onpointerdown={(e) => startAudioClipDrag(clip, e)}
										onclick={() => {
											selectedAudioId = clip.id;
											selectedVideoId = null;
										}}
										class="relative z-10 flex h-full min-w-0 flex-1 cursor-grab items-center justify-between gap-2 px-2 text-left active:cursor-grabbing"
										title="Click to inspect · Drag horizontally to reposition · Drag right edge to trim"
									>
										<span class="truncate font-mono text-[10px] font-semibold text-white drop-shadow-sm">{clip.label}</span>
										<span class="shrink-0 font-mono text-[9px] text-white/90 tabular-nums drop-shadow-sm">
											@{clip.startSeconds.toFixed(1)}s · {clip.durationSeconds.toFixed(1)}s · {clip.gainDb >= 0 ? `+${clip.gainDb}` : clip.gainDb}dB
										</span>
									</button>

									<!-- Right-edge pointer trim handle (WCAG 2.5.7 alternative: Duration input in inspector) -->
									<div
										role="separator"
										aria-orientation="vertical"
										aria-label={`Trim ${clip.label} duration`}
										onpointerdown={(e) => startRightEdgeTrim('audio', clip.id, clip.durationSeconds, e)}
										class="relative z-10 flex w-2 shrink-0 cursor-ew-resize items-center justify-center bg-black/20 hover:bg-white/30"
										title="Drag right edge to trim duration"
									>
										<span class="h-3.5 w-[2px] rounded-full bg-white/60"></span>
									</div>
								</div>
							{/each}
						{/if}
					</div>
				</div>
			{/each}

			<!-- Subtle keyboard hint footer -->
			<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1 font-mono text-[9px] text-[var(--ink-dim)]">
				<span>Space: Play/Pause · ←/→: Beat step (Shift: Bar) · Home: 0.00s · S: Beat Snap</span>
				<span>Drag V1 clips to reorder · Drag clip right edge to trim</span>
			</div>
		</div>

		<!-- Full Clip Inspector Panel -->
		{#if selectedVideo}
			{const vIdx = $derived(effectiveVideoClips.findIndex((c) => c.id === selectedVideo.id))}
			<div class="border-t border-[var(--border-panel)] bg-[var(--bg-inspector)] p-3 space-y-2.5" data-testid="video-clip-inspector">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="text-[11px] font-bold text-[var(--ink-bright)]">
						V1 Clip Inspector · {selectedVideo.label}
					</div>
					<div class="flex items-center gap-1.5">
						<button type="button" onclick={() => moveVideo(vIdx, -1)} disabled={vIdx <= 0} class="studio-btn studio-btn-sm">← Earlier</button>
						<button type="button" onclick={() => moveVideo(vIdx, 1)} disabled={vIdx >= effectiveVideoClips.length - 1} class="studio-btn studio-btn-sm">Later →</button>
						<button type="button" onclick={() => duplicateVideo(selectedVideo)} class="studio-btn studio-btn-sm">Duplicate</button>
						<button type="button" onclick={() => removeVideo(selectedVideo.id)} class="studio-btn studio-btn-sm text-[var(--accent-danger-ink)]">Remove</button>
						<button type="button" onclick={() => (selectedVideoId = null)} aria-label="Close clip inspector" class="studio-btn studio-btn-sm studio-btn-ghost">Hide</button>
					</div>
				</div>

				<div class="grid gap-2.5 @sm:grid-cols-3 @2xl:grid-cols-6">
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Duration (s)</span>
						<input
							type="number"
							step="0.5"
							min="0.5"
							max="180"
							value={selectedVideo.durationSeconds}
							onchange={(e) => updateVideoClip(selectedVideo.id, { durationSeconds: Number((e.currentTarget as HTMLInputElement).value) || 3 })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Trim In (s)</span>
						<input
							type="number"
							step="0.5"
							min="0"
							value={selectedVideo.trimStartSeconds ?? 0}
							onchange={(e) => updateVideoClip(selectedVideo.id, { trimStartSeconds: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Speed</span>
						<select
							value={String(selectedVideo.speed ?? 1)}
							onchange={(e) => updateVideoClip(selectedVideo.id, { speed: Number((e.currentTarget as HTMLSelectElement).value) })}
							class="studio-input mt-0.5"
						>
							<option value="0.5">0.5× Slow-Mo</option>
							<option value="0.75">0.75×</option>
							<option value="1">1.0× Normal</option>
							<option value="1.5">1.5× Fast</option>
							<option value="2">2.0× Hyper</option>
						</select>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Visual FX</span>
						<select
							value={selectedVideo.fx ?? 'clean'}
							onchange={(e) => updateVideoClip(selectedVideo.id, { fx: (e.currentTarget as HTMLSelectElement).value as VideoFxPreset })}
							class="studio-input mt-0.5"
						>
							<option value="clean">Clean</option>
							<option value="beat-zoom">Beat Zoom Pulse</option>
							<option value="neon-grade">Neon Studio Grade</option>
							<option value="glitch-rgb">RGB Glitch Shift</option>
						</select>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Transition In</span>
						<select
							value={selectedVideo.transitionIn}
							onchange={(e) => updateVideoClip(selectedVideo.id, { transitionIn: (e.currentTarget as HTMLSelectElement).value as VideoTransition })}
							class="studio-input mt-0.5"
						>
							<option value="cut">Hard Beat Cut</option>
							<option value="fade">Crossfade</option>
							<option value="xfade">Smooth Xfade</option>
							<option value="dissolve">Film Dissolve</option>
							<option value="flash">White Flash Hit</option>
						</select>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Caption Style</span>
						<select
							value={selectedVideo.captionStyle ?? 'none'}
							onchange={(e) => updateVideoClip(selectedVideo.id, { captionStyle: (e.currentTarget as HTMLSelectElement).value as CaptionStyle })}
							class="studio-input mt-0.5"
						>
							<option value="none">None</option>
							<option value="lyric">Lower Kinetic</option>
							<option value="impact">Impact Center</option>
							<option value="hud">HUD Top-Left</option>
						</select>
					</label>
				</div>

				<label class="block">
					<span class="text-[9px] text-[var(--ink-label)] uppercase">Burned-In Kinetic Caption / Lyric Text</span>
					<input
						type="text"
						value={selectedVideo.caption}
						placeholder="Optional title or lyric burned into this clip…"
						onchange={(e) => updateVideoClip(selectedVideo.id, { caption: (e.currentTarget as HTMLInputElement).value })}
						class="studio-input mt-0.5"
					/>
				</label>
			</div>
		{:else if selectedAudio}
			<div class="border-t border-[var(--border-panel)] bg-[var(--bg-inspector)] p-3 space-y-2.5" data-testid="audio-clip-inspector">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="text-[11px] font-bold text-[var(--ink-bright)]">
						Audio Clip Inspector · {selectedAudio.label}
					</div>
					<div class="flex items-center gap-1.5">
						<button
							type="button"
							onclick={() => updateAudioClip(selectedAudio.id, { startSeconds: snapSec(selectedAudio.startSeconds) })}
							class="studio-btn studio-btn-sm"
						>
							Snap to Beat
						</button>
						<button
							type="button"
							onclick={() => updateAudioClip(selectedAudio.id, { muted: !selectedAudio.muted })}
							class="studio-btn studio-btn-sm"
						>
							{selectedAudio.muted ? 'Unmute' : 'Mute'}
						</button>
						<button type="button" onclick={() => removeAudio(selectedAudio.id)} class="studio-btn studio-btn-sm text-[var(--accent-danger-ink)]">Remove</button>
						<button type="button" onclick={() => (selectedAudioId = null)} aria-label="Close audio clip inspector" class="studio-btn studio-btn-sm studio-btn-ghost">Hide</button>
					</div>
				</div>

				<div class="grid gap-2.5 @sm:grid-cols-3 @2xl:grid-cols-6">
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Audio Bus</span>
						<select
							value={selectedAudio.bus}
							onchange={(e) => updateAudioClip(selectedAudio.id, { bus: (e.currentTarget as HTMLSelectElement).value as 'music' | 'sfx' | 'voice' })}
							class="studio-input mt-0.5"
						>
							<option value="music">A1 Music</option>
							<option value="sfx">A2 SFX</option>
							<option value="voice">A3 Voice</option>
						</select>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Start (s)</span>
						<input
							type="number"
							step="0.25"
							min="0"
							value={selectedAudio.startSeconds}
							onchange={(e) => updateAudioClip(selectedAudio.id, { startSeconds: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Duration (s)</span>
						<input
							type="number"
							step="0.5"
							min="0.5"
							max="600"
							value={selectedAudio.durationSeconds}
							onchange={(e) => updateAudioClip(selectedAudio.id, { durationSeconds: Math.max(0.5, Number((e.currentTarget as HTMLInputElement).value) || 4) })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Trim In (s)</span>
						<input
							type="number"
							step="0.5"
							min="0"
							value={selectedAudio.trimStartSeconds ?? 0}
							onchange={(e) => updateAudioClip(selectedAudio.id, { trimStartSeconds: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Gain (dB)</span>
						<input
							type="number"
							step="1"
							min="-24"
							max="12"
							value={selectedAudio.gainDb}
							onchange={(e) => updateAudioClip(selectedAudio.id, { gainDb: Number((e.currentTarget as HTMLInputElement).value) || 0 })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[9px] text-[var(--ink-label)] uppercase">Fade Out (s)</span>
						<input
							type="number"
							step="0.05"
							min="0"
							max="3"
							value={selectedAudio.fadeOutSeconds ?? 0.12}
							onchange={(e) => updateAudioClip(selectedAudio.id, { fadeOutSeconds: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
							class="studio-input mt-0.5 font-mono"
						/>
					</label>
				</div>
			</div>
		{/if}
	{/if}
</div>

{#if timeline}
	<SongComposer
		bind:this={songComposer}
		bind:songState
		{timeline}
		{projectName}
		{activeScene}
		{onAssetCreated}
		onAdd={addAsset}
		placement={audioDropTime}
		duration={totalDuration}
	/>
{/if}

<style>
	.collab-room {
		display: grid;
		grid-template-columns: minmax(0, 1fr) clamp(308px, 29%, 380px);
		padding: 10px;
		gap: 10px;
		background: radial-gradient(ellipse at 78% 10%, #2f2750a3, transparent 48%),
			radial-gradient(ellipse at 94% 90%, #17425275, transparent 40%), #090a11;
	}
	.collab-room.compact { grid-template-columns: minmax(0, 1fr) auto; }
	.first-shot { display: grid; justify-items: center; align-content: center; min-height: 190px; text-align: center; gap: 8px; padding: 16px; color: #bebed0; font-size: 12px; }
	.first-shot strong { font-size: 20px; color: #f5f3ff; letter-spacing: -.035em; }
	.first-shot svg { max-width: 100%; }
	.first-shot button { margin-top: 5px; }
	@container (max-width: 765px) {
		.collab-room, .collab-room.compact { grid-template-columns: minmax(0,1fr); }
	}
</style>
