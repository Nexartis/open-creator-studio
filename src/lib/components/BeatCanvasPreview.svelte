<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount } from 'svelte';
	import type { StudioScene } from '$lib/studio/types';

	let {
		scene,
		projectTitle = STUDIO_DISPLAY_NAME
	}: {
		scene: StudioScene;
		projectTitle?: string;
	} = $props();

	let canvas: HTMLCanvasElement | undefined = $state();
	let playing = $state(true);

	onMount(() => {
		if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
			playing = false;
		}
		let raf = 0;
		const start = performance.now();

		const renderFrame = (now: number) => {
			if (canvas) {
				const ctx = canvas.getContext('2d');
				if (ctx) {
					const w = canvas.width;
					const h = canvas.height;
					const t = playing ? (now - start) / 1000 : 0;
					const pal = scene.paletteAnchors;
					const bg0 = pal[0] ?? '#09090B';
					const bg1 = pal[1] ?? '#1C1917';
					const accent = pal[2] ?? '#C9973B';
					const glow = pal[3] ?? '#38BDF8';

					const beatPhase = (t * (scene.bpm / 60)) % 1;
					const beatPulse = Math.exp(-beatPhase * 5.0);
					const cx = w * 0.5;
					const cy = h * 0.44;

					// Deep atmospheric radial backdrop
					const grad = ctx.createRadialGradient(cx, cy, 12, cx, cy, w * 0.68);
					grad.addColorStop(0, bg1);
					grad.addColorStop(0.55, bg0);
					grad.addColorStop(1, '#050507');
					ctx.fillStyle = grad;
					ctx.fillRect(0, 0, w, h);

					// Orbital studio particles
					for (let i = 0; i < 64; i++) {
						const angle = (i / 64) * Math.PI * 2 + t * (0.14 + (i % 5) * 0.03);
						const dist = 70 + ((i * 23) % 175) + beatPulse * 8;
						const px = cx + Math.cos(angle) * dist * 1.65;
						const py = cy + Math.sin(angle) * dist * 0.78;
						const r = 0.9 + (i % 3) * 0.5 + beatPulse * 0.45;
						ctx.beginPath();
						ctx.arc(px, py, r, 0, Math.PI * 2);
						ctx.fillStyle = i % 4 === 0 ? glow : '#F4F4F5';
						ctx.globalAlpha = 0.25 + (i % 5) * 0.12;
						ctx.fill();
					}

					// Beat-locked central halo & core ring
					const coreR = 42 + beatPulse * 8;
					const halo = ctx.createRadialGradient(cx, cy, coreR * 0.75, cx, cy, coreR * 2.2);
					halo.addColorStop(0, glow);
					halo.addColorStop(0.55, accent);
					halo.addColorStop(1, 'transparent');
					ctx.globalAlpha = 0.26 + beatPulse * 0.24;
					ctx.fillStyle = halo;
					ctx.beginPath();
					ctx.arc(cx, cy, coreR * 2.2, 0, Math.PI * 2);
					ctx.fill();

					ctx.globalAlpha = 1;
					ctx.fillStyle = '#09090B';
					ctx.beginPath();
					ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
					ctx.fill();
					ctx.strokeStyle = accent;
					ctx.globalAlpha = 0.55 + beatPulse * 0.4;
					ctx.lineWidth = 1.5;
					ctx.stroke();

					// Equalizer waveform bars
					const barCount = 44;
					const barStep = (w * 0.72) / barCount;
					const startX = (w - barCount * barStep) * 0.5;
					const baseY = h * 0.78;
					for (let i = 0; i < barCount; i++) {
						const norm = i / (barCount - 1);
						const arch = Math.sin(norm * Math.PI);
						const wave = 0.35 + 0.65 * Math.abs(Math.sin(t * (scene.bpm / 30) + i * 0.42));
						const bh = Math.max(5, (14 + beatPulse * 68 * arch) * wave);
						ctx.fillStyle = i % 3 === 0 ? glow : accent;
						ctx.globalAlpha = 0.38 + beatPulse * 0.45;
						ctx.fillRect(startX + i * barStep, baseY - bh, Math.max(2, barStep - 3), bh);
					}

					// Minimalist HUD
					ctx.globalAlpha = 0.8;
					ctx.fillStyle = '#F4F4F5';
					ctx.font = '600 11px Inter, sans-serif';
					ctx.textAlign = 'left';
					ctx.fillText(
						`${String(scene.index + 1).padStart(2, '0')} · ${scene.title.toUpperCase()}`,
						18,
						26
					);
					ctx.textAlign = 'right';
					ctx.fillStyle = accent;
					ctx.fillText(`${projectTitle} · ${scene.bpm} BPM · ${scene.musicalKey}`, w - 18, 26);

					if (scene.captionCue) {
						ctx.textAlign = 'center';
						ctx.globalAlpha = 0.88;
						ctx.fillStyle = '#F4F4F5';
						ctx.font = 'italic 14px Inter, sans-serif';
						ctx.fillText(`“${scene.captionCue}”`, cx, h - 22);
					}
					ctx.globalAlpha = 1;
				}
			}
			if (playing) {
				raf = requestAnimationFrame(renderFrame);
			} else {
				raf = 0;
			}
		};
		raf = requestAnimationFrame(renderFrame);
		const kick = () => {
			if (playing && !raf) raf = requestAnimationFrame(renderFrame);
		};
		const interval = setInterval(kick, 250);
		return () => {
			clearInterval(interval);
			if (raf) cancelAnimationFrame(raf);
		};
	});
</script>

<div class="relative overflow-hidden rounded-[6px] border border-[var(--border-panel)] bg-black">
	<canvas bind:this={canvas} width={768} height={432} class="block aspect-video w-full"></canvas>
	<div class="absolute right-3 bottom-3 flex items-center gap-2">
		<button
			type="button"
			aria-pressed={playing}
			onclick={() => (playing = !playing)}
			class="studio-btn studio-btn-sm"
		>
			{playing ? 'Pause Preview' : 'Play Preview'}
		</button>
	</div>
</div>
