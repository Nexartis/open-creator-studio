<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type {
		AgentCollabProfileV1,
		PrivacyLevel,
		RolePreset,
		ToolbenchCatalogV1,
		ToolbenchToolItemV1
	} from '@open-creator-studio/agent-os/collab-contracts';
	import type {
		ActiveTurnState,
		AgentOsSnapshot,
		ApprovalPrompt,
		ApprovalScopeGrant,
		AutonomyMode,
		InteractiveChoicePrompt,
		ReceiptDepth
	} from '@open-creator-studio/agent-os/types';
	import ExceptionGateDialog from '$lib/components/ExceptionGateDialog.svelte';
	import type { AgentBackendPublicStatus } from '$lib/studio/dto';
	import {
		canOfferApprovalBundle,
		formatRemainingMinutes,
		formatScopeTarget
	} from '$lib/studio/format';

	interface PersonaPresetOption {
		id: Extract<RolePreset, 'creative_director' | 'curator' | 'reviewer' | 'operator' | 'custom'>;
		personaId: string;
		label: string;
		description: string;
		defaultInstructions: string;
	}

	interface ToolbenchGroup {
		name: string;
		tools: ToolbenchToolItemV1[];
	}

	type PendingGateAction =
		| {
				kind: 'approval';
				prompt: ApprovalPrompt;
				executeImmediately: boolean;
				grantScope?: { durationMinutes: number; includeRelated?: boolean };
		  }
		| {
				kind: 'scope';
				scope: ApprovalScopeGrant;
				durationMinutes: number;
		  };

	let {
		dock = $bindable<'side' | 'bottom'>('side'),
		snapshot = $bindable<AgentOsSnapshot | null>(null),
		connected = false,
		activeStation = 'lab',
		selfDevBranch = null,
		selfDevVerified = false,
		isDrawer = false,
		widthPx = 340,
		heightPx = 280,
		onOpenConnectModal,
		onClose
	}: {
		dock?: 'side' | 'bottom';
		snapshot?: AgentOsSnapshot | null;
		connected?: boolean;
		activeStation?: string;
		selfDevBranch?: string | null;
		selfDevVerified?: boolean;
		isDrawer?: boolean;
		widthPx?: number;
		heightPx?: number;
		onOpenConnectModal?: () => void;
		onClose?: () => void;
	} = $props();

	let draft = $state('');
	let sending = $state(false);
	let feedTab = $state<'chat' | 'toolbench' | 'receipts'>('chat');
	let confirmClearArmed = $state(false);
	let busyChoiceId = $state<string | null>(null);
	let selectedScopeDuration = $state<Record<string, number>>({});
	let approvalNotice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);

	// Collapsible Collab Config popover & Persona dropdown state
	let configOpen = $state(false);
	let personaMenuOpen = $state(false);
	let profile = $state<AgentCollabProfileV1 | null>(null);
	let personaPresets = $state<PersonaPresetOption[]>([
		{
			id: 'creative_director',
			personaId: 'ocs-creative-director',
			label: 'Creative Director',
			description: 'Cover art, 4K visualizers, promos & packages.',
			defaultInstructions: ''
		},
		{
			id: 'curator',
			personaId: 'ocs-curator',
			label: 'Curator',
			description: 'Triage playlists, markers & take bins.',
			defaultInstructions: ''
		},
		{
			id: 'reviewer',
			personaId: 'ocs-reviewer',
			label: 'Reviewer',
			description: 'QC, contact sheets & licensing checks.',
			defaultInstructions: ''
		},
		{
			id: 'operator',
			personaId: 'ocs-operator',
			label: 'Operator',
			description: 'Deterministic studio & fleet workflows.',
			defaultInstructions: ''
		},
		{
			id: 'custom',
			personaId: 'ocs-custom',
			label: 'Custom Persona',
			description: 'Custom label & instructions.',
			defaultInstructions: ''
		}
	]);
	let backendStatus = $state<AgentBackendPublicStatus | null>(null);
	let savingProfile = $state(false);
	let editRolePreset = $state<RolePreset>('creative_director');
	let editPersonaLabel = $state('Creative Director · Open Creator Studio');
	let editPrivacyLevel = $state<PrivacyLevel>('strict');
	let editHarnessId = $state('local-offline');
	let editModelId = $state('default');
	let editInstructions = $state('');

	// Live Creative Director Toolbench state
	let toolbenchCatalog = $state<ToolbenchCatalogV1 | null>(null);
	let toolbenchGroups = $state<ToolbenchGroup[]>([]);
	let toolbenchLoading = $state(false);

	// ExceptionGateDialog state for sensitive approvals
	let pendingGate = $state<PendingGateAction | null>(null);
	let gateBusy = $state(false);
	let gateError = $state<string | null>(null);

	function hydrateProfileDraft(p: AgentCollabProfileV1) {
		profile = p;
		editRolePreset = p.role_preset;
		editPersonaLabel = p.persona_label;
		editPrivacyLevel = p.privacy_level;
		editHarnessId = p.harness_id;
		editModelId = p.model_id;
		editInstructions = p.custom_instructions;
	}

	async function loadCollabProfile() {
		try {
			const res = await fetch('/api/local/agent-os/profile', { cache: 'no-store' });
			if (!res.ok) return;
			const data = (await res.json()) as {
				ok?: boolean;
				profile?: AgentCollabProfileV1;
				presets?: PersonaPresetOption[];
				backend?: AgentBackendPublicStatus;
			};
			if (data.profile) hydrateProfileDraft(data.profile);
			if (Array.isArray(data.presets) && data.presets.length > 0) personaPresets = data.presets;
			if (data.backend) backendStatus = data.backend;
		} catch {
			// non-fatal
		}
	}

	async function loadToolbench() {
		toolbenchLoading = true;
		try {
			const res = await fetch('/api/local/agent-os/toolbench', { cache: 'no-store' });
			if (!res.ok) return;
			const data = (await res.json()) as {
				ok?: boolean;
				catalog?: ToolbenchCatalogV1;
				groups?: ToolbenchGroup[];
			};
			if (data.catalog) toolbenchCatalog = data.catalog;
			if (Array.isArray(data.groups)) toolbenchGroups = data.groups;
		} catch {
			// non-fatal
		} finally {
			toolbenchLoading = false;
		}
	}

	onMount(() => {
		void loadCollabProfile();
		void loadToolbench();
	});

	async function saveCollabConfig(overrides?: Partial<AgentCollabProfileV1>) {
		savingProfile = true;
		try {
			const payload: Partial<AgentCollabProfileV1> = {
				role_preset: overrides?.role_preset ?? editRolePreset,
				persona_label: overrides?.persona_label ?? editPersonaLabel,
				privacy_level: overrides?.privacy_level ?? editPrivacyLevel,
				harness_id: overrides?.harness_id ?? editHarnessId,
				model_id: overrides?.model_id ?? editModelId,
				custom_instructions: overrides?.custom_instructions ?? editInstructions,
				autonomy_level: overrides?.autonomy_level ?? currentMode,
				receipt_depth: overrides?.receipt_depth ?? currentDepth
			};
			const res = await fetch('/api/local/agent-os/profile', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				profile?: AgentCollabProfileV1;
				backend?: AgentBackendPublicStatus;
				snapshot?: AgentOsSnapshot;
			};
			if (res.ok && data.ok && data.profile) {
				hydrateProfileDraft(data.profile);
				if (data.backend) backendStatus = data.backend;
				if (data.snapshot) snapshot = data.snapshot;
				approvalNotice = { tone: 'info', text: `Saved profile: ${data.profile.persona_label}.` };
			} else {
				approvalNotice = { tone: 'error', text: data.error || 'Failed to save collaboration profile.' };
			}
		} finally {
			savingProfile = false;
		}
	}

	async function selectPersonaPreset(preset: PersonaPresetOption) {
		personaMenuOpen = false;
		editRolePreset = preset.id;
		editPersonaLabel = `${preset.label} · Open Creator Studio`;
		if (preset.defaultInstructions && !editInstructions.trim()) {
			editInstructions = preset.defaultInstructions;
		}
		await saveCollabConfig({
			role_preset: preset.id,
			persona_id: preset.personaId,
			persona_label: `${preset.label} · Open Creator Studio`,
			...(preset.defaultInstructions ? { custom_instructions: preset.defaultInstructions } : {})
		});
	}

	function formatArgValue(value: unknown): string {
		if (value === null || value === undefined) return '—';
		if (typeof value === 'string') return value.length > 72 ? `${value.slice(0, 72)}…` : value;
		if (typeof value === 'number' || typeof value === 'boolean') return String(value);
		const json = JSON.stringify(value);
		return json.length > 72 ? `${json.slice(0, 72)}…` : json;
	}

	function previewEntries(args: Record<string, unknown>): Array<[string, string]> {
		return Object.entries(args ?? {})
			.filter(([, v]) => v !== undefined)
			.slice(0, 5)
			.map(([k, v]) => [k, formatArgValue(v)]);
	}

	async function setMode(mode: AutonomyMode) {
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ mode })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	function cycleMode() {
		const order: AutonomyMode[] = ['observe', 'codrive', 'autopilot'];
		const next = order[(order.indexOf(currentMode) + 1) % order.length];
		void setMode(next);
	}

	async function setReceiptDepth(receiptDepth: ReceiptDepth) {
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ receiptDepth })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function toggleWheel() {
		const held = snapshot?.wheelHeldByOperator ?? false;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: held ? 'resume_wheel' : 'take_wheel' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function abortActiveTurn() {
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'abort_turn', reason: 'operator_stop_button' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function handleClearThread() {
		if (!confirmClearArmed) {
			confirmClearArmed = true;
			return;
		}
		confirmClearArmed = false;
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'clear_history' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function answerChoice(choiceId: string, optionId: string) {
		if (busyChoiceId) return;
		busyChoiceId = choiceId;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'answer_choice', choiceId, optionId })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) snapshot = data.snapshot;
			}
		} finally {
			busyChoiceId = null;
		}
	}

	function isSensitiveApproval(prompt: ApprovalPrompt): boolean {
		return (
			prompt.riskLevel === 'high' ||
			prompt.riskLevel === 'critical' ||
			prompt.source === 'mcp' ||
			prompt.actionName.includes('publish') ||
			prompt.actionName.includes('promote') ||
			prompt.actionName.includes('deploy') ||
			prompt.actionName.includes('delete')
		);
	}

	function requestApprovalAction(
		prompt: ApprovalPrompt,
		executeImmediately: boolean,
		grantScope?: { durationMinutes: number; includeRelated?: boolean }
	) {
		if (isSensitiveApproval(prompt) || grantScope) {
			gateError = null;
			pendingGate = {
				kind: 'approval',
				prompt,
				executeImmediately,
				...(grantScope ? { grantScope } : {})
			};
			return;
		}
		void decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'approved', executeImmediately);
	}

	function requestScopeApproval(scope: ApprovalScopeGrant, durationMinutes: number) {
		gateError = null;
		pendingGate = { kind: 'scope', scope, durationMinutes };
	}

	async function confirmPendingGate() {
		if (!pendingGate || gateBusy) return;
		gateBusy = true;
		gateError = null;
		const current = pendingGate;
		try {
			if (current.kind === 'approval') {
				await decideApproval(
					current.prompt.id,
					current.prompt.actionName,
					current.prompt.argsPreview,
					'approved',
					current.executeImmediately,
					current.grantScope
				);
			} else {
				await decideScope(current.scope.id, 'approved', current.durationMinutes);
			}
			pendingGate = null;
		} catch (err) {
			gateError = err instanceof Error ? err.message : 'Approval request failed.';
		} finally {
			gateBusy = false;
		}
	}

	async function decideApproval(
		promptId: string,
		actionName: string,
		args: Record<string, unknown>,
		decision: 'approved' | 'rejected',
		executeImmediately = true,
		grantScope?: { durationMinutes: number; includeRelated?: boolean }
	) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'decide_approval',
				promptId,
				decision,
				...(grantScope ? { grantScope } : {})
			})
		});
		let decidedStatus: string | undefined;
		let grantedScopeLabel: string | undefined;
		if (res.ok) {
			const data = (await res.json()) as {
				prompt?: ApprovalPrompt;
				grantedScope?: ApprovalScopeGrant;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			decidedStatus = data.prompt?.status;
			grantedScopeLabel = data.grantedScope?.label;
		}
		if (decision === 'approved' && decidedStatus === 'expired') {
			approvalNotice = {
				tone: 'error',
				text: `Prompt ${promptId} expired before confirmation. Re-trigger or request a scoped approval.`
			};
			return;
		}
		if (decision === 'approved') {
			if (!executeImmediately) {
				approvalNotice = {
					tone: 'info',
					text: grantedScopeLabel
						? `Approved ${actionName} + active scope "${grantedScopeLabel}" (${grantScope?.durationMinutes ?? 45}m).`
						: `Approved ${actionName} (${promptId}). Your external MCP agent has 30m to retry with _approvalPromptId.`
				};
				return;
			}
			const exec = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ actionName, args, approvalPromptId: promptId })
			});
			const data = (await exec.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			if (!exec.ok || data.ok === false) {
				approvalNotice = {
					tone: 'error',
					text: data.error || `Action ${actionName} failed after approval.`
				};
			}
		}
	}

	async function decideScope(
		scopeId: string,
		decision: 'approved' | 'rejected',
		durationMinutes = 45
	) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'decide_scope',
				scopeId,
				decision,
				durationMinutes,
				grantSafeLocalWrites: decision === 'approved'
			})
		});
		const data = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			error?: string;
			scope?: ApprovalScopeGrant;
			snapshot?: AgentOsSnapshot;
		};
		if (data.snapshot) snapshot = data.snapshot;
		if (!res.ok || data.ok === false) {
			approvalNotice = { tone: 'error', text: data.error || 'Failed to update scope grant.' };
			return;
		}
		if (decision === 'approved' && data.scope?.status === 'expired') {
			approvalNotice = { tone: 'error', text: `Scope request ${scopeId} expired before approval.` };
			return;
		}
		if (decision === 'approved' && data.scope) {
			approvalNotice = {
				tone: 'info',
				text: `Scope "${data.scope.label}" active for ${durationMinutes}m (up to ${data.scope.maxCalls} calls).`
			};
		}
	}

	async function revokeScope(scopeId: string) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'revoke_scope', scopeId })
		});
		const data = (await res.json().catch(() => ({}))) as {
			scope?: ApprovalScopeGrant;
			snapshot?: AgentOsSnapshot;
		};
		if (data.snapshot) snapshot = data.snapshot;
		if (data.scope) {
			approvalNotice = { tone: 'info', text: `Revoked scope "${data.scope.label}".` };
		}
	}

	async function sendMessage(text?: string) {
		const msg = (text ?? draft).trim();
		if (!msg || sending) return;
		if (!text) draft = '';
		confirmClearArmed = false;
		sending = true;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: msg, station: activeStation })
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			if (res.status === 409) {
				approvalNotice = {
					tone: 'info',
					text: 'A Co-Drive turn is already in progress. Click Stop to cancel it first.'
				};
			}
		} finally {
			sending = false;
		}
	}

	function seedToolPrompt(tool: ToolbenchToolItemV1) {
		feedTab = 'chat';
		draft = `Run ${tool.label} (${tool.name}) for the active project.`;
	}

	let currentMode = $derived<AutonomyMode>(snapshot?.mode ?? 'codrive');
	let currentDepth = $derived<ReceiptDepth>(snapshot?.receiptDepth ?? 'L2');
	let wheelHeld = $derived<boolean>(snapshot?.wheelHeldByOperator ?? false);
	let activeTurn = $derived<ActiveTurnState | null>(snapshot?.activeTurn ?? null);
	let pendingApprovals = $derived(
		(snapshot?.pendingApprovals ?? []).filter((p) => p.status === 'pending')
	);
	let pendingScopes = $derived(
		(snapshot?.approvalScopes ?? []).filter((s) => s.status === 'pending')
	);
	let activeScopes = $derived(
		(snapshot?.approvalScopes ?? []).filter((s) => s.status === 'active')
	);
	let pendingChoices = $derived<InteractiveChoicePrompt[]>(
		(snapshot?.pendingChoices ?? []).filter((c) => c.status === 'pending')
	);
	let recentReceipts = $derived((snapshot?.recentReceipts ?? []).slice(0, 12));
	let messages = $derived((snapshot?.messages ?? []).slice(-24));
	let activePersonaShort = $derived(
		personaPresets.find((p) => p.id === (profile?.role_preset ?? editRolePreset))?.label ??
			'Creative Director'
	);
	let activePrivacy = $derived<PrivacyLevel>(profile?.privacy_level ?? editPrivacyLevel);
	let totalToolCount = $derived(toolbenchCatalog?.tools.length ?? 0);

	let quickActions = $derived.by(() => {
		if (activeStation === 'cubicubes') {
			return [
				{ label: 'Hydrate CubiCubes', prompt: 'Hydrate my connected CubiCubes and summarize their stacks.' },
				{ label: 'Creator v2 Stack', prompt: 'Inspect my CubiCube fleet and recommend a Creator v2 full-stack plan.' },
				{ label: 'Open Timeline', prompt: 'open timeline' }
			];
		}
		if (activeStation === 'editor' || activeStation === 'audio') {
			return [
				{ label: 'Inspect Project', prompt: 'Inspect the active project scenes, BPMs, and timeline state.' },
				{ label: 'Open Splits', prompt: 'open splits' },
				{ label: 'Analog Tape Skin', prompt: 'skin analog-tape' }
			];
		}
		return [
			{ label: 'Open Timeline', prompt: 'open timeline' },
			{ label: 'Open CubiCubes', prompt: 'open cubicubes' },
			{ label: 'Inspect Project', prompt: 'List my projects and summarize the active project.' }
		];
	});

	let gateDialogMeta = $derived.by(() => {
		if (!pendingGate) {
			return {
				title: '',
				subtitle: '',
				summary: '',
				badge: '',
				danger: false,
				confirmLabel: 'Confirm',
				details: [] as Array<{ label: string; value: string }>
			};
		}
		if (pendingGate.kind === 'approval') {
			const p = pendingGate.prompt;
			return {
				title: `Approve ${p.actionName}`,
				subtitle: p.source === 'mcp' ? 'External MCP Agent Request' : 'Co-Drive Studio Action',
				summary: p.summary,
				badge: p.riskLevel.toUpperCase(),
				danger: p.riskLevel === 'high' || p.riskLevel === 'critical',
				confirmLabel: pendingGate.grantScope
					? `Approve + Scope (${pendingGate.grantScope.durationMinutes}m)`
					: pendingGate.executeImmediately
						? 'Approve & Run'
						: 'Approve for Agent',
				details: [
					{ label: 'Prompt ID', value: p.id },
					{ label: 'Risk', value: p.riskLevel },
					...previewEntries(p.argsPreview).map(([label, value]) => ({ label, value }))
				]
			};
		}
		const s = pendingGate.scope;
		return {
			title: `Approve Workflow Scope · ${s.label}`,
			subtitle: `${pendingGate.durationMinutes}m · max ${s.maxCalls} calls`,
			summary: s.summary,
			badge: s.includesHighRisk ? 'HIGH RISK SCOPE' : 'SCOPED GRANT',
			danger: s.includesHighRisk,
			confirmLabel: `Approve Scope (${pendingGate.durationMinutes}m)`,
			details: [
				{ label: 'Target', value: formatScopeTarget(s.target) },
				{ label: 'Actions', value: s.allowedActions.join(', ') }
			]
		};
	});
</script>

<aside
	data-oaei-ignore="true"
	data-oaei-target="codrive-rail"
	data-testid="agent-codrive-rail"
	aria-label="Studio Co-Drive Agent Rail"
	style={isDrawer
		? undefined
		: dock === 'side'
			? `width: ${widthPx}px;`
			: `height: ${heightPx}px;`}
	class="relative flex shrink-0 flex-col border-[var(--border-panel)] bg-[var(--bg-sidebar)] text-[var(--ink-bright)] {isDrawer
		? 'fixed inset-y-[44px] right-0 z-40 w-[min(360px,92vw)] border-l shadow-2xl'
		: dock === 'side'
			? 'h-full border-l'
			: 'w-full border-t'}"
>
	<!-- Clean Single-Row 40px Header: [Status + Persona ▾] [Mode] [Privacy Shield] [⚙ Collab Config] [Collapse] -->
	<div
		data-testid="codrive-header"
		class="relative flex h-[40px] min-h-[40px] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5"
	>
		<!-- [Status + Persona ▾] -->
		<div class="relative flex min-w-0 items-center gap-1.5">
			<span
				class="h-2 w-2 shrink-0 rounded-full {wheelHeld
					? 'bg-[var(--accent-warn)]'
					: activeTurn
						? 'animate-pulse bg-[var(--accent-primary)]'
						: connected
							? 'bg-[var(--accent-ready)]'
							: 'bg-[var(--ink-dim)]'}"
				title={wheelHeld
					? 'Operator holds the wheel'
					: activeTurn
						? `Active turn: ${activeTurn.phase}`
						: connected
							? 'Live stream active'
							: 'Offline'}
			></span>
			<button
				type="button"
				data-testid="codrive-persona-btn"
				aria-expanded={personaMenuOpen}
				onclick={() => {
					personaMenuOpen = !personaMenuOpen;
					if (personaMenuOpen) configOpen = false;
				}}
				class="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] font-semibold text-[var(--ink-bright)] transition-colors hover:bg-[var(--state-hover)]"
				title={selfDevBranch
					? `${activePersonaShort} · branch ${selfDevBranch}${selfDevVerified ? ' (verified)' : ''}`
					: activePersonaShort}
			>
				<span class="truncate">{activePersonaShort}</span>
				<span class="text-[9px] text-[var(--ink-muted)]" aria-hidden="true">▾</span>
			</button>

			{#if personaMenuOpen}
				<div
					data-testid="codrive-persona-menu"
					class="absolute top-[36px] left-0 z-50 w-56 rounded-[6px] border border-[var(--border-panel)] bg-[var(--bg-card)] p-1 shadow-xl"
				>
					{#each personaPresets as preset (preset.id)}
						<button
							type="button"
							onclick={() => void selectPersonaPreset(preset)}
							class="flex w-full flex-col rounded px-2 py-1.5 text-left transition-colors hover:bg-[var(--state-hover)] {editRolePreset === preset.id
								? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
								: 'text-[var(--ink-bright)]'}"
						>
							<span class="text-[11px] font-medium">{preset.label}</span>
							<span class="text-[9px] text-[var(--ink-muted)]">{preset.description}</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>

		<!-- Right Controls: [Mode] [Privacy Shield] [⚙ Collab Config] [Collapse] -->
		<div class="flex shrink-0 items-center gap-1">
			<button
				type="button"
				data-testid="codrive-mode-btn"
				onclick={cycleMode}
				class="rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-[var(--accent-primary-ink)] transition-colors hover:bg-[var(--state-hover)]"
				title="Cycle autonomy mode (Observe → Co-Drive → Autopilot)"
			>
				{currentMode}
			</button>

			<button
				type="button"
				data-testid="codrive-privacy-btn"
				onclick={() => {
					configOpen = !configOpen;
					personaMenuOpen = false;
				}}
				class="inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase transition-colors {activePrivacy === 'strict'
					? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
					: activePrivacy === 'permissive'
						? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
						: 'border-[var(--border-panel)] bg-[var(--bg-body)] text-[var(--ink-muted)]'}"
				title={`Privacy tier: ${activePrivacy} (click to configure)`}
				aria-label={`Privacy shield: ${activePrivacy}`}
			>
				<svg class="h-2.5 w-2.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
					<path d="M8 1.5l5 2v4c0 3.2-2.1 5.6-5 7-2.9-1.4-5-3.8-5-7v-4l5-2z" />
				</svg>
				<span class="hidden sm:inline">{activePrivacy}</span>
			</button>

			<button
				type="button"
				data-testid="codrive-config-btn"
				aria-expanded={configOpen}
				onclick={() => {
					configOpen = !configOpen;
					personaMenuOpen = false;
				}}
				class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors {configOpen
					? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
					: 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)]'}"
				title="Collab Config (Persona, Model, Privacy, L1–L3, Scopes)"
				aria-label="Collab Config"
			>
				<span aria-hidden="true">⚙</span>
				{#if activeScopes.length > 0}
					<span class="font-mono text-[9px] text-[var(--accent-ready-ink)]">{activeScopes.length}</span>
				{/if}
			</button>

			{#if onClose}
				<button
					type="button"
					onclick={onClose}
					class="rounded border border-[var(--border-subtle)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)]"
					aria-label="Collapse Co-Drive rail"
					title="Collapse Co-Drive"
				>
					<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			{/if}
		</div>
	</div>

	<!-- Collapsible ⚙ Collab Config Popover (L1-L3, Provider/Model, Persona, Custom Instructions, Privacy, Scopes) -->
	{#if configOpen}
		<div
			data-testid="collab-config-popover"
			class="max-h-[70%] space-y-3 overflow-y-auto border-b border-[var(--border-panel)] bg-[var(--bg-inspector)] px-3 py-3 text-[11px] shadow-lg"
		>
			<div class="flex items-center justify-between gap-2">
				<span class="font-mono text-[10px] font-semibold uppercase tracking-wide text-[var(--ink-bright)]">
					Collab Config
				</span>
				<div class="flex items-center gap-1.5">
					<button
						type="button"
						onclick={() => (dock = dock === 'side' ? 'bottom' : 'side')}
						class="rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
					>
						Dock: {dock}
					</button>
					{#if onOpenConnectModal}
						<button
							type="button"
							onclick={() => {
								configOpen = false;
								onOpenConnectModal?.();
							}}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[9px] text-[var(--ink-active)] hover:bg-[var(--state-hover)]"
						>
							Connect Keys/MCP
						</button>
					{/if}
				</div>
			</div>

			<!-- Autonomy Mode & Receipt Depth (L1-L3) -->
			<div class="grid grid-cols-2 gap-2">
				<div class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Autonomy</span>
					<div
						role="radiogroup"
						aria-label="Agent autonomy mode"
						class="inline-flex w-full rounded border border-[var(--border-panel)] bg-[var(--bg-body)] p-0.5"
					>
						{#each ['observe', 'codrive', 'autopilot'] as modeOption (modeOption)}
							<button
								type="button"
								role="radio"
								aria-checked={currentMode === modeOption}
								onclick={() => void setMode(modeOption as AutonomyMode)}
								class="flex-1 rounded px-1 py-0.5 text-[9px] font-medium capitalize {currentMode === modeOption
									? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
									: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
							>
								{modeOption}
							</button>
						{/each}
					</div>
				</div>

				<div class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Receipt Depth</span>
					<div
						role="group"
						aria-label="Receipt detail depth"
						class="inline-flex w-full rounded border border-[var(--border-panel)] bg-[var(--bg-body)] p-0.5"
					>
						{#each ['L1', 'L2', 'L3'] as depthOption (depthOption)}
							<button
								type="button"
								onclick={() => void setReceiptDepth(depthOption as ReceiptDepth)}
								aria-pressed={currentDepth === depthOption}
								class="flex-1 rounded py-0.5 font-mono text-[9px] {currentDepth === depthOption
									? 'bg-[var(--state-active)] text-[var(--ink-bright)]'
									: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
							>
								{depthOption}
							</button>
						{/each}
					</div>
				</div>
			</div>

			<!-- Privacy Tier -->
			<div class="space-y-1">
				<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Privacy Tier</span>
				<div class="inline-flex w-full rounded border border-[var(--border-panel)] bg-[var(--bg-body)] p-0.5">
					{#each ['strict', 'standard', 'permissive'] as tier (tier)}
						<button
							type="button"
							onclick={() => (editPrivacyLevel = tier as PrivacyLevel)}
							aria-pressed={editPrivacyLevel === tier}
							class="flex-1 rounded py-0.5 font-mono text-[9px] capitalize {editPrivacyLevel === tier
								? 'bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
								: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
						>
							{tier}
						</button>
					{/each}
				</div>
			</div>

			<!-- Persona Preset & Label -->
			<div class="grid grid-cols-2 gap-2">
				<label class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Persona</span>
					<select
						bind:value={editRolePreset}
						class="studio-input w-full bg-[var(--bg-body)] text-[10px]"
					>
						{#each personaPresets as p (p.id)}
							<option value={p.id}>{p.label}</option>
						{/each}
					</select>
				</label>
				<label class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Label</span>
					<input
						type="text"
						bind:value={editPersonaLabel}
						class="studio-input w-full bg-[var(--bg-body)] text-[10px]"
					/>
				</label>
			</div>

			<!-- Provider / Model Routing -->
			<div class="grid grid-cols-2 gap-2">
				<label class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Provider / Harness</span>
					<select
						bind:value={editHarnessId}
						class="studio-input w-full bg-[var(--bg-body)] text-[10px]"
					>
						{#if backendStatus?.providers?.length}
							{#each backendStatus.providers as prov (prov.id)}
								<option value={prov.id}>{prov.label}</option>
							{/each}
						{:else}
							<option value="local-offline">Local Offline Router</option>
							<option value="ollama">Ollama (Local)</option>
						{/if}
					</select>
				</label>
				<label class="space-y-1">
					<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Model ID</span>
					<input
						type="text"
						bind:value={editModelId}
						placeholder="default"
						class="studio-input w-full bg-[var(--bg-body)] font-mono text-[10px]"
					/>
				</label>
			</div>

			<!-- Custom Instructions -->
			<label class="block space-y-1">
				<span class="block font-mono text-[9px] uppercase text-[var(--ink-label)]">Custom Instructions</span>
				<textarea
					rows={2}
					bind:value={editInstructions}
					maxlength={4096}
					placeholder="Directives for visual tone, codecs, QC, and packaging…"
					class="studio-input w-full resize-y bg-[var(--bg-body)] text-[10px] leading-snug"
				></textarea>
			</label>

			<div class="flex items-center justify-between gap-2">
				{#if selfDevBranch}
					<span
						data-testid="self-dev-badge"
						class="truncate font-mono text-[9px] {selfDevVerified ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--ink-muted)]'}"
					>
						branch: {selfDevBranch}
					</span>
				{:else}
					<span></span>
				{/if}
				<button
					type="button"
					data-testid="save-collab-profile-btn"
					disabled={savingProfile}
					onclick={() => void saveCollabConfig()}
					class="rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-primary-ink)] hover:brightness-110 disabled:opacity-40"
				>
					{savingProfile ? 'Saving…' : 'Save Config'}
				</button>
			</div>

			<!-- Active Workflow Scope Grants (Moved here from stacked header) -->
			{#if activeScopes.length > 0}
				<div class="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
					<div class="font-mono text-[9px] uppercase text-[var(--ink-label)]">
						Active Workflow Scopes ({activeScopes.length})
					</div>
					{#each activeScopes as scope (scope.id)}
						<div
							data-testid="active-scope-pill"
							class="flex items-center justify-between gap-2 rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2 py-1 text-[10px]"
						>
							<div class="min-w-0">
								<div class="truncate font-medium text-[var(--accent-ready-ink)]">{scope.label}</div>
								<div class="truncate font-mono text-[9px] text-[var(--ink-muted)]">
									{scope.usedCalls}/{scope.maxCalls} calls · {formatRemainingMinutes(scope.expiresAt)} left
								</div>
							</div>
							<button
								type="button"
								onclick={() => void revokeScope(scope.id)}
								class="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
							>
								Revoke
							</button>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Live Active Turn Banner (Phase + Step Chips + Stop Button) -->
	{#if activeTurn}
		<div
			data-testid="active-turn-banner"
			role="status"
			aria-live="polite"
			class="flex flex-col gap-1.5 border-b border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3 py-2"
		>
			<div class="flex items-center justify-between gap-2">
				<div class="flex min-w-0 items-center gap-1.5">
					<span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-primary)]"></span>
					<span class="truncate font-mono text-[10px] font-semibold uppercase text-[var(--accent-primary-ink)]">
						{activeTurn.phase.replace('_', ' ')} · Step {Math.max(1, activeTurn.stepIndex)}/{activeTurn.maxSteps}
					</span>
				</div>
				<button
					type="button"
					data-testid="abort-turn-btn"
					onclick={abortActiveTurn}
					class="shrink-0 rounded border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-2 py-0.5 font-mono text-[9px] font-semibold uppercase text-[var(--accent-danger-ink)] hover:brightness-110"
				>
					Stop
				</button>
			</div>
			<div class="truncate text-[10px] text-[var(--ink-main)]">{activeTurn.detail}</div>
			{#if activeTurn.steps.length > 0}
				<div class="flex flex-wrap gap-1">
					{#each activeTurn.steps.slice(-4) as step (step.id)}
						<span
							class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] {step.status === 'ok'
								? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
								: step.status === 'failed'
									? 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
									: step.status === 'blocked'
										? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
										: 'border-[var(--border-panel)] bg-[var(--bg-body)] text-[var(--ink-active)]'}"
						>
							<span>{step.name}</span>
							{#if step.durationMs !== undefined}
								<span class="opacity-70">{step.durationMs}ms</span>
							{/if}
						</span>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Feed Switcher (Chat | Toolbench | Receipts) + Wheel & Clear Controls -->
	<div class="flex items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
		<div class="studio-seg" role="tablist" aria-label="Co-Drive feed view">
			<button
				type="button"
				role="tab"
				aria-selected={feedTab === 'chat'}
				onclick={() => (feedTab = 'chat')}
				class="studio-seg-btn !h-6 !px-1.5 !text-[10px] {feedTab === 'chat' ? 'active' : ''}"
			>
				Chat ({messages.length})
			</button>
			<button
				type="button"
				role="tab"
				data-testid="codrive-toolbench-tab"
				aria-selected={feedTab === 'toolbench'}
				onclick={() => {
					feedTab = 'toolbench';
					if (toolbenchGroups.length === 0) void loadToolbench();
				}}
				class="studio-seg-btn !h-6 !px-1.5 !text-[10px] {feedTab === 'toolbench' ? 'active' : ''}"
			>
				Toolbench ({totalToolCount})
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={feedTab === 'receipts'}
				onclick={() => (feedTab = 'receipts')}
				class="studio-seg-btn !h-6 !px-1.5 !text-[10px] {feedTab === 'receipts' ? 'active' : ''}"
			>
				Receipts ({recentReceipts.length})
			</button>
		</div>

		<div class="flex items-center gap-1">
			{#if feedTab === 'chat' && messages.length > 0}
				{#if confirmClearArmed}
					<button
						type="button"
						data-testid="confirm-clear-thread-btn"
						onclick={handleClearThread}
						class="rounded border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--accent-danger-ink)]"
					>
						Confirm Clear
					</button>
					<button
						type="button"
						onclick={() => (confirmClearArmed = false)}
						class="rounded border border-[var(--border-subtle)] px-1 py-0.5 font-mono text-[9px] text-[var(--ink-muted)]"
					>
						Cancel
					</button>
				{:else}
					<button
						type="button"
						data-testid="clear-thread-btn"
						onclick={handleClearThread}
						class="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						title="Clear conversation history"
					>
						Clear
					</button>
				{/if}
			{/if}

			<button
				type="button"
				data-testid="take-wheel-btn"
				aria-pressed={wheelHeld}
				onclick={toggleWheel}
				class="rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold transition-colors {wheelHeld
					? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
					: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'}"
				title={wheelHeld ? 'Resume Co-Drive agent control' : 'Human Priority Law: pause agent mutations immediately'}
			>
				{wheelHeld ? 'Resume Co-Drive' : 'Take the Wheel'}
			</button>
		</div>
	</div>

	<!-- Status Notices -->
	{#if approvalNotice}
		<div
			role="status"
			class="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[10px] {approvalNotice.tone === 'error'
				? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
				: 'bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'}"
		>
			<span class="leading-snug">{approvalNotice.text}</span>
			<button
				type="button"
				onclick={() => (approvalNotice = null)}
				class="shrink-0 font-mono text-[9px] opacity-80 hover:opacity-100"
				aria-label="Dismiss notice"
			>
				✕
			</button>
		</div>
	{/if}

	<!-- Pending Scoped Approval Cards (Routed through ExceptionGateDialog) -->
	{#if pendingScopes.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingScopes as scope (scope.id)}
				{@const chosenDuration =
					selectedScopeDuration[scope.id] ??
					Math.max(15, Math.min(60, Math.round(scope.ttlMs / 60_000)))}
				<div
					data-testid="scope-approval-card"
					class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="truncate text-[11px] font-semibold text-[var(--ink-bright)]">
							Scope · {scope.label}
						</span>
						<div class="flex shrink-0 items-center gap-1">
							{#if scope.source === 'mcp'}
								<span class="rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
									MCP
								</span>
							{/if}
							{#if scope.includesHighRisk}
								<span class="rounded bg-[var(--accent-danger-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-danger-ink)]">
									High Risk
								</span>
							{/if}
						</div>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{scope.summary}</p>
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						Target: {formatScopeTarget(scope.target)} · max {scope.maxCalls} calls
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1">
						{#each [15, 30, 45, 60] as mins (mins)}
							<button
								type="button"
								onclick={() => (selectedScopeDuration = { ...selectedScopeDuration, [scope.id]: mins })}
								class="rounded border px-1.5 py-0.5 font-mono text-[9px] {chosenDuration === mins
									? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
									: 'border-[var(--border-subtle)] bg-[var(--bg-body)] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
							>
								{mins}m
							</button>
						{/each}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							onclick={() => requestScopeApproval(scope, chosenDuration)}
							class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
						>
							Review &amp; Approve ({chosenDuration}m)
						</button>
						<button
							type="button"
							onclick={() => void decideScope(scope.id, 'rejected', chosenDuration)}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						>
							Reject
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Pending Operator Approval Cards (Sensitive Approvals Routed via ExceptionGateDialog) -->
	{#if pendingApprovals.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingApprovals as prompt (prompt.id)}
				{@const edits =
					prompt.actionName === 'studio_apply_timeline_edits' &&
					Array.isArray(prompt.argsPreview.edits)
						? prompt.argsPreview.edits
						: null}
				{@const argRows = previewEntries(prompt.argsPreview).filter(([key]) => !edits || key !== 'edits')}
				<div
					data-testid="approval-card"
					class="rounded-[6px] border border-[var(--accent-warn-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="truncate font-mono text-[10px] font-semibold text-[var(--accent-warn-ink)]">
							{prompt.actionName}
						</span>
						<div class="flex shrink-0 items-center gap-1">
							{#if prompt.source === 'mcp'}
								<span class="rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
									MCP
								</span>
							{/if}
							<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--ink-muted)]">
								{prompt.riskLevel}
							</span>
						</div>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{prompt.summary}</p>
					{#if argRows.length > 0}
						<dl class="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 rounded bg-[var(--bg-inspector)] px-2 py-1.5 font-mono text-[9px]">
							{#each argRows as [k, v] (k)}
								<dt class="text-[var(--ink-label)]">{k}</dt>
								<dd class="truncate text-[var(--ink-bright)]" title={v}>{v}</dd>
							{/each}
						</dl>
					{/if}
					{#if edits}
						<details open class="mt-1.5 text-[11px] text-[var(--ink-main)]">
							<summary class="cursor-pointer font-semibold">Clip changes ({edits.length})</summary>
							<ol class="mt-1 max-h-40 space-y-1 overflow-y-auto rounded bg-[var(--bg-inspector)] px-2 py-1">
								{#each edits as edit}
									<li class="break-all">
										<strong>{edit.clipId}</strong>
										{#each Object.entries(edit) as [key, value]}
											{#if key !== 'clipId'}
												<div>{key} · <span class="whitespace-pre-wrap">{JSON.stringify(value)}</span></div>
											{/if}
										{/each}
									</li>
								{/each}
							</ol>
						</details>
					{/if}
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						id: {prompt.id} · expires in {formatRemainingMinutes(prompt.expiresAt)}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1.5">
						{#if prompt.source === 'mcp'}
							<button
								type="button"
								onclick={() => requestApprovalAction(prompt, false)}
								class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
							>
								Approve for Agent
							</button>
							{#if canOfferApprovalBundle(prompt)}
								<button
									type="button"
									onclick={() =>
										requestApprovalAction(prompt, false, {
											durationMinutes: 45,
											includeRelated: true
										})}
									class="rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2 py-1 text-[10px] font-medium text-[var(--accent-primary-ink)] hover:brightness-110"
								>
									Approve + Allow 45m
								</button>
							{/if}
							<button
								type="button"
								onclick={() => requestApprovalAction(prompt, true)}
								class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] text-[var(--ink-main)] hover:text-[var(--ink-bright)]"
							>
								Run Here
							</button>
						{:else}
							<button
								type="button"
								onclick={() => requestApprovalAction(prompt, true)}
								class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
							>
								{isSensitiveApproval(prompt) ? 'Review & Approve' : 'Approve Once'}
							</button>
						{/if}
						<button
							type="button"
							onclick={() => void decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'rejected', false)}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						>
							Reject
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Interactive Choice Cards (studio_codrive_ask) -->
	{#if pendingChoices.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingChoices as choice (choice.id)}
				<div
					data-testid="choice-card"
					class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
						Co-Drive Question
					</div>
					<p class="mt-1 text-[11px] font-medium text-[var(--ink-bright)]">{choice.question}</p>
					<div class="mt-2 flex flex-col gap-1">
						{#each choice.options as opt (opt.id)}
							<button
								type="button"
								disabled={busyChoiceId === choice.id}
								onclick={() => void answerChoice(choice.id, opt.id)}
								class="flex flex-col items-start rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent-primary-border)] hover:bg-[var(--state-hover)] disabled:opacity-50"
							>
								<span class="text-[11px] font-medium text-[var(--ink-bright)]">{opt.label}</span>
								{#if opt.description}
									<span class="text-[10px] text-[var(--ink-muted)]">{opt.description}</span>
								{/if}
							</button>
						{/each}
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Main Feed: Chat | Toolbench | Receipts -->
	<div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2.5">
		{#if feedTab === 'chat'}
			{#if messages.length === 0}
				<div
					data-testid="codrive-onboarding"
					class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-[11px] text-[var(--ink-muted)]"
				>
					<div class="font-medium text-[var(--ink-active)]">{activePersonaShort} Ready</div>
					<p class="mt-1 leading-relaxed">
						Run offline studio commands at $0, inspect the Creative Director Toolbench, or connect local Ollama / BYOK providers.
					</p>
					<div class="mt-2.5 flex flex-wrap gap-1.5">
						{#each quickActions as qa (qa.label)}
							<button
								type="button"
								data-testid="codrive-quick-action"
								onclick={() => void sendMessage(qa.prompt)}
								class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] font-medium text-[var(--ink-active)] transition-colors hover:border-[var(--accent-primary-border)] hover:bg-[var(--state-hover)]"
							>
								{qa.label}
							</button>
						{/each}
					</div>
				</div>
			{/if}

			{#each messages as msg (msg.id)}
				<div
					class="rounded-[6px] border px-2.5 py-2 text-[11px] leading-relaxed {msg.role === 'operator'
						? 'ml-4 border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--ink-bright)]'
						: msg.role === 'system'
							? 'border-[var(--border-subtle)] bg-[var(--bg-inspector)] text-[var(--ink-muted)]'
							: 'mr-2 border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--ink-main)]'}"
				>
					<div class="mb-0.5 flex items-center justify-between font-mono text-[9px] text-[var(--ink-label)] uppercase">
						<span>{msg.role}</span>
						<span>{msg.timestamp.slice(11, 19)}</span>
					</div>
					<div class="whitespace-pre-wrap break-words">{msg.text}</div>
					{#if (msg.toolCalls && msg.toolCalls.length > 0) || msg.receiptId}
						<div class="mt-1.5 flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-1.5">
							{#each msg.toolCalls ?? [] as tc, idx (`${tc.name}-${idx}`)}
								<span
									class="rounded border px-1.5 py-0.5 font-mono text-[9px] {tc.ok
										? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
										: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'}"
									title={tc.summary}
								>
									{tc.name}
								</span>
							{/each}
							{#if msg.receiptId}
								<button
									type="button"
									onclick={() => (feedTab = 'receipts')}
									class="rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-label)] hover:text-[var(--ink-bright)]"
									title="Inspect cryptographic receipt"
								>
									{msg.receiptId}
								</button>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		{:else if feedTab === 'toolbench'}
			<div data-testid="codrive-toolbench-panel" class="space-y-2.5">
				<div class="flex items-center justify-between">
					<span class="font-mono text-[10px] font-semibold uppercase text-[var(--ink-active)]">
						{toolbenchCatalog?.specialty_title ?? 'Creative Director Toolbench'}
					</span>
					<button
						type="button"
						onclick={() => void loadToolbench()}
						class="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
					>
						{toolbenchLoading ? 'Loading…' : 'Refresh'}
					</button>
				</div>

				{#if toolbenchGroups.length === 0}
					<div class="studio-empty">
						{toolbenchLoading ? 'Loading Creative Director tools…' : 'No registered studio tools available.'}
					</div>
				{:else}
					{#each toolbenchGroups as grp (grp.name)}
						{#if grp.tools.length > 0}
							<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2">
								<div class="mb-1.5 flex items-center justify-between">
									<span class="text-[10px] font-semibold text-[var(--ink-bright)]">{grp.name}</span>
									<span class="font-mono text-[9px] text-[var(--ink-label)]">{grp.tools.length}</span>
								</div>
								<div class="space-y-1">
									{#each grp.tools as tool (tool.name)}
										<button
											type="button"
											onclick={() => seedToolPrompt(tool)}
											class="flex w-full flex-col gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1.5 text-left transition-colors hover:border-[var(--accent-primary-border)] hover:bg-[var(--state-hover)]"
										>
											<div class="flex items-center justify-between gap-1.5">
												<span class="truncate text-[10px] font-medium text-[var(--ink-bright)]">
													{tool.label}
												</span>
												<div class="flex shrink-0 items-center gap-1 font-mono text-[8px] uppercase">
													{#if tool.supports_dry_run}
														<span class="rounded border border-[var(--border-panel)] px-1 py-0.5 text-[var(--ink-muted)]">
															dry-run
														</span>
													{/if}
													{#if tool.taint_blocked}
														<span class="rounded border border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] px-1 py-0.5 text-[var(--accent-warn-ink)]">
															gated
														</span>
													{/if}
													<span
														class="rounded px-1 py-0.5 {tool.risk_tier === 'read'
															? 'bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
															: tool.risk_tier === 'publish' || tool.risk_tier === 'system'
																? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
																: 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'}"
													>
														{tool.risk_tier}
													</span>
												</div>
											</div>
											<span class="line-clamp-2 text-[9px] text-[var(--ink-muted)]">{tool.description}</span>
										</button>
									{/each}
								</div>
							</div>
						{/if}
					{/each}
				{/if}
			</div>
		{:else}
			{#if recentReceipts.length === 0}
				<div class="studio-empty">No OAEI execution receipts recorded yet.</div>
			{:else}
				<div class="flex flex-col gap-1.5">
					{#each recentReceipts as r (r.id)}
						<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1.5 font-mono text-[10px]">
							<div class="flex items-center justify-between gap-2">
								<span class={r.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}>
									{r.actionName}
								</span>
								<span class="text-[9px] text-[var(--ink-label)]">{r.durationMs}ms</span>
							</div>
							<div class="mt-0.5 font-sans text-[10px] text-[var(--ink-muted)]">{r.summary}</div>
							{#if currentDepth !== 'L1'}
								<div class="mt-1 text-[9px] text-[var(--ink-label)]">
									in:{r.inputDigest.slice(0, 10)} · out:{r.outputDigest.slice(0, 10)}
								</div>
							{/if}
							{#if currentDepth === 'L3' && r.rawTrace}
								<pre class="mt-1 max-h-24 overflow-auto rounded bg-[var(--bg-body)] p-1.5 text-[9px] text-[var(--ink-muted)]">{JSON.stringify(r.rawTrace, null, 2)}</pre>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{/if}
	</div>

	<!-- Composer -->
	<form
		onsubmit={(e) => {
			e.preventDefault();
			void sendMessage();
		}}
		class="flex items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2"
	>
		<input
			bind:value={draft}
			type="text"
			aria-label="Co-Drive command prompt"
			disabled={sending}
			placeholder={wheelHeld
				? 'Operator holds the wheel — type "resume driving"…'
				: 'Command Co-Drive (e.g. "open timeline")…'}
			class="studio-input min-w-0 flex-1 bg-[var(--bg-body)] placeholder:text-[var(--ink-dim)]"
		/>
		{#if activeTurn}
			<button
				type="button"
				onclick={abortActiveTurn}
				aria-label="Stop active turn"
				class="inline-flex h-7 shrink-0 items-center justify-center rounded-[5px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-2 font-mono text-[10px] font-semibold text-[var(--accent-danger-ink)] hover:brightness-110"
			>
				Stop
			</button>
		{:else}
			<button
				type="submit"
				disabled={sending || !draft.trim()}
				aria-label="Send command"
				class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)] transition-colors hover:brightness-110 disabled:opacity-40"
			>
				<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
					<path d="M2.5 8h11M9 3.5L13.5 8 9 12.5" />
				</svg>
			</button>
		{/if}
	</form>
</aside>

<ExceptionGateDialog
	open={Boolean(pendingGate)}
	title={gateDialogMeta.title}
	subtitle={gateDialogMeta.subtitle}
	summary={gateDialogMeta.summary}
	badge={gateDialogMeta.badge}
	details={gateDialogMeta.details}
	confirmLabel={gateDialogMeta.confirmLabel}
	danger={gateDialogMeta.danger}
	busy={gateBusy}
	error={gateError}
	onConfirm={confirmPendingGate}
	onCancel={() => {
		pendingGate = null;
		gateError = null;
	}}
/>
