<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { tick } from 'svelte';
	import type { CreatorProject } from '$lib/studio/types';
	import StationHeader from '$lib/components/ui/StationHeader.svelte';
	import CubiCubeDevReview from '$lib/components/CubiCubeDevReview.svelte';
	import {
		CREATOR_ARCHETYPE_IDS,
		CREATOR_MODULE_FLAG_KEYS,
		deploymentFailureMessage,
		type CreatorArchetypeId,
		type CreatorModuleFlagKey,
		type CubiCubeDeploymentSummary,
		type CubiCubeFleetState,
		type HydratedCubiCubeRecord
	} from '@open-creator-studio/addon-cubicube-manager/types';

	let {
		activeProject,
		authStatus = null,
		onSaveSiteUrl,
		onOpenPlugins,
		onGoToPublish,
		onToast
	}: {
		activeProject: CreatorProject | null;
		authStatus?: { configured: boolean; source?: string; email?: string; hasRefreshToken?: boolean } | null;
		onSaveSiteUrl: (nextUrl: string) => Promise<void> | void;
		onOpenPlugins?: () => void;
		onGoToPublish?: () => void;
		onToast: (msg: string) => void;
	} = $props();

	const STACK_ROLE_LABELS: Record<string, string> = {
		'creator-v2': 'Creator v2',
		'showrunner-v2': 'Showrunner v2',
		'broadcaster-v2': 'Broadcaster v2',
		'edge-omnicommerce': 'Edge Omnicommerce',
		'fullstack-sveltekit': 'Full-Stack Worker',
		unknown: 'Unprobed'
	};

	const MODULE_LABELS: Record<CreatorModuleFlagKey, string> = {
		storefront: 'Storefront',
		clipVault: 'Clip Vault',
		sponsorKit: 'Sponsor Kit',
		gearLocker: 'Gear Locker',
		eventCalendar: 'Event Calendar',
		telemetryHud: 'Telemetry HUD',
		reviewRooms: 'Review Rooms',
		remixCatalog: 'Remix Catalog',
		podcastFeed: 'Podcast RSS',
		audioPlayerBar: 'Audio Player Bar'
	};

	let loading = $state(true);
	let hydrating = $state(false);
	let connecting = $state(false);
	let inspectingOrigin = $state<string | null>(null);
	let savingArchetype = $state(false);
	let deploying = $state(false);
	let trustingOrigin = $state<string | null>(null);
	let pollingDeploymentId = $state<string | null>(null);

	let fleet = $state<CubiCubeFleetState>({
		controlPlaneUrl: 'https://cubicube.com',
		connectedControlPlane: false,
		controlPlaneEmail: null,
		lastFleetHydrationAt: null,
		lastControlPlaneError: null,
		cubicubes: [],
		untrustedCustomDomains: [],
		activeDeployments: [],
		templates: []
	});
	let pluginAuth = $state<{
		configured: boolean;
		email: string | null;
		source: string;
		hasRefreshToken: boolean;
	}>({
		configured: false,
		email: null,
		source: 'none',
		hasRefreshToken: false
	});

	let selectedOrigin = $state<string | null>(null);
	let reviewLanguage = $state<'en' | 'es'>('en');
	let inspectorTab = $state<'overview' | 'dev' | 'archetype' | 'mcp' | 'deployments'>('overview');
	let fleetSearch = $state('');
	let toolFilter = $state('');
	let connectUrlInput = $state('');
	let controlPlaneInput = $state('https://cubicube.com');
	let feedback = $state<{ tone: 'info' | 'warn' | 'error'; text: string } | null>(null);

	// Inline Build New Full-Stack CubiCube drawer
	let buildPanelOpen = $state(false);
	let deployTargetMode = $state<'platform' | 'custom-subdomain'>('platform');
	let deploySubdomain = $state('');
	let deployPlatformDomain = $state<'cubicube.com' | 'cubicubes.ai'>('cubicube.com');
	let deployParentDomainName = $state('');
	let deployCoreCubiId = $state('core-cubi-creator-v2');
	let deployAiPrompt = $state('');
	let latestQueuedDeployment = $state<CubiCubeDeploymentSummary | null>(null);

	let ownedParentDomains = $derived.by(() => {
		const seen = new Map<string, { domainId: string | null; domainName: string }>();
		const addCandidate = (domainName: string, domainId: string | null) => {
			const clean = domainName.trim().toLowerCase();
			if (!clean || clean.endsWith('.cubicube.com') || clean.endsWith('.cubicubes.ai')) return;
			const parts = clean.split('.');
			const apex = parts.length >= 2 ? parts.slice(-2).join('.') : clean;
			if (!seen.has(apex)) {
				seen.set(apex, { domainId: clean === apex ? domainId : null, domainName: apex });
			} else if (clean === apex && domainId && !seen.get(apex)?.domainId) {
				seen.set(apex, { domainId, domainName: apex });
			}
		};
		for (const c of fleet.cubicubes) addCandidate(c.domainName, c.domainId ?? null);
		for (const u of fleet.untrustedCustomDomains ?? []) addCandidate(u.domainName, u.domainId ?? null);
		return Array.from(seen.values()).sort((a, b) => a.domainName.localeCompare(b.domainName));
	});

	// Creator v2 Archetype editor draft
	let draftArchetypeId = $state<CreatorArchetypeId>('universal');
	let draftModules = $state<Partial<Record<CreatorModuleFlagKey, boolean>>>({});

	let filteredFleet = $derived.by(() => {
		const q = fleetSearch.trim().toLowerCase();
		if (!q) return fleet.cubicubes;
		return fleet.cubicubes.filter((c) => {
			const hay = `${c.title} ${c.domainName} ${c.stackRole} ${c.templateName ?? ''}`.toLowerCase();
			return hay.includes(q);
		});
	});

	let selectedCubi = $derived<HydratedCubiCubeRecord | null>(
		fleet.cubicubes.find((c) => c.origin === selectedOrigin) ?? fleet.cubicubes[0] ?? null
	);

	let filteredTools = $derived.by(() => {
		const list = selectedCubi?.mcpTools ?? [];
		const q = toolFilter.trim().toLowerCase();
		if (!q) return list;
		return list.filter(
			(t) =>
				t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q)
		);
	});

	let effectiveAuthConfigured = $derived(Boolean(authStatus?.configured || pluginAuth.configured));
	let effectiveAuthEmail = $derived(authStatus?.email || pluginAuth.email || fleet.controlPlaneEmail || null);

	$effect(() => {
		if (selectedCubi) {
			const nextArch = CREATOR_ARCHETYPE_IDS.includes(
				(selectedCubi.archetypeId ?? '') as CreatorArchetypeId
			)
				? (selectedCubi.archetypeId as CreatorArchetypeId)
				: 'universal';
			draftArchetypeId = nextArch;
			draftModules = { ...(selectedCubi.moduleFlags ?? {}) };
		}
	});

	async function loadState() {
		loading = true;
		try {
			const res = await fetch('/api/plugins/cubicube-manager/state');
			if (!res.ok) {
				feedback = {
					tone: 'error',
					text: `CubiCube Manager add-on endpoint returned HTTP ${res.status}.`
				};
				return;
			}
			const data = (await res.json()) as {
				ok?: boolean;
				state?: CubiCubeFleetState;
				auth?: typeof pluginAuth;
			};
			if (data.state) {
				fleet = data.state;
				controlPlaneInput = data.state.controlPlaneUrl || 'https://cubicube.com';
				if (!selectedOrigin && data.state.cubicubes.length > 0) {
					selectedOrigin = data.state.cubicubes[0].origin;
				}
			}
			if (data.auth) pluginAuth = data.auth;
		} catch (err) {
			feedback = {
				tone: 'error',
				text: err instanceof Error ? err.message : 'Unable to load CubiCube fleet state.'
			};
		} finally {
			loading = false;
		}
	}

	let didInitLoad = false;
	$effect(() => {
		if (!didInitLoad) {
			didInitLoad = true;
			reviewLanguage = navigator.language.toLowerCase().startsWith('es') ? 'es' : 'en';
			void loadState();
		}
	});

	async function showPrivateDev() {
		inspectorTab = 'dev';
		await tick();
		document.getElementById('cubi-dev-heading')?.focus();
	}

	async function hydrateFleet() {
		if (hydrating) return;
		hydrating = true;
		feedback = null;
		try {
			const res = await fetch('/api/plugins/cubicube-manager/hydrate', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					controlPlaneUrl: controlPlaneInput.trim() || 'https://cubicube.com',
					includeActiveProject: true
				})
			});
			const data = (await res.json()) as {
				ok?: boolean;
				state?: CubiCubeFleetState;
				error?: string;
			};
			if (!res.ok || !data.ok || !data.state) {
				feedback = { tone: 'error', text: data.error || 'Fleet hydration failed.' };
				return;
			}
			fleet = data.state;
			if (!selectedOrigin && data.state.cubicubes.length > 0) {
				selectedOrigin = data.state.cubicubes[0].origin;
			}
			if (data.state.lastControlPlaneError) {
				feedback = { tone: 'warn', text: data.state.lastControlPlaneError };
			} else {
				feedback = {
					tone: 'info',
					text: `Hydrated ${data.state.cubicubes.length} CubiCube(s) and ${data.state.templates.length} full-stack template(s).`
				};
			}
			onToast(`Hydrated ${data.state.cubicubes.length} CubiCube(s)`);
		} finally {
			hydrating = false;
		}
	}

	async function connectIndividualSite() {
		const raw = connectUrlInput.trim();
		if (!raw || connecting) return;
		connecting = true;
		feedback = null;
		try {
			const res = await fetch('/api/plugins/cubicube-manager/connect', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ siteUrl: raw })
			});
			const data = (await res.json()) as {
				ok?: boolean;
				record?: HydratedCubiCubeRecord;
				state?: CubiCubeFleetState;
				error?: string;
			};
			if (!res.ok || !data.ok || !data.state || !data.record) {
				feedback = { tone: 'error', text: data.error || 'Could not connect CubiCube URL.' };
				return;
			}
			fleet = data.state;
			selectedOrigin = data.record.origin;
			connectUrlInput = '';
			feedback = data.record.hydrationError
				? { tone: 'warn', text: data.record.hydrationError }
				: {
						tone: 'info',
						text: `Connected ${data.record.domainName} (${STACK_ROLE_LABELS[data.record.stackRole] ?? data.record.stackRole} · ${data.record.mcpTools.length} MCP tools).`
					};
			onToast(`Connected ${data.record.domainName}`);
		} finally {
			connecting = false;
		}
	}

	async function rehydrateSelected(origin: string) {
		inspectingOrigin = origin;
		feedback = null;
		try {
			const res = await fetch('/api/plugins/cubicube-manager/inspect', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ siteUrl: origin })
			});
			const data = (await res.json()) as {
				ok?: boolean;
				state?: CubiCubeFleetState;
				record?: HydratedCubiCubeRecord;
				error?: string;
			};
			if (!res.ok || !data.ok || !data.state) {
				feedback = { tone: 'error', text: data.error || 'Inspection failed.' };
				return;
			}
			fleet = data.state;
			onToast(`Refreshed ${data.record?.domainName ?? origin}`);
		} finally {
			inspectingOrigin = null;
		}
	}

	async function removeCubi(origin: string) {
		const res = await fetch('/api/plugins/cubicube-manager/remove', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ origin })
		});
		const data = (await res.json()) as { ok?: boolean; state?: CubiCubeFleetState };
		if (res.ok && data.ok && data.state) {
			fleet = data.state;
			if (selectedOrigin === origin) {
				selectedOrigin = data.state.cubicubes[0]?.origin ?? null;
			}
			onToast('Removed CubiCube from local fleet');
		}
	}

	async function setActiveProjectCubi(origin: string) {
		await onSaveSiteUrl(origin);
		onToast(`Active project linked to ${origin}`);
	}

	async function saveCreatorArchetype() {
		if (!selectedCubi || savingArchetype) return;
		savingArchetype = true;
		feedback = null;
		try {
			const res = await fetch('/api/plugins/cubicube-manager/archetype', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					siteUrl: selectedCubi.origin,
					archetypeId: draftArchetypeId,
					modules: draftModules
				})
			});
			const data = (await res.json()) as {
				ok?: boolean;
				state?: CubiCubeFleetState;
				error?: string;
			};
			if (!res.ok || !data.ok) {
				feedback = { tone: 'error', text: data.error || 'Failed to update archetype over MCP.' };
				return;
			}
			if (data.state) fleet = data.state;
			feedback = {
				tone: 'info',
				text: `Updated ${selectedCubi.domainName} to archetype "${draftArchetypeId}".`
			};
			onToast(`Archetype saved (${draftArchetypeId})`);
		} finally {
			savingArchetype = false;
		}
	}

	async function loadTemplatesIfEmpty() {
		if (fleet.templates.length > 0) return;
		const res = await fetch(
			`/api/plugins/cubicube-manager/templates?controlPlaneUrl=${encodeURIComponent(controlPlaneInput.trim() || 'https://cubicube.com')}`
		);
		const data = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			templates?: CubiCubeFleetState['templates'];
		};
		if (res.ok && data.ok && data.templates) {
			fleet = { ...fleet, templates: data.templates };
			if (data.templates[0]) deployCoreCubiId = data.templates[0].id;
		}
	}

	async function trustAndHydrateCustomDomain(origin: string, domainName: string) {
		if (trustingOrigin) return;
		trustingOrigin = origin;
		feedback = null;
		try {
			const trustRes = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'trust_paired_site', siteUrl: origin })
			});
			const trustData = (await trustRes.json().catch(() => ({}))) as { ok?: boolean; error?: string };
			if (!trustRes.ok || !trustData.ok) {
				feedback = { tone: 'error', text: trustData.error || `Failed to trust ${domainName}.` };
				return;
			}
			const connRes = await fetch('/api/plugins/cubicube-manager/connect', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ siteUrl: origin })
			});
			const connData = (await connRes.json().catch(() => ({}))) as {
				ok?: boolean;
				record?: HydratedCubiCubeRecord;
				state?: CubiCubeFleetState;
				error?: string;
			};
			if (!connRes.ok || !connData.ok || !connData.state || !connData.record) {
				feedback = {
					tone: 'warn',
					text: connData.error || `Trusted ${domainName}; click Hydrate My CubiCubes to refresh.`
				};
				return;
			}
			fleet = connData.state;
			selectedOrigin = connData.record.origin;
			feedback = {
				tone: 'info',
				text: `Trusted & hydrated ${connData.record.domainName} (${STACK_ROLE_LABELS[connData.record.stackRole] ?? connData.record.stackRole}).`
			};
			onToast(`Trusted & hydrated ${connData.record.domainName}`);
		} finally {
			trustingOrigin = null;
		}
	}

	async function queueFullStackDeploy() {
		if (!deploySubdomain.trim() || deploying) return;
		if (deployTargetMode === 'custom-subdomain' && !deployParentDomainName.trim()) return;
		deploying = true;
		feedback = null;
		try {
			const matchedParent =
				deployTargetMode === 'custom-subdomain'
					? ownedParentDomains.find((d) => d.domainName === deployParentDomainName.trim().toLowerCase())
					: null;
			const res = await fetch('/api/plugins/cubicube-manager/deploy', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					controlPlaneUrl: controlPlaneInput.trim() || 'https://cubicube.com',
					subdomainName: deploySubdomain.trim(),
					...(deployTargetMode === 'custom-subdomain'
						? {
								...(matchedParent?.domainId ? { parentDomainId: matchedParent.domainId } : {}),
								parentDomainName: deployParentDomainName.trim().toLowerCase()
							}
						: { platformDomain: deployPlatformDomain }),
					coreCubiId: deployCoreCubiId,
					aiPrompt: deployAiPrompt.trim() || undefined
				})
			});
			const data = (await res.json()) as {
				ok?: boolean;
				deploymentId?: string;
				domainName?: string;
				status?: string;
				message?: string;
				error?: string;
			};
			if (!res.ok || !data.ok) {
				feedback = { tone: 'error', text: data.error || 'Full-stack deployment failed.' };
				return;
			}
			latestQueuedDeployment = {
				deploymentId: data.deploymentId ?? '',
				domainName: data.domainName,
				status: data.status ?? 'queued'
			};
			feedback = {
				tone: 'info',
				text: data.message || `Queued full-stack build for ${data.domainName} (${data.deploymentId}).`
			};
			onToast(`Queued build for ${data.domainName}`);
		} finally {
			deploying = false;
		}
	}

	async function pollDeployment(deploymentId: string) {
		if (!deploymentId || pollingDeploymentId) return;
		pollingDeploymentId = deploymentId;
		const unconfirmed = 'Could not confirm the latest deployment status. Showing the last known status.';
		try {
			const res = await fetch(
				`/api/plugins/cubicube-manager/deployment?id=${encodeURIComponent(deploymentId)}&controlPlaneUrl=${encodeURIComponent(controlPlaneInput.trim() || 'https://cubicube.com')}`
			);
			const data = (await res.json()) as {
				ok?: boolean;
				deployment?: CubiCubeDeploymentSummary;
				error?: string;
			};
			const job = data.deployment;
			// The add-on uses HTTP 400 for both lookup errors and confirmed failed jobs.
			// Only the latter carry a matching job and a known failure summary.
			const failure = job && deploymentFailureMessage(job.status, data.ok === false);
			const confirmed = failure
				? res.status === 400 && data.ok === false && data.error === failure
				: res.ok && data.ok === true && !data.error && job && ['queued', 'in_progress', 'completed'].includes(job.status);
			if (!confirmed || job?.deploymentId !== deploymentId) {
				feedback = { tone: 'warn', text: unconfirmed };
				return;
			}
			const update = (previous: CubiCubeDeploymentSummary) =>
				previous.deploymentId === deploymentId ? { ...previous, ...job, errorMessage: failure } : previous;
			if (latestQueuedDeployment) latestQueuedDeployment = update(latestQueuedDeployment);
			fleet.activeDeployments = fleet.activeDeployments.map(update);
			feedback = failure ? { tone: 'error', text: failure } : null;
			onToast(failure || `Deployment ${deploymentId.slice(0, 12)}: ${job.status}`);
		} catch {
			feedback = { tone: 'warn', text: unconfirmed };
		} finally {
			pollingDeploymentId = null;
		}
	}
</script>

<div class="space-y-4" data-testid="station-cubicubes-root" data-oaei-target="station-cubicubes">
	<StationHeader
		title="CubiCubes · Full-Stack Manager"
		subtitle="Connect, hydrate, inspect, and deploy full-stack CubiCubes (Creator v2, Showrunner v2, Broadcaster v2, Edge Omnicommerce v1, and custom SvelteKit Workers) via the default-installed external add-on."
	>
		{#snippet badges()}
			<span class="studio-pill studio-pill-accent">Add-On: @open-creator-studio/addon-cubicube-manager</span>
			<span class="studio-pill {effectiveAuthConfigured ? 'studio-pill-ready' : 'studio-pill-warn'}">
				{effectiveAuthConfigured
					? effectiveAuthEmail
						? `Sentinel: ${effectiveAuthEmail}`
						: 'Sentinel Connected'
					: 'Sign In Required for Fleet Sync'}
			</span>
		{/snippet}
		{#snippet actions()}
			{#if onOpenPlugins}
				<button type="button" onclick={onOpenPlugins} class="studio-btn studio-btn-sm">
					Add-On Settings
				</button>
			{/if}
			<button
				type="button"
				onclick={() => {
					buildPanelOpen = !buildPanelOpen;
					if (buildPanelOpen) void loadTemplatesIfEmpty();
				}}
				class="studio-btn studio-btn-sm {buildPanelOpen ? 'studio-btn-accent' : ''}"
				data-testid="cubicubes-build-toggle"
			>
				{buildPanelOpen ? 'Hide Stack Builder' : '+ Build New Stack'}
			</button>
			<button
				type="button"
				disabled={hydrating}
				onclick={hydrateFleet}
				class="studio-btn studio-btn-sm studio-btn-primary"
				data-testid="cubicubes-hydrate-btn"
			>
				{hydrating ? 'Hydrating Fleet…' : 'Hydrate My CubiCubes'}
			</button>
		{/snippet}
	</StationHeader>

	{#if feedback}
		<div
			role="status"
			class="studio-alert {feedback.tone === 'error'
				? 'studio-alert-danger'
				: feedback.tone === 'warn'
					? 'studio-alert-warn'
					: 'studio-alert-ready'}"
		>
			{feedback.text}
		</div>
	{/if}

	<!-- Connection & Control Plane Strip -->
	<div class="studio-panel p-3.5">
		<div class="grid gap-3 lg:grid-cols-12">
			<form
				class="flex flex-wrap items-end gap-2 lg:col-span-7"
				onsubmit={(e) => {
					e.preventDefault();
					void connectIndividualSite();
				}}
			>
				<label class="min-w-[220px] flex-1 space-y-1">
					<span class="block text-[10px] font-medium text-[var(--ink-label)]">
						Connect Individual CubiCube (Domain or HTTPS URL)
					</span>
					<input
						type="text"
						bind:value={connectUrlInput}
						placeholder="https://my-studio.creatorcubi.link or https://my-site.cubicube.com"
						data-testid="cubicubes-connect-input"
						class="studio-input w-full font-mono text-[11px]"
					/>
				</label>
				<button
					type="submit"
					disabled={!connectUrlInput.trim() || connecting}
					class="studio-btn studio-btn-sm studio-btn-primary"
					data-testid="cubicubes-connect-btn"
				>
					{connecting ? 'Connecting…' : 'Connect & Hydrate'}
				</button>
			</form>

			<div class="flex flex-wrap items-end gap-2 border-t border-[var(--border-subtle)] pt-3 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-3">
				<label class="min-w-[180px] flex-1 space-y-1">
					<span class="block text-[10px] font-medium text-[var(--ink-label)]">
						CubiCube Control Plane Origin
					</span>
					<input
						type="text"
						bind:value={controlPlaneInput}
						placeholder="https://cubicube.com"
						class="studio-input w-full font-mono text-[11px]"
					/>
				</label>
				{#if !effectiveAuthConfigured && onGoToPublish}
					<button type="button" onclick={onGoToPublish} class="studio-btn studio-btn-sm">
						Sign In / Pair
					</button>
				{/if}
			</div>
		</div>
	</div>

	<!-- Progressive Disclosure: Build New Full-Stack CubiCube -->
	{#if buildPanelOpen}
		<div class="studio-panel p-4 space-y-3" data-testid="cubicubes-build-panel">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h3 class="text-[13px] font-semibold text-[var(--ink-bright)]">
						Deploy New Full-Stack CubiCube
					</h3>
					<p class="mt-0.5 text-[11px] text-[var(--ink-muted)]">
						Provisions a Cloudflare Workers for Platforms stack (Worker + D1 + R2 + Sentinel + Remote MCP) via Pegasus.
					</p>
				</div>
				<span class="font-mono text-[10px] text-[var(--ink-label)]">
					{fleet.templates.length > 0 ? `${fleet.templates.length} curated templates loaded` : 'Using default Core Cubi templates'}
				</span>
			</div>

			<div class="grid gap-3 md:grid-cols-4">
				<label class="space-y-1">
					<span class="block text-[10px] font-medium text-[var(--ink-label)]">Domain Target</span>
					<select bind:value={deployTargetMode} class="studio-select w-full">
						<option value="platform">Platform Subdomain</option>
						<option value="custom-subdomain">Owned Custom Domain</option>
					</select>
				</label>

				<label class="space-y-1">
					<span class="block text-[10px] font-medium text-[var(--ink-label)]">Subdomain</span>
					<input
						type="text"
						bind:value={deploySubdomain}
						placeholder="shop"
						class="studio-input w-full font-mono text-[11px]"
					/>
				</label>

				{#if deployTargetMode === 'platform'}
					<label class="space-y-1">
						<span class="block text-[10px] font-medium text-[var(--ink-label)]">Platform Domain</span>
						<select bind:value={deployPlatformDomain} class="studio-select w-full">
							<option value="cubicube.com">.cubicube.com</option>
							<option value="cubicubes.ai">.cubicubes.ai</option>
						</select>
					</label>
				{:else}
					<label class="space-y-1">
						<span class="block text-[10px] font-medium text-[var(--ink-label)]">Owned Parent Domain</span>
						<input
							type="text"
							bind:value={deployParentDomainName}
							list="owned-parent-domains"
							placeholder="mybrand.com"
							class="studio-input w-full font-mono text-[11px]"
						/>
						<datalist id="owned-parent-domains">
							{#each ownedParentDomains as parent (parent.domainName)}
								<option value={parent.domainName}></option>
							{/each}
						</datalist>
					</label>
				{/if}

				<label class="space-y-1">
					<span class="block text-[10px] font-medium text-[var(--ink-label)]">Core Cubi Full-Stack Base</span>
					<select bind:value={deployCoreCubiId} class="studio-select w-full">
						{#if fleet.templates.length > 0}
							{#each fleet.templates as tpl (tpl.id)}
								<option value={tpl.id}>{tpl.displayName} ({tpl.slug})</option>
							{/each}
						{:else}
							<option value="core-cubi-creator-v2">Creator Cubi v2 (Worker + D1 + R2 + OCME + MCP)</option>
							<option value="core-cubi-edge-omnicommerce-v1">Edge Omnicommerce v1 (Storefront + StockLock DO + Stripe + AI + MCP)</option>
							<option value="core-cubi-showrunner-v2">Showrunner Cubi v2 (Curation + HLS + MCP)</option>
							<option value="core-cubi-broadcaster-v2">Broadcaster Cubi v2 (Linear HLS + Go Live + MCP)</option>
							<option value="core-cubi-sveltekit-v1">Full-Stack SvelteKit v1 Starter</option>
						{/if}
					</select>
				</label>
			</div>

			<label class="block space-y-1">
				<span class="block text-[10px] font-medium text-[var(--ink-label)]">
					Optional Agent Build Prompt (Customize branding, pages, routes, or data model)
				</span>
				<textarea
					bind:value={deployAiPrompt}
					rows="2"
					placeholder="Build a dark editorial studio hub with a music releases showcase, live DJ mix vault, and sponsor media kit..."
					class="studio-input w-full text-[11px]"
				></textarea>
			</label>

			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="text-[11px] text-[var(--ink-muted)]">
					Target URL:
					<span class="font-mono text-[var(--ink-bright)]">
						https://{(deploySubdomain.trim() || 'your-subdomain').toLowerCase()}.{deployTargetMode === 'custom-subdomain'
							? (deployParentDomainName.trim() || 'your-domain.com').toLowerCase()
							: deployPlatformDomain}
					</span>
				</div>
				<button
					type="button"
					disabled={!deploySubdomain.trim() ||
						(deployTargetMode === 'custom-subdomain' && !deployParentDomainName.trim()) ||
						deploying ||
						!effectiveAuthConfigured}
					onclick={queueFullStackDeploy}
					class="studio-btn studio-btn-sm studio-btn-primary"
				>
					{deploying ? 'Queueing Pegasus Build…' : 'Provision & Deploy Full-Stack CubiCube'}
				</button>
			</div>

			{#if latestQueuedDeployment}
				<div class="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2 text-[11px]">
					<div class="space-y-0.5">
						<div class="font-medium text-[var(--ink-bright)]">
							Deployment <span class="font-mono">{latestQueuedDeployment.deploymentId}</span>
							{#if latestQueuedDeployment.domainName}· {latestQueuedDeployment.domainName}{/if}
						</div>
						<div class="font-mono text-[10px] text-[var(--ink-label)]">
							Status: {latestQueuedDeployment.status}
							{#if latestQueuedDeployment.errorMessage}· {latestQueuedDeployment.errorMessage}{/if}
						</div>
					</div>
					<button
						type="button"
						disabled={pollingDeploymentId === latestQueuedDeployment.deploymentId}
						onclick={() => pollDeployment(latestQueuedDeployment!.deploymentId)}
						class="studio-btn studio-btn-sm"
					>
						{pollingDeploymentId === latestQueuedDeployment.deploymentId ? 'Polling…' : 'Check Build Status'}
					</button>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Main Master-Detail Fleet Workstation -->
	<div class="grid gap-4 lg:grid-cols-12">
		<!-- Left: Connected CubiCubes Fleet List -->
		<div class="studio-panel flex flex-col lg:col-span-4">
			<div class="studio-panel-head">
				<div class="studio-panel-title">
					Connected Fleet ({fleet.cubicubes.length})
				</div>
				{#if fleet.lastFleetHydrationAt}
					<span class="font-mono text-[9px] text-[var(--ink-label)] tabular-nums">
						Synced {new Date(fleet.lastFleetHydrationAt).toLocaleTimeString()}
					</span>
				{/if}
			</div>

			<div class="border-b border-[var(--border-subtle)] p-2.5">
				<input
					type="search"
					bind:value={fleetSearch}
					placeholder="Filter by domain, stack role, template…"
					aria-label="Filter connected CubiCubes"
					class="studio-input w-full text-[11px]"
				/>
			</div>

			<div class="divide-y divide-[var(--border-subtle)]">
				{#if loading}
					<div class="p-6 text-center text-[11px] text-[var(--ink-muted)]">Loading CubiCube fleet…</div>
				{:else if filteredFleet.length === 0}
					<div class="space-y-2 p-6 text-center">
						<div class="text-[12px] font-medium text-[var(--ink-bright)]">
							No CubiCubes hydrated yet
						</div>
						<p class="text-[11px] leading-relaxed text-[var(--ink-muted)]">
							Click <strong>Hydrate My CubiCubes</strong> to pull your fleet from <span class="font-mono">cubicube.com</span>, or enter any CubiCube domain above to connect directly.
						</p>
					</div>
				{:else}
					{#each filteredFleet as cubi (cubi.origin)}
						{const isSelected = $derived(selectedCubi?.origin === cubi.origin)}
						{const isActiveProject = $derived(activeProject?.cubiSiteUrl?.replace(/\/+$/, '') === cubi.origin)}
						<button
							type="button"
							data-testid={`fleet-item-${cubi.domainName}`}
							onclick={() => (selectedOrigin = cubi.origin)}
							class="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left transition-colors {isSelected
								? 'bg-[var(--state-active)]'
								: 'hover:bg-[var(--state-hover)]'}"
						>
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-1.5">
									<span
										class="h-2 w-2 shrink-0 rounded-full {cubi.readiness.status === 'healthy'
											? 'bg-[var(--accent-ready)]'
											: cubi.readiness.status === 'degraded'
												? 'bg-[var(--accent-warn)]'
												: 'bg-[var(--ink-dim)]'}"
										title={`Health: ${cubi.readiness.status}`}
									></span>
									<span class="truncate text-[12px] font-semibold text-[var(--ink-bright)]">
										{cubi.title}
									</span>
								</div>
								<div class="mt-0.5 truncate font-mono text-[10px] text-[var(--ink-label)]">
									{cubi.domainName}
								</div>
								<div class="mt-1.5 flex flex-wrap items-center gap-1">
									<span class="studio-pill">{STACK_ROLE_LABELS[cubi.stackRole] ?? cubi.stackRole}</span>
									{#if isActiveProject}
										<span class="studio-pill studio-pill-accent">Project Target</span>
									{/if}
									{#if cubi.pendingProposals.length > 0}
										<span class="studio-pill studio-pill-warn">
											{cubi.pendingProposals.length} Pending
										</span>
									{/if}
								</div>
							</div>
							<span class="shrink-0 font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
								{cubi.mcpTools.length} tools
							</span>
						</button>
					{/each}
				{/if}
			</div>

			{#if (fleet.untrustedCustomDomains ?? []).length > 0}
				<div
					data-testid="untrusted-custom-domains"
					class="border-t border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="text-[10px] font-semibold uppercase tracking-wide text-[var(--accent-warn-ink)]">
							Owned Custom Domains ({fleet.untrustedCustomDomains?.length ?? 0})
						</span>
						<span class="font-mono text-[9px] text-[var(--ink-label)]">Not yet trusted</span>
					</div>
					<p class="text-[10px] leading-relaxed text-[var(--ink-muted)]">
						Pair an owned custom domain to trust it for authenticated MCP hydration in Studio.
					</p>
					<div class="space-y-1.5">
						{#each fleet.untrustedCustomDomains ?? [] as item (item.origin)}
							<div class="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-2.5 py-1.5">
								<div class="min-w-0">
									<div class="truncate font-mono text-[10px] font-medium text-[var(--ink-bright)]">
										{item.domainName}
									</div>
									{#if item.templateName || item.coreCubiId}
										<div class="truncate font-mono text-[9px] text-[var(--ink-label)]">
											{item.templateName ?? item.coreCubiId}
										</div>
									{/if}
								</div>
								<button
									type="button"
									disabled={Boolean(trustingOrigin)}
									onclick={() => void trustAndHydrateCustomDomain(item.origin, item.domainName)}
									class="studio-btn studio-btn-sm studio-btn-accent shrink-0"
								>
									{trustingOrigin === item.origin ? 'Trusting…' : 'Trust & Hydrate'}
								</button>
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</div>

		<!-- Right: Selected CubiCube Full-Stack Inspector -->
		<div class="studio-panel lg:col-span-8">
			{#if !selectedCubi}
				<div class="flex min-h-[320px] flex-col items-center justify-center p-8 text-center">
					<div class="text-[13px] font-semibold text-[var(--ink-bright)]">
						Select or Connect a CubiCube
					</div>
					<p class="mt-1 max-w-md text-[11px] leading-relaxed text-[var(--ink-muted)]">
						Inspect full-stack readiness (Cloudflare Worker, D1 latency, R2 bindings), switch Creator v2 archetypes, review HITL proposals, and invoke remote MCP tools.
					</p>
				</div>
			{:else}
				<!-- Inspector Header & Tabs -->
				<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-4 py-3">
					<div class="min-w-0">
						<div class="flex flex-wrap items-center gap-2">
							<h3 class="truncate text-[14px] font-semibold text-[var(--ink-bright)]">
								{selectedCubi.title}
							</h3>
							<span class="studio-pill studio-pill-accent">
								{STACK_ROLE_LABELS[selectedCubi.stackRole] ?? selectedCubi.stackRole}
							</span>
							<span
								class="studio-pill {selectedCubi.readiness.status === 'healthy'
									? 'studio-pill-ready'
									: selectedCubi.readiness.status === 'degraded'
										? 'studio-pill-warn'
										: ''}"
							>
								{selectedCubi.readiness.status}
							</span>
						</div>
						<div class="mt-0.5 font-mono text-[10px] text-[var(--ink-label)]">
							{selectedCubi.origin}
							{#if selectedCubi.templateName}· {selectedCubi.templateName}{/if}
							{#if selectedCubi.readiness.gitSha}· {selectedCubi.readiness.gitSha.slice(0, 7)}{/if}
						</div>
					</div>

					<div class="flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							disabled={inspectingOrigin === selectedCubi.origin}
							onclick={() => rehydrateSelected(selectedCubi!.origin)}
							class="studio-btn studio-btn-sm"
						>
							{inspectingOrigin === selectedCubi.origin ? 'Refreshing…' : 'Refresh'}
						</button>
						<button
							type="button"
							onclick={() => setActiveProjectCubi(selectedCubi!.origin)}
							class="studio-btn studio-btn-sm studio-btn-accent"
						>
							Use for Active Project
						</button>
						<button type="button" class="studio-btn studio-btn-sm studio-btn-primary"
							onclick={showPrivateDev}>
							{reviewLanguage === 'es' ? 'Probar en Dev' : 'Preview in Dev'}
						</button>
						<a
							href={selectedCubi.origin}
							target="_blank"
							rel="noreferrer"
							class="studio-btn studio-btn-sm"
						>
							{reviewLanguage === 'es' ? 'Abrir sitio público' : 'Open live site'}
						</a>
					</div>
				</div>

				<div class="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-4 py-1.5">
					{#each [
						{ id: 'overview', label: 'Stack Overview' },
						{ id: 'dev', label: reviewLanguage === 'es' ? 'Dev privado' : 'Private Dev' },
						{ id: 'archetype', label: 'Archetype & Modules' },
						{ id: 'mcp', label: `MCP & Proposals (${selectedCubi.mcpTools.length})` },
						{ id: 'deployments', label: `Deployments (${fleet.activeDeployments.length})` }
					] as tab (tab.id)}
						<button
							type="button"
							onclick={() => (inspectorTab = tab.id as typeof inspectorTab)}
							class="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors {inspectorTab === tab.id
								? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
								: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
						>
							{tab.label}
						</button>
					{/each}
				</div>

				<div class="p-4">
					{#if inspectorTab === 'overview'}
						<div class="space-y-4">
							{#if selectedCubi.hydrationError}
								<div class="studio-alert studio-alert-warn">{selectedCubi.hydrationError}</div>
							{/if}

							<dl class="grid grid-cols-2 gap-3 sm:grid-cols-4">
								<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
									<dt class="text-[10px] text-[var(--ink-label)]">D1 Database</dt>
									<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)] tabular-nums">
										{selectedCubi.readiness.dbOk === false
											? 'Degraded'
											: selectedCubi.readiness.d1LatencyMs != null
												? `${selectedCubi.readiness.d1LatencyMs} ms`
												: selectedCubi.readiness.status === 'healthy'
													? 'Bound'
													: 'Unknown'}
									</dd>
								</div>
								<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
									<dt class="text-[10px] text-[var(--ink-label)]">
										{selectedCubi.stackRole === 'edge-omnicommerce' ? 'StockLock DO' : 'R2 Media Bucket'}
									</dt>
									<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)]">
										{#if selectedCubi.stackRole === 'edge-omnicommerce'}
											{selectedCubi.readiness.stockLockDoOk === true
												? 'Ready'
												: selectedCubi.readiness.stockLockDoOk === false
													? 'Degraded'
													: 'Bound'}
										{:else}
											{selectedCubi.readiness.r2Bound === true
												? 'Bound'
												: selectedCubi.readiness.r2Bound === false
													? 'Unbound'
													: 'Active'}
										{/if}
									</dd>
								</div>
								<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
									<dt class="text-[10px] text-[var(--ink-label)]">
										{selectedCubi.stackRole === 'edge-omnicommerce' ? 'Deployment Mode' : 'MCP Protocol'}
									</dt>
									<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)] tabular-nums">
										{#if selectedCubi.stackRole === 'edge-omnicommerce'}
											{selectedCubi.deploymentMode || selectedCubi.readiness.deploymentMode || 'standard'}
										{:else}
											{selectedCubi.mcpProtocolVersion || 'Not advertised'}
										{/if}
									</dd>
								</div>
								<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
									<dt class="text-[10px] text-[var(--ink-label)]">
										{selectedCubi.stackRole === 'showrunner-v2'
											? 'Channels / Playlists'
											: selectedCubi.stackRole === 'edge-omnicommerce'
												? 'Catalog / Orders'
												: 'Collections / Releases'}
									</dt>
									<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)] tabular-nums">
										{#if selectedCubi.stackRole === 'showrunner-v2'}
											{selectedCubi.channelsCount ?? 0} / {selectedCubi.playlistsCount ?? 0}
										{:else if selectedCubi.stackRole === 'edge-omnicommerce'}
											{selectedCubi.catalogCount ?? 0} / {selectedCubi.ordersCount ?? 0}
										{:else}
											{selectedCubi.collectionsCount ?? 0} / {selectedCubi.releasesCount ?? 0}
										{/if}
									</dd>
								</div>
							</dl>

							{#if selectedCubi.stackRole === 'edge-omnicommerce'}
								<dl class="grid grid-cols-3 gap-3">
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
										<dt class="text-[10px] text-[var(--ink-label)]">Stripe Checkout</dt>
										<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)]">
											{selectedCubi.readiness.stripeReady === true
												? 'Ready'
												: selectedCubi.readiness.stripeReady === false
													? 'Not Configured'
													: 'Unknown'}
										</dd>
									</div>
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
										<dt class="text-[10px] text-[var(--ink-label)]">Workers AI</dt>
										<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)]">
											{selectedCubi.readiness.aiBound === true
												? 'Bound'
												: selectedCubi.readiness.aiBound === false
													? 'Unbound'
													: 'Unknown'}
										</dd>
									</div>
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
										<dt class="text-[10px] text-[var(--ink-label)]">Pending Proposals</dt>
										<dd class="mt-1 font-mono text-[12px] font-semibold text-[var(--ink-bright)] tabular-nums">
											{selectedCubi.pendingIntakeCount ?? selectedCubi.pendingProposals.length}
										</dd>
									</div>
								</dl>
							{/if}

							<div class="grid gap-2 text-[11px] sm:grid-cols-2">
								<div class="flex justify-between gap-2 border-b border-[var(--border-subtle)] py-1.5">
									<span class="text-[var(--ink-label)]">MCP Server</span>
									<span class="font-mono text-[var(--ink-main)]">{selectedCubi.mcpServerName || '—'}</span>
								</div>
								<div class="flex justify-between gap-2 border-b border-[var(--border-subtle)] py-1.5">
									<span class="text-[var(--ink-label)]">Commerce Mode</span>
									<span class="font-mono text-[var(--ink-main)]">{selectedCubi.readiness.commerceMode || '—'}</span>
								</div>
								<div class="flex justify-between gap-2 border-b border-[var(--border-subtle)] py-1.5">
									<span class="text-[var(--ink-label)]">Site / Channel DID</span>
									<span class="truncate font-mono text-[var(--ink-main)]">{selectedCubi.siteDid || '—'}</span>
								</div>
								<div class="flex justify-between gap-2 border-b border-[var(--border-subtle)] py-1.5">
									<span class="text-[var(--ink-label)]">Source</span>
									<span class="font-mono text-[var(--ink-main)]">{selectedCubi.source}</span>
								</div>
							</div>

							<div class="flex items-center justify-end pt-2">
								<button
									type="button"
									onclick={() => removeCubi(selectedCubi!.origin)}
									class="studio-btn studio-btn-sm"
								>
									Remove from Fleet
								</button>
							</div>
						</div>
					{:else if inspectorTab === 'dev'}
						{#key JSON.stringify([selectedCubi.origin, selectedCubi.domainId, fleet.controlPlaneUrl])}
							<CubiCubeDevReview domainId={selectedCubi.domainId ?? null} liveOrigin={selectedCubi.origin}
								controlOrigin={selectedCubi.source === 'control-plane' && fleet.connectedControlPlane
									? fleet.controlPlaneUrl
									: ''}
								bind:language={reviewLanguage} />
						{/key}
					{:else if inspectorTab === 'archetype'}
						{#if selectedCubi.stackRole !== 'creator-v2'}
							<div class="py-6 text-center text-[11px] text-[var(--ink-muted)]">
								Composable Creator Archetypes apply to <span class="font-mono">core-cubi-creator-v2</span> stacks. This CubiCube runs <span class="font-mono">{selectedCubi.templateName ?? selectedCubi.stackRole}</span>.
							</div>
						{:else}
							<div class="space-y-4">
								<div class="flex flex-wrap items-end justify-between gap-3">
									<label class="min-w-[220px] space-y-1">
										<span class="block text-[10px] font-medium text-[var(--ink-label)]">
											Active Creator Archetype
										</span>
										<select bind:value={draftArchetypeId} class="studio-select w-full">
											{#each CREATOR_ARCHETYPE_IDS as archId (archId)}
												<option value={archId}>{archId}</option>
											{/each}
										</select>
									</label>
									<button
										type="button"
										disabled={savingArchetype || !effectiveAuthConfigured}
										onclick={saveCreatorArchetype}
										class="studio-btn studio-btn-sm studio-btn-primary"
									>
										{savingArchetype ? 'Applying over MCP…' : 'Apply Archetype & Modules'}
									</button>
								</div>

								<div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
									{#each CREATOR_MODULE_FLAG_KEYS as key (key)}
										<label class="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-2.5 py-2 text-[11px]">
											<span class="text-[var(--ink-main)]">{MODULE_LABELS[key]}</span>
											<input
												type="checkbox"
												checked={Boolean(draftModules[key])}
												onchange={(e) => {
													draftModules = {
														...draftModules,
														[key]: (e.currentTarget as HTMLInputElement).checked
													};
												}}
											/>
										</label>
									{/each}
								</div>
							</div>
						{/if}
					{:else if inspectorTab === 'mcp'}
						<div class="space-y-4">
							{#if selectedCubi.pendingProposals.length > 0}
								<div class="space-y-2">
									<h4 class="text-[11px] font-semibold text-[var(--accent-warn-ink)]">
										Pending Human-in-the-Loop Proposals ({selectedCubi.pendingProposals.length})
									</h4>
									{#each selectedCubi.pendingProposals as prop (prop.proposalId)}
										<div class="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--accent-warn-border)] bg-[var(--bg-body)] px-3 py-2 text-[11px]">
											<div>
												<div class="font-mono text-[11px] font-semibold text-[var(--ink-bright)]">
													{prop.actionName}
												</div>
												<div class="text-[10px] text-[var(--ink-muted)]">
													{prop.summary || prop.proposalId}
												</div>
											</div>
											{#if prop.approvalUrl}
												<a
													href={prop.approvalUrl}
													target="_blank"
													rel="noreferrer"
													class="studio-btn studio-btn-sm studio-btn-accent"
												>
													Review in Browser
												</a>
											{/if}
										</div>
									{/each}
								</div>
							{/if}

							<div class="space-y-2">
								<input
									type="search"
									bind:value={toolFilter}
									placeholder="Filter remote MCP tools…"
									aria-label="Filter remote MCP tools"
									class="studio-input w-full text-[11px]"
								/>
								{#if filteredTools.length === 0}
									<div class="py-6 text-center text-[11px] text-[var(--ink-muted)]">
										{effectiveAuthConfigured
											? 'No MCP tools matched or site does not expose /api/mcp.'
											: 'Sign in with Sentinel to enumerate authenticated remote MCP tools.'}
									</div>
								{:else}
									<div class="max-h-[300px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-body)]">
										{#each filteredTools as tool (tool.name)}
											<div class="px-3 py-2">
												<div class="font-mono text-[11px] font-semibold text-[var(--ink-bright)]">
													{tool.name}
												</div>
												{#if tool.description}
													<div class="mt-0.5 text-[10px] text-[var(--ink-muted)]">{tool.description}</div>
												{/if}
											</div>
										{/each}
									</div>
								{/if}
							</div>
						</div>
					{:else if inspectorTab === 'deployments'}
						<div class="space-y-3">
							{#if selectedCubi.lastDeployment}
								<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] p-3 text-[11px]">
									<div class="font-semibold text-[var(--ink-bright)]">Latest Site Deployment</div>
									<div class="mt-1 font-mono text-[10px] text-[var(--ink-label)]">
										ID: {selectedCubi.lastDeployment.deploymentId || '—'} · Status: {selectedCubi.lastDeployment.status}
										{#if selectedCubi.lastDeployment.completedAt}· Completed {selectedCubi.lastDeployment.completedAt}{/if}
									</div>
								</div>
							{/if}

							{#if fleet.activeDeployments.length === 0}
								<div class="py-6 text-center text-[11px] text-[var(--ink-muted)]">
									No active Pegasus builds queued right now. Use <strong>+ Build New Stack</strong> to deploy a full-stack CubiCube.
								</div>
							{:else}
								<div class="space-y-2">
									{#each fleet.activeDeployments as dep (dep.deploymentId)}
										<div class="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2 text-[11px]">
											<div>
												<div class="font-semibold text-[var(--ink-bright)]">
													{dep.domainName || dep.deploymentId}
												</div>
												<div class="font-mono text-[10px] text-[var(--ink-label)]">
													{dep.status} · {dep.deploymentId}
													{#if dep.errorMessage}· {dep.errorMessage}{/if}
												</div>
											</div>
											<button
												type="button"
												disabled={pollingDeploymentId === dep.deploymentId}
												onclick={() => pollDeployment(dep.deploymentId)}
												class="studio-btn studio-btn-sm"
											>
												{pollingDeploymentId === dep.deploymentId ? 'Polling…' : 'Refresh'}
											</button>
										</div>
									{/each}
								</div>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
</div>
