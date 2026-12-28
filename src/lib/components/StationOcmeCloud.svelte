<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount } from 'svelte';
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
	import { isValidOcmeEmail, resolveOcmePublishAllocations } from '$lib/studio/split-validation';
	import type { CreatorProject, LocalAssetRecord, RenderReceipt, SplitCollaborator } from '$lib/studio/types';
	import type { AttributionGrantRecord, PublishedReleaseRecord } from '$lib/studio/dto';
	import OcmeRemixSearchPanel from '$lib/components/OcmeRemixSearchPanel.svelte';
	import BulkPortDrawer from '$lib/components/BulkPortDrawer.svelte';

	let {
		activeProject,
		receipts,
		assets,
		splitDrafts = [],
		splitAllocations = [],
		authStatus,
		onSaveSiteUrl,
		onGoToSplits,
		onToast,
		onRefreshAuth
	}: {
		activeProject: CreatorProject | null;
		receipts: RenderReceipt[];
		assets: LocalAssetRecord[];
		splitDrafts?: SplitCollaborator[];
		splitAllocations?: Array<{ id: string; basisPoints: number; percentage: number }>;
		authStatus: {
			configured?: boolean;
			source?: string;
			email?: string;
			sessionHint?: string;
			hasRefreshToken?: boolean;
		} | null;
		onSaveSiteUrl: (url: string) => Promise<void>;
		onGoToSplits?: () => void;
		onToast: (msg: string) => void;
		onRefreshAuth: () => Promise<void>;
	} = $props();

	let cubiSiteUrl = $state(DEFAULT_CUBI_SITE_URL);
	let cubiTokenInput = $state('');
	let syncing = $state(false);
	let bulkPortOpen = $state(false);

	// Collapsible In-App Sentinel Passwordless Sign-In (one-shot auto-open so user can close it cleanly)
	let authDrawerOpen = $state(false);
	let didAutoOpenAuth = $state(false);
	let lastProjectId = $state<string | null>(null);
	let sentinelEmail = $state('');
	let sentinelLoginSessionId = $state<string | null>(null);
	let sentinelStarting = $state(false);
	let sentinelVerifying = $state(false);
	let sentinelRefreshing = $state(false);
	let sentinelMessage = $state<string | null>(null);

	let cloudSnapshot = $state<{
		ok?: boolean;
		origin?: string;
		gatewayUrl?: string;
		mcpToolsCount?: number;
		collections?: Array<Record<string, unknown>>;
		releases?: Array<Record<string, unknown>>;
		showrunners?: Array<{
			siteDid: string;
			showrunnerDid?: string;
			showrunnerSlug?: string;
			name: string;
			domain: string;
		}>;
		error?: string;
	} | null>(null);

	// Local SQLite history (published_releases + attribution_grants)
	let publishedReleases = $state<PublishedReleaseRecord[]>([]);
	let attributionGrants = $state<AttributionGrantRecord[]>([]);

	// Inline search filters (zero arbitrary .slice truncation)
	let collectionFilter = $state('');
	let releaseFilter = $state('');
	let remixTogglingDid = $state<string | null>(null);
	let remixEnabledOverrides = $state<Record<string, boolean>>({});

	// Showrunner Target Distribution Bar
	let showrunnerTargetScope = $state<'single' | 'collection'>('single');
	let showrunnerContentDid = $state('');
	let showrunnerCollectionSlug = $state('');
	let selectedShowrunnerSiteDid = $state('');
	let selectedShowrunnerSiteDids = $state<string[]>([]);
	let showrunnerMode = $state<'propose' | 'direct'>('propose');
	let dispatchingShowrunner = $state(false);
	let showrunnerDispatchResult = $state<{
		ok?: boolean;
		mode?: 'propose' | 'direct';
		approvalUrl?: string;
		proposalId?: string;
		publishedSites?: string[];
		reviewPending?: boolean;
		batchSummary?: {
			totalDispatches: number;
			succeededCount: number;
			failedCount: number;
			reviewPendingCount: number;
		};
		error?: string;
	} | null>(null);

	function toggleShowrunnerTarget(siteDid: string) {
		const next = selectedShowrunnerSiteDids.includes(siteDid)
			? selectedShowrunnerSiteDids.filter((id) => id !== siteDid)
			: [...selectedShowrunnerSiteDids, siteDid];
		selectedShowrunnerSiteDids = next;
		selectedShowrunnerSiteDid = next[0] ?? '';
	}

	function extractCollectionContentDids(col: Record<string, unknown>): string[] {
		const out: string[] = [];
		const candidates = [col.contentDids, col.content_dids, col.items, col.releases];
		for (const list of candidates) {
			if (!Array.isArray(list)) continue;
			for (const entry of list) {
				if (typeof entry === 'string' && entry.trim()) {
					out.push(entry.trim());
				} else if (entry && typeof entry === 'object') {
					const obj = entry as Record<string, unknown>;
					const did = String(obj.contentDid ?? obj.content_did ?? obj.did ?? '').trim();
					if (did) out.push(did);
				}
			}
		}
		return [...new Set(out)];
	}

	// Native OCME Upload form (RIC Gateway v4.2 direct-to-R2 multipart flow)
	let selectedReceiptId = $state('');
	let uploadTitle = $state('');
	let uploadDescription = $state('');
	let uploadGenre = $state('music_video');
	let uploadKeywords = $state('ai-music-video, open-creator-studio, ocme');
	let creatorEmail = $state('');
	let attachRenditions = $state(true);
	let targetCollectionSlug = $state('');
	let enableRemixOnPublish = $state(false);
	let publishRemixRevShareMode = $state<'pro_rata_audible' | 'fixed_pool_bps' | 'equal_split'>('pro_rata_audible');
	let publishMinAudioPoolBps = $state(5000);
	let uploadingOcme = $state(false);
	let resendingInvites = $state(false);
	let ocmeUploadResult = $state<Record<string, any> | null>(null);

	let splitValidation = $derived.by(() =>
		resolveOcmePublishAllocations({
			splitDrafts,
			fallbackEmail: creatorEmail.trim().toLowerCase(),
			primaryLabel: activeProject?.splits[0]?.label
		})
	);

	let activeSplitSummary = $derived.by(() => {
		const validEmailRows = splitDrafts.filter((r) => isValidOcmeEmail(r.email));
		const inviteRows = validEmailRows.filter(
			(r) => !r.registered && r.email?.toLowerCase() !== (creatorEmail || authStatus?.email || '').toLowerCase()
		);
		const activeAllocations = splitValidation.ok ? splitValidation.allocations : [];
		return {
			totalRows: splitDrafts.length,
			activeRows: splitValidation.ok ? activeAllocations.length : splitDrafts.length,
			validEmailRows: validEmailRows.length,
			inviteCount: inviteRows.length,
			inviteEmails: inviteRows.map((r) => r.email!),
			hasMultiPartySplits: splitDrafts.length > 1
		};
	});

	let filteredCollections = $derived.by(() => {
		const list = cloudSnapshot?.collections ?? [];
		const q = collectionFilter.trim().toLowerCase();
		if (!q) return list;
		return list.filter((c) => {
			const hay = `${c.title ?? ''} ${c.slug ?? ''} ${c.kind ?? ''} ${c.visibility ?? ''}`.toLowerCase();
			return hay.includes(q);
		});
	});

	let filteredReleases = $derived.by(() => {
		const list = cloudSnapshot?.releases ?? [];
		const q = releaseFilter.trim().toLowerCase();
		if (!q) return list;
		return list.filter((r) => {
			const hay = `${r.title ?? ''} ${r.contentDid ?? r.did ?? ''} ${r.mediaType ?? ''}`.toLowerCase();
			return hay.includes(q);
		});
	});

	let distributableDids = $derived.by(() => {
		const seen = new Map<string, { did: string; title: string }>();
		if (ocmeUploadResult?.contentDid) {
			seen.set(String(ocmeUploadResult.contentDid), {
				did: String(ocmeUploadResult.contentDid),
				title: uploadTitle || 'Latest Upload'
			});
		}
		for (const pr of publishedReleases) {
			if (pr.contentDid && !seen.has(pr.contentDid)) {
				seen.set(pr.contentDid, { did: pr.contentDid, title: pr.title });
			}
		}
		for (const rel of cloudSnapshot?.releases ?? []) {
			const did = String(rel.contentDid ?? rel.did ?? '').trim();
			if (did && !seen.has(did)) {
				seen.set(did, { did, title: String(rel.title ?? did) });
			}
		}
		return Array.from(seen.values());
	});

	// Cloud Collection Creator
	let newColTitle = $state('');
	let newColSlug = $state('');
	let newColKind = $state<'video_series' | 'album' | 'single' | 'mix' | 'playlist'>('video_series');
	let newColVisibility = $state<'draft' | 'public' | 'unlisted' | 'fans_only'>('public');
	let savingCollection = $state(false);

	// Manual rendition attach fallback
	let renditionSite = $state('');
	let manualContentDid = $state('');
	let manualMasterFileHash = $state('');
	let renditionValidationError = $state<string | null>(null);
	let uploadingRendition = $state(false);

	function safeExternalUrl(raw?: string | null): string | null {
		if (!raw || typeof raw !== 'string') return null;
		try {
			const parsed = new URL(raw.trim());
			if (parsed.username || parsed.password) return null;
			if (parsed.protocol === 'https:') return parsed.toString();
			const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
			if (
				parsed.protocol === 'http:' &&
				(host === 'localhost' || host === '127.0.0.1' || host === '::1')
			) {
				return parsed.toString();
			}
			return null;
		} catch {
			return null;
		}
	}

	let safeShowrunnerApprovalUrl = $derived(safeExternalUrl(showrunnerDispatchResult?.approvalUrl));

	let seededAuthEmail = $state(false);
	let lastSyncedProjectSiteUrl = $state<string | null>(null);
	let autoSyncedCloudKey = $state<string | null>(null);
	$effect(() => {
		const nextPid = activeProject?.id ?? null;
		const nextProjectSiteUrl = activeProject?.cubiSiteUrl || DEFAULT_CUBI_SITE_URL;
		if (nextPid !== lastProjectId) {
			lastProjectId = nextPid;
			lastSyncedProjectSiteUrl = nextProjectSiteUrl;
			cubiSiteUrl = nextProjectSiteUrl;
			selectedReceiptId = '';
			uploadTitle = activeProject?.title ?? '';
			uploadDescription = '';
			ocmeUploadResult = null;
			showrunnerDispatchResult = null;
			manualContentDid = '';
			manualMasterFileHash = '';
			renditionValidationError = null;
			showrunnerContentDid = '';
			remixEnabledOverrides = {};
			void loadLocalPublishedHistory();
		} else if (nextProjectSiteUrl !== lastSyncedProjectSiteUrl) {
			lastSyncedProjectSiteUrl = nextProjectSiteUrl;
			cubiSiteUrl = nextProjectSiteUrl;
		}
		if (!seededAuthEmail && authStatus?.email) {
			seededAuthEmail = true;
			if (!creatorEmail) creatorEmail = authStatus.email;
			if (!sentinelEmail) sentinelEmail = authStatus.email;
		}
		if (authStatus?.configured && authDrawerOpen && !sentinelLoginSessionId) {
			authDrawerOpen = false;
		}
		if (!didAutoOpenAuth && authStatus !== null) {
			didAutoOpenAuth = true;
			if (!authStatus.configured && !sentinelLoginSessionId) {
				authDrawerOpen = true;
			}
		}
		const cleanSite = cubiSiteUrl.trim();
		if (renditionSite !== cleanSite) {
			renditionSite = cleanSite;
			manualContentDid = '';
			manualMasterFileHash = '';
			ocmeUploadResult = null;
			cloudSnapshot = null;
			renditionValidationError = null;
		}
		const syncKey = `${nextPid ?? 'global'}::${cleanSite}`;
		if (authStatus?.configured && cleanSite && autoSyncedCloudKey !== syncKey && !syncing) {
			autoSyncedCloudKey = syncKey;
			void connectAndSyncCloud();
		}
		if (!selectedShowrunnerSiteDid && cloudSnapshot?.showrunners?.length) {
			selectedShowrunnerSiteDid = cloudSnapshot.showrunners[0].siteDid;
		}
		if (selectedShowrunnerSiteDids.length === 0 && cloudSnapshot?.showrunners?.length) {
			selectedShowrunnerSiteDids = [cloudSnapshot.showrunners[0].siteDid];
		}
		if (!showrunnerCollectionSlug && cloudSnapshot?.collections?.length) {
			const firstSlug = String(cloudSnapshot.collections[0]?.slug ?? '').trim();
			if (firstSlug) showrunnerCollectionSlug = firstSlug;
		}
		if (!showrunnerContentDid && distributableDids.length > 0) {
			showrunnerContentDid = distributableDids[0].did;
		}
	});

	let publishableReceipts = $derived(
		receipts.filter((r) => r.projectId === activeProject?.id && r.kind === 'timeline-master' && r.status === 'completed' && r.qcPassed)
	);
	let publishableAssets = $derived(
		assets.filter((a) => (a.kind === 'audio' || a.kind === 'video') &&
			!receipts.some((r) => r.sha256 === a.sha256 || r.outputPath === a.outputPath || r.audioProxyPath === a.outputPath))
	);

	let selectedReceipt = $derived(
		selectedReceiptId.startsWith('asset:')
			? null
			: (publishableReceipts.find((r) => r.id === selectedReceiptId) ?? null)
	);

	let selectedLocalAsset = $derived(
		selectedReceiptId.startsWith('asset:')
			? (publishableAssets.find((a) => `asset:${a.id}` === selectedReceiptId) ?? null)
			: null
	);

	let hasSelectedPublishSource = $derived(Boolean(selectedReceipt || selectedLocalAsset));

	function slugify(text: string): string {
		return text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48);
	}

	async function loadLocalPublishedHistory() {
		try {
			const pid = activeProject?.id ?? '';
			const res = await fetch(
				`/api/publish/cubi?siteUrl=${encodeURIComponent(cubiSiteUrl.trim())}${pid ? `&projectId=${encodeURIComponent(pid)}` : ''}`
			).then((r) => r.json());
			if (res.ok) {
				publishedReleases = res.publishedReleases ?? [];
				attributionGrants = res.attributionGrants ?? [];
			}
		} catch {
			// ignore transient load failure
		}
	}

	async function connectAndSyncCloud() {
		syncing = true;
		const site = cubiSiteUrl.trim();
		const project = activeProject?.id;
		try {
			await onSaveSiteUrl(site);
			if (site !== cubiSiteUrl.trim() || project !== activeProject?.id) return;
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'cloud_snapshot',
					siteUrl: cubiSiteUrl.trim(),
					projectId: activeProject?.id
				})
			}).then((r) => r.json());
			if (site !== cubiSiteUrl.trim() || project !== activeProject?.id) return;
			cloudSnapshot = res;
			if (Array.isArray(res.publishedReleases)) publishedReleases = res.publishedReleases;
			if (Array.isArray(res.attributionGrants)) attributionGrants = res.attributionGrants;
			if (res.ok) {
				onToast(
					`Connected to ${res.origin} · ${res.collections?.length ?? 0} collections · ${res.releases?.length ?? 0} releases · ${res.mcpToolsCount ?? 0} MCP tools`
				);
			} else {
				onToast(`Cloud sync note: ${res.error ?? 'check URL or auth'}`);
			}
		} finally {
			syncing = false;
		}
	}

	async function startInAppSentinelLogin() {
		if (!sentinelEmail.trim()) return;
		sentinelStarting = true;
		sentinelMessage = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_start_login',
					siteUrl: cubiSiteUrl.trim(),
					email: sentinelEmail.trim()
				})
			}).then((r) => r.json());
			if (res.ok) {
				sentinelLoginSessionId = res.loginSessionId ?? null;
				sentinelMessage =
					res.message || 'Magic link sent. Open the link in your email, then click Verify Sign-In.';
				onToast('Sentinel magic link dispatched.');
			} else {
				sentinelMessage = `Sign-in error: ${res.error ?? 'failed'}`;
				onToast(sentinelMessage);
			}
		} finally {
			sentinelStarting = false;
		}
	}

	async function verifyInAppSentinelSession() {
		if (!sentinelLoginSessionId) return;
		sentinelVerifying = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_verify',
					siteUrl: cubiSiteUrl.trim(),
					loginSessionId: sentinelLoginSessionId
				})
			}).then((r) => r.json());
			if (res.authenticated) {
				sentinelLoginSessionId = null;
				sentinelMessage = `Authenticated and stored in ${res.backend ?? 'OS keyring'}.`;
				authDrawerOpen = false;
				onToast('Sentinel session verified and stored in OS keyring.');
				await onRefreshAuth();
				await connectAndSyncCloud();
			} else if (res.status === 'pending') {
				sentinelMessage = 'Still waiting for magic-link confirmation in your email.';
				onToast(sentinelMessage);
			} else {
				sentinelMessage = `Verify failed: ${res.error ?? 'try starting login again'}`;
				onToast(sentinelMessage);
			}
		} finally {
			sentinelVerifying = false;
		}
	}

	async function refreshSentinelSession() {
		sentinelRefreshing = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'sentinel_refresh',
					siteUrl: cubiSiteUrl.trim()
				})
			}).then((r) => r.json());
			if (res.ok && res.refreshed) {
				onToast(`Sentinel JWT rotated & saved to ${res.backend ?? 'OS keyring'}.`);
				await onRefreshAuth();
			} else {
				onToast(`Token refresh unavailable: ${res.error ?? 'sign in again'}`);
			}
		} finally {
			sentinelRefreshing = false;
		}
	}

	async function saveToken() {
		if (!cubiTokenInput.trim()) return;
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'save_token', token: cubiTokenInput })
		}).then((r) => r.json());
		cubiTokenInput = '';
		onToast(res.ok ? `Sentinel JWT stored in ${res.backend}` : `Save failed: ${res.error}`);
		if (res.ok) authDrawerOpen = false;
		await onRefreshAuth();
	}

	async function runNativeOcmeUpload() {
		const sourcePath = selectedReceipt?.outputPath ?? selectedLocalAsset?.outputPath ?? '';
		if (!sourcePath) {
			onToast('Select a rendered master or a local audio/video asset first.');
			return;
		}
		const resolvedSplits = resolveOcmePublishAllocations({
			splitDrafts,
			fallbackEmail: creatorEmail.trim().toLowerCase(),
			primaryLabel: activeProject?.splits[0]?.label
		});
		if (!resolvedSplits.ok) {
			onToast(resolvedSplits.error);
			return;
		}
		const allocations = resolvedSplits.allocations;
		uploadingOcme = true;
		const site = cubiSiteUrl.trim();
		const project = activeProject?.id;
		ocmeUploadResult = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'ocme_upload_publish',
					siteUrl: cubiSiteUrl.trim(),
					projectId: activeProject?.id,
					renderReceiptId: selectedReceipt?.id,
					expectedSha256: selectedReceipt?.sha256 ?? selectedLocalAsset?.sha256,
					localFilePath: sourcePath,
					audioProxyPath: selectedReceipt?.audioProxyPath ?? null,
					peaksPath: selectedReceipt?.peaksPath ?? null,
					title: uploadTitle.trim() || activeProject?.title || 'Open Creator Release',
					description: uploadDescription.trim(),
					genre: uploadGenre,
					keywords: uploadKeywords
						.split(',')
						.map((k) => k.trim())
						.filter(Boolean),
					attachRenditions,
					collectionSlug: targetCollectionSlug.trim() || undefined,
					remixLicense: enableRemixOnPublish
						? {
								enabled: true,
								remixEnabled: true,
								revShareMode: publishRemixRevShareMode,
								minAudioPoolBps: publishMinAudioPoolBps
							}
						: undefined,
					allocations
				})
			}).then((r) => r.json());
			if (site !== cubiSiteUrl.trim() || project !== activeProject?.id) return;
			ocmeUploadResult = res;
			if (res.ok) {
				manualContentDid = res.contentDid ?? '';
				manualMasterFileHash = '';
				renditionValidationError = null;
				showrunnerContentDid = res.contentDid ?? showrunnerContentDid;
				const inviteMsg =
					res.invitationsSent > 0
						? ` · ${res.invitationsSent} new creator invite email(s) sent`
						: '';
				const extra = [
					res.renditionsFailed?.length ? `Attachments failed (${res.renditionsFailed.join(', ')})` : '',
					res.collectionBound ? `bound to /${targetCollectionSlug}` : '',
					res.remixLicenseApplied ? 'ocme-license-v1 enabled' : '',
					res.derivationsCount ? `${res.derivationsCount} derivation(s) linked` : ''
				]
					.filter(Boolean)
					.join(' · ');
				onToast(`Minted OCME Content DID: ${res.contentDid}${inviteMsg}${extra ? ` · ${extra}` : ''}`);
				await connectAndSyncCloud();
			} else {
				onToast(`OCME upload failed: ${res.error ?? 'unknown error'}`);
			}
		} finally {
			uploadingOcme = false;
		}
	}

	async function dispatchToShowrunner() {
		const targetSiteDids =
			selectedShowrunnerSiteDids.length > 0
				? selectedShowrunnerSiteDids
				: selectedShowrunnerSiteDid.trim()
					? [selectedShowrunnerSiteDid.trim()]
					: [];

		let targetContentDids: string[] = [];
		if (showrunnerTargetScope === 'collection') {
			const col = cloudSnapshot?.collections?.find(
				(c) => String(c.slug ?? '') === showrunnerCollectionSlug
			);
			if (col) targetContentDids = extractCollectionContentDids(col);
			if (targetContentDids.length === 0) {
				onToast('Selected collection has no synced OCME releases to send.');
				return;
			}
		} else {
			const single = showrunnerContentDid.trim();
			if (single) targetContentDids = [single];
		}

		if (targetContentDids.length === 0 || targetSiteDids.length === 0) {
			onToast('Select at least one release (or collection) and one Showrunner target.');
			return;
		}

		dispatchingShowrunner = true;
		showrunnerDispatchResult = null;
		try {
			// Single release + single Showrunner preserves the 1-to-1 endpoints
			if (targetContentDids.length === 1 && targetSiteDids.length === 1) {
				const contentDid = targetContentDids[0];
				const siteDid = targetSiteDids[0];
				const sr = cloudSnapshot?.showrunners?.find((s) => s.siteDid === siteDid);
				if (showrunnerMode === 'propose') {
					const res = await fetch('/api/publish/cubi', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							action: 'propose_showrunner_publish',
							siteUrl: cubiSiteUrl.trim(),
							contentDid,
							siteDid,
							showrunnerLabel: sr?.name || sr?.domain || siteDid
						})
					}).then((r) => r.json());
					showrunnerDispatchResult = { ...res, mode: 'propose' };
					onToast(
						res.ok
							? `Created 2-Phase Showrunner approval proposal for ${sr?.name ?? siteDid}`
							: `Proposal failed: ${res.error ?? 'unknown error'}`
					);
				} else {
					const existingRelease = publishedReleases.find((r) => r.contentDid === contentDid);
					const res = await fetch('/api/publish/cubi', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							action: 'publish_target',
							siteUrl: cubiSiteUrl.trim(),
							contentDid,
							siteDid,
							showrunnerDid: sr?.showrunnerDid,
							showrunnerSlug: sr?.showrunnerSlug,
							publishedSites: existingRelease?.publishedShowrunnerSites ?? [],
							targetAction: 'publish'
						})
					}).then((r) => r.json());
					showrunnerDispatchResult = { ...res, mode: 'direct' };
					onToast(
						res.ok
							? res.reviewPending
								? `Submitted ${contentDid} for Showrunner review`
								: `Published ${contentDid} directly to ${sr?.name ?? siteDid}`
							: `Direct publish failed: ${res.error ?? 'unknown error'}`
					);
					if (res.ok) await loadLocalPublishedHistory();
				}
			} else {
				// Multi-Showrunner and/or Collection batch dispatch (zero media bytes re-uploaded)
				const labels = Object.fromEntries(
					(cloudSnapshot?.showrunners ?? []).map((s) => [s.siteDid, s.name || s.domain || s.siteDid])
				);
				const res = await fetch('/api/publish/cubi', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						action: 'batch_publish_showrunners',
						siteUrl: cubiSiteUrl.trim(),
						contentDids: targetContentDids,
						siteDids: targetSiteDids,
						mode: showrunnerMode === 'propose' ? 'propose' : 'publish',
						showrunnerLabels: labels
					})
				}).then((r) => r.json());
				showrunnerDispatchResult = {
					ok: res.ok,
					mode: showrunnerMode === 'propose' ? 'propose' : 'direct',
					batchSummary: {
						totalDispatches: res.totalDispatches ?? 0,
						succeededCount: res.succeededCount ?? 0,
						failedCount: res.failedCount ?? 0,
						reviewPendingCount: res.reviewPendingCount ?? 0
					},
					approvalUrl: Array.isArray(res.results)
						? res.results.find((r: { approvalUrl?: string }) => r.approvalUrl)?.approvalUrl
						: undefined,
					error: res.error
				};
				onToast(
					res.ok
						? `Sent ${res.succeededCount}/${res.totalDispatches} Showrunner dispatch(es)`
						: `Batch Showrunner dispatch failed: ${res.error ?? 'check auth'}`
				);
				if (res.ok) await loadLocalPublishedHistory();
			}
		} finally {
			dispatchingShowrunner = false;
		}
	}

	async function toggleReleaseRemixLicense(contentDid: string, currentlyEnabled: boolean) {
		remixTogglingDid = contentDid;
		const nextEnabled = !currentlyEnabled;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'set_remix_license',
					siteUrl: cubiSiteUrl.trim(),
					contentDid,
					remixEnabled: nextEnabled,
					revShareMode: 'pro_rata_audible',
					minAudioPoolBps: 5000,
					minVisualPoolBps: 2500
				})
			}).then((r) => r.json());
			if (res.ok) {
				remixEnabledOverrides = { ...remixEnabledOverrides, [contentDid]: nextEnabled };
				onToast(
					nextEnabled
						? `Enabled ocme-license-v1 remixing on ${contentDid}`
						: `Disabled remix opt-in on ${contentDid}`
				);
				await loadLocalPublishedHistory();
			} else {
				onToast(`Remix license update failed: ${res.error ?? 'check auth'}`);
			}
		} finally {
			remixTogglingDid = null;
		}
	}

	async function resendPendingInvites(contentDid: string) {
		resendingInvites = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'resend_collab_invites',
					siteUrl: cubiSiteUrl.trim(),
					contentDid
				})
			}).then((r) => r.json());
			onToast(
				res.ok
					? `Resent ${res.invitationsSent ?? 0} collaborator onboarding email(s).`
					: `Resend failed: ${res.error ?? 'unknown error'}`
			);
		} finally {
			resendingInvites = false;
		}
	}

	async function createCloudCollection() {
		const title = newColTitle.trim();
		const slug = (newColSlug.trim() || slugify(title)).trim();
		if (!title || !slug) {
			onToast('Enter a collection title first.');
			return;
		}
		savingCollection = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upsert_collection',
					siteUrl: cubiSiteUrl.trim(),
					slug,
					title,
					kind: newColKind,
					visibility: newColVisibility
				})
			}).then((r) => r.json());
			if (res.ok) {
				newColTitle = '';
				newColSlug = '';
				onToast(`Synced cloud collection "${title}" to your CubiCube.`);
				await connectAndSyncCloud();
			} else {
				onToast(`Collection sync failed: ${res.error ?? 'check auth'}`);
			}
		} finally {
			savingCollection = false;
		}
	}

	async function setReleaseVisibility(contentDid: string, visibility: string, fileHash?: string) {
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'set_visibility',
				siteUrl: cubiSiteUrl.trim(),
				contentDid,
				...(fileHash ? { fileHash } : {}),
				isPublic: visibility === 'public',
				visibility
			})
		}).then((r) => r.json());
		if (res.ok) {
			onToast(`Updated release visibility → ${visibility}`);
			await connectAndSyncCloud();
		} else {
			onToast(`Visibility update failed: ${res.error}`);
		}
	}

	function resolveMasterFileHashForDid(contentDid: string): string | null {
		const hex64 = (raw?: unknown): string | null => {
			if (typeof raw !== 'string') return null;
			const clean = raw.trim().toLowerCase();
			return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
		};
		if (renditionSite !== cubiSiteUrl.trim()) return null;
		const candidates = new Set<string>();
		const explicit = hex64(manualMasterFileHash);
		if (manualMasterFileHash.trim() && !explicit) return null;
		if (explicit) candidates.add(explicit);
		if (ocmeUploadResult?.ok && ocmeUploadResult.contentDid === contentDid) {
			const fromUpload = hex64(ocmeUploadResult.fileHash);
			if (fromUpload) candidates.add(fromUpload);
		}
		for (const rel of cloudSnapshot?.releases ?? []) {
			if (String(rel.contentDid ?? rel.content_did ?? rel.did ?? '').trim() !== contentDid) continue;
			for (const field of [rel.fileHash, rel.file_hash, rel.sha256]) {
				const hash = hex64(field);
				if (hash) candidates.add(hash);
			}
		}
		return candidates.size === 1 ? [...candidates][0] : null;
	}

	async function pushRendition(path: string, hint: 'video_proxy' | 'audio_proxy' | 'peaks_json', receipt: RenderReceipt) {
		renditionValidationError = null;
		const contentDid = manualContentDid.trim();
		if (!contentDid) {
			renditionValidationError = 'Enter a Content DID first (or run Native OCME Upload above).';
			onToast(renditionValidationError);
			return;
		}
		const masterFileHash = resolveMasterFileHashForDid(contentDid);
		if (!masterFileHash || masterFileHash !== receipt.sha256 || !receipt.qcPassed) {
			renditionValidationError =
				'Choose a QC-passed render that matches the release. Sync cloud releases or enter the master SHA-256 hash.';
			onToast(renditionValidationError);
			return;
		}
		uploadingRendition = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upload_rendition',
					renderReceiptId: receipt.id,
					siteUrl: cubiSiteUrl.trim(),
					localFilePath: path,
					hint,
					contentDid,
					fileHash: masterFileHash
				})
			}).then((r) => r.json());
			onToast(res.ok ? `Uploaded ${hint} to CubiCube.` : `Upload failed (HTTP ${res.status ?? 400})`);
		} finally {
			uploadingRendition = false;
		}
	}

	onMount(() => {
		void loadLocalPublishedHistory();
	});
</script>

<div class="mx-auto max-w-6xl space-y-4">
	<!-- Ecosystem Hero Banner -->
	<div
		class="relative overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-card)] p-4"
		style="background-image: url('/brand/studio-banner.svg'); background-size: cover; background-position: center;"
	>
		<div class="relative z-10 flex flex-wrap items-center justify-between gap-4">
			<div class="flex items-center gap-3.5">
				<img src="/brand/open-creator-mark.svg" alt={STUDIO_DISPLAY_NAME} class="h-11 w-11 shrink-0" />
				<div>
					<div class="flex flex-wrap items-center gap-2">
						<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">
							Station 5 · OCME Cloud, Remix Catalog &amp; Showrunner Distribution
						</h1>
						<span class="studio-pill studio-pill-ready">Bi-Directional v2</span>
					</div>
					<p class="mt-0.5 text-[11px] text-[var(--ink-main)]">
						Sign in with Sentinel, search federated OCME remix catalogs, bulk-port local folders, mint Content DIDs, and distribute to Showrunners.
					</p>
				</div>
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<button
					type="button"
					onclick={() => (bulkPortOpen = !bulkPortOpen)}
					data-testid="toggle-bulk-port-btn"
					class="studio-btn {bulkPortOpen ? 'studio-btn-accent' : ''}"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
						<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
						<path d="M12 11v6M9.5 13.5 12 11l2.5 2.5" />
					</svg>
					<span>{bulkPortOpen ? 'Hide Bulk Porter' : 'Bulk Port Local Folder'}</span>
				</button>

				<div class="flex items-center gap-3 rounded-[6px] border border-white/10 bg-black/45 px-3 py-2 backdrop-blur-sm">
					<img src="/brand/aimvc-lunar.svg" alt="AIMVC" class="h-5 opacity-95" />
					<span class="h-4 w-px bg-white/15"></span>
					<img src="/brand/aimvc-channel-logo.png" alt="The AI Music Video Channel" class="h-5 opacity-90" />
					<span class="h-4 w-px bg-white/15"></span>
					<div class="flex items-center gap-1.5">
						<img src="/brand/cubicube-mark.svg" alt="CubiCube" class="h-4 w-4" />
						<span class="font-mono text-[10px] font-semibold text-[var(--ink-bright)]">CubiCube®</span>
					</div>
				</div>
			</div>
		</div>
	</div>

	<!-- Collapsible Desktop Bulk Catalog Porter -->
	<BulkPortDrawer
		open={bulkPortOpen}
		projectId={activeProject?.id ?? null}
		{cubiSiteUrl}
		{splitDrafts}
		fallbackEmail={creatorEmail || authStatus?.email || ''}
		collections={cloudSnapshot?.collections ?? []}
		showrunners={cloudSnapshot?.showrunners ?? []}
		onClose={() => (bulkPortOpen = false)}
		{onToast}
		onCompleted={async () => {
			await connectAndSyncCloud();
			await onRefreshAuth();
		}}
	/>

	<!-- 1. Connect Creator CubiCube & In-App Sentinel Session -->
	<div class="studio-panel">
		<div class="studio-panel-head">
			<div>
				<div class="studio-panel-title">Connect Creator CubiCube &amp; Sentinel Session</div>
				<div class="studio-panel-sub">
					Bi-directional MCP + RIC Gateway v4.2 session with automatic token refresh in your OS keyring.
				</div>
			</div>
			<div class="flex flex-wrap items-center gap-1.5">
				{#if authStatus?.hasRefreshToken}
					<span class="studio-pill studio-pill-ready" title="Automatic 401/403 token refresh enabled">
						Auto-Refresh Ready
					</span>
				{/if}
				<span class="studio-pill {authStatus?.configured ? 'studio-pill-ready' : 'studio-pill-warn'}">
					{authStatus?.configured ? `Sentinel Ready (${authStatus.source})` : 'Sign In Required'}
				</span>
				{#if authStatus?.configured && authStatus?.hasRefreshToken}
					<button
						type="button"
						disabled={sentinelRefreshing}
						onclick={refreshSentinelSession}
						class="studio-btn studio-btn-sm"
					>
						{sentinelRefreshing ? 'Refreshing…' : 'Rotate Token'}
					</button>
				{/if}
				<button
					type="button"
					onclick={() => (authDrawerOpen = !authDrawerOpen)}
					data-testid="toggle-sentinel-auth-btn"
					class="studio-btn studio-btn-sm"
				>
					{authDrawerOpen ? 'Hide Sign-In' : 'Sentinel Sign-In'}
				</button>
			</div>
		</div>

		<div class="space-y-3 p-3.5">
			<div class="flex flex-wrap items-end gap-2.5">
				<label class="min-w-[260px] flex-1">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Your CubiCube Origin URL</span>
					<input
						type="url"
						bind:value={cubiSiteUrl}
						data-testid="cubi-site-url-input"
						placeholder="{DEFAULT_CUBI_SITE_URL} or https://yourname.cubicube.com"
						class="studio-input mt-1 font-mono"
					/>
				</label>
				<button
					type="button"
					disabled={syncing}
					onclick={connectAndSyncCloud}
					class="studio-btn studio-btn-primary"
				>
					{syncing ? 'Syncing Cloud…' : 'Connect & Sync Cloud Collection'}
				</button>
			</div>

			{#if authDrawerOpen}
				<div class="grid gap-3 rounded-[6px] border border-[var(--border-panel)] bg-[var(--bg-inspector)] p-3 md:grid-cols-2">
					<!-- Passwordless Sentinel Magic-Link Login -->
					<div class="space-y-2">
						<div class="text-[11px] font-semibold text-[var(--ink-bright)]">
							In-App Sentinel Passwordless Sign-In
						</div>
						<p class="text-[10px] text-[var(--ink-label)]">
							Request a magic link from your CubiCube and store the resulting Bearer &amp; refresh tokens securely in your OS keyring.
						</p>
						<div class="flex gap-2">
							<input
								type="email"
								bind:value={sentinelEmail}
								placeholder="owner@yourdomain.com"
								class="studio-input flex-1 font-mono"
							/>
							<button
								type="button"
								disabled={sentinelStarting || !sentinelEmail.trim()}
								onclick={startInAppSentinelLogin}
								class="studio-btn studio-btn-accent"
							>
								{sentinelStarting ? 'Sending…' : 'Send Magic Link'}
							</button>
						</div>
						{#if sentinelLoginSessionId}
							<div class="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2.5 py-1.5 text-[10px] text-[var(--accent-primary-ink)]">
								<span>Click the link in your email, then verify here:</span>
								<button
									type="button"
									disabled={sentinelVerifying}
									onclick={verifyInAppSentinelSession}
									class="studio-btn studio-btn-sm studio-btn-primary"
								>
									{sentinelVerifying ? 'Checking…' : 'Verify Sign-In'}
								</button>
							</div>
						{/if}
						{#if sentinelMessage}
							<div class="text-[10px] text-[var(--ink-main)]">{sentinelMessage}</div>
						{/if}
					</div>

					<!-- Manual JWT / Keyring Fallback -->
					<div class="space-y-2">
						<div class="text-[11px] font-semibold text-[var(--ink-bright)]">
							Manual Sentinel JWT / Keyring Fallback
						</div>
						<p class="text-[10px] text-[var(--ink-label)]">
							Alternatively use 1-Click AEAD pairing, Sentinel magic-code login above, or paste a Sentinel Bearer JWT directly into the OS keyring.
						</p>
						<div class="flex gap-2">
							<input
								type="password"
								bind:value={cubiTokenInput}
								placeholder="Paste Sentinel Bearer JWT…"
								class="studio-input flex-1 font-mono"
							/>
							<button type="button" onclick={saveToken} class="studio-btn">
								Store in Keyring
							</button>
						</div>
					</div>
				</div>
			{/if}

			{#if cloudSnapshot}
				<div class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 text-[11px]">
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-semibold {cloudSnapshot.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}">
							{cloudSnapshot.ok ? `Connected · ${cloudSnapshot.origin}` : `Sync Warning · ${cloudSnapshot.error ?? 'offline'}`}
						</span>
						<span class="studio-pill">Gateway: {cloudSnapshot.gatewayUrl?.replace('https://', '')}</span>
						<span class="studio-pill studio-pill-accent">{cloudSnapshot.mcpToolsCount ?? 0} MCP Tools</span>
						<span class="studio-pill tabular-nums">{cloudSnapshot.collections?.length ?? 0} Collections</span>
						<span class="studio-pill tabular-nums">{cloudSnapshot.releases?.length ?? 0} Releases</span>
					</div>
					{#if cloudSnapshot.showrunners && cloudSnapshot.showrunners.length > 0}
						<span class="font-mono text-[10px] text-[var(--accent-ready-ink)] tabular-nums">
							{cloudSnapshot.showrunners.length} Active Showrunner{cloudSnapshot.showrunners.length === 1 ? '' : 's'}
						</span>
					{/if}
				</div>
			{/if}
		</div>
	</div>

	<!-- Showrunner Target Distribution Bar (wired directly to cloudSnapshot.showrunners) -->
	{#if (cloudSnapshot?.showrunners && cloudSnapshot.showrunners.length > 0) || distributableDids.length > 0}
		<div class="studio-panel" data-testid="showrunner-distribution-bar">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">Showrunner Target Distribution Bar</div>
					<div class="studio-panel-sub">
						Distribute any minted OCME Content DID to an active Showrunner site via 2-Phase HITL Proposal (browser approval URL) or Direct Gateway Publish Target.
					</div>
				</div>
				<div class="studio-seg" role="group" aria-label="Showrunner dispatch mode">
					<button
						type="button"
						onclick={() => (showrunnerMode = 'propose')}
						class="studio-seg-btn {showrunnerMode === 'propose' ? 'active' : ''}"
					>
						2-Phase HITL Proposal
					</button>
					<button
						type="button"
						onclick={() => (showrunnerMode = 'direct')}
						class="studio-seg-btn {showrunnerMode === 'direct' ? 'active' : ''}"
					>
						Direct Publish Target
					</button>
				</div>
			</div>

			<div class="space-y-3 p-3.5">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="studio-seg" role="group" aria-label="Showrunner target scope">
						<button
							type="button"
							onclick={() => (showrunnerTargetScope = 'single')}
							class="studio-seg-btn {showrunnerTargetScope === 'single' ? 'active' : ''}"
						>
							Single Release
						</button>
						<button
							type="button"
							disabled={!cloudSnapshot?.collections?.length}
							onclick={() => (showrunnerTargetScope = 'collection')}
							class="studio-seg-btn {showrunnerTargetScope === 'collection' ? 'active' : ''}"
						>
							Album / Collection ({cloudSnapshot?.collections?.length ?? 0})
						</button>
					</div>
					<span class="font-mono text-[10px] text-[var(--ink-label)]">
						Zero re-upload · sends lightweight publish pointers
					</span>
				</div>

				<div class="grid gap-2.5 md:grid-cols-12">
					{#if showrunnerTargetScope === 'collection'}
						<label class="md:col-span-9">
							<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Album / Playlist / Video Series</span>
							<select bind:value={showrunnerCollectionSlug} class="studio-select mt-1 h-[29px] w-full">
								{#each cloudSnapshot?.collections ?? [] as col, idx (String(col.id ?? col.slug ?? idx))}
									{const count = $derived(extractCollectionContentDids(col).length)}
									<option value={String(col.slug ?? '')}>
										{String(col.title ?? col.slug)} (/{String(col.slug ?? '')}) · {count} item{count === 1 ? '' : 's'}
									</option>
								{/each}
							</select>
						</label>
					{:else}
						<label class="md:col-span-9">
							<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">OCME Release</span>
							{#if distributableDids.length > 0}
								<select bind:value={showrunnerContentDid} class="studio-select mt-1 h-[29px] w-full font-mono">
									{#each distributableDids as d (d.did)}
										<option value={d.did}>{d.title}</option>
									{/each}
								</select>
							{:else}
								<input
									type="text"
									bind:value={showrunnerContentDid}
									placeholder="did:webvh:...:content:..."
									class="studio-input mt-1 font-mono"
								/>
							{/if}
						</label>
					{/if}

					<div class="flex items-end md:col-span-3">
						<button
							type="button"
							disabled={dispatchingShowrunner ||
								(showrunnerTargetScope === 'single' ? !showrunnerContentDid.trim() : !showrunnerCollectionSlug) ||
								(selectedShowrunnerSiteDids.length === 0 && !selectedShowrunnerSiteDid.trim())}
							onclick={dispatchToShowrunner}
							data-testid="showrunner-dispatch-btn"
							class="studio-btn studio-btn-primary w-full"
						>
							{dispatchingShowrunner
								? 'Sending…'
								: showrunnerMode === 'propose'
									? `Propose (${Math.max(1, selectedShowrunnerSiteDids.length)})`
									: `Publish (${Math.max(1, selectedShowrunnerSiteDids.length)})`}
						</button>
					</div>
				</div>

				<!-- Multi-Select Active Showrunners -->
				<div class="space-y-1.5">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">
							Active Showrunner Targets ({selectedShowrunnerSiteDids.length} Selected)
						</span>
						{#if cloudSnapshot?.showrunners && cloudSnapshot.showrunners.length > 1}
							<div class="flex items-center gap-1.5">
								<button
									type="button"
									onclick={() => {
										selectedShowrunnerSiteDids = (cloudSnapshot?.showrunners ?? []).map((s) => s.siteDid);
										selectedShowrunnerSiteDid = selectedShowrunnerSiteDids[0] ?? '';
									}}
									class="studio-btn studio-btn-sm studio-btn-ghost"
								>
									Select All
								</button>
								<button
									type="button"
									onclick={() => {
										selectedShowrunnerSiteDids = [];
										selectedShowrunnerSiteDid = '';
									}}
									class="studio-btn studio-btn-sm studio-btn-ghost"
								>
									Clear
								</button>
							</div>
						{/if}
					</div>
					{#if cloudSnapshot?.showrunners && cloudSnapshot.showrunners.length > 0}
						<div class="flex flex-wrap gap-1.5">
							{#each cloudSnapshot.showrunners as sr (sr.siteDid)}
								{const active = $derived(selectedShowrunnerSiteDids.includes(sr.siteDid))}
								<button
									type="button"
									onclick={() => toggleShowrunnerTarget(sr.siteDid)}
									class="border px-2.5 py-1 text-[11px] transition-colors {active
										? 'border-white bg-white font-semibold text-[#060606]'
										: 'border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--ink-muted)] hover:border-white hover:text-white'}"
								>
									{active ? '✓ ' : ''}{sr.name}{sr.domain ? ` · ${sr.domain}` : ''}
								</button>
							{/each}
						</div>
					{:else}
						<input
							type="text"
							bind:value={selectedShowrunnerSiteDid}
							placeholder="did:webvh:...:showrunner:...:site:..."
							class="studio-input font-mono"
						/>
					{/if}
				</div>

				{#if showrunnerDispatchResult}
					<div class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border {showrunnerDispatchResult.ok ? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)]' : 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)]'} px-3 py-2 text-[11px]">
						{#if showrunnerDispatchResult.ok && showrunnerDispatchResult.mode === 'propose'}
							<div class="min-w-0 space-y-0.5">
								<div class="font-semibold text-[var(--accent-ready-ink)]">
									2-Phase Proposal Created{showrunnerDispatchResult.proposalId ? ` (${showrunnerDispatchResult.proposalId})` : ''}
								</div>
								{#if safeShowrunnerApprovalUrl}
									<a
										href={safeShowrunnerApprovalUrl}
										target="_blank"
										rel="noopener noreferrer"
										class="block truncate font-mono text-[10px] text-[var(--ink-bright)] underline underline-offset-2"
									>
										{safeShowrunnerApprovalUrl}
									</a>
								{/if}
							</div>
							{#if safeShowrunnerApprovalUrl}
								<a
									href={safeShowrunnerApprovalUrl}
									target="_blank"
									rel="noopener noreferrer"
									class="studio-btn studio-btn-sm studio-btn-primary shrink-0"
								>
									Open Approval Page
								</a>
							{/if}
						{:else if showrunnerDispatchResult.ok && showrunnerDispatchResult.batchSummary}
							<span class="font-semibold text-[var(--accent-ready-ink)]">
								Sent {showrunnerDispatchResult.batchSummary.succeededCount}/{showrunnerDispatchResult.batchSummary.totalDispatches} Showrunner dispatch(es){showrunnerDispatchResult.batchSummary.reviewPendingCount > 0 ? ` (${showrunnerDispatchResult.batchSummary.reviewPendingCount} pending review)` : ''}.
							</span>
						{:else if showrunnerDispatchResult.ok}
							<span class="font-semibold text-[var(--accent-ready-ink)]">
								{showrunnerDispatchResult.reviewPending
									? 'Showrunner submission queued for review.'
									: `Published directly to ${showrunnerDispatchResult.publishedSites?.length ?? 1} Showrunner site(s).`}
							</span>
						{:else}
							<span class="font-semibold text-[var(--accent-danger-ink)]">
								{showrunnerDispatchResult.error ?? 'Showrunner dispatch failed'}
							</span>
						{/if}
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- Federated OCME Remix Catalog Search Panel -->
	<OcmeRemixSearchPanel
		projectId={activeProject?.id ?? null}
		sceneId={activeProject?.scenes[0]?.id ?? null}
		{cubiSiteUrl}
		{onToast}
		onImported={async () => {
			await onRefreshAuth();
			await loadLocalPublishedHistory();
		}}
	/>

	<!-- Native Direct-to-OCME Uploader + Live Cloud Collection & Release Manager -->
	<div class="grid gap-4 lg:grid-cols-12">
		<!-- Left: Native OCME Upload Studio -->
		<div class="studio-panel lg:col-span-6">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">Native OCME Upload &amp; Mint Content DID</div>
					<div class="studio-panel-sub">Direct-to-R2 multipart upload + automatic attribution lineage, collection binding &amp; CubiCube proxy attach.</div>
				</div>
				{#if attributionGrants.length > 0}
					<span class="studio-pill studio-pill-accent" title="Imported OCME remix attribution grants auto-attached as derivations[]">
						{attributionGrants.length} Attribution Grant{attributionGrants.length === 1 ? '' : 's'}
					</span>
				{/if}
			</div>
			<div class="space-y-3 p-3.5">
				<label class="block">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Source Render / Local Audio or Video</span>
					<select bind:value={selectedReceiptId} class="studio-input mt-1 font-mono">
						{#if publishableReceipts.length === 0 && publishableAssets.length === 0}
							<option value="">No renders or local audio/video yet — import in Assets or render in Timeline</option>
						{:else}
							<option value="">Choose a master or local asset</option>
							{#if publishableReceipts.length > 0}
								<optgroup label="Rendered Masters (Timeline)">
									{#each publishableReceipts as r (r.id)}
										<option value={r.id}>
											{r.kind} · {r.durationSeconds}s · {r.outputPath.split('/').pop()}
										</option>
									{/each}
								</optgroup>
							{/if}
							{#if publishableAssets.length > 0}
								<optgroup label="Local Assets (Audio / Video)">
									{#each publishableAssets as a (a.id)}
										<option value={`asset:${a.id}`}>
											local {a.kind} · {a.outputPath.split('/').pop()}
										</option>
									{/each}
								</optgroup>
							{/if}
						{/if}
					</select>
				</label>

				<div class="grid gap-2.5 sm:grid-cols-2">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Release Title</span>
						<input type="text" bind:value={uploadTitle} placeholder="My Release Title" class="studio-input mt-1" />
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Genre / Network</span>
						<select bind:value={uploadGenre} class="studio-input mt-1">
							<option value="music_video">AI Music Video</option>
							<option value="action_sports">Action Sports Network</option>
							<option value="electronic">Electronic / House</option>
							<option value="audio_release">Audio Single / Album</option>
							<option value="promo">Channel Promo / Bumper</option>
						</select>
					</label>
				</div>

				<div class="grid gap-2.5 sm:grid-cols-2">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">
							{activeSplitSummary.hasMultiPartySplits
								? 'Primary Creator Email (Row 1 Fallback Only)'
								: 'Solo Fallback Creator Email (No Splits Configured)'}
						</span>
						<input type="email" bind:value={creatorEmail} placeholder="you@domain.com" class="studio-input mt-1 font-mono" />
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Target Collection (Optional)</span>
						{#if cloudSnapshot?.collections && cloudSnapshot.collections.length > 0}
							<select bind:value={targetCollectionSlug} class="studio-select mt-1 h-[29px] w-full font-mono">
								<option value="">None (Release Only)</option>
								{#each cloudSnapshot.collections as col, idx (String(col.id ?? col.slug ?? idx))}
									<option value={String(col.slug ?? '')}>
										{String(col.title ?? col.slug)} (/{String(col.slug ?? '')})
									</option>
								{/each}
							</select>
						{:else}
							<input
								type="text"
								bind:value={targetCollectionSlug}
								placeholder="collection-slug (optional)"
								class="studio-input mt-1 font-mono"
							/>
						{/if}
					</label>
				</div>

				<div class="grid gap-2.5 sm:grid-cols-2">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Keywords (CSV)</span>
						<input type="text" bind:value={uploadKeywords} class="studio-input mt-1" />
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Description</span>
						<input type="text" bind:value={uploadDescription} placeholder="Optional liner notes…" class="studio-input mt-1" />
					</label>
				</div>

				<!-- Active Split Sheet & New Creator Onboarding Summary -->
				<div class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 text-[11px]">
					<div class="flex flex-wrap items-center gap-1.5">
						<span class="font-semibold text-[var(--ink-bright)]">Split Sheet:</span>
						{#if splitValidation.ok}
							<span class="studio-pill studio-pill-ready">
								{activeSplitSummary.activeRows} Creator{activeSplitSummary.activeRows === 1 ? '' : 's'} (10,000 bps)
							</span>
						{:else}
							<span class="studio-pill studio-pill-warn">
								Split Validation Required
							</span>
						{/if}
						{#if activeSplitSummary.inviteCount > 0}
							<span class="studio-pill studio-pill-warn">
								{activeSplitSummary.inviteCount} Onboarding Invite Email{activeSplitSummary.inviteCount === 1 ? '' : 's'}
							</span>
						{/if}
					</div>
					{#if onGoToSplits}
						<button type="button" onclick={onGoToSplits} class="studio-btn studio-btn-sm">
							Edit Splits &amp; Invites
						</button>
					{/if}
				</div>

				{#if !splitValidation.ok}
					<div
						role="alert"
						data-testid="ocme-split-validation-error"
						class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] p-3 text-[11px] text-[var(--accent-danger-ink)] space-y-1.5"
					>
						<div class="font-semibold">{splitValidation.error}</div>
						{#if splitValidation.invalidCollaborators.length > 0}
							<ul class="list-disc pl-4 space-y-0.5 font-mono text-[10px]">
								{#each splitValidation.invalidCollaborators as bad (bad.id)}
									<li>
										{bad.label} ({(bad.basisPoints / 100).toFixed(2)}%):
										{bad.reason === 'missing_email'
											? 'missing email address'
											: bad.reason === 'duplicate_email'
												? `duplicate email (${bad.email})`
												: `invalid email (${bad.email})`}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				{/if}

				<div class="space-y-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5">
					<label class="flex items-center gap-2 text-[11px] text-[var(--ink-main)] cursor-pointer">
						<input type="checkbox" bind:checked={attachRenditions} />
						<span>Auto-upload companion <code>.m4a</code> audio proxy &amp; <code>peaks.json</code> to my CubiCube</span>
					</label>

					<label class="flex items-center gap-2 text-[11px] text-[var(--ink-bright)] cursor-pointer">
						<input type="checkbox" bind:checked={enableRemixOnPublish} data-testid="publish-remix-optin-checkbox" />
						<span>Enable <code>ocme-license-v1</code> Remix Licensing on publish (opt into federated OCME catalog)</span>
					</label>

					{#if enableRemixOnPublish}
						<div class="grid grid-cols-2 gap-2 pt-1 pl-5">
							<select bind:value={publishRemixRevShareMode} class="studio-select h-[26px]">
								<option value="pro_rata_audible">Pro-Rata Audible</option>
								<option value="fixed_pool_bps">Fixed Pool bps</option>
								<option value="equal_split">Equal Split</option>
							</select>
							<label class="flex items-center gap-1.5 text-[10px] text-[var(--ink-label)]">
								<span class="shrink-0">Min Pool bps</span>
								<input
									type="number"
									bind:value={publishMinAudioPoolBps}
									min="0"
									max="10000"
									step="250"
									class="studio-input !py-1 font-mono"
								/>
							</label>
						</div>
					{/if}
				</div>

				<button
					type="button"
					disabled={uploadingOcme || !hasSelectedPublishSource || !splitValidation.ok}
					onclick={runNativeOcmeUpload}
					class="studio-btn studio-btn-primary w-full"
				>
					{uploadingOcme
						? 'Uploading to OCME & Minting DID…'
						: activeSplitSummary.inviteCount > 0
							? `Upload to OCME & Send ${activeSplitSummary.inviteCount} Collaborator Invite(s)`
							: 'Upload Directly to OCME & Publish'}
				</button>

				{#if ocmeUploadResult}
					<div class="space-y-2">
						<pre class="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-black/60 p-2.5 font-mono text-[10px] text-[var(--accent-ready-ink)]">{JSON.stringify(ocmeUploadResult, null, 2)}</pre>
						{#if ocmeUploadResult.contentDid && ocmeUploadResult.pendingInvites > 0}
							<button
								type="button"
								disabled={resendingInvites}
								onclick={() => resendPendingInvites(ocmeUploadResult!.contentDid)}
								class="studio-btn studio-btn-sm studio-btn-accent w-full"
							>
								{resendingInvites ? 'Resending Onboarding Emails…' : `Resend ${ocmeUploadResult.pendingInvites} Pending Collaborator Invite(s)`}
							</button>
						{/if}
					</div>
				{/if}
			</div>
		</div>

		<!-- Right: Live Cloud Collection & Release Manager (Full Scrollable Lists + Search) -->
		<div class="studio-panel lg:col-span-6">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">CubiCube Cloud Collections &amp; OCME Releases</div>
					<div class="studio-panel-sub">Filter full cloud catalog, manage visibility, and toggle per-release <code>ocme-license-v1</code> remix opt-in via MCP.</div>
				</div>
			</div>
			<div class="space-y-3 p-3.5">
				<!-- Create Collection Form -->
				<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2.5">
					<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
						Create / Sync Cloud Collection
					</div>
					<div class="grid gap-2 sm:grid-cols-2">
						<input
							type="text"
							bind:value={newColTitle}
							placeholder="Collection title (e.g. V2 Launch Promos)"
							class="studio-input"
						/>
						<input
							type="text"
							bind:value={newColSlug}
							placeholder={newColTitle ? slugify(newColTitle) : 'slug-auto'}
							class="studio-input font-mono"
						/>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<select bind:value={newColKind} class="studio-select">
							<option value="video_series">Video Series</option>
							<option value="album">Album</option>
							<option value="single">Single</option>
							<option value="mix">DJ Mix</option>
							<option value="playlist">Playlist</option>
						</select>
						<select bind:value={newColVisibility} class="studio-select">
							<option value="public">Public</option>
							<option value="draft">Draft</option>
							<option value="unlisted">Unlisted</option>
							<option value="fans_only">Fans Only</option>
						</select>
						<button
							type="button"
							disabled={savingCollection || !newColTitle.trim()}
							onclick={createCloudCollection}
							class="studio-btn studio-btn-sm studio-btn-accent ml-auto"
						>
							{savingCollection ? 'Syncing…' : 'Sync Collection via MCP'}
						</button>
					</div>
				</div>

				<!-- Full Scrollable Collections List with Inline Filter -->
				<div class="space-y-1.5">
					<div class="flex items-center justify-between gap-2">
						<span class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase tabular-nums">
							Cloud Collections ({filteredCollections.length}/{cloudSnapshot?.collections?.length ?? 0})
						</span>
						{#if (cloudSnapshot?.collections?.length ?? 0) > 3}
							<input
								type="search"
								bind:value={collectionFilter}
								placeholder="Filter collections…"
								class="studio-input !w-44 !py-1 !text-[10px]"
							/>
						{/if}
					</div>
					{#if !cloudSnapshot?.collections || cloudSnapshot.collections.length === 0}
						<div class="rounded-[5px] border border-dashed border-[var(--border-panel)] p-3 text-center text-[11px] text-[var(--ink-label)]">
							Click <strong>Connect &amp; Sync Cloud Collection</strong> above to load collections from your CubiCube.
						</div>
					{:else if filteredCollections.length === 0}
						<div class="rounded-[5px] border border-dashed border-[var(--border-panel)] p-2.5 text-center text-[10px] text-[var(--ink-label)]">
							No collections match "{collectionFilter}".
						</div>
					{:else}
						<div class="max-h-56 space-y-1.5 overflow-y-auto pr-1">
							{#each filteredCollections as col, idx (String(col.id ?? col.slug ?? idx))}
								<div class="flex items-center justify-between rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[11px]">
									<div class="min-w-0">
										<div class="truncate font-semibold text-[var(--ink-bright)]">{String(col.title ?? col.slug ?? 'Collection')}</div>
										<div class="font-mono text-[10px] text-[var(--ink-label)]">/{String(col.slug ?? '')} · {String(col.kind ?? 'collection')}</div>
									</div>
									<span class="studio-pill studio-pill-ready shrink-0">{String(col.visibility ?? 'draft')}</span>
								</div>
							{/each}
						</div>
					{/if}
				</div>

				<!-- Full Scrollable Cloud Releases List with Inline Filter + Per-Release Remix Toggle -->
				{#if cloudSnapshot?.releases && cloudSnapshot.releases.length > 0}
					<div class="space-y-1.5">
						<div class="flex items-center justify-between gap-2">
							<span class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase tabular-nums">
								OCME Releases ({filteredReleases.length}/{cloudSnapshot.releases.length})
							</span>
							{#if cloudSnapshot.releases.length > 3}
								<input
									type="search"
									bind:value={releaseFilter}
									placeholder="Filter releases…"
									class="studio-input !w-44 !py-1 !text-[10px]"
								/>
							{/if}
						</div>
						<div class="max-h-64 space-y-1.5 overflow-y-auto pr-1">
							{#each filteredReleases as rel, idx (String(rel.contentDid ?? rel.did ?? rel.id ?? idx))}
								{const did = $derived(String(rel.contentDid ?? rel.did ?? ''))}
								{const fileHash = $derived(String(rel.fileHash ?? rel.file_hash ?? rel.sha256 ?? '').trim().toLowerCase())}
								{const isPublic = $derived(rel.visibility === 'public' || rel.isPublic === true)}
								{const remixOn = $derived(did in remixEnabledOverrides
										? remixEnabledOverrides[did]
										: Boolean(rel.remixEnabled))}
								<div class="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[11px]">
									<div class="min-w-0 flex-1">
										<div class="truncate font-medium text-[var(--ink-bright)]">{String(rel.title ?? did)}</div>
										<div class="truncate font-mono text-[9px] text-[var(--ink-label)]">{did}</div>
									</div>
									{#if did}
										<div class="flex items-center gap-1.5 shrink-0">
											<button
												type="button"
												disabled={remixTogglingDid === did}
												onclick={() => toggleReleaseRemixLicense(did, remixOn)}
												class="studio-btn studio-btn-sm {remixOn ? 'studio-btn-accent' : ''}"
												title="Toggle ocme-license-v1 remix opt-in"
											>
												{remixTogglingDid === did
													? 'Saving…'
													: remixOn
														? 'Remix: ON'
														: 'Remix: OFF'}
											</button>
											<button
												type="button"
												onclick={() => setReleaseVisibility(did, isPublic ? 'unlisted' : 'public', fileHash)}
												class="studio-btn studio-btn-sm"
											>
												{isPublic ? 'Set Unlisted' : 'Make Public'}
											</button>
										</div>
									{/if}
								</div>
							{/each}
						</div>
					</div>
				{/if}

				<!-- Local SQLite Published Releases History -->
				{#if publishedReleases.length > 0}
					<div class="space-y-1.5 pt-1 border-t border-[var(--border-subtle)]">
						<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase tabular-nums">
							Published Releases History ({publishedReleases.length})
						</div>
						<div class="max-h-48 space-y-1.5 overflow-y-auto pr-1">
							{#each publishedReleases as pr (pr.id)}
								<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 text-[10px] space-y-1">
									<div class="flex items-center justify-between gap-2">
										<span class="truncate font-semibold text-[var(--ink-bright)]">{pr.title}</span>
										<div class="flex items-center gap-1 shrink-0">
											{#if pr.collectionSlug}
												<span class="studio-pill">/{pr.collectionSlug}</span>
											{/if}
											{#if pr.remixEnabled}
												<span class="studio-pill studio-pill-ready">Remix Cleared</span>
											{/if}
											{#if pr.publishedShowrunnerSites.length > 0}
												<span class="studio-pill studio-pill-accent">
													{pr.publishedShowrunnerSites.length} Showrunner{pr.publishedShowrunnerSites.length === 1 ? '' : 's'}
												</span>
											{/if}
										</div>
									</div>
									<div class="truncate font-mono text-[9px] text-[var(--ink-label)]">
										{pr.contentDid}{pr.splitSheetDid ? ` · Split: ${pr.splitSheetDid}` : ''}
									</div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
	</div>

	<!-- Local Render Receipts & Direct Rendition Push -->
	<div class="studio-panel p-3.5 space-y-3">
		<div class="flex flex-wrap items-end justify-between gap-3">
			<div>
				<div class="studio-panel-title">Local Render Receipts ({receipts.length}) · Local Assets ({assets.length})</div>
				<div class="studio-panel-sub">Attach a QC-passed master or its companion files to an existing OCME Content DID on your CubiCube.</div>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				<input
					type="text"
					bind:value={manualContentDid}
					oninput={() => { manualMasterFileHash = ''; renditionValidationError = null; }}
					placeholder="did:webvh:...:content:..."
					class="studio-input w-72 font-mono"
				/>
				<input
					type="text"
					bind:value={manualMasterFileHash}
					placeholder="Master SHA-256 fileHash (auto-resolved)"
					class="studio-input w-72 font-mono"
				/>
			</div>
		</div>

		{#if renditionValidationError}
			<div
				class="rounded-[6px] border border-red-500/40 bg-red-500/10 px-3 py-2 text-[11px] text-red-200"
				role="alert"
				data-testid="rendition-validation-error"
			>
				{renditionValidationError}
			</div>
		{/if}

		{#if publishableReceipts.length === 0}
			<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] p-4 text-center text-[11px] text-[var(--ink-label)]">
				Render the current timeline and pass QC before attaching renditions.
			</div>
		{:else}
			<div class="grid gap-2.5 md:grid-cols-2">
				{#each publishableReceipts as r (r.id)}
					<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px]">
						<div class="flex items-center justify-between gap-2">
							<span class="font-mono font-semibold text-[var(--accent-ready-ink)]">{r.kind} · {r.encoder}</span>
							<span class="font-mono text-[10px] text-[var(--ink-label)] tabular-nums">{r.durationSeconds}s · {r.elapsedSeconds}s render</span>
						</div>
						<div class="mt-1 truncate font-mono text-[10px] text-[var(--ink-muted)]">{r.outputPath}</div>
						<div class="mt-1 font-mono text-[9px] text-[var(--ink-label)]">
							{r.colorMeta} · SHA-256 {r.sha256.slice(0, 14)}…
						</div>
						<div class="mt-2.5 flex flex-wrap gap-1.5">
							<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.outputPath, 'video_proxy', r)} class="studio-btn studio-btn-sm studio-btn-accent">
								Push MP4
							</button>
							{#if r.audioProxyPath}
								<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.audioProxyPath!, 'audio_proxy', r)} class="studio-btn studio-btn-sm">
									Push M4A
								</button>
							{/if}
							{#if r.peaksPath}
								<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.peaksPath!, 'peaks_json', r)} class="studio-btn studio-btn-sm">
									Push peaks.json
								</button>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>

	<!-- Standard Open-Source Attribution Footer -->
	<footer class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3.5 py-2 text-[10px] text-[var(--ink-label)]">
		<span>
			<strong class="text-[var(--ink-main)]">{STUDIO_DISPLAY_NAME}</strong> · MIT License · Initial codebase produced by DJ Squircle &amp; Tony Rose
		</span>
		<span>
			© 2026 The AI Music Studios, LLC &amp; Nexartis, LLC · Built for OCME &amp; CubiCube®
		</span>
	</footer>
</div>
