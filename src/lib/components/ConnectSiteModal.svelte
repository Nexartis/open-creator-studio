<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';

	interface ShowrunnerSummary {
		siteDid: string;
		name: string;
		domain: string;
	}

	let {
		open = false,
		projectId = null,
		currentSiteUrl = '',
		isConnected = false,
		authStatus = null,
		onClose,
		onSaveSiteUrl,
		onRefreshAuth,
		onOpenOcmeCloud,
		onToast
	}: {
		open?: boolean;
		projectId?: string | null;
		currentSiteUrl?: string;
		isConnected?: boolean;
		authStatus?: {
			configured?: boolean;
			source?: string;
			email?: string;
			sessionHint?: string;
			hasRefreshToken?: boolean;
		} | null;
		onClose: () => void;
		onSaveSiteUrl: (url: string) => Promise<void>;
		onRefreshAuth: () => Promise<void>;
		onOpenOcmeCloud: () => void;
		onToast: (msg: string) => void;
	} = $props();

	let siteInput = $state('');
	let emailInput = $state('');
	let loginSessionId = $state<string | null>(null);
	let advancedOpen = $state(false);
	let tokenInput = $state('');

	let savingSite = $state(false);
	let sendingLink = $state(false);
	let verifyingLink = $state(false);
	let savingToken = $state(false);
	let disconnecting = $state(false);
	let syncingSnapshot = $state(false);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);

	let snapshotSummary = $state<{
		origin?: string;
		collectionsCount: number;
		releasesCount: number;
		showrunners: ShowrunnerSummary[];
	} | null>(null);

	function isPlaceholderSite(url: string): boolean {
		const clean = url.trim().toLowerCase().replace(/\/+$/, '');
		return !clean || clean === DEFAULT_CUBI_SITE_URL.toLowerCase().replace(/\/+$/, '');
	}

	$effect(() => {
		if (open) {
			siteInput = isConnected || !isPlaceholderSite(currentSiteUrl) ? currentSiteUrl : '';
			if (!emailInput && authStatus?.email) {
				emailInput = authStatus.email;
			}
			errorMessage = null;
			statusMessage = null;
			if (authStatus?.configured && siteInput.trim()) {
				void refreshCloudSummary(siteInput.trim());
			} else {
				snapshotSummary = null;
			}
		}
	});

	function normalizeSiteInput(raw: string): string {
		const trimmed = raw.trim();
		if (!trimmed) return '';
		if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
		return `https://${trimmed.replace(/\/+$/, '')}`;
	}

	async function saveDomainAndProbe() {
		const normalized = normalizeSiteInput(siteInput);
		if (!normalized) {
			errorMessage = 'Enter your deployed Creator Cubi domain (for example, yourname.link).';
			return;
		}
		savingSite = true;
		errorMessage = null;
		statusMessage = null;
		try {
			siteInput = normalized;
			await onSaveSiteUrl(normalized);
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'probe', siteUrl: normalized })
			}).then((r) => r.json());
			if (!res.ok) {
				errorMessage = res.error ? `Could not reach site: ${res.error}` : 'Could not reach site.';
				return;
			}
			statusMessage = `Connected to ${new URL(normalized).host}.`;
			await onRefreshAuth();
			if (res.auth?.configured) {
				await refreshCloudSummary(normalized);
			}
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Unable to probe site.';
		} finally {
			savingSite = false;
		}
	}

	async function sendMagicLink() {
		const normalized = normalizeSiteInput(siteInput);
		const email = emailInput.trim();
		if (!normalized) {
			errorMessage = 'Enter your deployed Creator Cubi domain first.';
			return;
		}
		if (!email) {
			errorMessage = 'Enter the email address you use on your Creator Cubi site.';
			return;
		}
		sendingLink = true;
		errorMessage = null;
		statusMessage = null;
		try {
			siteInput = normalized;
			await onSaveSiteUrl(normalized);
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_start_login',
					siteUrl: normalized,
					email,
					rememberMe: true
				})
			}).then((r) => r.json());
			if (!res.ok) {
				errorMessage = res.error || 'Could not start Sentinel sign-in.';
				return;
			}
			loginSessionId = res.loginSessionId ?? res.transactionId ?? 'pending';
			statusMessage = `Magic link sent to ${email}. Click the link in your email, then click Verify Sign-In below.`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Network error starting sign-in.';
		} finally {
			sendingLink = false;
		}
	}

	async function verifyMagicLink() {
		const normalized = normalizeSiteInput(siteInput);
		verifyingLink = true;
		errorMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_verify',
					siteUrl: normalized,
					trustOrigin: true,
					loginSessionId: loginSessionId && loginSessionId !== 'pending' ? loginSessionId : undefined
				})
			}).then((r) => r.json());
			if (!res.ok) {
				errorMessage = res.error || 'Still waiting for magic link approval. Click the email link and try again.';
				return;
			}
			loginSessionId = null;
			statusMessage = `Signed in and saved securely to OS Keyring.`;
			onToast('Connected to Creator Cubi site');
			await onRefreshAuth();
			await refreshCloudSummary(normalized);
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Unable to verify sign-in.';
		} finally {
			verifyingLink = false;
		}
	}

	async function saveManualToken() {
		const tok = tokenInput.trim();
		if (!tok) return;
		savingToken = true;
		errorMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'save_token', token: tok })
			}).then((r) => r.json());
			if (!res.ok) {
				errorMessage = res.error || 'Unable to store token.';
				return;
			}
			tokenInput = '';
			advancedOpen = false;
			statusMessage = `Token saved to ${res.backend ?? 'OS Keyring'}.`;
			await onRefreshAuth();
			await refreshCloudSummary(normalizeSiteInput(siteInput));
		} finally {
			savingToken = false;
		}
	}

	async function disconnectSite() {
		disconnecting = true;
		errorMessage = null;
		statusMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'disconnect_site', projectId: projectId || undefined })
			}).then((r) => r.json());
			if (res.ok) {
				siteInput = '';
				loginSessionId = null;
				snapshotSummary = null;
				statusMessage = 'Site disconnected.';
				onToast('Disconnected site');
				await onRefreshAuth();
			} else {
				errorMessage = res.error || 'Unable to disconnect site.';
			}
		} finally {
			disconnecting = false;
		}
	}

	async function refreshCloudSummary(url: string) {
		if (!url || syncingSnapshot) return;
		syncingSnapshot = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'cloud_snapshot', siteUrl: url })
			}).then((r) => r.json());
			if (res.ok) {
				snapshotSummary = {
					origin: res.origin,
					collectionsCount: Array.isArray(res.collections) ? res.collections.length : 0,
					releasesCount: Array.isArray(res.releases) ? res.releases.length : 0,
					showrunners: Array.isArray(res.showrunners)
						? (res.showrunners as ShowrunnerSummary[])
						: []
				};
			}
		} catch {
			// non-fatal
		} finally {
			syncingSnapshot = false;
		}
	}
</script>

{#if open}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
		role="dialog"
		aria-modal="true"
		aria-labelledby="connect-site-title"
		data-testid="connect-site-modal"
	>
		<div class="flex max-h-[88vh] w-full max-w-[560px] flex-col border border-[#222222] bg-[#0e0e0e] text-white">
			<!-- Header -->
			<div class="flex items-start justify-between gap-4 border-b border-[#1e1e1e] px-6 py-5">
				<div class="space-y-1.5">
					<p class="bc-caption">Cubi Connection · OCME Cloud</p>
					<h2 id="connect-site-title" class="font-[var(--font-display)] text-[24px] font-medium tracking-[-0.02em] text-white">
						{isConnected ? 'Connected Cubi' : 'Connect Cubi'}
					</h2>
				</div>
				<button
					type="button"
					onclick={onClose}
					aria-label="Close Connect Site dialog"
					class="font-mono text-[14px] text-[#737373] transition-colors hover:text-white"
				>
					×
				</button>
			</div>

			<!-- Body -->
			<div class="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-6">
				<p class="text-[14px] leading-relaxed text-[#9a9a9a]">
					Launching the desktop app from your deployed Cubi connects automatically. Use this panel if
					you want to connect a domain manually, switch Cubis, or disconnect.
				</p>

				<!-- Step 1: Domain -->
				<div class="space-y-2.5">
					<label for="connect-site-url" class="bc-caption block text-white">
						1. Your Deployed Domain
					</label>
					<div class="flex gap-2">
						<input
							id="connect-site-url"
							type="text"
							bind:value={siteInput}
							placeholder="yourname.link or your-site.cubicubes.ai"
							data-testid="connect-site-url-input"
							class="bc-no-ring min-w-0 flex-1 border border-[#222222] bg-[#060606] px-3.5 py-2.5 font-mono text-[13px] text-white placeholder-[#525252] focus:border-white"
						/>
						<button
							type="button"
							disabled={savingSite || !siteInput.trim()}
							onclick={() => void saveDomainAndProbe()}
							data-testid="connect-site-save-btn"
							class="bc-pill-ghost shrink-0 py-2 text-[12px]"
						>
							{savingSite ? 'Checking…' : 'Connect'}
						</button>
					</div>
				</div>

				<hr class="bc-hairline" />

				<!-- Step 2: Sentinel Sign-In -->
				<div class="space-y-3">
					<div class="flex items-center justify-between gap-2">
						<span class="bc-caption text-white">2. Sentinel Account</span>
						<span class="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] {authStatus?.configured ? 'rounded-full border border-[#22c55e]/60 bg-[#22c55e]/15 px-2.5 py-0.5 text-[#4ade80]' : 'text-[#737373]'}">
							{#if authStatus?.configured}
								<span class="h-1.5 w-1.5 rounded-full bg-[#22c55e]" aria-hidden="true"></span>
								<span>Connected{authStatus.email ? ` · ${authStatus.email}` : ''}</span>
							{:else}
								<span>Not Signed In</span>
							{/if}
						</span>
					</div>

					<div class="flex gap-2">
						<input
							type="email"
							bind:value={emailInput}
							placeholder="you@domain.com"
							aria-label="Creator email address"
							data-testid="connect-site-email-input"
							class="bc-no-ring min-w-0 flex-1 border border-[#222222] bg-[#060606] px-3.5 py-2.5 text-[13px] text-white placeholder-[#525252] focus:border-white"
						/>
						<button
							type="button"
							disabled={sendingLink || !emailInput.trim()}
							onclick={() => void sendMagicLink()}
							data-testid="connect-site-send-magic-btn"
							class="bc-pill-cta shrink-0 py-2 text-[12px]"
						>
							{sendingLink ? 'Sending…' : authStatus?.configured ? 'Re-Sign In' : 'Send Magic Link'}
						</button>
					</div>

					{#if loginSessionId}
						<div class="flex flex-wrap items-center justify-between gap-3 border border-[#262626] bg-[#060606] px-4 py-3">
							<span class="text-[12px] text-[#d4d4d4]">
								Opened the link in your email?
							</span>
							<button
								type="button"
								disabled={verifyingLink}
								onclick={() => void verifyMagicLink()}
								class="bc-pill-cta py-1.5 text-[11px]"
							>
								{verifyingLink ? 'Verifying…' : 'Verify Sign-In'}
							</button>
						</div>
					{/if}

					<!-- Optional Advanced Token Paste -->
					<div class="pt-1">
						<button
							type="button"
							onclick={() => (advancedOpen = !advancedOpen)}
							class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#666666] transition-colors hover:text-white"
						>
							{advancedOpen ? '▾ Hide Manual Token' : '▸ Have a Sentinel Token?'}
						</button>
						{#if advancedOpen}
							<div class="mt-2.5 flex gap-2">
								<input
									type="password"
									bind:value={tokenInput}
									placeholder="Paste Sentinel JWT…"
									class="bc-no-ring min-w-0 flex-1 border border-[#222222] bg-[#060606] px-3 py-2 font-mono text-[12px] text-white placeholder-[#525252] focus:border-white"
								/>
								<button
									type="button"
									disabled={savingToken || !tokenInput.trim()}
									onclick={() => void saveManualToken()}
									class="bc-pill-ghost py-1.5 text-[11px]"
								>
									{savingToken ? 'Saving…' : 'Save'}
								</button>
							</div>
						{/if}
					</div>
				</div>

				{#if statusMessage}
					<div class="border border-[#262626] bg-[#060606] px-4 py-3 font-mono text-[11px] text-white">
						{statusMessage}
					</div>
				{/if}

				{#if errorMessage}
					<div class="border border-[#3a3a3a] bg-[#060606] px-4 py-3 font-mono text-[11px] text-[#e5e5e5]">
						{errorMessage}
					</div>
				{/if}

				<!-- Live Cloud & Active Showrunners Summary -->
				{#if snapshotSummary}
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-4">
						<div class="flex items-center justify-between gap-2">
							<span class="bc-caption text-white">Live Site Snapshot</span>
							<span class="font-mono text-[10px] text-[#737373]">
								{snapshotSummary.collectionsCount} collections · {snapshotSummary.releasesCount} releases
							</span>
						</div>
						{#if snapshotSummary.showrunners.length > 0}
							<div class="space-y-1.5 border-t border-[#181818] pt-3">
								<p class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
									{snapshotSummary.showrunners.length} Active Showrunner{snapshotSummary.showrunners.length === 1 ? '' : 's'} Available
								</p>
								<div class="flex flex-wrap gap-1.5">
									{#each snapshotSummary.showrunners as sr (sr.siteDid)}
										<span class="border border-[#262626] px-2 py-0.5 font-mono text-[10px] text-[#d4d4d4]">
											{sr.name}{sr.domain ? ` · ${sr.domain}` : ''}
										</span>
									{/each}
								</div>
							</div>
						{/if}
					</div>
				{/if}
			</div>

			<!-- Footer -->
			<div class="flex flex-wrap items-center justify-between gap-3 border-t border-[#1e1e1e] px-6 py-4">
				<div class="flex items-center gap-4">
					{#if isConnected || authStatus?.configured}
						<button
							type="button"
							disabled={disconnecting}
							data-testid="disconnect-site-btn"
							onclick={() => void disconnectSite()}
							class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white disabled:opacity-40"
						>
							{disconnecting ? 'Disconnecting…' : 'Disconnect Cubi'}
						</button>
					{:else}
						<button
							type="button"
							onclick={() => {
								onClose();
								onOpenOcmeCloud();
							}}
							class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
						>
							Open OCME Cloud →
						</button>
					{/if}
				</div>
				<button type="button" onclick={onClose} class="bc-pill-ghost py-1.5 text-[12px]">
					Done
				</button>
			</div>
		</div>
	</div>
{/if}
