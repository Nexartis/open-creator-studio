<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { VivixConnection, VivixReadError, VivixModelAccess } from '$lib/studio/dto';

	const endpoint = '/api/media-providers/vivix';
	const errors: Record<VivixReadError, string> = {
		locked: 'The key is unavailable. Unlock the OS vault or replace the key.',
		changed: 'The credential changed during the check. Check access again.',
		invalid_key: 'Vivix rejected this key. Check the API workspace and replace the key.',
		denied: 'Vivix denied access. Check your endpoint permissions.',
		rate_limited: 'Vivix limited requests. Wait before checking again.',
		billing: 'Vivix reported a billing issue. Review the API workspace.',
		balance_unknown: 'Vivix did not return a usable W balance. Check again later.',
		unavailable: 'Could not reach Vivix. Check your connection and try again.',
		unexpected_response: 'Studio could not verify the response. Check again later.',
		model_unavailable: 'Vivix has not enabled this model for this workspace.'
	};
	const access: Record<VivixModelAccess, string> = {
		base: 'Base model enabled',
		tagged: 'Tagged variants only',
		empty: 'No models enabled',
		missing: 'Base model unavailable'
	};
	let connection = $state<VivixConnection>();
	let key = $state('');
	let editing = $state(false);
	let busy = $state('');
	let notice = $state('');
	let now = $state(Date.now());
	let result = $derived(connection?.result);
	let expired = $derived(result && (result.expiresAt <= now || result.checkedAt > now));
	let checking = $derived(busy === 'check' || (connection?.checkingUntil ?? 0) > now);
	let throttled = $derived((connection?.retryAt ?? 0) > now);
	let status = $derived(
		!connection?.readsAllowed
			? 'Checks off'
			: !connection.saved
				? 'Setup needed'
				: !connection.enabled
					? 'Disabled'
					: checking
						? 'Checking…'
						: expired
							? 'Check expired'
							: result?.error
								? 'Check failed'
								: connection.replacement
									? 'Replacement pending'
									: !result
										? 'Saved · unchecked'
										: result.model !== 'base'
											? 'W1.2 unavailable'
											: result.availableW === 0
												? 'No W credits'
												: 'Access verified'
	);

	async function update(action = '') {
		if (busy) return;
		if (
			action === 'remove' &&
			!confirm(
				'Disable Vivix and remove all saved Vivix keys from this computer? Revoke keys separately at Vivix.'
			)
		)
			return;
		if (
			action === 'discard' &&
			!confirm('Remove the pending replacement from this computer and keep the original key?')
		)
			return;
		busy = action || 'loading';
		notice = '';
		const body = action
			? JSON.stringify({
					action,
					revision: connection?.revision,
					...(action === 'save' ? { key: key.trim() } : {})
				})
			: undefined;
		key = '';
		editing = false;
		try {
			const response = await fetch(endpoint, {
				method: action ? 'POST' : 'GET',
				cache: 'no-store',
				redirect: 'error',
				...(body ? { headers: { 'content-type': 'application/json' }, body } : {})
			});
			const data = await response.json();
			const wasPending = connection?.replacement;
			if (response.status === 400 && action === 'save') editing = true;
			else connection = data.connection;
			now = Date.now();
			if (!data.ok) notice = data.error || 'Refresh Vivix settings and try again.';
			else if (action === 'remove')
				notice = 'Removed locally. Revoke the API key at Vivix to stop use elsewhere.';
			else if (action === 'save') notice = 'Saved to the OS vault. No request sent.';
			else if (action === 'check' && wasPending && !connection?.replacement)
				notice = 'Replacement verified and activated.';
		} catch {
			connection = undefined;
			notice = 'Could not confirm Vivix settings. Refresh before trying again.';
		} finally {
			busy = '';
		}
	}
	onMount(() => {
		void update();
		const timer = setInterval(() => {
			now = Date.now();
		}, 1000);
		return () => clearInterval(timer);
	});
</script>

<section
	aria-label="Vivix read-only connection"
	class="space-y-3 border-b border-[var(--border-subtle)] pb-3"
>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<strong>Vivix W1.2 · Read only</strong>
		<span class="studio-pill" role="status">{connection ? status : busy ? 'Loading…' : 'Unavailable'}</span>
	</div>
	{#if connection}
		{#if !connection.readsAllowed}
			<p>
				To allow read-only checks, start Studio with <code class="break-all">OPEN_CREATOR_VIVIX_READS=1</code
				>. Vivix key entry is off. The fal field accepts only fal keys. Keep your API key out of the launch
				command.
			</p>
		{:else}
			<p>
				Saving stores the key in this computer’s OS vault. An explicit access check sends it to api.vivix.ai
				for models and available W credits. No prompts, uploads or generation.
			</p>
		{/if}
		{#if connection.pendingCleanup}
			<p role="alert">A previous key may still be in the OS vault. Unlock the vault and retry removal.</p>
			<button type="button" class="studio-btn" disabled={!!busy} onclick={() => update('cleanup')}
				>Retry key cleanup</button
			>
		{/if}
		{#if connection.replacement}
			<p>
				The original key is still saved. Checking the replacement activates it only if base W1.2 and the W
				balance are verified. A zero balance is valid. To try another key, choose Discard replacement first.
			</p>
		{/if}
		{#if connection.readsAllowed && !connection.pendingCleanup && !connection.replacement}
			{#if editing}
				<div class="space-y-2">
					<label class="block"
						>Vivix API key<input
							class="studio-input mt-1 w-full"
							type="password"
							autocomplete="off"
							autocapitalize="off"
							spellcheck="false"
							maxlength="512"
							bind:value={key}
						/></label
					>
					<div class="flex flex-wrap gap-2">
						<button
							class="studio-btn studio-btn-primary"
							type="button"
							disabled={!!busy || !key.trim()}
							onclick={() => update('save')}
							>{connection.saved ? 'Save replacement' : 'Save Vivix key'}</button
						>
						<button
							type="button"
							class="studio-btn"
							onclick={() => {
								key = '';
								editing = false;
							}}>Cancel</button
						>
					</div>
				</div>
			{:else}
				<button
					class="studio-btn"
					type="button"
					disabled={!!busy || checking}
					onclick={() => {
						editing = true;
						notice = '';
					}}>{connection.saved ? 'Replace Vivix key' : 'Add Vivix key'}</button
				>
			{/if}
		{/if}
		{#if result}
			<div class="space-y-1 rounded border border-[var(--border-subtle)] p-3" role="status">
				<p>
					{connection.replacement ? 'Replacement check' : 'Last check'} · {new Date(
						result.checkedAt
					).toLocaleString()}
				</p>
				{#if expired}
					<p>This check is more than five minutes old or the clock changed. Check access again.</p>
				{:else}
					<p>W1.2 · {result.model ? access[result.model] : 'Unknown'}</p>
					<p>
						Available W credits · {result.availableW === null
							? 'Unknown'
							: result.availableW.toLocaleString(undefined, { maximumSignificantDigits: 16 })}
					</p>
					{#if result.availableW === 0}<p>
							No spendable W credits. Review billing and holds in your Vivix API workspace.
						</p>{/if}
					{#if result.error}<p>{errors[result.error]}</p>{/if}
				{/if}
			</div>
		{/if}
		{#if throttled}<p>Check again after {new Date(connection.retryAt).toLocaleString()}.</p>{/if}
		{#if connection.saved && !editing}
			<p>OS vault · Generation is disabled.</p>
			<div class="flex flex-wrap gap-2">
				{#if connection.readsAllowed && connection.enabled}
					<button
						class="studio-btn studio-btn-primary"
						type="button"
						disabled={!!busy || checking || throttled}
						onclick={() => update('check')}
						>{checking
							? 'Checking…'
							: connection.replacement
								? 'Check and activate replacement'
								: 'Check access'}</button
					>
				{/if}
				{#if connection.enabled || connection.readsAllowed}<button
						type="button"
						class="studio-btn"
						disabled={!!busy}
						onclick={() => update(connection?.enabled ? 'disable' : 'enable')}
						>{connection.enabled ? 'Disable' : 'Enable'} Vivix</button
					>{/if}
				{#if connection.replacement}<button
						type="button"
						class="studio-btn"
						disabled={!!busy}
						onclick={() => update('discard')}>Discard replacement</button
					>{/if}
				<button type="button" class="studio-btn" disabled={!!busy} onclick={() => update('remove')}
					>Remove from Studio</button
				>
			</div>
		{/if}
	{/if}
	{#if notice}<p role="status">{notice}</p>{/if}
	{#if !editing && !busy && (!connection || connection.saved || notice)}<button
			type="button"
			class="studio-btn studio-btn-sm"
			onclick={() => update()}>Refresh local status</button
		>{/if}
</section>
