<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount, type Snippet } from 'svelte';
	import type { WorkflowPreset } from './BlankCanvasWorkflow.svelte';

	let {
		children,
		presets,
		projectTitle,
		projectsLoading,
		importing,
		onEditor,
		onSong,
		onProjects,
		onImport,
		onAsk,
		onConnectAgent,
		onPreset
	}: {
		children: Snippet;
		presets: WorkflowPreset[];
		projectTitle: string | null;
		projectsLoading: boolean;
		importing: boolean;
		onEditor: () => void;
		onSong: () => void;
		onProjects: () => void;
		onImport: () => void;
		onAsk: () => void;
		onConnectAgent?: () => void;
		onPreset: (preset: WorkflowPreset) => void;
	} = $props();

	const icons: Record<string, string> = {
		'auto-edit-cut': 'M3 4h18v16H3z M3 9h18M3 15h18M8 4v5m8 6v5m-5-11v6',
		'generate-new-media': 'M10 3q0 8 8 8-8 0-8 9 0-9-8-9 8 0 8-8zM19 2v5m-2.5-2.5h5M19 15v6m-3-3h6',
		'upload-videos-showrunner': 'M3 5h13v14H3zM16 10l5-3v10l-5-3',
		'upload-album': 'M3 10v4M7.5 6v12M12 3v18M16.5 8v8M21 10v4',
		'send-collection-showrunners': 'M3 11L21 3l-8 18-3-7zM10 14L21 3',
		'customize-cubicube': 'M12 3l9 5v9l-9 5-9-5V8zM3 8l9 5 9-5m-9 5v9'
	};

	let stageEl: HTMLElement | undefined = $state();
	let tiltX = $state(0);
	let tiltY = $state(0);
	let floatY = $state(0);
	let floatRoll = $state(0);
	let shimmerPos = $state(28);
	let targetTiltX = 0;
	let targetTiltY = 0;

	onMount(() => {
		const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
		if (preference.matches) return;

		let rafId = 0;
		const start = performance.now();
		const tick = (now: number) => {
			if (preference.matches) {
				floatY = 0;
				floatRoll = 0;
				tiltX = 0;
				tiltY = 0;
				return;
			}
			const t = (now - start) / 1000;
			const tau = Math.PI * 2;
			floatY =
				Math.sin((t * tau) / 11) * 4.2 +
				Math.sin((t * tau) / 19) * 2.0 +
				Math.sin((t * tau) / 29) * 1.0;
			floatRoll = Math.sin((t * tau) / 15) * 1.3 + Math.sin((t * tau) / 23) * 0.65;
			shimmerPos = 50 + Math.sin((t * tau) / 9.5) * 38;

			tiltX += (targetTiltX - tiltX) * 0.085;
			tiltY += (targetTiltY - tiltY) * 0.085;
			rafId = window.requestAnimationFrame(tick);
		};
		rafId = window.requestAnimationFrame(tick);

		return () => window.cancelAnimationFrame(rafId);
	});

	function handlePointerMove(event: PointerEvent) {
		if (!stageEl) return;
		const rect = stageEl.getBoundingClientRect();
		const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
		const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
		targetTiltY = Math.max(-1, Math.min(1, nx)) * 9;
		targetTiltX = Math.max(-1, Math.min(1, -ny)) * 6.5;
	}

	function handlePointerLeave() {
		targetTiltX = 0;
		targetTiltY = 0;
	}

	const visorTransform = $derived(
		`perspective(1100px) translate3d(${(tiltY * 1.05).toFixed(2)}px, ${(floatY - tiltX * 0.75).toFixed(2)}px, 28px) rotateX(${tiltX.toFixed(2)}deg) rotateY(${tiltY.toFixed(2)}deg) rotateZ(${floatRoll.toFixed(2)}deg)`
	);

	const wordmarkTransform = $derived(
		`perspective(1200px) translate3d(${(-tiltY * 0.55).toFixed(2)}px, ${(tiltX * 0.45).toFixed(2)}px, 0px) rotateX(${(tiltX * 0.22).toFixed(2)}deg) rotateY(${(tiltY * 0.22).toFixed(2)}deg)`
	);
</script>

<div class="launch" data-testid="studio-launch">
	<section class="studio-hub" aria-label="Studio workflows">
		<div
			class="hcs-stage"
			bind:this={stageEl}
			onpointermove={handlePointerMove}
			onpointerleave={handlePointerLeave}
			aria-hidden="true"
		>
			<!-- Brushed Metallic HCS Wordmark -->
			<div class="hcs-wordmark" style:transform={wordmarkTransform}>
				<svg viewBox="0 0 1100 540" preserveAspectRatio="xMidYMid meet" class="hcs-svg">
					<defs>
						<linearGradient id="ocs-launch-metal-base" x1="0%" y1="0%" x2="0%" y2="100%">
							<stop offset="0%" stop-color="#3e3c39" />
							<stop offset="16%" stop-color="#69655f" />
							<stop offset="30%" stop-color="#edeae4" />
							<stop offset="42%" stop-color="#9e9991" />
							<stop offset="56%" stop-color="#4c4945" />
							<stop offset="72%" stop-color="#c6c1b8" />
							<stop offset="88%" stop-color="#e5e1da" />
							<stop offset="100%" stop-color="#76716a" />
						</linearGradient>

						<linearGradient
							id="ocs-launch-specular-sweep"
							x1="0%"
							y1={`${Math.max(0, shimmerPos - 26)}%`}
							x2="12%"
							y2={`${Math.min(100, shimmerPos + 26)}%`}
						>
							<stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
							<stop offset="42%" stop-color="#faf8f5" stop-opacity="0.34" />
							<stop offset="50%" stop-color="#ffffff" stop-opacity="0.72" />
							<stop offset="58%" stop-color="#efeae1" stop-opacity="0.28" />
							<stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
						</linearGradient>

						<pattern id="ocs-launch-brushed-grain" width="120" height="6" patternUnits="userSpaceOnUse">
							<line
								x1="0"
								y1="1"
								x2="120"
								y2="1"
								stroke="#000000"
								stroke-opacity="0.14"
								stroke-width="0.8"
							/>
							<line
								x1="0"
								y1="3.5"
								x2="120"
								y2="3.5"
								stroke="#ffffff"
								stroke-opacity="0.09"
								stroke-width="0.6"
							/>
							<line
								x1="0"
								y1="5.2"
								x2="120"
								y2="5.2"
								stroke="#000000"
								stroke-opacity="0.1"
								stroke-width="0.5"
							/>
						</pattern>
					</defs>

					<text x="550" y="422" text-anchor="middle" class="hcs-text" fill="url(#ocs-launch-metal-base)">
						HCS
					</text>
					<text
						x="550"
						y="422"
						text-anchor="middle"
						class="hcs-text"
						fill="url(#ocs-launch-brushed-grain)"
					>
						HCS
					</text>
					<text
						x="550"
						y="422"
						text-anchor="middle"
						class="hcs-text"
						fill="url(#ocs-launch-specular-sweep)"
					>
						HCS
					</text>
				</svg>
			</div>

			<!-- Floating 3D Spatial Visor -->
			<div class="visor-wrap">
				<div class="visor-rig" style:transform={visorTransform}>
					<img
						src="/brand/open-creator-studio-visor.png"
						alt=""
						class="visor-img"
						draggable="false"
					/>
				</div>
			</div>
		</div>

		<h1 data-testid="blank-canvas-headline">{STUDIO_DISPLAY_NAME}</h1>
		<div class="workflows-dock">
			<div class="dock-bar">
				<div class="dock-left">
					<button
						type="button"
						class="quick-chip"
						data-testid="launch-projects"
						onclick={onProjects}
						title="Choose or create a project"
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h7l2 3h9v11H3zm0 6h18" /></svg>
						<span>{projectTitle || 'Choose a project'}</span>
						<svg viewBox="0 0 24 24" aria-hidden="true" class="caret"><path d="M7 10l5 5 5-5" /></svg>
					</button>
					<button type="button" class="quick-chip primary-chip" data-testid="launch-collab" onclick={onEditor}>
						<span>Collab editor</span>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16m-7-7 7 7-7 7" /></svg>
					</button>
					<button
						type="button"
						class="quick-chip"
						data-testid="launch-song"
						disabled={projectsLoading}
						onclick={onSong}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true">
							<path d="M9 18V5l12-2v13M9 18a3.5 3 0 1 1-7 0a3.5 3 0 1 1 7 0M21 16a3.5 3 0 1 1-7 0a3.5 3 0 1 1 7 0" />
						</svg>
						<span>Create song</span>
					</button>
					<button
						type="button"
						class="quick-chip"
						data-testid="launch-import"
						onclick={onImport}
						disabled={importing}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14v5h16v-5M12 15V4m-5 5 5-5 5 5" /></svg>
						<span>{importing ? 'Importing…' : 'Import files'}</span>
					</button>
				</div>

				<div class="dock-right">
					{#if onConnectAgent}
						<button
							type="button"
							class="quick-chip ask-chip"
							data-testid="launch-handoff-agent-btn"
							onclick={onConnectAgent}
							title="Download Studio skill or connect Claude, ChatGPT, Antigravity, or Cursor over MCP"
						>
							<svg viewBox="0 0 24 24" aria-hidden="true">
								<path d="M12 3v12m-4-4 4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
							</svg>
							<span>Give to AI agent</span>
						</button>
					{/if}
					<button type="button" class="quick-chip ask-chip" data-testid="open-custom-prompt-btn" onclick={onAsk}>
						<svg viewBox="0 0 24 24" aria-hidden="true">
							<path d="M5 4h14q2 0 2 2v9q0 2-2 2h-9l-6 4v-4q-1 0-1-2V6q0-2 2-2zM8 9h8m-8 4h5" />
						</svg>
						<span>Ask agent</span>
					</button>
				</div>
			</div>

			<div class="workflows" data-testid="workflow-presets-grid">
				{#each presets as preset (preset.id)}
					<button
						type="button"
						class="workflow"
						data-testid="preset-{preset.id}"
						onclick={() => onPreset(preset)}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true" class="wf-icon"><path d={icons[preset.id]} /></svg>
						<span class="title">{preset.title}</span>
						<svg viewBox="0 0 24 24" aria-hidden="true" class="arrow"><path d="M5 19 19 5M6 5h13v13" /></svg>
						<span class="description">{preset.description}</span>
					</button>
				{/each}
			</div>
		</div>
	</section>

	{@render children()}
</div>

<style>
	.launch {
		container-type: inline-size;
		color: #f4f4f5;
	}

	.studio-hub {
		position: relative;
		border-radius: 18px;
		overflow: hidden;
		background: radial-gradient(
			ellipse 76% 58% at 50% 24%,
			#1a1a1a 0%,
			#0f0f0f 52%,
			#090909 100%
		);
		border: 1px solid rgba(255, 255, 255, 0.05);
		transition: border-color 0.25s ease;
	}

	.studio-hub:hover {
		border-color: rgba(255, 255, 255, 0.11);
	}

	/* Pure HCS + Goggles Visual Stage */
	.hcs-stage {
		position: relative;
		width: 100%;
		height: clamp(204px, 31vh, 300px);
		display: flex;
		align-items: center;
		justify-content: center;
		isolation: isolate;
		user-select: none;
		overflow: hidden;
	}

	.hcs-stage::before {
		content: '';
		position: absolute;
		inset: 0;
		background: radial-gradient(
			circle at 50% 22%,
			rgba(255, 255, 255, 0.07) 0%,
			transparent 60%
		);
		pointer-events: none;
		z-index: 0;
	}

	.hcs-wordmark {
		position: absolute;
		inset: 10px 6%;
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		pointer-events: none;
		will-change: transform;
	}

	.hcs-svg {
		width: 100%;
		height: 100%;
		max-width: 720px;
		overflow: visible;
		filter: drop-shadow(0 18px 34px rgba(0, 0, 0, 0.56));
	}

	.hcs-text {
		font-family: var(--font-display, var(--font-sans));
		font-size: 420px;
		font-weight: 900;
		letter-spacing: -0.045em;
		paint-order: stroke fill;
		stroke: rgba(255, 255, 255, 0.14);
		stroke-width: 1.5px;
	}

	.visor-wrap {
		position: relative;
		z-index: 2;
		width: 100%;
		height: 100%;
		display: flex;
		align-items: center;
		justify-content: center;
		pointer-events: none;
		padding: 16px;
	}

	.visor-rig {
		width: clamp(220px, 34%, 360px);
		display: flex;
		align-items: center;
		justify-content: center;
		will-change: transform;
		transform-style: preserve-3d;
	}

	.visor-img {
		width: 100%;
		height: auto;
		display: block;
		filter: drop-shadow(0 28px 34px rgba(0, 0, 0, 0.68)) drop-shadow(0 6px 14px rgba(0, 0, 0, 0.4));
	}

	h1 {
		position: relative;
		margin: 0 12px 16px;
		text-align: center;
		font-family: var(--font-display, var(--font-sans));
		font-size: clamp(21px, 3.2cqi, 30px);
		font-weight: 700;
		letter-spacing: -0.035em;
		line-height: 1.2;
	}

	.workflows-dock {
		border-top: 1px solid rgba(255, 255, 255, 0.06);
		padding: clamp(14px, 1.8cqw, 20px) clamp(16px, 2cqw, 24px) clamp(18px, 2.2cqw, 24px);
		display: flex;
		flex-direction: column;
		gap: 14px;
	}

	.dock-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}

	.dock-left,
	.dock-right {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
	}

	button {
		cursor: pointer;
		text-align: left;
		display: inline-flex;
		align-items: center;
		gap: 7px;
		transition:
			color 0.16s ease,
			background-color 0.16s ease,
			border-color 0.16s ease,
			transform 0.16s ease;
	}

	button:disabled {
		cursor: progress;
		opacity: 0.45;
	}

	button:focus-visible {
		outline: 1px solid #ffffff;
		outline-offset: 2px;
		z-index: 1;
	}

	button svg {
		width: 15px;
		height: 15px;
		flex: none;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.7;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	.quick-chip {
		height: 32px;
		padding: 0 12px;
		border-radius: 999px;
		border: 1px solid transparent;
		background: rgba(255, 255, 255, 0.04);
		color: #b4b4bb;
		font-size: 12px;
		font-weight: 500;
		letter-spacing: -0.01em;
		max-width: 240px;
	}

	.quick-chip span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.quick-chip:hover:not(:disabled) {
		background: rgba(255, 255, 255, 0.09);
		border-color: rgba(255, 255, 255, 0.16);
		color: #ffffff;
	}

	.quick-chip .caret {
		width: 13px;
		height: 13px;
		opacity: 0.6;
	}

	.primary-chip {
		background: #f4f4f5;
		color: #09090b;
		font-weight: 600;
	}

	.primary-chip:hover:not(:disabled) {
		background: #ffffff;
		color: #000000;
		border-color: transparent;
	}

	.ask-chip {
		background: transparent;
		color: #a1a1aa;
	}

	.ask-chip:hover:not(:disabled) {
		background: rgba(255, 255, 255, 0.07);
		border-color: rgba(255, 255, 255, 0.14);
		color: #ffffff;
	}

	.workflows {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 8px;
	}

	.workflow {
		display: grid;
		grid-template-columns: 18px 1fr auto;
		align-content: start;
		gap: 7px 10px;
		border-radius: 12px;
		border: 1px solid transparent;
		background: rgba(255, 255, 255, 0.025);
		padding: clamp(13px, 1.45cqw, 17px);
	}

	.workflow:hover {
		border-color: rgba(255, 255, 255, 0.14);
		background: rgba(255, 255, 255, 0.055);
	}

	.workflow .wf-icon {
		color: #d4d4d8;
		width: 18px;
		height: 18px;
		margin-top: 1px;
	}

	.workflow:hover .wf-icon {
		color: #ffffff;
	}

	.workflow svg.arrow {
		width: 13px;
		height: 13px;
		color: #52525b;
		margin-top: 2px;
	}

	.workflow:hover svg.arrow {
		color: #f4f4f5;
	}

	.title {
		font-size: 13.5px;
		font-weight: 600;
		letter-spacing: -0.02em;
		color: #f4f4f5;
	}

	.description {
		grid-column: 2 / -1;
		color: #8b8b94;
		font-size: 12.5px;
		line-height: 1.48;
	}

	.workflow:hover .description {
		color: #a1a1aa;
	}

	@container (max-width: 860px) {
		.workflows {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.visor-rig {
			width: clamp(200px, 44%, 310px);
		}
	}

	@container (max-width: 560px) {
		.hcs-stage {
			height: 184px;
		}
		.visor-rig {
			width: clamp(180px, 64%, 260px);
		}
		.workflows {
			grid-template-columns: 1fr;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		button {
			transition: none;
		}
	}
</style>
