<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type {
		CaptionStyle,
		LocalAssetRecord,
		StudioTimeline,
		TimelineAudioClip,
		TimelineVideoClip,
		VideoFxPreset,
		VideoTransition
	} from '$lib/studio/types';

	let {
		timeline,
		assets,
		fallbackVideoPath = null,
		rendering = false,
		onSaveTimeline,
		onRenderTimeline
	}: {
		timeline: StudioTimeline | null;
		assets: LocalAssetRecord[];
		fallbackVideoPath?: string | null;
		rendering?: boolean;
		onSaveTimeline: (next: StudioTimeline) => void;
		onRenderTimeline: (next: StudioTimeline) => void;
	} = $props();

	let monitorVideoPath = $derived(timeline?.lastMasterPath ?? fallbackVideoPath ?? null);

	let selectedVideoId = $state<string | null>(null);
	let selectedAudioId = $state<string | null>(null);
	let playheadSec = $state(0);
	let isPlaying = $state(false);
	let videoEl = $state<HTMLVideoElement | undefined>(undefined);
	let addDrawerOpen = $state(false);

	let totalDuration = $derived.by(() => {
		if (!timeline) return 10;
		const vEnd = timeline.videoClips.reduce((acc, c) => acc + c.durationSeconds, 0);
		const aEnd = timeline.audioClips.reduce((acc, c) => Math.max(acc, c.startSeconds + c.durationSeconds), 0);
		return Math.max(8, vEnd, aEnd);
	});
	let playheadRatio = $derived(Math.max(0, Math.min(1, playheadSec / Math.max(0.1, totalDuration))));
	let barBeat = $derived.by(() => {
		const bpm = Math.max(60, timeline?.bpm ?? 120);
		const beats = playheadSec * (bpm / 60);
		const bar = Math.floor(beats / 4) + 1;
		const beat = Math.floor(beats % 4) + 1;
		const sub = Math.floor((beats - Math.floor(beats)) * 4) + 1;
		return { bar, beat, sub };
	});

	let selectedVideo = $derived(timeline?.videoClips.find((c) => c.id === selectedVideoId) ?? null);
	let selectedAudio = $derived(timeline?.audioClips.find((c) => c.id === selectedAudioId) ?? null);

	$effect(() => {
		if (timeline && !selectedVideoId && !selectedAudioId && timeline.videoClips.length > 0) {
			selectedVideoId = timeline.videoClips[0].id;
		}
	});

	function reflowVideo(clips: TimelineVideoClip[]): TimelineVideoClip[] {
		let cursor = 0;
		return clips.map((c) => {
			const next = { ...c, startSeconds: Number(cursor.toFixed(2)) };
			cursor += c.durationSeconds;
			return next;
		});
	}

	function updateVideoClip(id: string, patch: Partial<TimelineVideoClip>) {
		if (!timeline) return;
		const nextClips = reflowVideo(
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
		const copy = [...timeline.videoClips];
		const [item] = copy.splice(idx, 1);
		copy.splice(target, 0, item);
		onSaveTimeline({ ...timeline, videoClips: reflowVideo(copy) });
	}

	function duplicateVideo(clip: TimelineVideoClip) {
		if (!timeline) return;
		const dup: TimelineVideoClip = {
			...clip,
			id: `v-${Date.now().toString(36)}`,
			label: `${clip.label} (copy)`
		};
		onSaveTimeline({ ...timeline, videoClips: reflowVideo([...timeline.videoClips, dup]) });
		selectedVideoId = dup.id;
		selectedAudioId = null;
	}

	function removeVideo(id: string) {
		if (!timeline) return;
		const rest = reflowVideo(timeline.videoClips.filter((c) => c.id !== id));
		if (selectedVideoId === id) selectedVideoId = rest[0]?.id ?? null;
		onSaveTimeline({ ...timeline, videoClips: rest });
	}

	function removeAudio(id: string) {
		if (!timeline) return;
		const rest = timeline.audioClips.filter((c) => c.id !== id);
		if (selectedAudioId === id) selectedAudioId = null;
		onSaveTimeline({ ...timeline, audioClips: rest });
	}

	function snapSecToBeat(sec: number): number {
		const bpm = Math.max(60, timeline?.bpm ?? 120);
		const beatSec = 60 / bpm;
		return Number((Math.round(sec / beatSec) * beatSec).toFixed(2));
	}

	function addAsset(asset: LocalAssetRecord) {
		if (!timeline) return;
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
			onSaveTimeline({ ...timeline, videoClips: reflowVideo([...timeline.videoClips, clip]) });
			selectedVideoId = clip.id;
			selectedAudioId = null;
		} else {
			const bus: 'music' | 'sfx' | 'voice' =
				asset.kind === 'voice' ? 'voice' : asset.engine.includes('sfx') ? 'sfx' : 'music';
			const clip: TimelineAudioClip = {
				id: `a-${Date.now().toString(36)}`,
				bus,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: snapSecToBeat(playheadSec),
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

	function togglePlay() {
		if (!videoEl) return;
		if (videoEl.paused) void videoEl.play();
		else videoEl.pause();
	}

	function handleRulerClick(e: MouseEvent) {
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
		playheadSec = Number((ratio * totalDuration).toFixed(2));
		if (videoEl && Number.isFinite(videoEl.duration)) {
			videoEl.currentTime = Math.min(videoEl.duration, playheadSec);
		}
	}

	function busClips(bus: 'music' | 'sfx' | 'voice'): TimelineAudioClip[] {
		return timeline?.audioClips.filter((c) => c.bus === bus) ?? [];
	}
</script>

<div class="studio-panel" data-testid="nle-timeline-editor">
	<!-- Master Monitor + Transport Bar -->
	{#if monitorVideoPath}
		<div class="relative flex items-center justify-center bg-[var(--bg-preview)] px-3 py-2 border-b border-[var(--border-subtle)]">
			<div class="relative aspect-video h-[220px] max-w-full overflow-hidden rounded-[5px] border border-[var(--border-subtle)] bg-black">
				<video
					bind:this={videoEl}
					controls
					playsinline
					preload="metadata"
					ontimeupdate={() => {
						if (videoEl) playheadSec = videoEl.currentTime;
					}}
					onplay={() => (isPlaying = true)}
					onpause={() => (isPlaying = false)}
					src={`/api/media?path=${encodeURIComponent(monitorVideoPath)}`}
					class="h-full w-full object-contain"
				>
					<track kind="captions" />
				</video>
				<div class="pointer-events-none absolute top-2 right-2 rounded bg-black/75 px-2 py-0.5 font-mono text-[9px] font-bold text-[var(--accent-ready-ink)] border border-white/10">
					MASTER MONITOR · {timeline?.width ?? 1280}×{timeline?.height ?? 720} · {timeline?.fps ?? 30}fps
				</div>
			</div>
		</div>
	{/if}

	<!-- Precision Transport & Mastering Bar -->
	<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-panel)] bg-[var(--bg-toolbar)] px-3 py-2">
		<div class="flex flex-wrap items-center gap-2">
			<button
				type="button"
				onclick={togglePlay}
				disabled={!monitorVideoPath}
				class="studio-btn studio-btn-sm"
				title="Play / Pause Master Monitor"
			>
				{isPlaying ? '❚❚' : '▶'}
			</button>
			<span class="font-mono text-[11px] font-semibold text-[var(--ink-bright)] tabular-nums">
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
							onSaveTimeline({ ...timeline, bpm: Math.max(60, Math.min(200, Number((e.currentTarget as HTMLInputElement).value) || 120)) })}
						class="studio-input !w-[70px] !px-1.5 !py-0.5 text-center font-mono tabular-nums"
					/>
				</label>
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
					<option value="-23">-23 LUFS (Broadcast TV)</option>
					<option value="-11">-11 LUFS (Club / DJ)</option>
				</select>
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

	<!-- 4-Lane Interactive NLE Timeline -->
	{#if timeline}
		<div class="relative bg-[var(--bg-timeline)] select-none">
			<!-- Playhead line -->
			<div
				class="pointer-events-none absolute top-0 bottom-0 z-20 w-px bg-[var(--ink-bright)]"
				style="left: calc(108px + (100% - 108px) * {playheadRatio});"
			></div>

			<!-- Clickable Time / Beat Ruler -->
			<div class="grid h-6 grid-cols-[108px_1fr] border-b border-[var(--border-track)] bg-[var(--bg-sidebar)]">
				<div class="flex items-center border-r border-[var(--border-panel)] px-2 font-mono text-[9px] font-bold text-[var(--ink-dim)] uppercase">
					BEAT RULER
				</div>
				<button
					type="button"
					aria-label="Scrub timeline playhead"
					onclick={handleRulerClick}
					class="relative h-full w-full cursor-pointer text-left"
				>
					{#each [0, 0.25, 0.5, 0.75, 1] as frac}
						<span
							class="absolute top-1 font-mono text-[9px] text-[var(--ink-label)]"
							style="left: {Math.min(93, frac * 100)}%;"
						>
							{(frac * totalDuration).toFixed(1)}s
						</span>
					{/each}
				</button>
			</div>

			<!-- V1 VIDEO / STILLS Lane -->
			<div class="grid min-h-[58px] grid-cols-[108px_1fr] border-b border-[var(--border-subtle)]">
				<div class="flex items-center gap-1.5 border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] px-2 font-mono text-[10px] font-semibold text-[var(--ink-bright)]">
					<span class="h-3 w-1.5 rounded-sm" style="background: var(--track-v1)"></span>
					<span>V1 VIDEO</span>
				</div>
				<div class="relative flex items-center gap-1 p-1.5 overflow-x-auto">
					{#if timeline.videoClips.length === 0}
						<div class="w-full rounded border border-dashed border-[var(--border-panel)] py-2.5 text-center text-[11px] text-[var(--ink-label)]">
							Click <strong>+ Add Clip</strong> or drop keyframes/videos from Station 1 onto V1.
						</div>
					{:else}
						{#each timeline.videoClips as clip, idx (clip.id)}
							{@const pct = Math.max(12, (clip.durationSeconds / totalDuration) * 100)}
							<button
								type="button"
								onclick={() => {
									selectedVideoId = clip.id;
									selectedAudioId = null;
								}}
								class="flex h-11 shrink-0 flex-col justify-between overflow-hidden rounded-[4px] border px-2 py-1 text-left transition-all {selectedVideoId === clip.id
									? 'ring-2 ring-white'
									: 'opacity-90 hover:opacity-100'}"
								style="width: {pct}%; min-width: 148px; background: var(--clip-v1-bg); border-color: var(--clip-v1-bd);"
							>
								<div class="flex items-center justify-between gap-1 font-mono text-[10px] font-semibold text-white">
									<span class="truncate">{idx + 1}. {clip.label}</span>
									<span class="shrink-0">{clip.durationSeconds.toFixed(1)}s</span>
								</div>
								<div class="flex items-center justify-between gap-1 font-mono text-[9px] text-white/80">
									<span class="truncate">{clip.kind.toUpperCase()} · {clip.fx ?? 'clean'} · {clip.transitionIn}</span>
									{#if clip.caption}
										<span class="shrink-0 rounded bg-black/40 px-1">CC</span>
									{/if}
								</div>
							</button>
						{/each}
					{/if}
				</div>
			</div>

			<!-- A1 MUSIC, A2 SFX, A3 VOICE Lanes -->
			{#each [
				{ bus: 'music' as const, name: 'A1 MUSIC', track: 'var(--track-a1)', bg: 'var(--clip-a1-bg)', bd: 'var(--clip-a1-bd)' },
				{ bus: 'sfx' as const, name: 'A2 SFX', track: '#325b52', bg: '#476e63', bd: '#6a9688' },
				{ bus: 'voice' as const, name: 'A3 VOICE', track: 'var(--track-a2)', bg: 'var(--clip-a2-bg)', bd: 'var(--clip-a2-bd)' }
			] as lane (lane.bus)}
				{@const laneClips = busClips(lane.bus)}
				<div class="grid min-h-[42px] grid-cols-[108px_1fr] border-b border-[var(--border-subtle)]">
					<div class="flex items-center gap-1.5 border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] px-2 font-mono text-[10px] font-semibold text-[var(--ink-main)]">
						<span class="h-3 w-1.5 rounded-sm" style="background: {lane.track}"></span>
						<span>{lane.name}</span>
					</div>
					<div class="relative flex items-center gap-1.5 p-1 overflow-x-auto">
						{#if laneClips.length === 0}
							<span class="px-2 font-mono text-[9px] text-[var(--ink-dim)]">Empty lane</span>
						{:else}
							{#each laneClips as clip (clip.id)}
								<button
									type="button"
									onclick={() => {
										selectedAudioId = clip.id;
										selectedVideoId = null;
									}}
									class="flex h-8 min-w-[160px] items-center justify-between gap-2 rounded-[4px] border px-2 text-left {selectedAudioId === clip.id
										? 'ring-2 ring-white'
										: ''} {clip.muted ? 'opacity-45' : ''}"
									style="background: {lane.bg}; border-color: {lane.bd};"
								>
									<span class="truncate font-mono text-[10px] font-semibold text-white">{clip.label}</span>
									<span class="shrink-0 font-mono text-[9px] text-white/80">
										@{clip.startSeconds.toFixed(1)}s · {clip.durationSeconds.toFixed(1)}s · {clip.gainDb >= 0 ? `+${clip.gainDb}` : clip.gainDb}dB
									</span>
								</button>
							{/each}
						{/if}
					</div>
				</div>
			{/each}
		</div>

		<!-- Full Clip Inspector Panel -->
		{#if selectedVideo}
			{@const vIdx = timeline.videoClips.findIndex((c) => c.id === selectedVideo.id)}
			<div class="border-t border-[var(--border-panel)] bg-[var(--bg-inspector)] p-3 space-y-2.5" data-testid="video-clip-inspector">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="text-[11px] font-bold text-[var(--ink-bright)]">
						V1 Clip Inspector · {selectedVideo.label}
					</div>
					<div class="flex items-center gap-1.5">
						<button type="button" onclick={() => moveVideo(vIdx, -1)} class="studio-btn studio-btn-sm">← Earlier</button>
						<button type="button" onclick={() => moveVideo(vIdx, 1)} class="studio-btn studio-btn-sm">Later →</button>
						<button type="button" onclick={() => duplicateVideo(selectedVideo)} class="studio-btn studio-btn-sm">Duplicate</button>
						<button type="button" onclick={() => removeVideo(selectedVideo.id)} class="studio-btn studio-btn-sm text-[var(--accent-danger-ink)]">Remove</button>
					</div>
				</div>

				<div class="grid gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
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
							onclick={() => updateAudioClip(selectedAudio.id, { startSeconds: snapSecToBeat(selectedAudio.startSeconds) })}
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
					</div>
				</div>

				<div class="grid gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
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
