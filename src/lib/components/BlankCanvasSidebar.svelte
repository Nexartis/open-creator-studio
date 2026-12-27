<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import type { CoDriveMessage } from '@open-creator-studio/agent-os/types';

	export interface WorkflowThread {
		id: string;
		title: string;
		createdAt: number;
		updatedAt: number;
		messages: CoDriveMessage[];
	}

	export interface ActiveTaskItem {
		id: string;
		title: string;
		stage: string;
		status: 'approval' | 'decision' | 'running' | 'completed' | 'failed';
		kind: 'approval' | 'choice' | 'turn' | 'pegasus' | 'job';
		origin?: 'external-mcp' | 'studio-llm' | 'you';
		updatedAt?: string;
	}

	export interface AgentControlState {
		actor: 'you' | 'external-mcp' | 'studio-llm';
		label: string;
		detail?: string;
		paused?: boolean;
	}

	export interface RevealableTool {
		id: string;
		label: string;
		hint: string;
		badge?: string;
	}

	let {
		open = true,
		isDrawer = false,
		viewMode = 'workflow',
		workflows = [],
		activeWorkflowId = null,
		activeTasks = [],
		controlState = { actor: 'you', label: 'You' },
		allTools = [],
		revealedToolIds = [],
		activeToolId = null,
		agentLabel = 'Local Router',
		cubiDomain = null,
		cubiConnected = false,
		cubiOffline = false,
		pendingApprovalsCount = 0,
		onOpenApprovals,
		onNewWorkflow,
		onSelectWorkflow,
		onDeleteWorkflow,
		onOpenActiveTask,
		onTakeControl,
		onResumeAgent,
		onSelectTool,
		onToggleRevealTool,
		onOpenConnectAgent,
		onOpenConnectSite,
		onOpenPalette,
		onClose
	}: {
		open?: boolean;
		isDrawer?: boolean;
		viewMode?: 'workflow' | 'tool';
		workflows?: WorkflowThread[];
		activeWorkflowId?: string | null;
		activeTasks?: ActiveTaskItem[];
		controlState?: AgentControlState;
		allTools?: RevealableTool[];
		revealedToolIds?: string[];
		activeToolId?: string | null;
		agentLabel?: string;
		cubiDomain?: string | null;
		cubiConnected?: boolean;
		cubiOffline?: boolean;
		pendingApprovalsCount?: number;
		onOpenApprovals: () => void;
		onNewWorkflow: () => void;
		onSelectWorkflow: (id: string) => void;
		onDeleteWorkflow: (id: string) => void;
		onOpenActiveTask?: (task: ActiveTaskItem) => void;
		onTakeControl?: () => void;
		onResumeAgent?: () => void;
		onSelectTool: (id: string) => void;
		onToggleRevealTool: (id: string) => void;
		onOpenConnectAgent: () => void;
		onOpenConnectSite: () => void;
		onOpenPalette: () => void;
		onClose?: () => void;
	} = $props();

	let manageToolsOpen = $state(false);

	let revealedTools = $derived(
		allTools.filter((tool) => revealedToolIds.includes(tool.id))
	);

	function formatShortTime(ts: number): string {
		try {
			const d = new Date(ts);
			const now = new Date();
			const sameDay = d.toDateString() === now.toDateString();
			return sameDay
				? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
				: d.toLocaleDateString([], { month: 'short', day: 'numeric' });
		} catch {
			return '';
		}
	}
</script>

{#if open}
	{#if isDrawer}
		<button
			type="button"
			aria-label="Close navigation sidebar"
			onclick={() => onClose?.()}
			class="fixed inset-0 z-30 bg-black/75"
		></button>
	{/if}

	<aside
		data-testid="blank-canvas-sidebar"
		aria-label="Studio Navigation"
		class="{isDrawer
			? 'fixed inset-y-0 left-0 z-40 w-[272px]'
			: 'relative w-[264px] shrink-0'} flex h-full flex-col border-r border-[#1e1e1e] bg-[#0e0e0e] text-white"
	>
		<!-- Top Minimal Header -->
		<div class="flex h-12 shrink-0 items-center justify-between border-b border-[#1e1e1e] px-5">
			<span class="bc-caption tracking-[0.08em] text-[#a3a3a3] uppercase">{STUDIO_DISPLAY_NAME}</span>
			<button
				type="button"
				onclick={() => onClose?.()}
				title="Hide sidebar (Ctrl+B)"
				aria-label="Hide sidebar"
				class="font-mono text-[11px] text-[#737373] transition-colors hover:text-white"
			>
				×
			</button>
		</div>

		<!-- Scrollable Body: Control Indicator, Active Tasks, Workflows & Tools -->
		<div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6">
			{#if controlState.actor !== 'you' || controlState.paused}
				<div
					data-testid="sidebar-control-banner"
					class="mb-5 space-y-2 border px-3 py-2.5 {controlState.paused
						? 'border-[#2a2a2a] bg-[#060606]'
						: controlState.actor === 'external-mcp'
							? 'border-sky-400/50 bg-sky-500/10'
							: 'border-[#22c55e]/50 bg-[#22c55e]/10'}"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="flex min-w-0 items-center gap-2">
							<span
								class="h-1.5 w-1.5 shrink-0 rounded-full {controlState.paused
									? 'bg-[#737373]'
									: controlState.actor === 'external-mcp'
										? 'animate-pulse bg-sky-400'
										: 'animate-pulse bg-[#22c55e]'}"
								aria-hidden="true"
							></span>
							<span class="truncate font-mono text-[10px] uppercase tracking-[0.08em] text-white">
								{controlState.paused
									? 'Agent Paused'
									: controlState.actor === 'external-mcp'
										? 'External Agent Driving'
										: 'Studio Agent Driving'}
							</span>
						</span>
						{#if controlState.paused}
							<button
								type="button"
								onclick={() => onResumeAgent?.()}
								class="shrink-0 font-mono text-[9px] uppercase tracking-[0.08em] text-[#a3a3a3] underline-offset-2 hover:text-white hover:underline"
							>
								Resume
							</button>
						{:else}
							<button
								type="button"
								data-testid="sidebar-pause-agent-btn"
								onclick={() => onTakeControl?.()}
								class="shrink-0 font-mono text-[9px] uppercase tracking-[0.08em] text-amber-200 underline-offset-2 hover:text-white hover:underline"
							>
								Pause
							</button>
						{/if}
					</div>
					<p class="truncate font-mono text-[10px] text-[#a3a3a3]">
						{controlState.detail || controlState.label}
					</p>
				</div>
			{/if}

			<!-- Category 1: Active Tasks -->
			<section aria-label="Active tasks" data-testid="sidebar-active-tasks" class="flex flex-col gap-3">
				<div class="flex items-center justify-between">
					<span class="bc-caption text-white">Active Tasks</span>
					<span class="font-mono text-[10px] text-[#525252]">{activeTasks.length}</span>
				</div>

				<button
					type="button"
					data-testid="sidebar-new-workflow-btn"
					onclick={onNewWorkflow}
					class="bc-pill-cta w-full py-2 text-[12px]"
				>
					<span>+ New Task</span>
				</button>

				{#if activeTasks.length === 0}
					<p class="py-1 font-mono text-[11px] leading-relaxed text-[#525252]">
						No active tasks right now.
					</p>
				{:else}
					<ul class="flex flex-col gap-2">
						{#each activeTasks as task (task.id)}
							<li>
								<button
									type="button"
									data-testid="sidebar-active-task-{task.kind}"
									onclick={() => onOpenActiveTask?.(task)}
									class="group flex w-full flex-col gap-1 border bg-[#060606] px-3 py-2.5 text-left transition-colors {task.status === 'approval' || task.status === 'decision'
										? 'border-amber-400/50 hover:border-amber-300'
										: task.status === 'running'
											? 'border-[#22c55e]/50 hover:border-[#4ade80]'
											: task.status === 'failed'
												? 'border-amber-500/40 hover:border-amber-300'
												: 'border-[#222222] hover:border-white'}"
								>
									<div class="flex items-center justify-between gap-2">
										<span class="flex min-w-0 items-center gap-2">
											<span
												class="h-1.5 w-1.5 shrink-0 rounded-full {task.status === 'approval' || task.status === 'decision'
													? 'animate-pulse bg-amber-400'
													: task.status === 'running'
														? 'animate-pulse bg-[#22c55e]'
														: task.status === 'failed'
															? 'bg-amber-400'
															: 'bg-[#22c55e]'}"
												aria-hidden="true"
											></span>
											<span class="truncate text-[12px] font-medium text-white">
												{task.title}
											</span>
										</span>
										<span
											class="shrink-0 font-mono text-[9px] uppercase tracking-[0.08em] {task.status === 'approval' || task.status === 'decision'
												? 'text-amber-300'
												: task.status === 'running'
													? 'text-[#4ade80]'
													: task.status === 'failed'
														? 'text-amber-300'
														: 'text-[#737373]'}"
										>
											{task.status === 'approval'
												? 'Approve'
												: task.status === 'decision'
													? 'Choose'
													: task.status === 'running'
														? 'Live'
														: task.status === 'failed'
															? 'Failed'
															: 'Done'}
										</span>
									</div>
									<div class="flex items-center justify-between gap-2">
										<span class="truncate font-mono text-[10px] text-[#8c8c8c] group-hover:text-[#d4d4d4]">
											{task.stage}
										</span>
										{#if task.origin}
											<span
												class="shrink-0 border px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-[0.08em] {task.origin === 'external-mcp'
													? 'border-sky-400/40 text-sky-300'
													: task.origin === 'studio-llm'
														? 'border-[#22c55e]/40 text-[#4ade80]'
														: 'border-[#262626] text-[#737373]'}"
											>
												{task.origin === 'external-mcp'
													? 'External MCP'
													: task.origin === 'studio-llm'
														? 'Studio LLM'
														: 'You'}
											</span>
										{/if}
									</div>
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			{#if workflows.length > 0}
				<hr class="bc-hairline my-6" />

				<!-- Past Agent Chats (only shown when agent chat history exists) -->
				<section aria-label="Recent agent chats" class="flex flex-col gap-3">
					<div class="flex items-center justify-between">
						<span class="bc-caption">Recent Chats</span>
						<span class="font-mono text-[10px] text-[#525252]">{workflows.length}</span>
					</div>
					<ul class="flex flex-col divide-y divide-[#181818] border-t border-b border-[#181818]">
						{#each workflows as wf (wf.id)}
							{const isActive = $derived(viewMode === 'workflow' && activeWorkflowId === wf.id)}
							<li class="group flex items-center justify-between">
								<button
									type="button"
									onclick={() => onSelectWorkflow(wf.id)}
									class="flex min-w-0 flex-1 flex-col gap-0.5 py-2.5 text-left transition-colors {isActive
										? 'border-l-2 border-white pl-3 text-white'
										: 'pl-0 text-[#9a9a9a] hover:text-white'}"
								>
									<span class="truncate text-[13px] font-medium leading-snug">
										{wf.title}
									</span>
									<span class="font-mono text-[10px] text-[#525252]">
										{wf.messages.length} {wf.messages.length === 1 ? 'turn' : 'turns'} · {formatShortTime(wf.updatedAt)}
									</span>
								</button>
								<button
									type="button"
									aria-label="Remove chat {wf.title}"
									title="Remove chat"
									onclick={(e) => {
										e.stopPropagation();
										onDeleteWorkflow(wf.id);
									}}
									class="px-1.5 py-1 font-mono text-[11px] text-[#525252] opacity-0 transition-opacity group-hover:opacity-100 hover:text-white"
								>
									×
								</button>
							</li>
						{/each}
					</ul>
				</section>
			{/if}

			<hr class="bc-hairline my-7" />

			<!-- Category 2: Tools (Hidden by default; revealed one by one) -->
			<section aria-label="Tools" class="flex flex-col gap-3">
				<div class="flex items-center justify-between">
					<span class="bc-caption">Tools</span>
					<button
						type="button"
						data-testid="sidebar-manage-tools-btn"
						onclick={() => (manageToolsOpen = !manageToolsOpen)}
						class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
					>
						{manageToolsOpen ? 'Done' : '+ Reveal'}
					</button>
				</div>

				{#if manageToolsOpen}
					<div
						data-testid="sidebar-tools-picker"
						class="flex flex-col divide-y divide-[#1a1a1a] border border-[#222222] bg-[#060606]"
					>
						{#each allTools as tool (tool.id)}
							{const revealed = $derived(revealedToolIds.includes(tool.id))}
							<button
								type="button"
								onclick={() => onToggleRevealTool(tool.id)}
								class="flex items-center justify-between px-3 py-2 text-left transition-colors hover:bg-[#141414]"
							>
								<span class="truncate text-[12px] {revealed ? 'text-white' : 'text-[#737373]'}">
									{tool.label}
								</span>
								<span class="ml-2 font-mono text-[10px] uppercase {revealed ? 'text-white' : 'text-[#525252]'}">
									{revealed ? 'Shown' : 'Hidden'}
								</span>
							</button>
						{/each}
					</div>
				{/if}

				{#if revealedTools.length === 0}
					<p class="py-1 font-mono text-[11px] leading-relaxed text-[#525252]">
						All studio pages are hidden. Use <span class="text-[#9a9a9a]">+ Reveal</span> to surface one when needed.
					</p>
				{:else}
					<ul class="flex flex-col divide-y divide-[#181818] border-t border-b border-[#181818]">
						{#each revealedTools as tool (tool.id)}
							{const isActive = $derived(viewMode === 'tool' && activeToolId === tool.id)}
							<li class="group flex items-center justify-between">
								<button
									type="button"
									data-testid="sidebar-tool-{tool.id}"
									onclick={() => onSelectTool(tool.id)}
									class="flex min-w-0 flex-1 flex-col gap-0.5 py-2.5 text-left transition-colors {isActive
										? 'border-l-2 border-white pl-3 text-white'
										: 'pl-0 text-[#9a9a9a] hover:text-white'}"
								>
									<span class="truncate text-[13px] font-medium leading-snug">
										{tool.label}
									</span>
									{#if tool.badge}
										<span class="font-mono text-[10px] uppercase text-[#525252]">
											{tool.badge}
										</span>
									{/if}
								</button>
								<button
									type="button"
									aria-label="Hide {tool.label}"
									title="Hide from sidebar"
									onclick={(e) => {
										e.stopPropagation();
										onToggleRevealTool(tool.id);
									}}
									class="px-1.5 py-1 font-mono text-[11px] text-[#525252] opacity-0 transition-opacity group-hover:opacity-100 hover:text-white"
								>
									×
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		</div>

		<!-- Quiet Hairline Footer -->
		<footer class="shrink-0 border-t border-[#1e1e1e] px-5 py-3.5">
			<div class="flex flex-col gap-2">
				<button type="button" onclick={onOpenApprovals}
					class="flex min-h-9 items-center justify-between text-[13px] font-medium text-[#89e8c8]">
					Approvals
					{#if pendingApprovalsCount > 0}<span>{pendingApprovalsCount} pending</span>{/if}
				</button>
				<button
					type="button"
					data-testid="sidebar-connect-agent-btn"
					onclick={onOpenConnectAgent}
					class="flex items-center justify-between text-left font-mono text-[11px] text-[#9a9a9a] transition-colors hover:text-white"
				>
					<span class="truncate">Agent · {agentLabel}</span>
					<span class="text-[#a3a3a3]">Config</span>
				</button>

				<div class="flex items-center justify-between font-mono text-[10px] text-[#525252]">
					<button
						type="button"
						data-testid="sidebar-connect-site-btn"
						onclick={onOpenConnectSite}
						class="inline-flex min-w-0 items-center gap-1.5 truncate text-left transition-colors {cubiConnected && cubiDomain
							? 'text-[#4ade80] hover:text-[#86efac]'
							: cubiOffline && cubiDomain
								? 'text-amber-300 hover:text-amber-200'
								: 'text-[#737373] hover:text-white'}"
					>
						{#if cubiConnected && cubiDomain}
							<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-[#22c55e]" aria-hidden="true"></span>
							<span class="truncate">Cubi · {cubiDomain}</span>
						{:else if cubiOffline && cubiDomain}
							<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" aria-hidden="true"></span>
							<span class="truncate">{cubiDomain} · Offline</span>
						{:else if cubiDomain}
							<span class="truncate">Cubi · {cubiDomain}</span>
						{:else}
							<span>Connect Cubi</span>
						{/if}
					</button>
					<button
						type="button"
						onclick={onOpenPalette}
						class="text-[#737373] transition-colors hover:text-white"
					>
						⌘K
					</button>
				</div>
			</div>
		</footer>
	</aside>
{/if}
