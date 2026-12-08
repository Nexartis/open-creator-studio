<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { tick } from 'svelte';
	import { HOT_STUDIO_SKINS } from '$lib/skins/registry';
	import type { HotSkinId } from '$lib/skins/types';
	import {
		STATIONS,
		type CreatorProject,
		type StationId
	} from '$lib/studio/types';

	interface PaletteCommand {
		id: string;
		group: 'Stations' | 'Scenes' | 'Actions' | 'Skins';
		label: string;
		hint?: string;
		shortcut?: string;
		run: () => void;
	}

	let {
		open,
		skinId,
		activeProject,
		focusMode,
		coDriveOpen = false,
		onClose,
		onSelectStation,
		onSelectScene,
		onSelectSkin,
		onToggleFocus,
		onToggleCoDrive,
		onOpenConnectAgent,
		onOpenRemixSearch,
		onGenerateImage,
		onTriggerProof
	}: {
		open: boolean;
		skinId: HotSkinId;
		activeProject: CreatorProject | null;
		focusMode: boolean;
		coDriveOpen?: boolean;
		onClose: () => void;
		onSelectStation: (id: StationId) => void;
		onSelectScene: (id: string) => void;
		onSelectSkin: (id: HotSkinId) => void;
		onToggleFocus: () => void;
		onToggleCoDrive?: () => void;
		onOpenConnectAgent?: () => void;
		onOpenRemixSearch?: () => void;
		onGenerateImage: () => void;
		onTriggerProof: () => void;
	} = $props();

	let query = $state('');
	let selectedIdx = $state(0);
	let inputEl = $state<HTMLInputElement | null>(null);

	let commands = $derived.by<PaletteCommand[]>(() => [
		...STATIONS.map((st, idx) => ({
			id: `st:${st.id}`,
			group: 'Stations' as const,
			label: st.label,
			hint: st.hint,
			shortcut: `Alt+${idx + 1}`,
			run: () => onSelectStation(st.id)
		})),
		...(activeProject?.scenes ?? []).map((sc) => ({
			id: `sc:${sc.id}`,
			group: 'Scenes' as const,
			label: `0${sc.index + 1} · ${sc.title}`,
			hint: `${sc.bpm} BPM · ${sc.musicalKey} · ${sc.genre}`,
			run: () => onSelectScene(sc.id)
		})),
		{
			id: 'act:gen-img',
			group: 'Actions',
			label: 'Generate Local 16:9 Keyframe ($0 / Open Model)',
			hint: 'Adds a fresh keyframe take to the Asset Bin',
			run: onGenerateImage
		},
		{
			id: 'act:proof',
			group: 'Actions',
			label: 'Render 5s BT.709 Proof + Audio Proxy ($0)',
			hint: 'Outputs MP4 + .m4a + peaks.json',
			run: onTriggerProof
		},
		{
			id: 'act:focus',
			group: 'Actions',
			label: focusMode ? 'Exit Focus Stage' : 'Enter Focus Stage (Hide Chrome)',
			shortcut: 'F',
			run: onToggleFocus
		},
		...(onToggleCoDrive
			? [
					{
						id: 'act:codrive',
						group: 'Actions' as const,
						label: coDriveOpen ? 'Collapse Co-Drive Agent Rail' : 'Open Co-Drive Agent Rail',
						hint: 'Live OAEI Co-Drive HUD, Take the Wheel & receipts',
						run: onToggleCoDrive
					}
				]
			: []),
		...(onOpenConnectAgent
			? [
					{
						id: 'act:connect-agent',
						group: 'Actions' as const,
						label: 'Connect Agent & MCP Clients',
						hint: '1-click MCP setup, Ollama loopback, BYOK & capability consent',
						run: onOpenConnectAgent
					}
				]
			: []),
		...(onOpenRemixSearch
			? [
					{
						id: 'act:remix-search',
						group: 'Actions' as const,
						label: 'Search Federated OCME Remix Catalog',
						hint: 'Audition & pull cleared OCME stems/clips with 10,000-bps attribution',
						run: onOpenRemixSearch
					}
				]
			: []),
		...HOT_STUDIO_SKINS.map((s) => ({
			id: `skin:${s.id}`,
			group: 'Skins' as const,
			label: `Skin · ${s.name}${skinId === s.id ? ' (Active)' : ''}`,
			hint: s.tagline,
			run: () => onSelectSkin(s.id)
		}))
	]);

	let filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q) return commands;
		return commands.filter(
			(c) =>
				c.label.toLowerCase().includes(q) ||
				(c.hint?.toLowerCase().includes(q) ?? false) ||
				c.group.toLowerCase().includes(q)
		);
	});

	$effect(() => {
		if (open) {
			query = '';
			selectedIdx = 0;
			void tick().then(() => inputEl?.focus());
		}
	});

	function exec(cmd: PaletteCommand | undefined) {
		if (!cmd) return;
		onClose();
		cmd.run();
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			onClose();
		} else if (e.key === 'ArrowDown') {
			e.preventDefault();
			if (filtered.length) selectedIdx = (selectedIdx + 1) % filtered.length;
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			if (filtered.length) selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length;
		} else if (e.key === 'Enter') {
			e.preventDefault();
			exec(filtered[selectedIdx]);
		}
	}
</script>

{#if open}
	<div
		data-testid="command-palette"
		data-oaei-ignore="true"
		class="fixed inset-0 z-50 flex items-start justify-center bg-[#050505]/75 px-4 pt-[12vh]"
		role="dialog"
		aria-modal="true"
		aria-label="Studio command palette"
	>
		<button
			type="button"
			aria-label="Close command palette"
			onclick={onClose}
			class="fixed inset-0 cursor-default"
		></button>

		<div
			class="relative z-10 w-[460px] max-w-[92vw] overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-titlebar)] shadow-2xl"
		>
			<div class="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3.5 py-2.5">
				<span class="font-mono text-[11px] text-[var(--ink-label)]">⌘K</span>
				<input
					bind:this={inputEl}
					bind:value={query}
					onkeydown={onKeydown}
					data-testid="command-palette-input"
					type="text"
					placeholder="Jump to station, scene, open-model action, or skin…"
					class="w-full bg-transparent text-[12px] text-[var(--ink-bright)] placeholder:text-[var(--ink-dim)] focus:outline-none"
				/>
				<span class="rounded border border-[var(--border-panel)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-label)]">
					Esc
				</span>
			</div>

			<div class="flex max-h-[52vh] flex-col gap-0.5 overflow-y-auto p-1.5">
				{#if filtered.length === 0}
					<div class="px-3 py-6 text-center text-[11px] text-[var(--ink-dim)]">No matching commands.</div>
				{:else}
					{#each filtered as cmd, idx (cmd.id)}
						<button
							type="button"
							onclick={() => exec(cmd)}
							onmouseenter={() => (selectedIdx = idx)}
							class="flex w-full items-center justify-between gap-2 rounded-[5px] px-2.5 py-2 text-left transition-colors {idx === selectedIdx
								? 'bg-[var(--state-active)] text-[var(--ink-bright)]'
								: 'text-[var(--ink-main)] hover:bg-[var(--state-hover)]'}"
						>
							<div class="min-w-0">
								<div class="truncate text-[11px] font-medium">{cmd.label}</div>
								{#if cmd.hint}
									<div class="truncate text-[10px] text-[var(--ink-label)]">{cmd.hint}</div>
								{/if}
							</div>
							<div class="flex shrink-0 items-center gap-1.5">
								<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-label)]">
									{cmd.group}
								</span>
								{#if cmd.shortcut}
									<span class="font-mono text-[9px] text-[var(--accent-primary-ink)]">{cmd.shortcut}</span>
								{/if}
							</div>
						</button>
					{/each}
				{/if}
			</div>
		</div>
	</div>
{/if}
