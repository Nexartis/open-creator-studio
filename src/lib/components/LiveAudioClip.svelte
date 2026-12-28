<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { PlannedAudioClip } from '$lib/studio/timeline-windows';
	import { mediaUrl } from '$lib/studio/format';
	import { previewGain } from '$lib/studio/timeline-helpers';

	let {
		clip,
		position,
		context,
		onFault
	}: {
		clip: PlannedAudioClip;
		position: number;
		context: AudioContext | undefined;
		onFault: () => void;
	} = $props();
	let player: HTMLAudioElement;
	let gain: GainNode | undefined;
	let loaded = $state(false);
	let started = false;
	let disposed = false;
	onMount(() => {
		const element = player;
		let source: MediaElementAudioSourceNode | undefined;
		if (context) {
			gain = context.createGain();
			source = context.createMediaElementSource(player);
			source.connect(gain).connect(context.destination);
		}
		return () => {
			disposed = true;
			element.pause();
			source?.disconnect();
			gain?.disconnect();
			element.removeAttribute('src');
			element.load();
		};
	});
	$effect(() => {
		const offset = position - clip.startSeconds;
		if (!loaded || offset < 0 || offset >= clip.durationSeconds || clip.muted) {
			if (started) player.pause();
			started = false;
			return;
		}
		const rate = clip.playbackRate ?? 1;
		if (player.playbackRate !== rate) player.playbackRate = rate;
		const target = (clip.trimStartSeconds ?? 0) + offset * rate;
		if (target >= player.duration) {
			player.pause();
			started = false;
			return;
		}
		if (!started || (!player.seeking && Math.abs(player.currentTime - target) > 0.085)) {
			player.currentTime = target;
		}
		const level = previewGain(clip, offset);
		if (gain) gain.gain.setTargetAtTime(level, gain.context.currentTime, 0.004);
		else player.volume = Math.min(1, level);
		if (!started) {
			started = true;
			void player.play().catch(() => {
				if (!disposed && started) onFault();
			});
		}
	});
</script>

<audio
	bind:this={player}
	data-testid="live-audio-clip"
	preload="auto"
	src={mediaUrl(clip.sourcePath)}
	onloadedmetadata={() => (loaded = true)}
	onerror={() => {
		if (!disposed) onFault();
	}}
></audio>
