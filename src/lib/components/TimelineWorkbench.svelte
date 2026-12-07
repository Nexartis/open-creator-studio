<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { LocalAssetRecord, StudioTimeline, TimelineAudioClip, TimelineVideoClip } from '$lib/studio/types';

	let {
		timeline,
		assets,
		rendering = false,
		onSaveTimeline,
		onRenderTimeline
	}: {
		timeline: StudioTimeline | null;
		assets: LocalAssetRecord[];
		rendering?: boolean;
		onSaveTimeline: (next: StudioTimeline) => void;
		onRenderTimeline: (next: StudioTimeline) => void;
	} = $props();

	let totalDuration = $derived.by(() => {
		if (!timeline) return 8;
		const vEnd = timeline.videoClips.reduce((acc, c) => acc + c.durationSeconds, 0);
		const aEnd = timeline.audioClips.reduce((acc, c) => Math.max(acc, c.startSeconds + c.durationSeconds), 0);
		return Math.max(6, vEnd, aEnd);
	});

	function reflowVideo(clips: TimelineVideoClip[]): TimelineVideoClip[] {
		let cursor = 0;
		return clips.map((c) => {
			const next = { ...c, startSeconds: Number(cursor.toFixed(2)) };
			cursor += c.durationSeconds;
			return next;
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

	function removeVideo(id: string) {
		if (!timeline) return;
		onSaveTimeline({
			...timeline,
			videoClips: reflowVideo(timeline.videoClips.filter((c) => c.id !== id))
		});
	}

	function toggleTransition(id: string) {
		if (!timeline) return;
		onSaveTimeline({
			...timeline,
			videoClips: timeline.videoClips.map((c) =>
				c.id === id ? { ...c, transitionIn: c.transitionIn === 'cut' ? 'fade' : 'cut' } : c
			)
		});
	}

	function removeAudio(id: string) {
		if (!timeline) return;
		onSaveTimeline({
			...timeline,
			audioClips: timeline.audioClips.filter((c) => c.id !== id)
		});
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
				durationSeconds: asset.durationSeconds > 0.5 ? Math.min(6, asset.durationSeconds) : 3.5,
				transitionIn: timeline.videoClips.length === 0 ? 'cut' : 'fade',
				caption: ''
			};
			onSaveTimeline({ ...timeline, videoClips: reflowVideo([...timeline.videoClips, clip]) });
		} else {
			const clip: TimelineAudioClip = {
				id: `a-${Date.now().toString(36)}`,
				bus: asset.kind === 'voice' ? 'voice' : 'music',
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: 0,
				durationSeconds: Math.max(2, asset.durationSeconds || 5),
				gainDb: 0,
				muted: false
			};
			onSaveTimeline({ ...timeline, audioClips: [...timeline.audioClips, clip] });
		}
	}
</script>

<div class="studio-panel">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">Multitrack NLE Timeline (V1 Video · A1 Music · A2 Voice)</div>
			<div class="studio-panel-sub">
				{#if timeline}
					{timeline.videoClips.length} video · {timeline.audioClips.length} audio · {totalDuration.toFixed(1)}s · Target {timeline.targetLufs} LUFS
				{:else}
					Loading timeline…
				{/if}
			</div>
		</div>

		{#if timeline}
			<div class="flex items-center gap-2">
				<select
					aria-label="Master loudness target"
					value={String(timeline.targetLufs)}
					onchange={(e) =>
						onSaveTimeline({ ...timeline, targetLufs: Number((e.currentTarget as HTMLSelectElement).value) })}
					class="studio-select"
				>
					<option value="-14">-14 LUFS (Web / Creator Cubi)</option>
					<option value="-23">-23 LUFS (Broadcast TV EBU R128)</option>
				</select>
				<button
					type="button"
					disabled={rendering || timeline.videoClips.length === 0}
					onclick={() => onRenderTimeline(timeline)}
					class="studio-btn studio-btn-primary"
				>
					{rendering ? 'Mastering BT.709 Timeline…' : 'Assemble & Master Timeline'}
				</button>
			</div>
		{/if}
	</div>

	{#if timeline}
		<div class="space-y-3 bg-[var(--bg-timeline)] p-3">
			<!-- V1 Video Lane -->
			<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
				<div class="mb-1.5 flex items-center justify-between text-[10px]">
					<span class="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--ink-bright)]">
						<span class="h-2.5 w-1.5 rounded-sm" style="background: var(--track-v1)"></span>
						V1 VIDEO / STILLS
					</span>
					<span class="font-mono text-[var(--ink-label)]">{timeline.width}×{timeline.height} · {timeline.fps}fps BT.709</span>
				</div>

				{#if timeline.videoClips.length === 0}
					<div class="rounded border border-dashed border-[var(--border-panel)] py-3 text-center text-[11px] text-[var(--ink-label)]">
						No video or keyframe clips on V1 yet — generate or import assets in <strong>Station 1 (Model Lab)</strong> and click <strong>+ Timeline</strong>.
					</div>
				{:else}
					<div class="flex flex-wrap gap-1.5">
						{#each timeline.videoClips as clip, idx (clip.id)}
							<div
								class="flex min-w-[180px] flex-1 flex-col gap-1 rounded-[4px] border p-2 text-[10px]"
								style="background: var(--clip-v1-bg); border-color: var(--clip-v1-bd);"
							>
								<div class="flex items-center justify-between gap-1 font-mono text-[var(--ink-bright)]">
									<span class="truncate font-semibold">{idx + 1}. {clip.label}</span>
									<span>{clip.durationSeconds.toFixed(1)}s</span>
								</div>
								<div class="flex items-center justify-between gap-1 text-[9px] text-white/75">
									<span>{clip.kind.toUpperCase()} · {clip.transitionIn}</span>
									<div class="flex gap-1">
										<button type="button" onclick={() => moveVideo(idx, -1)} class="rounded bg-black/35 px-1.5 py-0.5 hover:bg-black/60" title="Move left">←</button>
										<button type="button" onclick={() => moveVideo(idx, 1)} class="rounded bg-black/35 px-1.5 py-0.5 hover:bg-black/60" title="Move right">→</button>
										<button type="button" onclick={() => toggleTransition(clip.id)} class="rounded bg-black/35 px-1.5 py-0.5 hover:bg-black/60" title="Toggle cut/fade">fx</button>
										<button type="button" onclick={() => removeVideo(clip.id)} class="rounded bg-black/45 px-1.5 py-0.5 hover:bg-red-700/70" title="Remove">×</button>
									</div>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</div>

			<!-- A1/A2 Audio Lane -->
			<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
				<div class="mb-1.5 flex items-center justify-between text-[10px]">
					<span class="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--ink-bright)]">
						<span class="h-2.5 w-1.5 rounded-sm" style="background: var(--track-a1)"></span>
						A1 / A2 AUDIO BUSES
					</span>
					<span class="font-mono text-[var(--ink-label)]">48 kHz Stereo · EBU R128</span>
				</div>

				{#if timeline.audioClips.length === 0}
					<div class="text-[10px] text-[var(--ink-label)]">
						Auto-generates a beat-locked {timeline.bpm} BPM bed on render if no A1/A2 clips are added.
					</div>
				{:else}
					<div class="flex flex-wrap gap-1.5">
						{#each timeline.audioClips as clip (clip.id)}
							<div
								class="flex min-w-[180px] flex-1 items-center justify-between gap-2 rounded-[4px] border p-2 text-[10px]"
								style="background: {clip.bus === 'voice' ? 'var(--clip-a2-bg)' : 'var(--clip-a1-bg)'}; border-color: {clip.bus === 'voice' ? 'var(--clip-a2-bd)' : 'var(--clip-a1-bd)'};"
							>
								<div class="min-w-0">
									<div class="truncate font-mono font-semibold text-[var(--ink-bright)]">{clip.bus.toUpperCase()} · {clip.label}</div>
									<div class="text-[9px] text-white/75">{clip.durationSeconds.toFixed(1)}s · {clip.gainDb} dB</div>
								</div>
								<button type="button" onclick={() => removeAudio(clip.id)} class="rounded bg-black/45 px-1.5 py-0.5 text-white hover:bg-red-700/70">×</button>
							</div>
						{/each}
					</div>
				{/if}
			</div>

			<!-- Quick Add from Take Bin -->
			{#if assets.length > 0}
				<div class="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
					<span class="text-[10px] text-[var(--ink-label)]">Quick Add Take:</span>
					{#each assets.slice(0, 6) as a (a.id)}
						<button type="button" onclick={() => addAsset(a)} class="studio-btn studio-btn-sm">
							+ {a.kind} ({a.engine})
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</div>
