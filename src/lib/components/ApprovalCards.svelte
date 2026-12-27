<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type {
		ApprovalPrompt, ApprovalScopeGrant, DelegatedApprovalSummary
	} from '@open-creator-studio/agent-os/types';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import type { ApprovalNotice, ApprovalQueue } from '$lib/studio/approvals';
	import { cubiApproval } from '$lib/studio/cubi-approval';
	import {
		canOfferApprovalBundle, durationLabel, durationOptions, formatRemainingMinutes,
		formatScopeTarget, scopeMinutes
	} from '$lib/studio/format';
	import ActiveDeploymentWindow from './ActiveDeploymentWindow.svelte';
	import DeploymentWindow from './DeploymentWindow.svelte';
	import DomainRenewalConsent from './DomainRenewalConsent.svelte';

	let {
		queue, connected, busy, durations, narrowedScopeMap, onConfirmed, notice = $bindable(),
		view = 'all', focusedApprovalId = null
	}: {
		queue: ApprovalQueue;
		connected: boolean;
		onConfirmed: (kind: 'prompt' | 'scope' | 'delegated' | 'revoke', id: string, active?: ApprovalScopeGrant) => void;
		busy: Set<string>;
		durations: Map<string, number>;
		narrowedScopeMap: Map<string, string[]>;
		notice: ApprovalNotice;
		view?: 'pending' | 'active' | 'all';
		focusedApprovalId?: string | null;
	} = $props();

	let renewals = $state<Record<string, boolean>>({});

	type Decision = 'approved' | 'rejected';
	interface Reply {
		ok?: boolean;
		prompt?: ApprovalPrompt;
		scope?: ApprovalScopeGrant;
		grantedScope?: ApprovalScopeGrant;
		record?: DelegatedApprovalSummary;
		grant?: { grant_id?: string } | null;
	}

	// Reuse the operator routes. A disconnected view is informational only.
	async function submit(route: 'mode' | 'door' | 'chat', body: object): Promise<Reply> {
		const result = await fetch(`/api/local/agent-os/${route}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		const data: Reply = await result.json();
		if (!result.ok || data.ok !== true) throw new Error('Decision not confirmed');
		return data;
	}

	async function decide(id: string, deadline: string | null, operation: () => Promise<string | null>) {
		if (busy.has(id) || !connected) return;
		if (!deadline || !(Date.parse(deadline) > Date.now())) {
			notice = { tone: 'error', text: 'This request expired. Ask the sender for a new one.' };
			return;
		}
		busy.add(id);
		notice = null;
		try {
			const text = await operation();
			if (text) notice = { tone: 'info', text };
		} catch {
			notice = {
				tone: 'error',
				text: 'Could not confirm the result. Check the latest requests and receipts before retrying.'
			};
		} finally {
			busy.delete(id);
		}
	}

	function decidePrompt(prompt: ApprovalPrompt, decision: Decision, bundle = false) {
		return decide(prompt.id, prompt.expiresAt, async () => {
			const data = await submit('mode', {
				action: 'decide_approval', promptId: prompt.id, decision,
				domainRenewalAccepted: decision === 'approved' && renewals[prompt.id] === true,
				...(bundle ? { grantScope: { durationMinutes: 45, includeRelated: true } } : {})
			});
			if (data.prompt?.id !== prompt.id || data.prompt.status !== decision) {
				throw new Error('Unconfirmed approval');
			}
			onConfirmed('prompt', prompt.id);
			if (decision === 'rejected') return 'Request rejected.';
			if (prompt.source === 'mcp') {
				return data.grantedScope?.status === 'active'
					? `Approved. “${data.grantedScope.label}” is now active.`
					: 'Approved for the requesting agent. The agent must run the action.';
			}
			try {
				await submit('chat', {
					actionName: prompt.actionName, args: prompt.argsPreview, approvalPromptId: prompt.id
				});
				return 'Approved. Check the action receipt for results and any remaining steps.';
			} catch {
				notice = { tone: 'error', text: 'Approved, but execution was not confirmed. Check the action receipt.' };
				return null;
			}
		});
	}

	function decideScope(scope: ApprovalScopeGrant, decision: Decision, durationMinutes: number) {
		return decide(scope.id, scope.pendingExpiresAt, async () => {
			const { scope: result } = await submit('mode', {
				action: 'decide_scope', scopeId: scope.id, decision, durationMinutes,
				grantSafeLocalWrites: decision === 'approved' && !scope.deploymentWindow &&
					!scope.allowedActions.includes('cubicube_deploy_stack')
			});
			if (result?.id !== scope.id || result.status !== (decision === 'approved' ? 'active' : 'rejected')) {
				throw new Error('Unconfirmed scope');
			}
			onConfirmed('scope', scope.id, result.status === 'active' ? result : undefined);
			return decision === 'approved'
				? `“${result.label}” is active for ${durationLabel(scopeMinutes(result))}.`
				: 'Request rejected.';
		});
	}

	function revoke(scope: ApprovalScopeGrant) {
		return decide(scope.id, scope.expiresAt, async () => {
			const { scope: result } = await submit('mode', { action: 'revoke_scope', scopeId: scope.id });
			if (result?.id !== scope.id || result.status !== 'revoked') throw new Error('Unconfirmed revocation');
			onConfirmed('revoke', scope.id);
			return `Revoked “${scope.label}”.`;
		});
	}

	function decideDelegated(req: DelegatedApprovalSummary, decision: Decision) {
		const approvedScopes = narrowedScopeMap.get(req.id) ?? req.requestedScopes;
		if (decision === 'approved' && !approvedScopes.length) return;
		return decide(req.id, req.expiresAt, async () => {
			const { record, grant } = await submit('door', {
				action: 'decide', requestId: req.id, decision,
				...(decision === 'approved' ? { approvedScopes } : {})
			});
			if (record?.id !== req.id || record.status !== decision) throw new Error('Unconfirmed delegation');
			onConfirmed('delegated', req.id);
			if (decision === 'rejected') return 'Request rejected.';
			if (!grant?.grant_id) throw new Error('Missing grant receipt');
			return `Granted the selected permissions. Grant ${grant.grant_id}`;
		});
	}

	function formatPeerBadge(peerApp: string, peerAgent: string): string {
		const agent = peerAgent.trim().toLowerCase();
		if (agent === 'bezz' || peerApp === 'omarchy-rocks') return 'Bezz';
		if (agent === 'nabu' || peerApp === 'squircle') return 'Nabu';
		if (agent === 'vela' || peerApp === 'open-creator-studio') return STUDIO_AGENT_IDENTITY.displayName;
		if (agent === 'cubi' || agent === 'ozzy' || peerApp.includes('creator')) return 'Creator';
		return peerAgent || peerApp;
	}

	function toggleDelegatedScope(req: DelegatedApprovalSummary, scopeName: string) {
		const current = narrowedScopeMap.get(req.id) ?? req.requestedScopes;
		const exists = current.includes(scopeName);
		const next = exists ? current.filter((s) => s !== scopeName) : [...current, scopeName];
		narrowedScopeMap.set(req.id, next);
	}

	const HUMAN_APPROVAL_COPY: Record<string, { title: string; body: string }> = {
		cubi_code_pull: {
			title: 'Download Site Files',
			body: 'Download an editable copy of your CubiCube website to your computer so changes can be made safely (existing files are backed up automatically).'
		},
		cubi_code_push_preview: {
			title: 'Build Live Preview',
			body: 'Upload your site edits and build a private preview link so you can review them before anything goes live.'
		},
		cubi_code_promote_preview: {
			title: 'Publish Site Live',
			body: 'Promote your reviewed preview live to your connected CubiCube domain.'
		},
		cubi_code_rollback: {
			title: 'Restore Previous Version',
			body: 'Roll your CubiCube website back to a previous working deployment.'
		},
		cubicube_deploy_stack: {
			title: 'Deploy CubiCube',
			body: 'Start a new build and deployment for your CubiCube site.'
		},
		studio_ocme_upload_publish: {
			title: 'Upload & Register on OCME',
			body: 'Upload your finished media to OCME Cloud and register its provenance and ownership splits.'
		},
		studio_publish_showrunner: {
			title: 'Send to Showrunner',
			body: 'Publish your release to the selected Showrunner channel.'
		},
		studio_batch_publish_showrunners: {
			title: 'Send to Showrunners',
			body: 'Publish your selected release or album to your chosen Showrunner channels.'
		},
		studio_bulk_port_folder: {
			title: 'Bulk Upload Folder to OCME',
			body: 'Upload and register all media files from your selected folder onto OCME Cloud.'
		},
		studio_usb_apply: {
			title: 'Export to USB Drive',
			body: 'Copy your planned project masters onto the selected removable USB drive.'
		}
	};

	function humanizeApproval(
		actionName: string,
		rawSummary: string,
		argsPreview?: Record<string, unknown>
	): { title: string; body: string } {
		if (actionName === 'studio_bulk_port_folder' && argsPreview?.execute === false) {
			return {
				title: 'Scan Local Folder (Read-Only)',
				body: 'Inspect local media files in the selected folder without uploading or publishing anything.'
			};
		}
		const mapped = Object.hasOwn(HUMAN_APPROVAL_COPY, actionName) ? HUMAN_APPROVAL_COPY[actionName] : null;
		if (mapped) return mapped;
		const cleanTitle = actionName
			.replace(/^(studio_|cubi_code_|cubicube_)/, '')
			.replace(/_/g, ' ')
			.replace(/\b\w/g, (c) => c.toUpperCase());
		const cleanBody = rawSummary.startsWith(`${actionName}:`) ? rawSummary.slice(actionName.length + 1).trim() : rawSummary;
		return {
			title: cleanTitle || 'Confirm Action',
			body: cleanBody || 'Confirm that you want Studio to run this step.'
		};
	}
</script>

{#if notice || busy.size}
	<div class="feedback" role={notice?.tone === 'error' ? 'alert' : 'status'}>
		<span>{notice?.text ?? 'Confirming decision…'}</span>
		{#if notice}<button type="button" onclick={() => (notice = null)}>Dismiss</button>{/if}
	</div>
{/if}

{#if (view !== 'active' && queue.count) || (view !== 'pending' && queue.active.length)}
	<fieldset class="cards" disabled={!connected} aria-label="Co-Drive permissions">
		{#if view !== 'active'}
			{#each queue.scopes as scope (scope.id)}
				{const duration = $derived(durations.get(scope.id) ?? scopeMinutes(scope))}
				<fieldset disabled={busy.has(scope.id)} tabindex="-1" data-testid="scope-approval-card" data-approval-id={scope.id}
					data-focused-approval={focusedApprovalId === scope.id ? 'true' : undefined}
					aria-label={scope.label}>
					<header>
						<h3>{scope.label}</h3>
						{#if scope.includesHighRisk}<span class="warn">High risk</span>{/if}
					</header>
					<p class="meta">{scope.source === 'mcp' ? 'External agent' : 'Studio'} · {scope.deploymentWindow ? 'Deployment window' : 'Workflow scope'} · Expires in {formatRemainingMinutes(scope.pendingExpiresAt)}</p>
					<p>{scope.summary}</p>
					{#if scope.deploymentWindow}
						<DeploymentWindow window={scope.deploymentWindow} maxCalls={scope.maxCalls} />
					{:else}
						<p>Target · {formatScopeTarget(scope.target)} · Up to {scope.maxCalls} calls</p>
						{#if !scope.allowedActions.includes('cubicube_deploy_stack')}
							<p class="warn">Approval also enables safe local workspace writes until you turn them off, even after this scope expires.</p>
						{/if}
					{/if}
					<code>{scope.allowedActions.join(', ')}</code>
					<div class="options" role="group" aria-label="Access duration">
						<span>Allow for</span>
						{#each durationOptions(scope) as mins (mins)}
							<button type="button" aria-pressed={duration === mins}
								onclick={() => durations.set(scope.id, mins)}>{durationLabel(mins)}</button>
						{/each}
					</div>
					<footer>
						<button type="button" class="deny" onclick={() => decideScope(scope, 'rejected', duration)}>Reject</button>
						<button type="button" class="approve" onclick={() => decideScope(scope, 'approved', duration)}>Approve Scope ({durationLabel(duration)})</button>
					</footer>
				</fieldset>
			{/each}

			{#each queue.prompts as prompt (prompt.id)}
				{const copy = $derived(humanizeApproval(prompt.actionName, prompt.summary, prompt.argsPreview))}
				{const preview = $derived(cubiApproval(prompt.actionName, prompt.argsPreview))}
				{const edits = $derived(prompt.actionName === 'studio_apply_timeline_edits' && Array.isArray(prompt.argsPreview.edits) ? prompt.argsPreview.edits : null)}
				<fieldset disabled={busy.has(prompt.id)} tabindex="-1" data-testid="approval-card" data-approval-id={prompt.id}
					data-focused-approval={focusedApprovalId === prompt.id ? 'true' : undefined}
					aria-label={copy.title}>
					<header>
						<h3>{copy.title}</h3>
						<span class="warn">{prompt.riskLevel} risk</span>
					</header>
					<p class="meta">{prompt.source === 'mcp' ? 'External agent' : 'Studio'} · Expires in {formatRemainingMinutes(prompt.expiresAt)}</p>
					<p>{prompt.summary || copy.body}</p>
					<code>{prompt.actionName}</code>
					{#if preview}
						<pre dir="ltr">{preview}</pre>
					{:else}
						<dl>
							{#each Object.entries(prompt.argsPreview) as [key, value] (key)}
								{#if !edits || key !== 'edits'}
									<dt>{key}</dt><dd>{JSON.stringify(value)}</dd>
								{/if}
							{/each}
						</dl>
					{/if}
					{#if edits}
						<details open>
							<summary>Clip changes ({edits.length})</summary>
							{#each edits as edit, index (index)}
								<strong>{edit.clipId}</strong>
								{#each Object.entries(edit) as [key, value] (key)}
									{#if key !== 'clipId'}<div>{key} · {JSON.stringify(value)}</div>{/if}
								{/each}
							{/each}
						</details>
					{/if}
					{#if prompt.actionName === 'cubicube_purchase_domain'}
						<DomainRenewalConsent args={prompt.argsPreview} bind:checked={renewals[prompt.id]} />
					{/if}
					<small>{prompt.id}</small>
					{#if prompt.source === 'mcp' && canOfferApprovalBundle(prompt)}
						<details>
							<summary>Allow related actions for 45 minutes</summary>
							<p>Also grant up to 25 calls without individual review. Related actions may include deployments, uploads or publishing. For this request only, choose Approve for Agent.</p>
							<button type="button" onclick={() => decidePrompt(prompt, 'approved', true)}>Approve and allow related actions</button>
						</details>
					{/if}
					<footer>
						<button type="button" class="deny" onclick={() => decidePrompt(prompt, 'rejected')}>Reject</button>
						{#if prompt.source === 'mcp'}
							<button type="button" class="approve" onclick={() => decidePrompt(prompt, 'approved')}>Approve for Agent</button>
						{:else}
							<button type="button" class="approve" onclick={() => decidePrompt(prompt, 'approved')}>Approve &amp; Run Once</button>
						{/if}
					</footer>
				</fieldset>
			{/each}

			{#each queue.delegated as req (req.id)}
				{const selected = $derived(narrowedScopeMap.get(req.id) ?? req.requestedScopes)}
				<fieldset disabled={busy.has(req.id)} tabindex="-1" data-testid="delegated-approval-card" data-approval-id={req.id}
					data-focused-approval={focusedApprovalId === req.id ? 'true' : undefined}
					aria-label={req.actionName}>
					<header><h3>{req.actionName}</h3><span class="warn">{req.gateTier === 'ExceptionGate' ? 'Exception' : 'Batch'}</span></header>
					<p class="meta">From {formatPeerBadge(req.peerApp, req.peerAgent)} · Depth {req.chainDepth} · Expires in {formatRemainingMinutes(req.expiresAt)}</p>
					<p>{req.summary}</p>
					{#each req.requestedScopes as name (name)}
						<label><input type="checkbox" checked={selected.includes(name)} onchange={() => toggleDelegatedScope(req, name)} />{name}</label>
					{/each}
					<small>{req.id} · Up to {req.maxOps} operations</small>
					<footer>
						<button type="button" class="deny" onclick={() => decideDelegated(req, 'rejected')}>Reject</button>
						<button type="button" class="approve" disabled={!selected.length}
							onclick={() => decideDelegated(req, 'approved')}>Approve &amp; Mint Grant ({selected.length}/{req.requestedScopes.length})</button>
					</footer>
				</fieldset>
			{/each}
		{/if}
		{#if view !== 'pending'}
			{#each queue.active as scope (scope.id)}
				<fieldset disabled={busy.has(scope.id)} data-testid="active-scope-pill">
					<header><h3>{scope.label}</h3><span class="active">Active</span></header>
					{#if scope.deploymentWindow}
						<ActiveDeploymentWindow {scope} />
					{:else}
						<p>{scope.usedCalls}/{scope.maxCalls} calls · {formatRemainingMinutes(scope.expiresAt)} left</p>
						<p>{formatScopeTarget(scope.target)}</p>
						<code>{scope.allowedActions.join(', ')}</code>
					{/if}
					<footer><button type="button" class="deny" onclick={() => revoke(scope)}>Revoke</button></footer>
				</fieldset>
			{/each}
		{/if}
	</fieldset>
{/if}

<style>
	.cards, .feedback {
		margin: 0;
		min-width: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 10px;
		border: 0;
		overflow-wrap: anywhere;
		font-size: 13px;
		line-height: 1.5;
		color: #e6e7e7;
	}
	.feedback {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 8px 12px;
		color: #89e8c8;
	}
	.feedback[role='alert'] { color: #ffb4b4; }
	.cards > fieldset {
		min-width: 0;
		margin: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 9px;
		background: #1a1c1c;
		border: 1px solid #333737;
		border-radius: 10px;
		padding: 14px 16px;
	}
	.cards > fieldset:focus, button:focus-visible, summary:focus-visible, input:focus-visible {
		outline: 2px solid #89e8c8;
		outline-offset: -2px;
	}
	header, footer, .options, label {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px;
	}
	h3 { font-size: 14px; font-weight: 600; line-height: 20px; flex: 1 1 140px; }
	.meta, small, .options { color: #b5bfbd; font-size: 12px; }
	.warn { color: #e8b464; font-size: 12px; text-transform: capitalize; }
	.active { color: #89e8c8; }
	code, pre, dl, details { white-space: pre-wrap; font-size: 12px; color: #cad4d1; }
	summary { padding: 4px 0; cursor: pointer; }
	details > button { margin-top: 8px; }
	dl:not(:empty) { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 4px 10px; }
	label { min-height: 32px; cursor: pointer; }
	footer { justify-content: flex-end; border-top: 1px solid #343939; padding-top: 12px; margin-top: 3px; }
	button {
		background: #202323;
		border: 1px solid #444b4b;
		border-radius: 7px;
		padding: 6px 12px;
		min-height: 36px;
		cursor: pointer;
		font-weight: 500;
	}
	.options button { padding: 4px 9px; min-width: 38px; }
	.approve, button[aria-pressed='true'] { background: #20362f; color: #89e8c8; border-color: #497766; }
	.deny { background: #302426; color: #ffb5b8; border-color: #74494c; }
	button:hover:enabled { filter: brightness(1.25); }
	button:disabled { opacity: 0.55; cursor: not-allowed; }
	@media (pointer: coarse) { button, label { min-height: 44px; } }
</style>
