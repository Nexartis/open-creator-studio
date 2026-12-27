<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { tick } from 'svelte';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import { HOT_STUDIO_SKINS } from '$lib/skins/registry';
	import type { HotSkinId } from '$lib/skins/types';
	import {
		STATIONS,
		type CreatorProject,
		type StationId,
		type StationMeta
	} from '$lib/studio/types';

	interface PaletteCommand {
		id: string;
		group: 'Stations' | 'Projects' | 'Scenes' | 'Actions' | 'Skins';
		label: string;
		hint?: string;
		shortcut?: string;
		run: () => void;
	}

	let {
		open,
		stations = STATIONS,
		skinId,
		projects = [],
		activeProject,
		focusMode,
		leftRailOpen = true,
		coDriveOpen = false,
		onClose,
		onSelectStation,
		onSelectProject,
		onSelectScene,
		onSelectSkin,
		onToggleLeftRail,
		onToggleFocus,
		onToggleCoDrive,
		onOpenApprovals,
		onOpenConnectAgent,
		onOpenPlugins,
		onOpenRemixSearch,
		onGenerateImage,
		onTriggerProof
	}: {
		open: boolean;
		stations?: StationMeta[];
		skinId: HotSkinId;
		projects?: CreatorProject[];
		activeProject: CreatorProject | null;
		focusMode: boolean;
		leftRailOpen?: boolean;
		coDriveOpen?: boolean;
		onClose: () => void;
		onSelectStation: (id: StationId) => void;
		onSelectProject?: (id: string) => void;
		onSelectScene: (id: string) => void;
		onSelectSkin: (id: HotSkinId) => void;
		onToggleLeftRail?: () => void;
		onToggleFocus: () => void;
		onOpenApprovals: () => void;
		onToggleCoDrive?: () => void;
		onOpenConnectAgent?: () => void;
		onOpenPlugins?: () => void;
		onOpenRemixSearch?: () => void;
		onGenerateImage: () => void;
		onTriggerProof: () => void;
	} = $props();

	let query = $state('');
	let selectedIdx = $state(0);
	let inputEl = $state<HTMLInputElement | null>(null);
	let listEl = $state<HTMLDivElement | null>(null);
	let previouslyFocused: HTMLElement | null = null;

	let commands = $derived.by<PaletteCommand[]>(() => [
		...stations.map((st, idx) => ({
			id: `st:${st.id}`,
			group: 'Stations' as const,
			label: st.label,
			hint: st.hint,
			shortcut: `Alt+${idx + 1}`,
			run: () => onSelectStation(st.id)
		})),
		...(onOpenPlugins
			? [
					{
						id: 'act:plugins',
						group: 'Actions' as const,
						label: 'Manage Add-On Packages',
						hint: `Activate, deactivate, or install external ${STUDIO_DISPLAY_NAME} add-ons`,
						run: () => onOpenPlugins()
					}
				]
			: []),
		...(onSelectProject
			? projects.map((p) => ({
					id: `proj:${p.id}`,
					group: 'Projects' as const,
					label: `${p.title}${activeProject?.id === p.id ? ' (Active)' : ''}`,
					hint: p.subtitle,
					run: () => onSelectProject(p.id)
				}))
			: []),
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
		...(onToggleLeftRail
			? [
					{
						id: 'act:left-rail',
						group: 'Actions' as const,
						label: leftRailOpen ? 'Hide Projects & Scenes Rail' : 'Show Projects & Scenes Rail',
						shortcut: 'Ctrl+B',
						run: onToggleLeftRail
					}
				]
			: []),
		{
			id: 'act:focus',
			group: 'Actions',
			label: focusMode ? 'Exit Focus Stage' : 'Enter Focus Stage (Hide Chrome)',
			shortcut: 'F',
			run: onToggleFocus
		},
		{
			id: 'act:approvals',
			group: 'Actions',
			label: 'Open Co-Drive approvals',
			hint: 'Review pending requests, deployment windows and active permissions',
			run: onOpenApprovals
		},
		...(onToggleCoDrive
			? [
					{
						id: 'act:codrive',
						group: 'Actions' as const,
						label: coDriveOpen
							? `Collapse Co-Drive Agent Rail (${STUDIO_AGENT_IDENTITY.displayName})`
							: `Open Co-Drive Agent Rail (${STUDIO_AGENT_IDENTITY.displayName})`,
						hint: `Live ${STUDIO_AGENT_IDENTITY.displayName} OAEI Co-Drive HUD, Take the Wheel & receipts`,
						shortcut: 'Ctrl+J',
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

	// Reset selection index whenever query narrows or changes
	$effect(() => {
		void query;
		selectedIdx = 0;
	});

	$effect(() => {
		if (open) {
			previouslyFocused =
				typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			query = '';
			selectedIdx = 0;
			void tick().then(() => inputEl?.focus());
		} else if (previouslyFocused) {
			const toRestore = previouslyFocused;
			previouslyFocused = null;
			void tick().then(() => toRestore.focus?.());
		}
	});

	function scrollSelectedIntoView() {
		void tick().then(() => {
			const el = listEl?.querySelector<HTMLElement>(`[data-palette-idx="${selectedIdx}"]`);
			el?.scrollIntoView({ block: 'nearest' });
		});
	}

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
			if (filtered.length) {
				selectedIdx = (selectedIdx + 1) % filtered.length;
				scrollSelectedIntoView();
			}
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			if (filtered.length) {
				selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length;
				scrollSelectedIntoView();
			}
		} else if (e.key === 'Enter') {
			e.preventDefault();
			exec(filtered[selectedIdx] ?? filtered[0]);
		}
	}
</script>

{#if open}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<div
		data-testid="command-palette"
		data-oaei-ignore="true"
		tabindex="-1"
		onkeydown={onKeydown}
		class="fixed inset-0 z-50 flex items-start justify-center bg-[color-mix(in_srgb,var(--bg-body)_80%,transparent)] px-4 pt-[12vh]"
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
			class="relative z-10 w-[480px] max-w-[92vw] overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-titlebar)] shadow-2xl"
		>
			<div class="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3.5 py-2.5">
				<span class="font-mono text-[11px] text-[var(--ink-label)]">Ctrl+K</span>
				<input
					bind:this={inputEl}
					bind:value={query}
					data-testid="command-palette-input"
					type="text"
					aria-label="Filter studio commands"
					placeholder="Jump to station, project, scene, action, or skin…"
					class="w-full bg-transparent text-[12px] text-[var(--ink-bright)] placeholder:text-[var(--ink-dim)] focus-visible:outline-none"
				/>
				<span class="rounded border border-[var(--border-panel)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-label)]">
					Esc
				</span>
			</div>

			<div
				bind:this={listEl}
				role="listbox"
				aria-label="Matching studio commands"
				class="flex max-h-[52vh] flex-col gap-0.5 overflow-y-auto p-1.5"
			>
				{#if filtered.length === 0}
					<div class="px-3 py-6 text-center text-[11px] text-[var(--ink-label)]">No matching commands.</div>
				{:else}
					{#each filtered as cmd, idx (cmd.id)}
						<button
							type="button"
							role="option"
							aria-selected={idx === selectedIdx}
							data-palette-idx={idx}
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
