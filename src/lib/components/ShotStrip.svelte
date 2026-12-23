<!-- SPDX-License-Identifier: MIT -->
<script module lang="ts">
	// Decode at most two local clips at a time. Keep only the scaled canvas in the lane.
	const pending = new Set<() => void>();
	let active = 0;
	function next() {
		if (active >= 2) return;
		const job = pending.values().next().value;
		if (job) {
			pending.delete(job);
			job();
		}
	}
</script>

<script lang="ts">
	import { mediaUrl } from '$lib/studio/format';
	import type { TimelineVideoClip } from '$lib/studio/types';
	let { clip }: { clip: TimelineVideoClip } = $props();
	let canvas: HTMLCanvasElement;
	let loaded = $state(false);

	$effect(() => {
		const src = mediaUrl(clip.sourcePath);
		const trim = clip.trimStartSeconds ?? 0;
		const duration = clip.durationSeconds * (clip.speed ?? 1);
		const still = clip.kind === 'image';
		const el = canvas;
		loaded = false;
		const context = el.getContext('2d');
		if (!context || typeof IntersectionObserver === 'undefined') return;
		let stop: (() => void) | undefined;
		function decode() {
			active++;
			const video = still ? null : document.createElement('video');
			const img = still ? new Image() : null;
			const timeout = setTimeout(finish, 9000);
			let done = false;
			function finish() {
				if (done) return;
				done = true;
				clearTimeout(timeout);
				if (video) {
					video.onseeked = video.onerror = video.onloadedmetadata = null;
					video.removeAttribute('src');
					video.load();
				}
				if (img) {
					img.onload = img.onerror = null;
					img.removeAttribute('src');
				}
				active--;
				next();
			}
			stop = finish;
			const count = Math.min(8, Math.max(1, Math.round(el.clientWidth / 86)));
			el.width = count * 160;
			el.height = 90;
			let i = 0;
			function draw(source: HTMLVideoElement | HTMLImageElement, width: number, height: number) {
				if (!width || !height) return finish();
				const factor = Math.min(width / 160, height / 90);
				context?.drawImage(
					source,
					(width - 160 * factor) / 2,
					(height - 90 * factor) / 2,
					160 * factor,
					90 * factor,
					i * 160,
					0,
					160,
					90
				);
				loaded = true;
				i++;
			}
			if (img) {
				img.onerror = finish;
				img.onload = () => {
					while (i < count && !done) draw(img, img.naturalWidth, img.naturalHeight);
					finish();
				};
				img.src = src;
			}
			if (video) {
				video.muted = true;
				video.playsInline = true;
				video.preload = 'metadata';
				function seek() {
					if (!video || !Number.isFinite(video.duration) || video.duration <= trim) return finish();
					video.currentTime = trim + (Math.min(duration, video.duration - trim) * (i + 0.5)) / count;
				}
				video.onloadedmetadata = seek;
				video.onseeked = () => {
					draw(video, video.videoWidth, video.videoHeight);
					if (!done && i < count) seek();
					else finish();
				};
				video.onerror = finish;
				video.src = src;
			}
		}
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting || entry.boundingClientRect.width < 24) return;
			observer.disconnect();
			pending.add(decode);
			next();
		});
		observer.observe(el);
		return () => {
			observer.disconnect();
			pending.delete(decode);
			stop?.();
		};
	});
</script>

<span class={['strip', { loaded }]} aria-hidden="true"><canvas bind:this={canvas}></canvas></span>

<style>
	.strip,
	.strip::after,
	canvas {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
	}
	.strip {
		opacity: 0;
		transition: opacity 0.16s;
	}
	.strip.loaded {
		opacity: 1;
	}
	.strip::after {
		content: '';
		background: linear-gradient(180deg, #07081aca, transparent 48%, #050616bf);
	}
</style>
