<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';

	interface ShowrunnerSummary {
		siteDid: string;
		name: string;
		domain: string;
	}

	interface UsbVolumeSummary {
		id: string;
		label: string;
		mountPath: string;
		freeBytes?: number;
	}

	interface FleetCubiSummary {
		id: string;
		origin: string;
		domainName: string;
		title: string;
		stackRole?: string;
		readinessStatus?: string;
	}

	const DEFAULT_CONTROL_PLANE_URL = 'https://cubicube.com';
	const DEV_CONTROL_PLANE_URL = 'https://dev.cubicube.com';

	function inferControlPlaneUrl(rawUrl: string): string {
		const trimmed = rawUrl.trim().toLowerCase();
		if (!trimmed) return DEFAULT_CONTROL_PLANE_URL;
		try {
			const host = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase();
			if (
				host === 'dev.cubicube.com' ||
				host.startsWith('dev.') ||
				host.includes('.dev.') ||
				host.endsWith('.cubicubes.ai') ||
				host === 'localhost' ||
				host === '127.0.0.1'
			) {
				return DEV_CONTROL_PLANE_URL;
			}
		} catch {
			// fall back to prod
		}
		return DEFAULT_CONTROL_PLANE_URL;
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
		onOpenCubiCubesManager,
		onStartWorkflowPrompt,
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
		onOpenCubiCubesManager?: () => void;
		onStartWorkflowPrompt?: (prompt: string) => void;
		onToast: (msg: string) => void;
	} = $props();

	let activeTab = $state<'connect' | 'manage'>('connect');
	let usbVolumes = $state<UsbVolumeSummary[]>([]);
	let loadingUsb = $state(false);
	let showReauthForm = $state(false);
	let controlPlaneUrl = $state(DEFAULT_CONTROL_PLANE_URL);
	let planeAuthStatus = $state<{
		configured?: boolean;
		source?: string;
		email?: string;
		sessionHint?: string;
		hasRefreshToken?: boolean;
	} | null>(null);
	let loadingPlaneAuth = $state(false);
	let authCheckSeq = 0;
	let effectiveAuthStatus = $derived(
		planeAuthStatus ?? (controlPlaneUrl === DEFAULT_CONTROL_PLANE_URL ? authStatus : null)
	);
	let ownedCubis = $state<FleetCubiSummary[]>([]);
	let selectedFleetOrigin = $state('');
	let selectedFleetIsOffline = $derived.by(() => {
		const match = ownedCubis.find((c) => c.origin === selectedFleetOrigin);
		return Boolean(match?.readinessStatus && match.readinessStatus !== 'healthy');
	});
	let loadingFleet = $state(false);
	let fleetLoadSeq = 0;
	let fleetError = $state<string | null>(null);
	let sessionExpired = $state(false);
	let wasOpen = false;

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

	async function refreshPlaneAuthStatus(targetPlane: string) {
		const seq = ++authCheckSeq;
		loadingPlaneAuth = true;
		try {
			const res = await fetch(`/api/publish/cubi?siteUrl=${encodeURIComponent(targetPlane)}`).then((r) =>
				r.json()
			);
			if (seq !== authCheckSeq) return null;
			if (res?.ok && res.auth && typeof res.auth === 'object') {
				planeAuthStatus = res.auth;
				if (!emailInput && typeof res.auth.email === 'string' && res.auth.email.trim()) {
					emailInput = res.auth.email;
				}
				return res.auth as {
					configured?: boolean;
					source?: string;
					email?: string;
					sessionHint?: string;
					hasRefreshToken?: boolean;
				};
			}
		} catch {
			// Fall back to parent authStatus on default prod plane
		} finally {
			if (seq === authCheckSeq) {
				loadingPlaneAuth = false;
			}
		}
		if (seq === authCheckSeq) {
			planeAuthStatus =
				targetPlane === DEFAULT_CONTROL_PLANE_URL
					? authStatus
					: { configured: false, source: 'none', hasRefreshToken: false };
		}
		return planeAuthStatus;
	}

	async function switchControlPlane(nextPlane: string) {
		if (nextPlane === controlPlaneUrl) return;
		controlPlaneUrl = nextPlane;
		fleetLoadSeq += 1;
		loadingFleet = false;
		planeAuthStatus = null;
		loginSessionId = null;
		showReauthForm = false;
		sessionExpired = false;
		errorMessage = null;
		statusMessage = null;
		ownedCubis = [];
		selectedFleetOrigin = '';
		fleetError = null;
		const resolved = await refreshPlaneAuthStatus(nextPlane);
		if (!open || controlPlaneUrl !== nextPlane) return;
		if (resolved?.configured || resolved?.hasRefreshToken) {
			await loadOwnedCubis(true, nextPlane);
		}
	}

	$effect(() => {
		if (open && !wasOpen) {
			wasOpen = true;
			activeTab = 'connect';
			showReauthForm = false;
			sessionExpired = false;
			siteInput = !isPlaceholderSite(currentSiteUrl) ? currentSiteUrl : '';
			const initialPlane = inferControlPlaneUrl(siteInput);
			controlPlaneUrl = initialPlane;
			planeAuthStatus = initialPlane === DEFAULT_CONTROL_PLANE_URL ? authStatus : null;
			if (!emailInput && authStatus?.email) {
				emailInput = authStatus.email;
			}
			errorMessage = null;
			statusMessage = null;
			void refreshPlaneAuthStatus(initialPlane).then((resolved) => {
				if (!open || controlPlaneUrl !== initialPlane) return;
				if (resolved?.configured || resolved?.hasRefreshToken) {
					void loadOwnedCubis(false, initialPlane);
					if (siteInput.trim()) {
						void refreshCloudSummary(siteInput.trim());
					} else {
						snapshotSummary = null;
					}
				} else {
					ownedCubis = [];
					selectedFleetOrigin = '';
					fleetError = null;
					snapshotSummary = null;
				}
			});
		} else if (!open && wasOpen) {
			wasOpen = false;
			loginSessionId = null;
			planeAuthStatus = null;
			loadingFleet = false;
			authCheckSeq += 1;
			fleetLoadSeq += 1;
		}
	});

	// Auto-poll magic link verification every 2.5s while a login session is pending
	$effect(() => {
		if (!open || !loginSessionId) return;
		const interval = setInterval(() => {
			if (!verifyingLink && loginSessionId) {
				void verifyMagicLink(true);
			}
		}, 2500);
		return () => clearInterval(interval);
	});

	function normalizeOriginKey(raw: string): string {
		const trimmed = raw.trim().toLowerCase().replace(/\/+$/, '');
		if (!trimmed) return '';
		try {
			return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).origin.toLowerCase();
		} catch {
			return trimmed;
		}
	}

	function mapFleetRecords(raw: unknown): FleetCubiSummary[] {
		if (!Array.isArray(raw)) return [];
		return raw
			.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
			.map((item) => ({
				id: String(item.id ?? item.origin ?? ''),
				origin: String(item.origin ?? ''),
				domainName: String(item.domainName ?? item.origin ?? ''),
				title: String(item.title ?? item.domainName ?? item.origin ?? ''),
				stackRole: typeof item.stackRole === 'string' ? item.stackRole : undefined,
				readinessStatus:
					item.readiness && typeof item.readiness === 'object'
						? String((item.readiness as Record<string, unknown>).status ?? '')
						: undefined
			}))
			.filter((item) => Boolean(item.origin) && !isPlaceholderSite(item.origin))
			.sort((a, b) => {
				const aOnline = a.readinessStatus === 'healthy' ? 0 : 1;
				const bOnline = b.readinessStatus === 'healthy' ? 0 : 1;
				if (aOnline !== bOnline) return aOnline - bOnline;
				return a.domainName.localeCompare(b.domainName);
			});
	}

	async function loadOwnedCubis(forceHydrate = false, targetPlane = controlPlaneUrl) {
		const seq = ++fleetLoadSeq;
		loadingFleet = true;
		fleetError = null;
		try {
			if (!forceHydrate) {
				const stateRes = await fetch('/api/plugins/cubicube-manager/state').then((r) => r.json());
				if (seq !== fleetLoadSeq || !open || controlPlaneUrl !== targetPlane) return;
				if (
					stateRes?.ok &&
					stateRes.state &&
					stateRes.state.controlPlaneUrl === targetPlane &&
					stateRes.state.cubicubes
				) {
					ownedCubis = mapFleetRecords(stateRes.state.cubicubes);
				}
			}
			const hydrateRes = await fetch('/api/plugins/cubicube-manager/hydrate', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					controlPlaneUrl: targetPlane,
					includeActiveProject: false
				})
			}).then((r) => r.json());
			if (seq !== fleetLoadSeq || !open || controlPlaneUrl !== targetPlane) return;
			if (hydrateRes?.ok && hydrateRes.state) {
				ownedCubis = mapFleetRecords(hydrateRes.state.cubicubes);
				const activeKey = normalizeOriginKey(siteInput || currentSiteUrl);
				const activeMatch = ownedCubis.find((c) => normalizeOriginKey(c.origin) === activeKey);
				if (activeMatch) {
					selectedFleetOrigin = activeMatch.origin;
				} else if (!ownedCubis.some((c) => c.origin === selectedFleetOrigin)) {
					selectedFleetOrigin = '';
				}
				const errText = hydrateRes.state.lastControlPlaneError
					? String(hydrateRes.state.lastControlPlaneError)
					: null;
				fleetError = errText;
				const connected = hydrateRes.state.connectedControlPlane === true;
				if (connected && !effectiveAuthStatus?.configured) {
					await refreshPlaneAuthStatus(targetPlane);
					if (seq !== fleetLoadSeq || !open || controlPlaneUrl !== targetPlane) return;
					await onRefreshAuth();
					if (seq !== fleetLoadSeq || !open || controlPlaneUrl !== targetPlane) return;
				}
				if (
					(errText && errText.includes('401')) ||
					(!connected && Boolean(effectiveAuthStatus?.hasRefreshToken))
				) {
					sessionExpired = true;
					showReauthForm = true;
				} else {
					sessionExpired = false;
				}
			}
		} catch {
			// Non-fatal: manual domain input still works even if control plane is unreachable
		} finally {
			if (seq === fleetLoadSeq) {
				loadingFleet = false;
			}
		}
	}

	async function connectSelectedFleetCubi() {
		if (!selectedFleetOrigin) return;
		siteInput = selectedFleetOrigin;
		await saveDomainAndProbe(true);
	}

	async function loadUsbVolumes() {
		loadingUsb = true;
		try {
			const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
			const res = await fetch(`/api/usb${qs}`).then((r) => r.json());
			if (res?.ok && Array.isArray(res.volumes)) {
				usbVolumes = res.volumes as UsbVolumeSummary[];
			} else {
				usbVolumes = [];
			}
		} catch {
			usbVolumes = [];
		} finally {
			loadingUsb = false;
		}
	}

	function selectTab(tab: 'connect' | 'manage') {
		activeTab = tab;
		if (tab === 'manage') {
			void loadUsbVolumes();
		}
	}

	function launchSitePrompt(prompt: string) {
		onClose();
		onStartWorkflowPrompt?.(prompt);
	}

	function normalizeSiteInput(raw: string): string {
		const trimmed = raw.trim();
		if (!trimmed) return '';
		if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
		return `https://${trimmed.replace(/\/+$/, '')}`;
	}

	async function saveDomainAndProbe(preserveControlPlane = false) {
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
			if (!preserveControlPlane) {
				const inferredPlane = inferControlPlaneUrl(normalized);
				if (inferredPlane !== controlPlaneUrl) {
					controlPlaneUrl = inferredPlane;
					fleetLoadSeq += 1;
					ownedCubis = [];
					selectedFleetOrigin = '';
					await refreshPlaneAuthStatus(inferredPlane);
				}
			}
			await onSaveSiteUrl(normalized);
			// Register this exact operator-selected origin so Sync Cloud and OCME Publish can send the Keychain JWT
			if (effectiveAuthStatus?.configured || effectiveAuthStatus?.hasRefreshToken) {
				await fetch('/api/publish/cubi', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'trust_paired_site', siteUrl: normalized })
				}).catch(() => {});
			}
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
		const authOrigin = controlPlaneUrl;
		const email = emailInput.trim();
		if (!email) {
			errorMessage = 'Enter the email address you use on CubiCube / Sentinel.';
			return;
		}
		sendingLink = true;
		errorMessage = null;
		statusMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_start_login',
					siteUrl: authOrigin,
					email,
					rememberMe: true
				})
			}).then((r) => r.json());
			if (!open || controlPlaneUrl !== authOrigin) return;
			if (!res.ok) {
				errorMessage = res.error || 'Could not start Sentinel sign-in.';
				return;
			}
			loginSessionId = res.loginSessionId ?? res.transactionId ?? 'pending';
			statusMessage = `Magic link sent to ${email} via ${new URL(authOrigin).host}. Click Sign In in your email — Studio will detect it automatically.`;
		} catch (err) {
			if (open && controlPlaneUrl === authOrigin) {
				errorMessage = err instanceof Error ? err.message : 'Network error starting sign-in.';
			}
		} finally {
			sendingLink = false;
		}
	}

	async function verifyMagicLink(silent = false) {
		const authOrigin = controlPlaneUrl;
		verifyingLink = true;
		if (!silent) errorMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_verify',
					siteUrl: authOrigin,
					trustOrigin: true,
					loginSessionId: loginSessionId && loginSessionId !== 'pending' ? loginSessionId : undefined
				})
			}).then((r) => r.json());
			if (!open || controlPlaneUrl !== authOrigin) return;
			if (!res.ok || !res.authenticated) {
				if (!silent) {
					errorMessage =
						res.error || 'Still waiting for magic link approval. Click the email link and try again.';
				}
				return;
			}
			loginSessionId = null;
			showReauthForm = false;
			sessionExpired = false;
			errorMessage = null;
			statusMessage = `Signed in as ${res.email || emailInput} — loading your deployed Cubis…`;
			onToast(`Signed in as ${res.email || emailInput}`);
			await onRefreshAuth();
			if (!open || controlPlaneUrl !== authOrigin) return;
			await refreshPlaneAuthStatus(authOrigin);
			if (!open || controlPlaneUrl !== authOrigin) return;
			await loadOwnedCubis(true, authOrigin);
			if (open && controlPlaneUrl === authOrigin && siteInput.trim() && !isPlaceholderSite(siteInput)) {
				await refreshCloudSummary(normalizeSiteInput(siteInput));
			}
		} catch (err) {
			if (!silent && open && controlPlaneUrl === authOrigin) {
				errorMessage = err instanceof Error ? err.message : 'Unable to verify sign-in.';
			}
		} finally {
			verifyingLink = false;
		}
	}

	async function saveManualToken() {
		const tok = tokenInput.trim();
		if (!tok) return;
		const targetPlane = controlPlaneUrl;
		savingToken = true;
		errorMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'save_token', token: tok, siteUrl: targetPlane })
			}).then((r) => r.json());
			if (!open || controlPlaneUrl !== targetPlane) return;
			if (!res.ok) {
				errorMessage = res.error || 'Unable to store token.';
				return;
			}
			tokenInput = '';
			advancedOpen = false;
			statusMessage = `Token saved to ${res.backend ?? 'OS Keyring'} (${new URL(targetPlane).host}). Loading your deployed Cubis…`;
			await onRefreshAuth();
			if (!open || controlPlaneUrl !== targetPlane) return;
			await refreshPlaneAuthStatus(targetPlane);
			if (!open || controlPlaneUrl !== targetPlane) return;
			await loadOwnedCubis(true, targetPlane);
			if (open && controlPlaneUrl === targetPlane && siteInput.trim()) {
				await refreshCloudSummary(normalizeSiteInput(siteInput));
			}
		} finally {
			savingToken = false;
		}
	}

	async function disconnectSite() {
		disconnecting = true;
		fleetLoadSeq += 1;
		loginSessionId = null;
		sessionExpired = false;
		showReauthForm = false;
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
				selectedFleetOrigin = '';
				ownedCubis = [];
				fleetError = null;
				snapshotSummary = null;
				statusMessage = 'Site disconnected.';
				onToast('Disconnected site');
				await onRefreshAuth();
				if (open) {
					await refreshPlaneAuthStatus(controlPlaneUrl);
				}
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

			<!-- Tabs -->
			<div class="flex items-center gap-6 border-b border-[#1e1e1e] px-6" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === 'connect'}
					data-testid="connect-site-tab-connect"
					onclick={() => selectTab('connect')}
					class="border-b-2 py-3 font-mono text-[11px] uppercase tracking-[0.1em] transition-colors {activeTab === 'connect' ? 'border-white text-white' : 'border-transparent text-[#737373] hover:text-white'}"
				>
					Connect
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === 'manage'}
					data-testid="connect-site-tab-manage"
					onclick={() => selectTab('manage')}
					class="border-b-2 py-3 font-mono text-[11px] uppercase tracking-[0.1em] transition-colors {activeTab === 'manage' ? 'border-white text-white' : 'border-transparent text-[#737373] hover:text-white'}"
				>
					Manage &amp; Customize
				</button>
			</div>

			<!-- Body -->
			<div class="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-6">
				{#if activeTab === 'connect'}
				<p class="text-[14px] leading-relaxed text-[#9a9a9a]">
					Sign in once with your Sentinel account to load your refreshable token and see all deployed Cubis you own. Launching from a deployed Cubi connects automatically.
				</p>

				<!-- Step 1: Sentinel Account -->
				<div class="space-y-3">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div class="flex items-center gap-2.5">
							<span class="bc-caption text-white">1. Sentinel Account</span>
							<button
								type="button"
								data-testid="connect-site-plane-toggle"
								onclick={() =>
									void switchControlPlane(
										controlPlaneUrl === DEFAULT_CONTROL_PLANE_URL
											? DEV_CONTROL_PLANE_URL
											: DEFAULT_CONTROL_PLANE_URL
									)}
								class="rounded-full border border-[#2a2a2a] bg-[#060606] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[#a3a3a3] transition-colors hover:border-white hover:text-white"
								title="Switch Sentinel sign-in plane between production cubicube.com and dev.cubicube.com"
							>
								{controlPlaneUrl === DEV_CONTROL_PLANE_URL ? 'Dev · dev.cubicube.com' : 'Prod · cubicube.com'}
							</button>
						</div>
						<span class="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] {effectiveAuthStatus?.configured && !sessionExpired ? 'rounded-full border border-[#22c55e]/60 bg-[#22c55e]/15 px-2.5 py-0.5 text-[#4ade80]' : sessionExpired ? 'rounded-full border border-amber-400/50 bg-amber-500/10 px-2.5 py-0.5 text-amber-300' : 'text-[#737373]'}">
							{#if loadingPlaneAuth}
								<span>Checking…</span>
							{:else if effectiveAuthStatus?.configured && !sessionExpired}
								<span class="h-1.5 w-1.5 rounded-full bg-[#22c55e]" aria-hidden="true"></span>
								<span>Token Loaded{effectiveAuthStatus.email ? ` · ${effectiveAuthStatus.email}` : ''}</span>
							{:else if sessionExpired}
								<span>Session Expired · Sign In</span>
							{:else}
								<span>Not Signed In ({controlPlaneUrl === DEV_CONTROL_PLANE_URL ? 'Dev' : 'Prod'})</span>
							{/if}
						</span>
					</div>

					{#if effectiveAuthStatus?.configured && !showReauthForm && !sessionExpired}
						<div class="flex flex-wrap items-center justify-between gap-3 border border-[#1e1e1e] bg-[#060606] px-4 py-3">
							<span class="text-[12px] text-[#d4d4d4]">
								{effectiveAuthStatus.email ? `Signed in as ${effectiveAuthStatus.email}` : 'Refreshable session loaded in OS Keychain'}
								{effectiveAuthStatus.hasRefreshToken ? ' · Auto-refresh active' : ''}
							</span>
							<button
								type="button"
								onclick={() => (showReauthForm = true)}
								class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
							>
								Change Account
							</button>
						</div>
					{:else}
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
								{sendingLink ? 'Sending…' : effectiveAuthStatus?.configured && !sessionExpired ? 'Re-Sign In' : 'Send Magic Link'}
							</button>
						</div>
					{/if}

					{#if loginSessionId}
						<div class="flex flex-wrap items-center justify-between gap-3 border border-[#262626] bg-[#060606] px-4 py-3">
							<span class="text-[12px] text-[#d4d4d4]">
								Waiting for magic link click… (checking automatically)
							</span>
							<button
								type="button"
								disabled={verifyingLink}
								onclick={() => void verifyMagicLink(false)}
								class="bc-pill-cta py-1.5 text-[11px]"
							>
								{verifyingLink ? 'Verifying…' : 'Verify Now'}
							</button>
						</div>
					{/if}

					<!-- Optional Advanced Token Paste -->
					<div class="pt-0.5">
						<button
							type="button"
							onclick={() => (advancedOpen = !advancedOpen)}
							class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#666666] transition-colors hover:text-white"
						>
							{advancedOpen
								? '▾ Hide Manual Token'
								: effectiveAuthStatus?.configured
									? '▸ Token Loaded · Replace Manually'
									: '▸ Have a Sentinel Token?'}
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

				<hr class="bc-hairline" />

				<!-- Step 2: Your Deployed Cubis + Manual Domain -->
				<div class="space-y-3">
					<div class="flex items-center justify-between gap-2">
						<label for="connect-site-url" class="bc-caption block text-white">
							2. Your Deployed Cubis
						</label>
						<div class="flex items-center gap-3">
							<button
								type="button"
								onclick={() =>
									void switchControlPlane(
										controlPlaneUrl === DEFAULT_CONTROL_PLANE_URL
											? DEV_CONTROL_PLANE_URL
											: DEFAULT_CONTROL_PLANE_URL
									)}
								class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white"
								title="Switch between production cubicube.com and dev.cubicube.com"
							>
								{controlPlaneUrl === DEV_CONTROL_PLANE_URL ? 'Dev' : 'Prod'}
							</button>
							{#if effectiveAuthStatus?.configured || effectiveAuthStatus?.hasRefreshToken}
								<button
									type="button"
									disabled={loadingFleet}
									onclick={() => void loadOwnedCubis(true, controlPlaneUrl)}
									class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white disabled:opacity-40"
								>
									{loadingFleet ? 'Checking…' : 'Refresh'}
								</button>
							{/if}
						</div>
					</div>

					{#if (effectiveAuthStatus?.configured || effectiveAuthStatus?.hasRefreshToken) && ownedCubis.length > 0}
						<div class="flex gap-2" data-testid="owned-cubis-list">
							<select
								aria-label="Available deployed Cubi domains"
								data-testid="owned-cubis-select"
								bind:value={selectedFleetOrigin}
								onchange={() => {
									if (selectedFleetOrigin) {
										siteInput = selectedFleetOrigin;
									}
								}}
								class="bc-no-ring min-w-0 flex-1 border border-[#222222] bg-[#060606] px-3.5 py-2.5 font-mono text-[13px] text-white focus:border-white"
							>
								<option value="">
									{ownedCubis.length} deployed {ownedCubis.length === 1 ? 'domain' : 'domains'} available — select one
								</option>
								{#each ownedCubis as cubi (cubi.origin)}
									<option value={cubi.origin}>
										{cubi.domainName}{cubi.readinessStatus && cubi.readinessStatus !== 'healthy' ? ' (offline)' : ''}
									</option>
								{/each}
							</select>
							<button
								type="button"
								disabled={savingSite || !selectedFleetOrigin}
								onclick={() => void connectSelectedFleetCubi()}
								data-testid="owned-cubis-connect-btn"
								class="bc-pill-cta shrink-0 py-2 text-[12px]"
							>
								{#if savingSite}
									Connecting…
								{:else if isConnected && normalizeOriginKey(currentSiteUrl) === normalizeOriginKey(selectedFleetOrigin)}
									{selectedFleetIsOffline ? 'Offline' : 'Connected'}
								{:else}
									Connect
								{/if}
							</button>
						</div>
					{:else if (effectiveAuthStatus?.configured || effectiveAuthStatus?.hasRefreshToken) && loadingFleet}
						<p class="font-mono text-[11px] text-[#737373]">
							Loading deployed Cubis for your account…
						</p>
					{:else if fleetError}
						<p class="font-mono text-[11px] text-[#737373]">
							Could not fetch Cubi list ({fleetError}) — connect a domain manually below.
						</p>
					{/if}

					<div class="space-y-1.5 pt-1">
						<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
							{ownedCubis.length > 0 ? 'Or connect another domain' : 'Enter a deployed domain'}
						</span>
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
								{savingSite ? 'Checking…' : isConnected ? 'Switch' : 'Connect'}
							</button>
						</div>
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
				{:else}
				<!-- Manage & Customize Tab -->
				<div class="space-y-6" data-testid="connect-site-manage-panel">
					<!-- 1. Cubi Fleet & Domains -->
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-4">
						<div class="flex items-center justify-between gap-2">
							<span class="bc-caption text-white">1. Cubi Fleet &amp; Domains</span>
							{#if isConnected && siteInput.trim()}
								<span class="font-mono text-[10px] text-[#4ade80]">
									{siteInput.replace(/^https?:\/\//, '')}
								</span>
							{/if}
						</div>
						<p class="text-[13px] leading-relaxed text-[#9a9a9a]">
							Inspect your deployed Cubi sites, search for new domains, configure stack archetypes, and deploy updates.
						</p>
						<div class="flex flex-wrap gap-2 pt-1">
							{#if onOpenCubiCubesManager}
								<button
									type="button"
									data-testid="open-cubicubes-manager-btn"
									onclick={() => {
										onClose();
										onOpenCubiCubesManager();
									}}
									class="bc-pill-cta py-1.5 text-[11px]"
								>
									Open Fleet &amp; Domains Manager →
								</button>
							{/if}
							<button
								type="button"
								onclick={() => {
									onClose();
									onOpenOcmeCloud();
								}}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Open OCME Cloud →
							</button>
						</div>
					</div>

					<!-- 2. Customize Site Code (CubiCode) -->
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-4">
						<span class="bc-caption block text-white">2. Customize Site Code (CubiCode)</span>
						<p class="text-[13px] leading-relaxed text-[#9a9a9a]">
							Pull your deployed Cubi's code to your desktop, make design or layout changes, validate, push a live preview, or roll back safely.
						</p>
						<div class="flex flex-wrap gap-2 pt-1">
							<button
								type="button"
								data-testid="cubicode-pull-workflow-btn"
								onclick={() =>
									launchSitePrompt(
										`Check my connected Cubi site status with CubiCode${siteInput.trim() ? ` (${siteInput.trim()})` : ''}, pull the site code locally, and help me customize it.`
									)}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Pull &amp; Customize Site
							</button>
							<button
								type="button"
								onclick={() =>
									launchSitePrompt(
										`Validate my local CubiCode workspace changes and push a live preview${siteInput.trim() ? ` for ${siteInput.trim()}` : ''}.`
									)}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Validate &amp; Preview
							</button>
							<button
								type="button"
								onclick={() =>
									launchSitePrompt(
										`Check CubiCode deployment status${siteInput.trim() ? ` for ${siteInput.trim()}` : ''} and show me rollback options if needed.`
									)}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Status / Rollback
							</button>
						</div>
					</div>

					<!-- 3. CubiSync & USB Export -->
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-4">
						<div class="flex items-center justify-between gap-2">
							<span class="bc-caption text-white">3. CubiSync &amp; USB Backup</span>
							<button
								type="button"
								disabled={loadingUsb}
								onclick={() => void loadUsbVolumes()}
								class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white disabled:opacity-40"
							>
								{loadingUsb ? 'Scanning…' : 'Refresh Drives'}
							</button>
						</div>
						<p class="text-[13px] leading-relaxed text-[#9a9a9a]">
							Spin up a shared CubiSync room to collaborate on a collection, or export a portable backup of your finished masters to a USB drive.
						</p>
						{#if usbVolumes.length > 0}
							<div class="space-y-1 border-t border-[#181818] pt-2.5">
								<p class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
									{usbVolumes.length} Removable Drive{usbVolumes.length === 1 ? '' : 's'} Detected
								</p>
								<div class="flex flex-wrap gap-1.5">
									{#each usbVolumes as vol (vol.id)}
										<span class="border border-[#262626] px-2 py-0.5 font-mono text-[10px] text-[#d4d4d4]">
											{vol.label} · {vol.mountPath}
										</span>
									{/each}
								</div>
							</div>
						{:else if !loadingUsb}
							<p class="font-mono text-[10px] text-[#666666]">
								No removable USB drives detected right now.
							</p>
						{/if}
						<div class="flex flex-wrap gap-2 pt-1">
							<button
								type="button"
								onclick={() =>
									launchSitePrompt(
										'Create a CubiSync room and invite link so I can collaborate on and sync a collection release.'
									)}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Start CubiSync Room
							</button>
							<button
								type="button"
								onclick={() =>
									launchSitePrompt(
										'Check removable USB volumes and plan a portable backup export of my current project masters.'
									)}
								class="bc-pill-ghost py-1.5 text-[11px]"
							>
								Plan USB Export
							</button>
						</div>
					</div>
				</div>
				{/if}
			</div>

			<!-- Footer -->
			<div class="flex flex-wrap items-center justify-between gap-3 border-t border-[#1e1e1e] px-6 py-4">
				<div class="flex items-center gap-4">
					{#if isConnected || effectiveAuthStatus?.configured}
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
