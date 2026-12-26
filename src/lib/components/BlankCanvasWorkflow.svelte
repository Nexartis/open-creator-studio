<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import DomainRenewalConsent from './DomainRenewalConsent.svelte';
	let renewals = $state<Record<string, boolean>>({});
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { buildDesktopAgentHandoffPrompt } from '$lib/studio/agent-skill';
	import { tick } from 'svelte';
	import ActiveDeploymentWindow from './ActiveDeploymentWindow.svelte';
	import DeploymentWindow from './DeploymentWindow.svelte';
	import { cubiApproval } from '$lib/studio/cubi-approval';
	import StudioLaunch from './StudioLaunch.svelte';
	import LocalProjectBrief from './LocalProjectBrief.svelte';
	import type { BriefCut } from '$lib/studio/local-project-brief';
	import CloudVideoPanel from './CloudVideoPanel.svelte';
	import type {
		ActiveTurnState,
		AgentOsSnapshot,
		CoDriveMessage,
		InteractiveChoicePrompt
	} from '@open-creator-studio/agent-os/types';
	import {
		canOfferApprovalBundle,
		formatRemainingMinutes,
		scopeMinutes, durationOptions, durationLabel,
		formatScopeTarget
	} from '$lib/studio/format';
	import type { LocalAssetRecord, RenderCueSheet, RenderReceipt, StudioTimeline } from '$lib/studio/types';
	import {
		type BatchShowrunnersDispatchOutcome,
		dispatchBatchPublishShowrunners,
		summarizeDirectMediaSyncOutcome
	} from '$lib/studio/showrunner-sync';

	export interface WorkflowPreset {
		id: string;
		title: string;
		category: string;
		description: string;
		revealTools: string[];
		primaryAction: 'folder' | 'files' | 'single-audio' | 'single-video' | 'open-tool' | 'prompt';
		primaryActionLabel: string;
		primaryToolId?: string;
		starterPrompt: string;
	}

	const WORKFLOW_PRESETS: WorkflowPreset[] = [
		{
			id: 'auto-edit-cut',
			title: 'Stitch & Edit a Video',
			category: 'Editor',
			description:
				'Combine your clips, images, and music into a finished video ready to publish.',
			revealTools: ['editor', 'audio'],
			primaryAction: 'open-tool',
			primaryActionLabel: 'Open Timeline',
			primaryToolId: 'editor',
			starterPrompt:
				'Inspect my local video and audio assets, suggest a director preset, and build a beat-locked auto-edit cut on the timeline.'
		},
		{
			id: 'generate-new-media',
			title: 'Generate Media',
			category: 'Create',
			description:
				'Generate images, animated clips, or audio using local models or your cloud account.',
			revealTools: ['lab'],
			primaryAction: 'open-tool',
			primaryActionLabel: 'Open Model Lab',
			primaryToolId: 'lab',
			starterPrompt:
				'Check which local generators and AethrMusik tools are ready, and help me generate new audio or visuals into my local Assets.'
		},
		{
			id: 'upload-videos-showrunner',
			title: 'Upload Videos',
			category: 'Video',
			description:
				'Publish videos to your Cubi, group them into a series, and send them to Showrunners.',
			revealTools: ['editor', 'splits', 'publish'],
			primaryAction: 'files',
			primaryActionLabel: 'Choose Videos / Folder',
			starterPrompt:
				'Inspect my local videos, default ownership to 100% me unless I add collaborators, ask what series or playlist name I want on my site, and list my active Showrunners so I can choose which channels to send them to.'
		},
		{
			id: 'upload-album',
			title: 'Upload Music & Audio',
			category: 'Audio',
			description:
				'Publish tracks or a full album to your Cubi and send them to Showrunners.',
			revealTools: ['audio', 'splits', 'publish'],
			primaryAction: 'folder',
			primaryActionLabel: 'Open Audio / Album Folder',
			starterPrompt:
				'Inspect my local audio tracks, check loudness/mastering readiness, default splits to 100% me, ask for the album or single title, and show active Showrunners before publishing.'
		},
		{
			id: 'send-collection-showrunners',
			title: 'Send to Showrunners',
			category: 'Distribution',
			description:
				'Share releases or albums already on your Cubi to one or more Showrunner channels.',
			revealTools: ['publish'],
			primaryAction: 'open-tool',
			primaryActionLabel: 'Open OCME Cloud',
			primaryToolId: 'publish',
			starterPrompt:
				'Fetch my existing OCME collections and releases along with all active Showrunners, and let me pick which album, playlist, or releases to publish to which Showrunner channels.'
		},
		{
			id: 'customize-cubicube',
			title: 'Customize My Site',
			category: 'Website',
			description:
				'Describe design or layout changes for your CubiCube and watch it build live.',
			revealTools: ['cubicubes'],
			primaryAction: 'prompt',
			primaryActionLabel: 'Customize CubiCube',
			starterPrompt:
				'Pull my connected CubiCube code with CubiCode, apply my customization changes, validate the build, push a live preview, and give me the link to open my site.'
		}
	];

	const TOOL_LABELS: Record<string, string> = {
		editor: 'Timeline',
		audio: 'Audio',
		splits: 'Splits',
		publish: 'OCME Cloud',
		lab: 'Model Lab',
		cubicubes: 'CubiCubes',
		projects: 'Projects'
	};

	let {
		projectBriefs,
		workflowTitle = 'New Workflow',
		messages = [],
		snapshot = null,
		connected = false,
		sending = false,
		agentLabel = 'Local Router',
		cubiDomain = null,
		cubiEmail = null,
		cubiConnected = false,
		cubiOffline = false,
		fleetDomains = [],
		onSelectDomain,
		sidebarOpen = true,
		activeTasksCount = 0,
		controlState = { actor: 'you', label: 'You' },
		assetsTrayOpen = false,
		notice = null,
		localAssets = [],
		importingFiles = false,
		importProgress = null,
		initialPromptDraft = null,
		onConsumeInitialPrompt,
		onSend,
		onAbort,
		onDecideApproval,
		onDecideScope,
		onRevokeScope,
		onAnswerChoice,
		onToggleSidebar,
		onTakeControl,
		onResumeAgent,
		onToggleAssetsTray,
		onOpenPalette,
		onOpenConnectAgent,
		onOpenConnectSite,
		onImportFiles,
		onRevealTools,
		onOpenTool,
		onNewWorkflow,
		onRefreshAssets,
		activeProjectId = null,
		activeProjectTitle = null,
		projectsLoading = false,
		activeSceneId = null,
		focusedApprovalId = null,
		onMasterRendered,
		onAutoCutFailure,
		onAssetGenerated
	}: {
		projectBriefs: Map<string, BriefCut>;
		workflowTitle?: string;
		messages?: CoDriveMessage[];
		snapshot?: AgentOsSnapshot | null;
		focusedApprovalId?: string | null;
		connected?: boolean;
		sending?: boolean;
		agentLabel?: string;
		cubiDomain?: string | null;
		cubiEmail?: string | null;
		cubiConnected?: boolean;
		cubiOffline?: boolean;
		fleetDomains?: Array<{ origin: string; domainName: string; title: string; readinessStatus?: string }>;
		onSelectDomain?: (origin: string) => Promise<void> | void;
		sidebarOpen?: boolean;
		activeTasksCount?: number;
		controlState?: { actor: 'you' | 'external-mcp' | 'studio-llm'; label: string; detail?: string; paused?: boolean };
		assetsTrayOpen?: boolean;
		notice?: { tone: 'info' | 'error'; text: string } | null;
		localAssets?: LocalAssetRecord[];
		importingFiles?: boolean;
		importProgress?: string | null;
		initialPromptDraft?: string | null;
		onConsumeInitialPrompt?: () => void;
		onSend: (text: string) => Promise<void> | void;
		onAbort: () => Promise<void> | void;
		onDecideApproval: (
			promptId: string,
			actionName: string,
			args: Record<string, unknown>,
			decision: 'approved' | 'rejected',
			executeImmediately?: boolean,
			grantScope?: { durationMinutes: number; includeRelated?: boolean },
			domainRenewalAccepted?: boolean
		) => Promise<void> | void;
		onDecideScope?: (
			scopeId: string,
			decision: 'approved' | 'rejected',
			durationMinutes?: number
		) => Promise<void> | void;
		onRevokeScope?: (scopeId: string) => Promise<void> | void;
		onAnswerChoice: (choiceId: string, optionId: string) => Promise<void> | void;
		onToggleSidebar: () => void;
		onTakeControl?: () => void;
		onResumeAgent?: () => void;
		onToggleAssetsTray: () => void;
		onOpenPalette: () => void;
		onOpenConnectAgent: () => void;
		onOpenConnectSite: () => void;
		onImportFiles: (files: FileList | File[]) => Promise<void>;
		onRevealTools: (toolIds: string[]) => void;
		onOpenTool: (toolId: string) => void;
		onNewWorkflow?: () => void;
		onRefreshAssets: () => Promise<void>;
		activeProjectId?: string | null;
		activeProjectTitle?: string | null;
		projectsLoading?: boolean;
		activeSceneId?: string | null;
		onAutoCutFailure?: (id: string) => void;
		onMasterRendered?: (result: { timeline: StudioTimeline; receipt: RenderReceipt; cueSheet?: RenderCueSheet }) => void;
		onAssetGenerated?: (asset: LocalAssetRecord) => void;
	} = $props();

	let draft = $state('');
	let customPromptOpen = $state(false);
	let activePresetId = $state<string | null>(null);
	let domainMenuOpen = $state(false);
	let playingAudioId = $state<string | null>(null);
	let previewAudioEl = $state<HTMLAudioElement | null>(null);

	function toggleAudioPreview(asset: LocalAssetRecord, event: MouseEvent) {
		event.preventDefault();
		event.stopPropagation();
		if (playingAudioId === asset.id) {
			previewAudioEl?.pause();
			playingAudioId = null;
			return;
		}
		playingAudioId = asset.id;
		if (previewAudioEl) {
			previewAudioEl.src = mediaUrlForPath(asset.outputPath);
			previewAudioEl.currentTime = 0;
			void previewAudioEl.play().catch(() => {
				playingAudioId = null;
			});
		}
	}

	function formatDurationShort(sec: number | undefined): string {
		if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
		const total = Math.round(sec);
		const m = Math.floor(total / 60);
		const s = total % 60;
		return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
	}

	async function handleSwitchDomain(origin: string) {
		domainMenuOpen = false;
		await onSelectDomain?.(origin);
		if (isMediaSyncPreset) {
			void loadShowrunnersForSync();
		} else if (isSendShowrunnerPreset) {
			void loadCloudCatalogForShowrunners();
		}
	}
	let busyChoiceId = $state<string | null>(null);
	let selectedScopeDurations = $state<Record<string, number>>({});
	let dragActive = $state(false);
	let scrollContainer = $state<HTMLElement | null>(null);
	let multiFileInputEl = $state<HTMLInputElement | null>(null);

	$effect(() => {
		const targetId = focusedApprovalId;
		const approvalsLen = snapshot?.pendingApprovals?.length ?? 0;
		const scopesLen = snapshot?.approvalScopes?.length ?? 0;
		if (!targetId || !scrollContainer || (approvalsLen === 0 && scopesLen === 0)) return;
		void tick().then(() => {
			const card = scrollContainer?.querySelector<HTMLElement>('[data-focused-approval="true"]');
			if (card) {
				card.scrollIntoView({ behavior: 'smooth', block: 'center' });
				card.querySelector<HTMLButtonElement>('button')?.focus();
			}
		});
	});
	let folderInputEl = $state<HTMLInputElement | null>(null);
	let singleAudioInputEl = $state<HTMLInputElement | null>(null);
	let singleVideoInputEl = $state<HTMLInputElement | null>(null);
	let promptTextareaEl = $state<HTMLTextAreaElement | null>(null);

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

	interface DirectPegasusBuild {
		domain: string;
		controlPlaneUrl: string;
		prompt: string;
		deploymentId: string | null;
		status: 'submitting' | 'queued' | 'building' | 'deploying' | 'completed' | 'failed';
		detail: string;
		phases: Array<{ name?: string; phase?: string; status?: string; detail?: string }>;
		liveUrl: string;
		error?: string;
	}

	const PEGASUS_BUILD_STORAGE_KEY = 'ocs_active_pegasus_build_v1';

	function loadPersistedDirectBuild(): DirectPegasusBuild | null {
		if (typeof window === 'undefined') return null;
		try {
			const raw = window.sessionStorage.getItem(PEGASUS_BUILD_STORAGE_KEY);
			if (!raw) return null;
			const parsed = JSON.parse(raw) as Partial<DirectPegasusBuild>;
			if (parsed && typeof parsed.domain === 'string' && typeof parsed.prompt === 'string') {
				return parsed as DirectPegasusBuild;
			}
		} catch {
			// ignore corrupt storage
		}
		return null;
	}

	let directBuild = $state<DirectPegasusBuild | null>(loadPersistedDirectBuild());

	$effect(() => {
		if (typeof window === 'undefined') return;
		try {
			if (directBuild) {
				window.sessionStorage.setItem(PEGASUS_BUILD_STORAGE_KEY, JSON.stringify(directBuild));
			} else {
				window.sessionStorage.removeItem(PEGASUS_BUILD_STORAGE_KEY);
			}
			window.dispatchEvent(new CustomEvent('ocs:pegasus-build-updated'));
		} catch {
			// ignore storage quota errors
		}
	});

	interface DirectMediaSyncItem {
		assetId: string;
		title: string;
		status: 'pending' | 'uploading' | 'synced' | 'failed';
		contentDid?: string;
		error?: string;
	}

	interface DirectMediaSyncJob {
		domain: string;
		collectionTitle: string;
		status: 'running' | 'completed' | 'failed';
		detail: string;
		items: DirectMediaSyncItem[];
		showrunnerCount: number;
		liveUrl: string;
		error?: string;
	}

	let directSyncJob = $state<DirectMediaSyncJob | null>(null);
	let selectedSyncAssetIds = $state<string[]>([]);
	let syncCollectionTitle = $state('');
	let availableShowrunners = $state<Array<{ siteDid: string; name: string; domain: string }>>([]);
	let selectedShowrunnerDids = $state<string[]>([]);
	let loadingSyncShowrunners = $state(false);
	let cloudSnapshotReleases = $state<Array<{ did: string; title: string; mediaType?: string; isPublic?: boolean }>>([]);
	let cloudSnapshotCollections = $state<Array<{ id: string; slug?: string; title: string; releaseDids: string[] }>>([]);
	let selectedCloudReleaseDids = $state<string[]>([]);
	let cloudReleaseSearch = $state('');
	let cloudShowrunnerSearch = $state('');
	let cloudReleaseVisibleLimit = $state(25);
	let cloudSnapshotLoading = $state(false);
	let cloudSnapshotError = $state<string | null>(null);

	let selectedAutoCutVisualIds = $state<string[]>([]);
	let selectedAutoCutAudioId = $state<string | null>(null);
	let autoCutTransition = $state<'fade' | 'dissolve' | 'cut'>('fade');
	let autoCutClipSec = $state(5);
	let autoCutRunning = $state(false);
	let autoCutError = $state<string | null>(null);
	let autoCutResult = $state<{
		outputPath: string;
		audioProxyPath?: string | null;
		peaksPath?: string | null;
		durationSeconds?: number;
		clipCount: number;
	} | null>(null);

	type DirectGenKind = 'cloud' | 'image' | 'audio' | 'video';
	let directGenKind = $state<DirectGenKind>('image');
	let directGenRunning = $state(false);
	let directGenError = $state<string | null>(null);
	let directGenResults = $state<LocalAssetRecord[]>([]);
	let genReadinessLoaded = $state(false);
	let genLocalReadyCount = $state(0);
	let genLocalReadyNames = $state<string[]>([]);
	let connectedMcpClients = $state<string[]>([]);
	let copiedHandoffPrompt = $state(false);

	let lastOperatorPrompt = $derived.by(() => {
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i]?.role === 'operator' && messages[i]?.text?.trim()) {
				return messages[i].text.trim();
			}
		}
		return '';
	});

	let isProviderKeyError = $derived.by(() => {
		const txt = (notice?.text ?? '').toLowerCase();
		if (!txt) return false;
		return (
			txt.includes('http_400') ||
			txt.includes('http_401') ||
			txt.includes('http_402') ||
			txt.includes('credit') ||
			txt.includes('api_key') ||
			txt.includes('api key') ||
			txt.includes('unauthorized') ||
			txt.includes('billing') ||
			txt.includes('provider')
		);
	});

	$effect(() => {
		if (!isProviderKeyError) return;
		void fetch('/api/local/agent-os/connectors')
			.then((r) => r.json())
			.then((d: { connectors?: Array<{ name: string; installed: boolean }> }) => {
				if (Array.isArray(d?.connectors)) {
					connectedMcpClients = d.connectors.filter((c) => c.installed).map((c) => c.name);
				}
			})
			.catch(() => {});
	});

	async function copyHandoffPrompt() {
		try {
			const mcpEndpointUrl =
				typeof window !== 'undefined' ? `${window.location.origin}/api/mcp` : 'http://127.0.0.1:5185/api/mcp';
			const text = buildDesktopAgentHandoffPrompt({
				mcpEndpointUrl,
				cubiDomain,
				cubiEmail,
				projectTitle: activeProjectTitle,
				userRequest: lastOperatorPrompt
			});
			await navigator.clipboard.writeText(text);
			copiedHandoffPrompt = true;
			setTimeout(() => (copiedHandoffPrompt = false), 2200);
		} catch {
			// ignore clipboard denied
		}
	}

	let isGeneratePreset = $derived(activePresetId === 'generate-new-media');
	let isSendShowrunnerPreset = $derived(activePresetId === 'send-collection-showrunners');
	let isAutoCutPreset = $derived(activePresetId === 'auto-edit-cut');

	let autoCutVisualAssets = $derived(
		localAssets.filter((a) => a.kind === 'video' || a.kind === 'image')
	);
	let autoCutAudioAssets = $derived(
		localAssets.filter((a) => a.kind === 'audio' || a.kind === 'voice')
	);

	let isMediaSyncPreset = $derived(
		activePresetId === 'upload-videos-showrunner' || activePresetId === 'upload-album'
	);

	let filteredCloudCatalogReleases = $derived.by(() => {
		const q = cloudReleaseSearch.trim().toLowerCase();
		if (!q) return cloudSnapshotReleases;
		return cloudSnapshotReleases.filter((r) =>
			`${r.title} ${r.did} ${r.mediaType ?? ''}`.toLowerCase().includes(q)
		);
	});

	let filteredAvailableShowrunners = $derived.by(() => {
		const q = cloudShowrunnerSearch.trim().toLowerCase();
		if (!q) return availableShowrunners;
		return availableShowrunners.filter((s) =>
			`${s.name} ${s.domain} ${s.siteDid}`.toLowerCase().includes(q)
		);
	});

	let matchingSyncAssets = $derived.by(() => {
		const desiredKind =
			activePresetId === 'upload-videos-showrunner'
				? 'video'
				: activePresetId === 'upload-album'
					? 'audio'
					: null;
		const filtered = desiredKind
			? localAssets.filter((a) => a.kind === desiredKind || (desiredKind === 'audio' && a.kind === 'voice'))
			: localAssets;
		return filtered.length > 0 ? filtered : localAssets;
	});

	let isEmptyCanvas = $derived(
		messages.length === 0 &&
			!activeTurn &&
			!directBuild &&
			!directSyncJob &&
			pendingApprovals.length === 0 &&
			pendingScopes.length === 0 &&
			activeScopes.length === 0 &&
			pendingChoices.length === 0
	);
	let activePreset = $derived<WorkflowPreset | null>(
		activePresetId ? (WORKFLOW_PRESETS.find((p) => p.id === activePresetId) ?? null) : null
	);
	let showLaunch = $derived(isEmptyCanvas && !activePreset && !customPromptOpen);
	let showPromptComposer = $derived(
		customPromptOpen ||
			activePresetId === 'customize-cubicube' ||
			activePresetId === 'generate-new-media'
	);

	function inferControlPlaneForDomain(domain: string): string {
		const lower = domain.trim().toLowerCase();
		if (
			lower.endsWith('.cubicubes.ai') ||
			lower === 'cubicubes.ai' ||
			lower === 'dev.cubicube.com' ||
			lower.includes('localhost')
		) {
			return 'https://dev.cubicube.com';
		}
		return 'https://cubicube.com';
	}

	function mapPegasusStageIndex(status: DirectPegasusBuild['status']): number {
		if (status === 'completed') return 4;
		if (status === 'deploying') return 3;
		if (status === 'building') return 2;
		if (status === 'queued') return 1;
		return 0;
	}

	// Poll active Pegasus deployment every 3s until completed or failed
	$effect(() => {
		const build = directBuild;
		if (
			!build ||
			!build.deploymentId ||
			build.status === 'completed' ||
			build.status === 'failed'
		) {
			return;
		}
		const deploymentId = build.deploymentId;
		const cpUrl = build.controlPlaneUrl;
		const timer = setInterval(async () => {
			try {
				const res = await fetch(
					`/api/plugins/cubicube-manager/deployment?id=${encodeURIComponent(deploymentId)}&controlPlaneUrl=${encodeURIComponent(cpUrl)}`
				).then((r) => r.json());
				if (!directBuild || directBuild.deploymentId !== deploymentId) return;
				const dep = (res?.deployment ?? res) as {
					status?: string;
					errorMessage?: string;
					workerUrl?: string;
					phases?: Array<{ name?: string; phase?: string; status?: string; detail?: string }>;
				};
				const rawStatus = String(dep?.status ?? '').toLowerCase();
				const nextPhases = Array.isArray(dep?.phases) ? dep.phases : directBuild.phases;
				if (rawStatus === 'completed' || rawStatus === 'live' || rawStatus === 'success') {
					directBuild = {
						...directBuild,
						status: 'completed',
						detail: 'Your CubiCube has been customized and deployed.',
						phases: nextPhases,
						liveUrl: dep?.workerUrl || `https://${directBuild.domain}`
					};
				} else if (rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled') {
					directBuild = {
						...directBuild,
						status: 'failed',
						detail: 'Pegasus build did not complete.',
						phases: nextPhases,
						error: dep?.errorMessage || res?.error || 'Build failed on CubiCube.'
					};
				} else {
					const mappedStatus: DirectPegasusBuild['status'] =
						rawStatus.includes('deploy') || rawStatus.includes('publish')
							? 'deploying'
							: rawStatus.includes('build') || rawStatus.includes('run') || rawStatus.includes('generat')
								? 'building'
								: 'queued';
					const activePhase = nextPhases.find((p) => p.status === 'running' || p.status === 'in_progress');
					directBuild = {
						...directBuild,
						status: mappedStatus,
						detail: activePhase?.detail || activePhase?.name || `Pegasus status: ${rawStatus || 'building'}…`,
						phases: nextPhases
					};
				}
			} catch {
				// transient network poll error; retry on next tick
			}
		}, 3000);
		return () => clearInterval(timer);
	});

	async function runDirectPegasusCustomization(userPrompt: string) {
		if (!cubiDomain) {
			onOpenConnectSite();
			return;
		}
		let cpUrl = inferControlPlaneForDomain(cubiDomain);
		let domainId: string | undefined;
		let templateSlug = 'core-cubi-creator-v2';

		directBuild = {
			domain: cubiDomain,
			controlPlaneUrl: cpUrl,
			prompt: userPrompt,
			deploymentId: null,
			status: 'submitting',
			detail: 'Resolving your connected CubiCube environment…',
			phases: [],
			liveUrl: `https://${cubiDomain}`
		};

		try {
			// Look up authoritative controlPlaneUrl, domainId, and templateSlug from hydrated fleet state
			try {
				const stateRes = await fetch('/api/plugins/cubicube-manager/state').then((r) => r.json());
				if (
					typeof stateRes?.state?.controlPlaneUrl === 'string' &&
					stateRes.state.controlPlaneUrl.trim() &&
					!cubiDomain.toLowerCase().endsWith('.cubicubes.ai')
				) {
					cpUrl = stateRes.state.controlPlaneUrl.trim();
				}
				const records = Array.isArray(stateRes?.state?.cubicubes)
					? (stateRes.state.cubicubes as Array<Record<string, unknown>>)
					: [];
				const match = records.find(
					(r) => String(r.domainName ?? '').toLowerCase() === cubiDomain.toLowerCase()
				);
				if (match) {
					if (typeof match.domainId === 'string' && match.domainId.trim()) {
						domainId = match.domainId.trim();
					}
					if (typeof match.templateName === 'string' && match.templateName.trim()) {
						templateSlug = match.templateName.trim();
					}
				}
			} catch {
				// proceed with inferred controlPlaneUrl + domainName + default templateSlug
			}

			directBuild = {
				...directBuild,
				controlPlaneUrl: cpUrl,
				detail: `Sending your customization prompt to Pegasus on ${new URL(cpUrl).host}…`
			};

			const res = await fetch('/api/plugins/cubicube-manager/deploy', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					controlPlaneUrl: cpUrl,
					domainName: cubiDomain,
					...(domainId ? { domainId } : {}),
					templateSlug,
					aiPrompt: userPrompt,
					replaceConfirmed: true
				})
			}).then((r) => r.json());

			if (!res?.ok) {
				directBuild = {
					...directBuild,
					status: 'failed',
					detail: 'Could not queue Pegasus build.',
					error: res?.error || 'CubiCube rejected the customization request. Check your Sentinel sign-in.'
				};
				return;
			}

			const depId =
				(typeof res.deploymentId === 'string' && res.deploymentId) ||
				(typeof res.deployment?.deploymentId === 'string' && res.deployment.deploymentId) ||
				(typeof res.id === 'string' && res.id) ||
				null;

			directBuild = {
				...directBuild,
				deploymentId: depId,
				status: depId ? 'queued' : 'completed',
				detail: depId
					? 'Build queued on Pegasus — watching live build progress…'
					: 'Customization submitted to CubiCube.',
				liveUrl: res.workerUrl || `https://${cubiDomain}`
			};
		} catch (err) {
			directBuild = {
				...directBuild,
				status: 'failed',
				detail: 'Network error contacting CubiCube.',
				error: err instanceof Error ? err.message : 'Unable to reach Pegasus build queue.'
			};
		}
	}

	$effect(() => {
		if (initialPromptDraft) {
			draft = initialPromptDraft;
			customPromptOpen = true;
			onConsumeInitialPrompt?.();
			queueMicrotask(() => promptTextareaEl?.focus());
		}
	});

	function slugifyCollection(title: string): string {
		return title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 60);
	}

	function assetDisplayName(asset: LocalAssetRecord): string {
		const base = asset.outputPath.split(/[\\/]/).pop() || asset.id;
		return base.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || asset.prompt || asset.id;
	}

	async function loadShowrunnersForSync() {
		if (!cubiDomain || !cubiConnected || loadingSyncShowrunners) return;
		loadingSyncShowrunners = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'cloud_snapshot',
					siteUrl: `https://${cubiDomain}`
				})
			}).then((r) => r.json());
			if (res?.ok && Array.isArray(res.showrunners)) {
				availableShowrunners = res.showrunners as Array<{ siteDid: string; name: string; domain: string }>;
			}
		} catch {
			// non-fatal
		} finally {
			loadingSyncShowrunners = false;
		}
	}

	function toggleSyncAsset(assetId: string) {
		selectedSyncAssetIds = selectedSyncAssetIds.includes(assetId)
			? selectedSyncAssetIds.filter((id) => id !== assetId)
			: [...selectedSyncAssetIds, assetId];
	}

	function toggleSyncShowrunner(siteDid: string) {
		selectedShowrunnerDids = selectedShowrunnerDids.includes(siteDid)
			? selectedShowrunnerDids.filter((id) => id !== siteDid)
			: [...selectedShowrunnerDids, siteDid];
	}

	async function loadCloudCatalogForShowrunners() {
		if (!cubiDomain || cloudSnapshotLoading) return;
		cloudSnapshotLoading = true;
		cloudSnapshotError = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'cloud_snapshot',
					siteUrl: `https://${cubiDomain}`
				})
			}).then((r) => r.json());
			if (!res?.ok) {
				cloudSnapshotError =
					res?.error === 'auth_required'
						? 'Sign in to your Sentinel account in Connect Cubi to load your OCME releases.'
						: String(res?.error || `Could not reach ${cubiDomain}.`);
				return;
			}
			const rawReleases = Array.isArray(res.releases) ? (res.releases as Array<Record<string, unknown>>) : [];
			cloudSnapshotReleases = rawReleases
				.map((r) => ({
					did: String(r.contentDid ?? r.did ?? '').trim(),
					title: String(r.title ?? 'Untitled Release').trim(),
					mediaType: typeof r.mediaType === 'string' ? r.mediaType : undefined,
					isPublic: typeof r.isPublic === 'boolean' ? r.isPublic : undefined
				}))
				.filter((r) => r.did.startsWith('did:'));
			const rawCols = Array.isArray(res.collections) ? (res.collections as Array<Record<string, unknown>>) : [];
			cloudSnapshotCollections = rawCols.map((c, idx) => ({
				id: String(c.id ?? c.slug ?? `col-${idx}`),
				slug: typeof c.slug === 'string' ? c.slug : undefined,
				title: String(c.title ?? c.name ?? c.slug ?? 'Collection'),
				releaseDids: Array.isArray(c.releaseDids)
					? (c.releaseDids as unknown[]).map((d) => String(d ?? '').trim()).filter(Boolean)
					: []
			}));
			if (Array.isArray(res.showrunners)) {
				availableShowrunners = res.showrunners as Array<{ siteDid: string; name: string; domain: string }>;
			}
		} catch (err) {
			cloudSnapshotError = err instanceof Error ? err.message : 'Unable to load OCME Cloud catalog.';
		} finally {
			cloudSnapshotLoading = false;
		}
	}

	function toggleCloudReleaseDid(did: string) {
		selectedCloudReleaseDids = selectedCloudReleaseDids.includes(did)
			? selectedCloudReleaseDids.filter((id) => id !== did)
			: [...selectedCloudReleaseDids, did];
	}

	async function runDirectSendToShowrunners() {
		if (!cubiDomain) {
			onOpenConnectSite();
			return;
		}
		if (selectedCloudReleaseDids.length === 0 || selectedShowrunnerDids.length === 0) return;
		const siteUrl = `https://${cubiDomain}`;
		const titleByDid = new Map(cloudSnapshotReleases.map((r) => [r.did, r.title]));
		const labels: Record<string, string> = {};
		for (const sr of availableShowrunners) {
			if (selectedShowrunnerDids.includes(sr.siteDid)) {
				labels[sr.siteDid] = sr.name;
			}
		}

		directSyncJob = {
			domain: cubiDomain,
			collectionTitle: `${selectedShowrunnerDids.length} Showrunner${selectedShowrunnerDids.length === 1 ? '' : 's'}`,
			status: 'running',
			detail: `Sending ${selectedCloudReleaseDids.length} existing OCME release(s) to ${selectedShowrunnerDids.length} Showrunner channel(s) (zero re-uploads)…`,
			items: selectedCloudReleaseDids.map((did) => ({
				assetId: did,
				title: titleByDid.get(did) || did,
				status: 'uploading',
				contentDid: did
			})),
			showrunnerCount: selectedShowrunnerDids.length,
			liveUrl: siteUrl
		};

		const dispatch = await dispatchBatchPublishShowrunners({
			siteUrl,
			contentDids: selectedCloudReleaseDids,
			siteDids: selectedShowrunnerDids,
			mode: 'publish',
			showrunnerLabels: labels
		});

		const results = dispatch.results;
		let okItems = 0;
		const updatedItems: DirectMediaSyncItem[] = selectedCloudReleaseDids.map((did) => {
			const matching = results.filter((r) => r.contentDid === did);
			const anyOk = matching.some((r) => r.ok);
			const firstErr = matching.find((r) => !r.ok)?.error;
			if (anyOk) okItems++;
			return {
				assetId: did,
				title: titleByDid.get(did) || did,
				status: anyOk ? 'synced' : 'failed',
				contentDid: did,
				...(firstErr && !anyOk ? { error: firstErr } : {})
			};
		});

		if (dispatch.ok && okItems > 0) {
			directSyncJob = {
				...directSyncJob,
				status: 'completed',
				items: updatedItems,
				detail: dispatch.partialFailure
					? `Sent ${okItems}/${selectedCloudReleaseDids.length} release(s) to Showrunners (${dispatch.succeededCount}/${dispatch.totalDispatches} dispatches succeeded, ${dispatch.failedCount} failed).`
					: `Sent ${okItems}/${selectedCloudReleaseDids.length} release(s) to ${selectedShowrunnerDids.length} Showrunner channel(s) with zero re-uploads.`,
				...(dispatch.partialFailure
					? {
							error: `Partial Showrunner failure (${dispatch.failedCount}/${dispatch.totalDispatches} failed)${dispatch.error ? `: ${dispatch.error}` : ''}`
						}
					: {})
			};
		} else {
			directSyncJob = {
				...directSyncJob,
				status: 'failed',
				items: updatedItems,
				detail: 'Showrunner distribution did not complete.',
				error: String(
					dispatch.error ||
						updatedItems.find((i) => i.error)?.error ||
						'Could not publish to selected Showrunners.'
				)
			};
		}
	}

	function toggleAutoCutVisual(assetId: string) {
		selectedAutoCutVisualIds = selectedAutoCutVisualIds.includes(assetId)
			? selectedAutoCutVisualIds.filter((id) => id !== assetId)
			: [...selectedAutoCutVisualIds, assetId];
	}

	async function runDirectAutoCutMaster() {
		if (autoCutRunning) return;
		const visuals = autoCutVisualAssets.filter((a) => selectedAutoCutVisualIds.includes(a.id));
		if (visuals.length === 0) return;
		const audioAsset = selectedAutoCutAudioId
			? autoCutAudioAssets.find((a) => a.id === selectedAutoCutAudioId) ?? null
			: null;

		autoCutRunning = true;
		autoCutError = null;
		autoCutResult = null;
		const projectId = activeProjectId || 'proj-creator-launch';

		let cursor = 0;
		const videoClips = visuals.map((asset, idx) => {
			const dur =
				asset.kind === 'video' && asset.durationSeconds && asset.durationSeconds >= 0.5
					? Math.min(asset.durationSeconds, 60)
					: autoCutClipSec;
			const clip = {
				id: `ac-v-${idx + 1}`,
				label: assetDisplayName(asset).slice(0, 120),
				sourcePath: asset.outputPath,
				kind: asset.kind === 'video' ? ('video' as const) : ('image' as const),
				startSeconds: cursor,
				durationSeconds: dur,
				transitionIn: idx === 0 ? 'cut' : autoCutTransition,
				caption: ''
			};
			cursor += dur;
			return clip;
		});

		const totalDuration = Math.max(2, cursor);
		const audioClips = audioAsset
			? [
					{
						id: 'ac-a-1',
						bus: 'music' as const,
						label: assetDisplayName(audioAsset).slice(0, 120),
						sourcePath: audioAsset.outputPath,
						startSeconds: 0,
						durationSeconds: totalDuration,
						gainDb: 0,
						fadeInSeconds: 0.3,
						fadeOutSeconds: 0.6,
						muted: false
					}
				]
			: [];

		try {
			const res = await fetch('/api/timeline', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId,
					runMasterQc: true,
					timeline: {
						id: `tl-${projectId}`,
						projectId,
						bpm: 118,
						fps: 30,
						width: 1280,
						height: 720,
						targetLufs: -14,
						videoClips,
						audioClips,
						lastMasterPath: null,
						updatedAt: new Date().toISOString()
					}
				})
			}).then((r) => r.json());

			const receiptObj = (res?.receipt && typeof res.receipt === 'object' ? res.receipt : null) as Record<string, unknown> | null;
			const timelineObj = (res?.timeline && typeof res.timeline === 'object' ? res.timeline : null) as Record<string, unknown> | null;
			const outPath = String(
				receiptObj?.outputPath ?? timelineObj?.lastMasterPath ?? res?.outputPath ?? res?.masterPath ?? ''
			).trim();
			const durSec =
				typeof receiptObj?.durationSeconds === 'number'
					? receiptObj.durationSeconds
					: typeof res?.durationSeconds === 'number'
						? res.durationSeconds
						: totalDuration;
			if (res?.ok && outPath) {
				if (timelineObj?.projectId === projectId && receiptObj?.projectId === projectId) {
					onMasterRendered?.(res);
				}
				autoCutResult = {
					outputPath: outPath,
					audioProxyPath: typeof receiptObj?.audioProxyPath === 'string' ? receiptObj.audioProxyPath : typeof res.audioProxyPath === 'string' ? res.audioProxyPath : null,
					peaksPath: typeof receiptObj?.peaksPath === 'string' ? receiptObj.peaksPath : typeof res.peaksPath === 'string' ? res.peaksPath : null,
					durationSeconds: durSec,
					clipCount: visuals.length
				};
				onAssetGenerated?.({
					id: `autocut-${Date.now()}`,
					projectId,
					sceneId: activeSceneId || 'sc-01-music-video',
					kind: 'video',
					engine: 'timeline-master',
					prompt: `Auto-Cut Master (${visuals.length} clips · ${durSec.toFixed(0)}s)`,
					outputPath: outPath,
					sha256: typeof receiptObj?.sha256 === 'string' ? receiptObj.sha256 : typeof res.sha256 === 'string' ? res.sha256 : '',
					durationSeconds: durSec,
					elapsedSeconds: typeof receiptObj?.elapsedSeconds === 'number' ? receiptObj.elapsedSeconds : typeof res.elapsedSeconds === 'number' ? res.elapsedSeconds : 0,
					createdAt: new Date().toISOString(),
					hearted: true,
					meta: {
						clipCount: visuals.length,
						transition: autoCutTransition
					}
				});
			} else {
				autoCutError = String(res?.error || 'Could not assemble and master the selected clips.');
			}
		} catch (err) {
			autoCutError = err instanceof Error ? err.message : 'Auto-cut render failed.';
		} finally {
			// Inline assembly can save the timeline before encoding fails.
			if (autoCutError) onAutoCutFailure?.(projectId);
			autoCutRunning = false;
		}
	}

	async function runDirectMediaSync() {
		if (!cubiDomain) {
			onOpenConnectSite();
			return;
		}
		const chosen = matchingSyncAssets.filter((a) => selectedSyncAssetIds.includes(a.id));
		if (chosen.length === 0) {
			return;
		}
		const siteUrl = `https://${cubiDomain}`;
		const ownerEmail = cubiEmail?.trim().toLowerCase() || '';
		if (!ownerEmail || !ownerEmail.includes('@')) {
			onOpenConnectSite();
			return;
		}
		const defaultSoloAllocations = [
			{
				creatorEmail: ownerEmail,
				creatorName: ownerEmail.split('@')[0] || 'Creator',
				role: 'primary' as const,
				percentage: 100,
				basisPoints: 10_000
			}
		];
		const colTitle = syncCollectionTitle.trim();
		const colSlug = colTitle ? slugifyCollection(colTitle) : undefined;
		const items: DirectMediaSyncItem[] = chosen.map((a) => ({
			assetId: a.id,
			title: assetDisplayName(a),
			status: 'pending'
		}));

		directSyncJob = {
			domain: cubiDomain,
			collectionTitle: colTitle,
			status: 'running',
			detail: `Publishing ${items.length} ${items.length === 1 ? 'file' : 'files'} to OCME & ${cubiDomain} (100% ${ownerEmail})…`,
			items,
			showrunnerCount: selectedShowrunnerDids.length,
			liveUrl: siteUrl
		};

		const syncedDids: string[] = [];
		let failures = 0;

		// Ensure the operator's currently connected Cubi origin is registered as trusted for the Keychain JWT
		await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'trust_paired_site', siteUrl })
		}).catch(() => {});

		// Resolve dev vs prod OCME RIC Gateway from active control plane (so dev .link domains hit gateway-dev.theric.link)
		let explicitGatewayUrl: string | undefined;
		try {
			const stateRes = await fetch('/api/plugins/cubicube-manager/state').then((r) => r.json());
			const cpUrl = String(stateRes?.state?.controlPlaneUrl ?? '');
			if (cpUrl.includes('dev.cubicube.com') || cubiDomain.toLowerCase().endsWith('.cubicubes.ai')) {
				explicitGatewayUrl = 'https://gateway-dev.theric.link';
			}
		} catch {
			// fall back to server-side resolveOcmeGatewayUrl
		}

		for (let i = 0; i < chosen.length; i++) {
			const asset = chosen[i];
			directSyncJob = {
				...directSyncJob,
				detail: `Uploading & registering ${i + 1}/${chosen.length}: ${items[i].title}…`,
				items: directSyncJob.items.map((it, idx) =>
					idx === i ? { ...it, status: 'uploading' } : it
				)
			};
			try {
				const res = await fetch('/api/publish/cubi', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						action: 'ocme_upload_publish',
						siteUrl,
						...(explicitGatewayUrl ? { gatewayUrl: explicitGatewayUrl } : {}),
						localFilePath: asset.outputPath,
						title: items[i].title,
						description: asset.prompt || items[i].title,
						genre: asset.kind === 'audio' || asset.kind === 'voice' ? 'audio_release' : 'music_video',
						keywords: ['open-creator-studio', 'ocme'],
						allocations: defaultSoloAllocations,
						...(colTitle ? { collectionTitle: colTitle, collectionSlug: colSlug } : {}),
						syncManifest: true,
						projectId: asset.projectId
					})
				}).then((r) => r.json());
				if (res?.ok) {
					const did = typeof res.contentDid === 'string' ? res.contentDid : undefined;
					if (did) syncedDids.push(did);
					directSyncJob = {
						...directSyncJob,
						items: directSyncJob.items.map((it, idx) =>
							idx === i ? { ...it, status: 'synced', contentDid: did } : it
						)
					};
				} else {
					failures++;
					directSyncJob = {
						...directSyncJob,
						items: directSyncJob.items.map((it, idx) =>
							idx === i ? { ...it, status: 'failed', error: res?.error || 'Upload failed' } : it
						)
					};
				}
			} catch (err) {
				failures++;
				directSyncJob = {
					...directSyncJob,
					items: directSyncJob.items.map((it, idx) =>
						idx === i
							? { ...it, status: 'failed', error: err instanceof Error ? err.message : 'Network error' }
							: it
					)
				};
			}
		}

		// Optional Showrunner fan-out (zero media byte re-uploads)
		let showrunnerDispatch: BatchShowrunnersDispatchOutcome | null = null;
		if (syncedDids.length > 0 && selectedShowrunnerDids.length > 0) {
			directSyncJob = {
				...directSyncJob,
				detail: `Publishing to ${selectedShowrunnerDids.length} Showrunner channel(s)…`
			};
			showrunnerDispatch = await dispatchBatchPublishShowrunners({
				siteUrl,
				contentDids: syncedDids,
				siteDids: selectedShowrunnerDids,
				mode: 'publish'
			});
		}

		const outcome = summarizeDirectMediaSyncOutcome({
			totalChosen: chosen.length,
			uploadFailures: failures,
			cubiDomain,
			selectedShowrunnerCount: selectedShowrunnerDids.length,
			firstUploadError: directSyncJob.items.find((it) => it.error)?.error,
			showrunnerDispatch
		});
		directSyncJob = {
			...directSyncJob,
			status: outcome.status,
			detail: outcome.detail,
			...(outcome.error ? { error: outcome.error } : {})
		};
	}

	function mediaUrlForPath(outputPath: string): string {
		return `/api/media?path=${encodeURIComponent(outputPath)}`;
	}

	async function loadGenReadiness() {
		try {
			const tbRes = await fetch('/api/toolbox').then((r) => r.json()).catch(() => null);
			const readyNames: string[] = [];
			const caps = Array.isArray(tbRes?.capabilities)
				? (tbRes.capabilities as Array<{
						id?: string;
						name?: string;
						ready?: boolean;
						binaryReady?: boolean;
						modelsReady?: boolean;
					}>)
				: [];
			for (const c of caps) {
				if (c.ready || (c.binaryReady && c.modelsReady)) {
					readyNames.push(c.name || c.id || 'Local Model');
				}
			}
			genLocalReadyNames = readyNames;
			genLocalReadyCount = readyNames.length;
			genReadinessLoaded = true;
		} catch {
			genReadinessLoaded = true;
		}
	}

	async function runDirectLocalGeneration(userPrompt: string) {
		if (directGenRunning) return;
		directGenRunning = true;
		directGenError = null;
		const projectId = activeProjectId || 'proj-creator-launch';

		const action =
			directGenKind === 'audio'
				? 'generate_audio'
				: directGenKind === 'video'
					? 'generate_video'
					: 'generate_image';
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action,
					projectId,
					...(activeSceneId ? { sceneId: activeSceneId } : {}),
					prompt: userPrompt,
					...(directGenKind === 'audio' ? { bpm: 118, durationSeconds: 5 } : {}),
					preferOpenModel: true
				})
			}).then((r) => r.json());
			if (res?.ok && res.asset) {
				const asset = res.asset as LocalAssetRecord;
				directGenResults = [asset, ...directGenResults];
				onAssetGenerated?.(asset);
				if (!assetsTrayOpen) {
					onToggleAssetsTray();
				}
			} else {
				directGenError = res?.error || `Could not generate ${directGenKind} take.`;
			}
		} catch (err) {
			directGenError = err instanceof Error ? err.message : 'Local generation failed.';
		} finally {
			directGenRunning = false;
		}
	}

	async function submitDraft() {
		if (isMediaSyncPreset && selectedSyncAssetIds.length > 0) {
			await runDirectMediaSync();
			return;
		}
		const text = draft.trim();
		if (!text || sending || directGenRunning) return;
		if (activePresetId === 'customize-cubicube') {
			draft = '';
			await runDirectPegasusCustomization(text);
			return;
		}
		if (isGeneratePreset) {
			if (directGenKind === 'cloud') return;
			draft = '';
			await runDirectLocalGeneration(text);
			return;
		}
		draft = '';
		await onSend(text);
	}

	function handleKeydown(event: KeyboardEvent) {
		if (isGeneratePreset && directGenKind === 'cloud') return;
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			void submitDraft();
		}
	}

	async function handleChoice(choiceId: string, optionId: string) {
		if (busyChoiceId) return;
		busyChoiceId = choiceId;
		try {
			await onAnswerChoice(choiceId, optionId);
		} finally {
			busyChoiceId = null;
		}
	}

	function selectPreset(preset: WorkflowPreset) {
		activePresetId = preset.id;
		customPromptOpen = false;
		draft = '';
		onRevealTools(preset.revealTools);
		if (preset.id === 'upload-videos-showrunner' || preset.id === 'upload-album') {
			const desiredKind = preset.id === 'upload-videos-showrunner' ? 'video' : 'audio';
			const filtered = localAssets.filter(
				(a) => a.kind === desiredKind || (desiredKind === 'audio' && a.kind === 'voice')
			);
			const initial = filtered.length > 0 ? filtered : localAssets;
			selectedSyncAssetIds = initial.map((a) => a.id);
			selectedShowrunnerDids = [];
			void loadShowrunnersForSync();
		} else if (preset.id === 'send-collection-showrunners') {
			selectedCloudReleaseDids = [];
			selectedShowrunnerDids = [];
			cloudReleaseSearch = '';
			cloudShowrunnerSearch = '';
			cloudReleaseVisibleLimit = 25;
			void loadCloudCatalogForShowrunners();
		} else if (preset.id === 'auto-edit-cut') {
			autoCutError = null;
			autoCutResult = null;
			const videos = localAssets.filter((a) => a.kind === 'video');
			const visuals = videos.length > 0 ? videos : localAssets.filter((a) => a.kind === 'image');
			selectedAutoCutVisualIds = visuals.slice(0, 3).map((a) => a.id);
			const firstAudio = localAssets.find((a) => a.kind === 'audio' || a.kind === 'voice') ?? null;
			selectedAutoCutAudioId = firstAudio ? firstAudio.id : null;
		} else if (preset.id === 'customize-cubicube' || preset.id === 'generate-new-media') {
			if (preset.id === 'generate-new-media') {
				directGenKind = 'image';
				void loadGenReadiness();
			}
			queueMicrotask(() => promptTextareaEl?.focus());
		}
	}

	function returnToAllWorkflows() {
		activePresetId = null;
		customPromptOpen = false;
		draft = '';
	}

	function triggerPresetAction(preset: WorkflowPreset) {
		if (preset.primaryAction === 'folder') {
			folderInputEl?.click();
		} else if (preset.primaryAction === 'files') {
			multiFileInputEl?.click();
		} else if (preset.primaryAction === 'single-audio') {
			singleAudioInputEl?.click();
		} else if (preset.primaryAction === 'single-video') {
			singleVideoInputEl?.click();
		} else if (preset.primaryAction === 'open-tool' && preset.primaryToolId) {
			onOpenTool(preset.primaryToolId);
		} else {
			promptTextareaEl?.focus();
		}
	}

	function handleFileInputChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		if (input.files && input.files.length > 0) {
			void onImportFiles(input.files);
		}
		input.value = '';
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragActive = false;
		const files = e.dataTransfer?.files;
		if (files && files.length > 0) {
			void onImportFiles(files);
		}
	}

	function extractSiteLinks(text: string): Array<{ url: string; label: string }> {
		const matches = text.match(/https:\/\/[^\s)<>"']+/gi) ?? [];
		const seen = new Set<string>();
		const out: Array<{ url: string; label: string }> = [];
		for (const raw of matches) {
			const cleaned = raw.replace(/[.,;:!?]+$/, '');
			if (seen.has(cleaned)) continue;
			try {
				const parsed = new URL(cleaned);
				const host = parsed.host.toLowerCase();
				const isSiteLink =
					host.endsWith('.link') ||
					host.endsWith('.cubicubes.ai') ||
					host.endsWith('.workers.dev') ||
					host.endsWith('.pages.dev') ||
					(cubiDomain ? host === cubiDomain.toLowerCase() : false);
				if (!isSiteLink) continue;
				seen.add(cleaned);
				out.push({
					url: cleaned,
					label:
						host.includes('preview') || host.endsWith('.workers.dev') || host.endsWith('.pages.dev')
							? `Open Preview · ${parsed.host}`
							: `Open ${parsed.host}`
				});
			} catch {
				// ignore malformed URL
			}
		}
		return out.slice(0, 3);
	}

	function isCubiBuildTurn(turn: ActiveTurnState | null): boolean {
		if (!turn) return false;
		const detail = `${turn.detail ?? ''} ${turn.steps.map((s) => `${s.name} ${s.summary ?? ''}`).join(' ')}`.toLowerCase();
		return detail.includes('cubi_code') || detail.includes('cubicube_deploy') || detail.includes('cubicode');
	}

	function buildStageProgress(turn: ActiveTurnState): number {
		const names = turn.steps.map((s) => s.name.toLowerCase());
		if (names.some((n) => n.includes('promote') || n.includes('deploy'))) return 4;
		if (names.some((n) => n.includes('push_preview') || n.includes('preview'))) return 3;
		if (names.some((n) => n.includes('validate'))) return 2;
		if (names.some((n) => n.includes('pull') || n.includes('status'))) return 1;
		return 0;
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
		const mapped = HUMAN_APPROVAL_COPY[actionName];
		if (mapped) return mapped;
		const cleanTitle = actionName
			.replace(/^(studio_|cubi_code_|cubicube_)/, '')
			.replace(/_/g, ' ')
			.replace(/\b\w/g, (c) => c.toUpperCase());
		const cleanBody = rawSummary.replace(new RegExp(`^${actionName}:\\s*`, 'i'), '').trim();
		return {
			title: cleanTitle || 'Confirm Action',
			body: cleanBody || 'Confirm that you want Studio to run this step.'
		};
	}

	function formatTime(iso?: string): string {
		if (!iso) return '';
		try {
			return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
		} catch {
			return '';
		}
	}

	$effect(() => {
		const count = messages.length;
		if (count > 0 && scrollContainer) {
			scrollContainer.scrollTop = scrollContainer.scrollHeight;
		}
	});
</script>

<div
	data-testid="blank-canvas-workflow"
	role="region"
	aria-label="Workflow Canvas"
	ondragover={(e) => {
		e.preventDefault();
		dragActive = true;
	}}
	ondragleave={() => (dragActive = false)}
	ondrop={handleDrop}
	class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-[#060606] text-white"
>
	<!-- Hidden Local File / Folder Pickers (100% local, zero OCME publish) -->
	<input
		bind:this={multiFileInputEl}
		type="file"
		multiple
		accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,.mov,.wav,.m4a,.mp3,.flac"
		onchange={handleFileInputChange}
		class="sr-only"
	/>
	<input
		bind:this={folderInputEl}
		type="file"
		multiple
		webkitdirectory
		onchange={handleFileInputChange}
		class="sr-only"
	/>
	<input
		bind:this={singleAudioInputEl}
		type="file"
		accept=".wav,.m4a,.mp3,.flac"
		onchange={handleFileInputChange}
		class="sr-only"
	/>
	<input
		bind:this={singleVideoInputEl}
		type="file"
		accept=".mp4,.webm,.mov"
		onchange={handleFileInputChange}
		class="sr-only"
	/>

	<!-- Drag Overlay -->
	{#if dragActive}
		<div class="pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center border border-dashed border-white bg-[#060606]/95 px-6 text-center">
			<p class="bc-caption text-white">Drop files or a folder into this workflow</p>
			<p class="mt-2 text-[13px] text-[#737373]">
				Import videos, audio and images into the active project on this computer.
			</p>
		</div>
	{/if}

	<!-- Hidden Audio Preview Player for Inline Soundtrack & Track Audition -->
	<audio
		bind:this={previewAudioEl}
		onended={() => (playingAudioId = null)}
		onpause={() => {
			if (previewAudioEl?.paused) playingAudioId = null;
		}}
		class="sr-only"
	></audio>

	<!-- Minimal Command Strip (Top-Right: Domain Switcher + Assets Tab + Command) -->
	<div class="flex h-12 shrink-0 items-center justify-between px-6">
		<div class="flex items-center gap-4">
			{#if !sidebarOpen}
				<button
					type="button"
					onclick={onToggleSidebar}
					aria-label="Open sidebar"
					class="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373] transition-colors hover:text-white"
				>
					<span>☰ Menu</span>
					{#if activeTasksCount > 0}
						<span class="inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[9px] text-amber-300">
							<span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" aria-hidden="true"></span>
							{activeTasksCount}
						</span>
					{/if}
				</button>
			{/if}
			{#if controlState.actor !== 'you' || controlState.paused}
				<div
					data-testid="topbar-control-pill"
					class="inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.08em] {controlState.paused
						? 'border-[#2a2a2a] bg-[#0e0e0e] text-[#a3a3a3]'
						: controlState.actor === 'external-mcp'
							? 'border-sky-400/50 bg-sky-500/10 text-sky-200'
							: 'border-[#22c55e]/50 bg-[#22c55e]/10 text-[#4ade80]'}"
				>
					<span
						class="h-1.5 w-1.5 rounded-full {controlState.paused
							? 'bg-[#737373]'
							: controlState.actor === 'external-mcp'
								? 'animate-pulse bg-sky-400'
								: 'animate-pulse bg-[#22c55e]'}"
						aria-hidden="true"
					></span>
					<span>
						{controlState.paused
							? 'Agent Paused'
							: controlState.actor === 'external-mcp'
								? 'External Agent in Control'
								: `${controlState.label} in Control`}
					</span>
					{#if controlState.paused}
						<button
							type="button"
							onclick={() => onResumeAgent?.()}
							class="ml-1 text-white underline-offset-2 hover:underline"
						>
							Resume
						</button>
					{:else}
						<button
							type="button"
							onclick={() => onTakeControl?.()}
							class="ml-1 text-amber-200 underline-offset-2 hover:text-white hover:underline"
						>
							Pause
						</button>
					{/if}
				</div>
			{/if}
		</div>
		<div class="flex items-center gap-4">
			<!-- Domain Switcher Pill -->
			<div class="relative">
				{#if fleetDomains.length > 0 && cubiDomain}
					<button
						type="button"
						data-testid="top-domain-switcher-btn"
						aria-expanded={domainMenuOpen}
						onclick={() => (domainMenuOpen = !domainMenuOpen)}
						class="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 font-mono text-[10px] tracking-[0.04em] text-[#d4d4d8] transition-colors hover:border-white/25 hover:text-white"
					>
						<span
							class="h-1.5 w-1.5 shrink-0 rounded-full {cubiConnected
								? 'bg-[#22c55e]'
								: cubiOffline
									? 'bg-amber-400'
									: 'bg-[#737373]'}"
							aria-hidden="true"
						></span>
						<span class="max-w-[180px] truncate">{cubiDomain}</span>
						<span class="text-[#737373]" aria-hidden="true">▾</span>
					</button>
					{#if domainMenuOpen}
						<button
							type="button"
							aria-label="Close domain menu"
							onclick={() => (domainMenuOpen = false)}
							class="fixed inset-0 z-30 cursor-default"
						></button>
						<div
							data-testid="top-domain-switcher-menu"
							class="absolute right-0 z-40 mt-2 w-72 border border-[#242424] bg-[#0e0e0e] p-1.5 shadow-2xl"
						>
							<div class="flex items-center justify-between px-2.5 py-1.5 font-mono text-[9px] uppercase tracking-[0.08em] text-[#737373]">
								<span>Your Cubi Domains ({fleetDomains.length})</span>
							</div>
							<div class="max-h-60 overflow-y-auto">
								{#each fleetDomains as dom (dom.origin)}
									{const isCurrent = $derived(dom.domainName.toLowerCase() === cubiDomain?.toLowerCase())}
									<button
										type="button"
										onclick={() => void handleSwitchDomain(dom.origin)}
										class="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[11.5px] transition-colors {isCurrent
											? 'bg-white/10 text-white'
											: 'text-[#b4b4bb] hover:bg-white/[0.05] hover:text-white'}"
									>
										<span class="flex min-w-0 items-center gap-2">
											<span
												class="h-1.5 w-1.5 shrink-0 rounded-full {dom.readinessStatus === 'healthy'
													? 'bg-[#22c55e]'
													: 'bg-[#52525b]'}"
												aria-hidden="true"
											></span>
											<span class="truncate">{dom.domainName}</span>
										</span>
										{#if isCurrent}
											<span class="shrink-0 font-mono text-[9px] uppercase text-[#a1a1aa]">Active</span>
										{/if}
									</button>
								{/each}
							</div>
							<div class="mt-1 border-t border-[#1e1e1e] pt-1">
								<button
									type="button"
									onclick={() => {
										domainMenuOpen = false;
										onOpenConnectSite();
									}}
									class="w-full px-2.5 py-1.5 text-left font-mono text-[10px] uppercase tracking-[0.06em] text-[#9a9a9a] transition-colors hover:bg-white/[0.05] hover:text-white"
								>
									Sync / Manage Domains…
								</button>
							</div>
						</div>
					{/if}
				{:else}
					<button
						type="button"
						data-testid="top-domain-switcher-btn"
						onclick={onOpenConnectSite}
						class="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3 py-1 font-mono text-[10px] tracking-[0.04em] text-[#a1a1aa] transition-colors hover:border-white/25 hover:text-white"
					>
						<span
							class="h-1.5 w-1.5 shrink-0 rounded-full {cubiConnected
								? 'bg-[#22c55e]'
								: cubiOffline
									? 'bg-amber-400'
									: 'bg-[#737373]'}"
							aria-hidden="true"
						></span>
						<span class="max-w-[180px] truncate">{cubiDomain ? `${cubiDomain} · Sync` : 'Sync Domains'}</span>
					</button>
				{/if}
			</div>
			<span class="h-3 w-px bg-[#222222]" aria-hidden="true"></span>
			<button
				type="button"
				data-testid="top-assets-tray-btn"
				aria-expanded={assetsTrayOpen}
				onclick={onToggleAssetsTray}
				class="font-mono text-[11px] uppercase tracking-[0.1em] transition-colors {assetsTrayOpen
					? 'text-white'
					: 'text-[#737373] hover:text-white'}"
			>
				Assets · {localAssets.length}
			</button>
			<span class="h-3 w-px bg-[#222222]" aria-hidden="true"></span>
			<button
				type="button"
				onclick={onOpenPalette}
				class="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373] transition-colors hover:text-white"
			>
				Command · ⌘K
			</button>
		</div>
	</div>

	<!-- Centered Single-Column Editorial Chat Canvas -->
	<main bind:this={scrollContainer} class="min-h-0 flex-1 overflow-y-auto px-6">
		<div
			class="mx-auto w-full {showLaunch
				? 'max-w-[1150px] pt-2 pb-10'
				: 'max-w-[820px] pt-6 pb-20 sm:pt-10'}"
		>
			{#if isEmptyCanvas}
				{#if !showLaunch}
					<header class="space-y-3">
						<span class="sr-only" data-testid="blank-canvas-headline">{STUDIO_DISPLAY_NAME}</span>
						<p class="bc-caption">{activePreset?.category ?? 'Agent'} · Workflow</p>
						<h2 class="font-[var(--font-display)] text-[clamp(1.65rem,3.2vw,2.25rem)] font-semibold tracking-[-0.03em] text-white">
							{activePreset?.title ?? 'Ask Your Studio Agent'}
						</h2>
						<p class="max-w-[64ch] text-[14px] leading-relaxed text-[#a1a1aa]">
							{activePreset?.description ?? 'Tell your agent what you want to create, edit, master, or publish.'}
						</p>
					</header>
				{/if}

				{#if notice}
					<div
						class="mt-6 border border-[#262626] bg-[#0e0e0e] px-4 py-3 font-mono text-[11px] {notice.tone === 'error'
							? 'text-amber-200'
							: 'text-[#4ade80]'}"
					>
						{notice.text}
					</div>
				{/if}

				{#if importProgress}
					<div class="mt-6 border border-[#222222] bg-[#0e0e0e] px-4 py-2.5 font-mono text-[11px] text-white">
						{importProgress}
					</div>
				{/if}

				{#if showLaunch}
					<StudioLaunch
						presets={WORKFLOW_PRESETS}
						projectTitle={activeProjectTitle}
						{projectsLoading}
						importing={importingFiles}
						onEditor={() => onOpenTool('editor')}
						onSong={() => onOpenTool('create-song')}
						onProjects={() => onOpenTool('projects')}
						onImport={() => multiFileInputEl?.click()}
						onAsk={() => {
							customPromptOpen = true;
							queueMicrotask(() => promptTextareaEl?.focus());
						}}
						onConnectAgent={onOpenConnectAgent}
						onPreset={selectPreset}
					>
						{#key activeProjectId}
							{const project = $derived(activeProjectId)}
							<LocalProjectBrief
								projectTitle={project ? activeProjectTitle : null}
								selected={project ? projectBriefs.get(project) : undefined}
								onChoose={(cut) => {
									if (!project) return;
									if (cut) projectBriefs.set(project, cut);
									else projectBriefs.delete(project);
								}}
								onEditor={() => onOpenTool('editor')}
								onProjects={() => onOpenTool('projects')}
							/>
						{/key}
					</StudioLaunch>
				{:else}
					<!-- Selected Workflow / Custom Prompt Interface -->
					<div class="mt-8 space-y-5">
						<div class="flex items-center justify-between gap-3">
							<button
								type="button"
								data-testid="back-to-workflows-btn"
								onclick={returnToAllWorkflows}
								class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
							>
								← All Workflows
							</button>
							<button
								type="button"
								onclick={onToggleAssetsTray}
								class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white"
							>
								{localAssets.length} Local {localAssets.length === 1 ? 'File' : 'Files'} →
							</button>
						</div>

						{#if showPromptComposer}
							<form
								onsubmit={(e) => {
									e.preventDefault();
									void submitDraft();
								}}
								class="space-y-4"
							>
								<div class="border border-[#222222] bg-[#0e0e0e] transition-colors focus-within:border-white">
									<textarea
										bind:this={promptTextareaEl}
										maxlength={isGeneratePreset&&directGenKind==='cloud'?2000:undefined}
										bind:value={draft}
										onkeydown={handleKeydown}
										rows={3}
										placeholder={activePreset?.id === 'customize-cubicube'
											? `Describe what you want changed on ${cubiDomain || 'your CubiCube'} (e.g. headline, colors, layout)…`
											: isGeneratePreset
												? directGenKind === 'cloud'
													? 'Describe the shot you want to generate (e.g. slow push-in, rain on windows, neon reflections)…'
													: `Describe the ${directGenKind === 'audio' ? 'audio loop' : directGenKind === 'video' ? 'motion clip' : 'image'} you want to generate locally…`
												: 'Tell your agent what you want to create, edit, or publish…'}
										aria-label="Workflow prompt"
										data-testid="workflow-prompt-input"
										class="bc-body bc-no-ring block w-full resize-none border-0 bg-transparent px-5 py-4 text-white placeholder-[#525252]"
									></textarea>
									<div class="flex flex-wrap items-center justify-between gap-3 border-t border-[#181818] px-4 py-2.5">
										<div class="flex flex-wrap items-center gap-4">
											<button
												type="button"
												disabled={importingFiles}
												data-testid="workflow-add-files-btn"
												onclick={() => multiFileInputEl?.click()}
												class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white disabled:opacity-40"
											>
												+ Add Files
											</button>
											<button
												type="button"
												disabled={importingFiles}
												data-testid="workflow-open-folder-btn"
												onclick={() => folderInputEl?.click()}
												class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white disabled:opacity-40"
											>
												+ Open Folder
											</button>
											<span class="hidden font-mono text-[10px] uppercase tracking-[0.08em] text-[#525252] sm:inline">
												{isGeneratePreset&&directGenKind==='cloud'?'Review generation':'Local files · not published'}
											</span>
										</div>
										<button
											type="submit"
											hidden={isGeneratePreset && directGenKind==='cloud'}
											disabled={sending || directGenRunning || !draft.trim()}
											data-testid="workflow-send-btn"
											class="bc-pill-cta py-1.5 text-[12px]"
										>
											{sending || directGenRunning
												? 'Running…'
												: isGeneratePreset
													? 'Generate'
													: 'Start Task'}
										</button>
									</div>
								</div>
							</form>
						{/if}

						<!-- Active Pre-Made Workflow Strip (Revealed Tools + Direct Workflow Controls) -->
						{#if activePreset}
							<div
								data-testid="active-preset-bar"
								class="space-y-3 border border-[#222222] bg-[#0e0e0e] p-4"
							>
								<div class="flex flex-wrap items-center justify-between gap-3">
									<div>
										<p class="bc-caption text-white">
											{activePreset.title}{(activePreset.id === 'customize-cubicube' || isMediaSyncPreset) && cubiDomain ? ` · ${cubiDomain}` : ''}
										</p>
										<p class="mt-0.5 text-[12px] text-[#9a9a9a]">
											{#if activePreset.id === 'customize-cubicube'}
												Type what you want changed above and press Enter — Pegasus builds directly under your Sentinel account (no AI key needed).
											{:else if isMediaSyncPreset}
												Registers your selected files on OCME Cloud and publishes them to your connected CubiCube library (no AI key needed).
											{:else if isSendShowrunnerPreset}
												Pick existing OCME releases already on your Cubi and choose Showrunners — zero re-uploads and no AI key needed.
											{:else if isAutoCutPreset}
												Pick local video clips (or images) and an optional soundtrack to stitch and master into a BT.709 MP4 right here (no AI key needed).
											{:else if isGeneratePreset}
												Local generation stays on this computer. Review the cloud provider and inputs before generating.
											{:else}
												Open the dedicated workspace below, or add local files to get started.
											{/if}
										</p>
									</div>
									<div class="flex items-center gap-2">
										{#if activePreset.primaryAction !== 'prompt'}
											<button
												type="button"
												onclick={() => triggerPresetAction(activePreset)}
												class="{isMediaSyncPreset || isGeneratePreset || isSendShowrunnerPreset || isAutoCutPreset ? 'bc-pill-ghost' : 'bc-pill-cta'} py-1.5 text-[12px]"
											>
												{activePreset.primaryActionLabel}
											</button>
										{/if}
									</div>
								</div>

								{#if isAutoCutPreset}
									<div class="space-y-3 border-t border-[#181818] pt-3" data-testid="direct-autocut-panel">
										<div class="space-y-1.5">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													1. Pick Local Videos or Images ({selectedAutoCutVisualIds.length}/{autoCutVisualAssets.length})
												</span>
												<button
													type="button"
													onclick={() => multiFileInputEl?.click()}
													class="font-mono text-[10px] uppercase text-[#9a9a9a] hover:text-white"
												>
													+ Add Clips
												</button>
											</div>
											{#if autoCutVisualAssets.length > 0}
												<div class="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
													{#each autoCutVisualAssets as asset (asset.id)}
														{const checked = $derived(selectedAutoCutVisualIds.includes(asset.id))}
														<label
															class="flex cursor-pointer items-center justify-between gap-3 rounded-[8px] border px-2.5 py-2 text-[12px] transition-colors {checked
																? 'border-white/30 bg-white/[0.06] text-white'
																: 'border-[#1e1e1e] bg-[#060606] text-[#d4d4d4] hover:border-white/20'}"
														>
															<span class="flex min-w-0 items-center gap-3">
																<input
																	type="checkbox"
																	{checked}
																	onchange={() => toggleAutoCutVisual(asset.id)}
																	class="shrink-0 accent-white"
																/>
																<span class="relative h-11 w-20 shrink-0 overflow-hidden rounded-[5px] border border-white/10 bg-black">
																	{#if asset.kind === 'image'}
																		<img
																			src={mediaUrlForPath(asset.outputPath)}
																			alt=""
																			loading="lazy"
																			class="h-full w-full object-cover"
																		/>
																	{:else}
																		<video
																			src={`${mediaUrlForPath(asset.outputPath)}#t=0.5`}
																			muted
																			playsinline
																			preload="metadata"
																			class="h-full w-full object-cover"
																		></video>
																	{/if}
																</span>
																<span class="min-w-0">
																	<span class="block truncate font-medium text-white">
																		{assetDisplayName(asset)}
																	</span>
																	<span class="block font-mono text-[10px] text-[#737373]">
																		{asset.kind.toUpperCase()}{formatDurationShort(asset.durationSeconds) ? ` · ${formatDurationShort(asset.durationSeconds)}` : ''}
																	</span>
																</span>
															</span>
														</label>
													{/each}
												</div>
											{:else}
												<p class="font-mono text-[11px] text-[#737373]">
													No local videos or images yet — click + Add Clips or drop files onto the canvas.
												</p>
											{/if}
										</div>

										<div class="space-y-1.5">
											<div class="flex items-center justify-between gap-2">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													2. Soundtrack (Optional · Click ▶ to Preview)
												</span>
												{#if selectedAutoCutAudioId !== null}
													<button
														type="button"
														onclick={() => (selectedAutoCutAudioId = null)}
														class="font-mono text-[10px] uppercase text-[#737373] hover:text-white"
													>
														Clear Audio
													</button>
												{/if}
											</div>
											<div class="max-h-48 space-y-1 overflow-y-auto pr-0.5">
												<button
													type="button"
													onclick={() => (selectedAutoCutAudioId = null)}
													class="flex w-full items-center justify-between gap-2 rounded-[8px] border px-3 py-2 text-left text-[12px] transition-colors {selectedAutoCutAudioId === null
														? 'border-white/30 bg-white/[0.08] text-white'
														: 'border-[#1e1e1e] bg-[#060606] text-[#a3a3a3] hover:border-white/20 hover:text-white'}"
												>
													<span class="font-medium">No Extra Audio (keep clip audio)</span>
													{#if selectedAutoCutAudioId === null}
														<span class="font-mono text-[10px] uppercase text-white">Selected</span>
													{/if}
												</button>
												{#each autoCutAudioAssets as audio (audio.id)}
													{const active = $derived(selectedAutoCutAudioId === audio.id)}
													{const playing = $derived(playingAudioId === audio.id)}
													<div
														class="flex items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5 transition-colors {active
															? 'border-white/35 bg-white/[0.08] text-white'
															: 'border-[#1e1e1e] bg-[#060606] text-[#d4d4d4] hover:border-white/20'}"
													>
														<button
															type="button"
															aria-label={playing ? `Pause ${assetDisplayName(audio)}` : `Play ${assetDisplayName(audio)}`}
															onclick={(e) => toggleAudioPreview(audio, e)}
															class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] font-mono text-[10px] text-white transition-colors hover:border-white/40 hover:bg-white/15"
														>
															{playing ? '❚❚' : '▶'}
														</button>
														<button
															type="button"
															onclick={() => (selectedAutoCutAudioId = audio.id)}
															class="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-left"
														>
															<span class="truncate text-[12px] font-medium">
																{assetDisplayName(audio)}
															</span>
															<span class="shrink-0 font-mono text-[10px] text-[#737373]">
																{formatDurationShort(audio.durationSeconds) || 'AUDIO'}{active ? ' · ✓' : ''}
															</span>
														</button>
													</div>
												{/each}
											</div>
										</div>

										<div class="flex flex-wrap items-center justify-between gap-3 border-t border-[#181818] pt-3">
											<div class="flex flex-wrap items-center gap-2">
												<span class="font-mono text-[10px] uppercase text-[#737373]">Transition:</span>
												{#each ['fade', 'dissolve', 'cut'] as tr (tr)}
													<button
														type="button"
														onclick={() => (autoCutTransition = tr as 'fade' | 'dissolve' | 'cut')}
														class="border px-2 py-0.5 font-mono text-[10px] uppercase transition-colors {autoCutTransition === tr
															? 'border-white bg-white text-[#060606]'
															: 'border-[#262626] bg-[#060606] text-[#a3a3a3] hover:border-white hover:text-white'}"
													>
														{tr}
													</button>
												{/each}
											</div>
											<button
												type="button"
												disabled={autoCutRunning || selectedAutoCutVisualIds.length === 0}
												data-testid="direct-autocut-run-btn"
												onclick={() => void runDirectAutoCutMaster()}
												class="bc-pill-cta py-2 text-[12px] disabled:opacity-40"
											>
												{autoCutRunning
													? 'Mastering BT.709 Cut…'
													: `Assemble & Master Cut (${selectedAutoCutVisualIds.length} ${selectedAutoCutVisualIds.length === 1 ? 'Clip' : 'Clips'})`}
											</button>
										</div>

										{#if autoCutError}
											<div class="border border-amber-500/40 bg-[#060606] px-3.5 py-2.5 font-mono text-[11px] text-amber-200">
												{autoCutError}
											</div>
										{/if}

										{#if autoCutResult}
											<div class="space-y-3 border border-[#222222] bg-[#060606] p-3.5" data-testid="direct-autocut-preview">
												<div class="flex flex-wrap items-center justify-between gap-2">
													<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#4ade80]">
														✓ Mastered BT.709 Cut ({autoCutResult.clipCount} clips{autoCutResult.durationSeconds ? ` · ${autoCutResult.durationSeconds.toFixed(1)}s` : ''})
													</span>
													<button
														type="button"
														onclick={() => onOpenTool('editor')}
														class="font-mono text-[10px] uppercase text-[#9a9a9a] hover:text-white"
													>
														Fine-Tune in Timeline →
													</button>
												</div>
												<video
													src={mediaUrlForPath(autoCutResult.outputPath)}
													controls
													class="aspect-video w-full border border-[#181818] bg-black"
												>
													<track kind="captions" />
												</video>
												<div class="flex flex-wrap items-center justify-end gap-2">
													<button
														type="button"
														onclick={() => {
															const uploadPreset = WORKFLOW_PRESETS.find((p) => p.id === 'upload-videos-showrunner');
															if (uploadPreset) selectPreset(uploadPreset);
														}}
														class="bc-pill-cta py-1.5 text-[11px]"
													>
														Publish to Cubi / Showrunner →
													</button>
												</div>
											</div>
										{/if}
									</div>
								{/if}

								{#if isSendShowrunnerPreset}
									<div class="space-y-3 border-t border-[#181818] pt-3" data-testid="direct-showrunner-panel">
										{#if !cubiDomain}
											<div class="flex flex-wrap items-center justify-between gap-3 border border-[#1e1e1e] bg-[#060606] px-3.5 py-3">
												<span class="font-mono text-[11px] text-[#9a9a9a]">
													Connect your CubiCube first to load your existing OCME releases and Showrunners.
												</span>
												<button
													type="button"
													onclick={onOpenConnectSite}
													class="bc-pill-cta py-1.5 text-[11px]"
												>
													Connect Cubi
												</button>
											</div>
										{:else if cloudSnapshotLoading}
											<p class="font-mono text-[11px] text-[#9a9a9a]">
												Loading releases and Showrunners from {cubiDomain}…
											</p>
										{:else if cloudSnapshotError}
											<div class="space-y-2 border border-amber-500/40 bg-[#060606] px-3.5 py-2.5">
												<p class="font-mono text-[11px] text-amber-200">{cloudSnapshotError}</p>
												<button
													type="button"
													onclick={() => void loadCloudCatalogForShowrunners()}
													class="bc-pill-ghost py-1 text-[10px]"
												>
													Retry Sync
												</button>
											</div>
										{:else}
											{#if cloudSnapshotCollections.length > 0}
												<div class="space-y-1.5">
													<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
														Quick-Select Collection / Album
													</span>
													<div class="flex flex-wrap gap-1.5">
														{#each cloudSnapshotCollections as col (col.id)}
															<button
																type="button"
																onclick={() => {
																	if (col.releaseDids.length > 0) {
																		selectedCloudReleaseDids = [...new Set([...selectedCloudReleaseDids, ...col.releaseDids])];
																	}
																}}
																class="border border-[#262626] bg-[#060606] px-2.5 py-1 font-mono text-[10px] text-[#d4d4d4] hover:border-white hover:text-white"
															>
																+ {col.title}{col.releaseDids.length > 0 ? ` (${col.releaseDids.length})` : ''}
															</button>
														{/each}
													</div>
												</div>
											{/if}

											<div class="space-y-1.5">
												<div class="flex flex-wrap items-center justify-between gap-2">
													<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
														1. Pick Existing OCME Releases ({selectedCloudReleaseDids.length} selected · {cloudSnapshotReleases.length} loaded)
													</span>
													<div class="flex items-center gap-2">
														{#if selectedCloudReleaseDids.length > 0}
															<button
																type="button"
																onclick={() => (selectedCloudReleaseDids = [])}
																class="font-mono text-[10px] uppercase text-[#737373] hover:text-white"
															>
																Clear
															</button>
														{/if}
														<button
															type="button"
															onclick={() => void loadCloudCatalogForShowrunners()}
															class="font-mono text-[10px] uppercase text-[#737373] hover:text-white"
														>
															Refresh
														</button>
													</div>
												</div>
												<input
													type="search"
													bind:value={cloudReleaseSearch}
													placeholder="Filter your Cubi releases by title…"
													data-testid="direct-showrunner-release-search"
													class="bc-no-ring w-full border border-[#222222] bg-[#060606] px-3 py-1.5 text-[12px] text-white placeholder-[#525252] focus:border-white"
												/>
												{#if filteredCloudCatalogReleases.length > 0}
													<div class="max-h-44 space-y-1 overflow-y-auto">
														{#each filteredCloudCatalogReleases.slice(0, cloudReleaseVisibleLimit) as rel (rel.did)}
															{const checked = $derived(selectedCloudReleaseDids.includes(rel.did))}
															<label class="flex cursor-pointer items-center justify-between gap-2 border border-[#1e1e1e] bg-[#060606] px-3 py-2 text-[12px] text-[#d4d4d4] hover:border-[#333333]">
																<span class="flex min-w-0 items-center gap-2.5">
																	<input
																		type="checkbox"
																		{checked}
																		onchange={() => toggleCloudReleaseDid(rel.did)}
																		class="accent-white"
																	/>
																	<span class="truncate">{rel.title}</span>
																</span>
																{#if rel.mediaType}
																	<span class="shrink-0 font-mono text-[10px] uppercase text-[#737373]">
																		{rel.mediaType}
																	</span>
																{/if}
															</label>
														{/each}
														{#if cloudReleaseVisibleLimit < filteredCloudCatalogReleases.length}
															<button
																type="button"
																onclick={() => (cloudReleaseVisibleLimit += 25)}
																class="w-full border border-[#1e1e1e] bg-[#060606] py-1.5 font-mono text-[10px] uppercase text-[#737373] hover:border-white hover:text-white"
															>
																Show more ({filteredCloudCatalogReleases.length - cloudReleaseVisibleLimit} remaining)
															</button>
														{/if}
													</div>
												{:else}
													<p class="font-mono text-[11px] text-[#737373]">
														No matching releases found on {cubiDomain}.
													</p>
												{/if}
											</div>

											<div class="space-y-1.5">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													2. Choose Showrunners ({selectedShowrunnerDids.length} selected · {availableShowrunners.length} available)
												</span>
												{#if availableShowrunners.length > 6}
													<input
														type="search"
														bind:value={cloudShowrunnerSearch}
														placeholder="Filter Showrunners (e.g. AI Music Video Show)…"
														class="bc-no-ring w-full border border-[#222222] bg-[#060606] px-3 py-1.5 text-[12px] text-white placeholder-[#525252] focus:border-white"
													/>
												{/if}
												{#if filteredAvailableShowrunners.length > 0}
													<div class="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
														{#each filteredAvailableShowrunners as sr (sr.siteDid)}
															{const active = $derived(selectedShowrunnerDids.includes(sr.siteDid))}
															<button
																type="button"
																onclick={() => toggleSyncShowrunner(sr.siteDid)}
																class="border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.06em] transition-colors {active
																	? 'border-white bg-white text-[#060606]'
																	: 'border-[#262626] bg-[#060606] text-[#a3a3a3] hover:border-white hover:text-white'}"
															>
																{active ? '✓ ' : ''}{sr.name}
															</button>
														{/each}
													</div>
												{:else}
													<p class="font-mono text-[11px] text-[#737373]">
														No Showrunners found for this environment.
													</p>
												{/if}
											</div>

											<div class="flex flex-wrap items-center justify-end gap-2 pt-1">
												<button
													type="button"
													disabled={selectedCloudReleaseDids.length === 0 || selectedShowrunnerDids.length === 0}
													data-testid="direct-showrunner-send-btn"
													onclick={() => void runDirectSendToShowrunners()}
													class="bc-pill-cta py-2 text-[12px] disabled:opacity-40"
												>
													Send {selectedCloudReleaseDids.length} {selectedCloudReleaseDids.length === 1 ? 'Release' : 'Releases'} to {selectedShowrunnerDids.length} {selectedShowrunnerDids.length === 1 ? 'Showrunner' : 'Showrunners'}
												</button>
											</div>
										{/if}
									</div>
								{/if}

								{#if isGeneratePreset}
									<div class="space-y-3 border-t border-[#181818] pt-3" data-testid="direct-generate-panel">
										{#if genReadinessLoaded}
											<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
												<div class="flex flex-wrap items-center gap-1.5">
													<span class="rounded-full border border-white/15 bg-white/[0.06] px-2.5 py-0.5 font-mono text-[10px] text-white">
														Built-in FFmpeg · Ready ($0)
													</span>
													<span class="rounded-full border border-[#242424] bg-[#060606] px-2.5 py-0.5 font-mono text-[10px] text-[#a1a1aa]">
														Cloud Video · fal.ai / Vivix
													</span>
													<span class="rounded-full border border-[#242424] bg-[#060606] px-2.5 py-0.5 font-mono text-[10px] {genLocalReadyCount > 0 ? 'text-[#4ade80]' : 'text-[#8b8b94]'}">
														{genLocalReadyCount > 0
															? `Local Models · ${genLocalReadyCount} ready (${genLocalReadyNames.slice(0, 2).join(', ')})`
															: 'Local AI Weights · 0 installed'}
													</span>
												</div>
												<button
													type="button"
													onclick={() => onOpenTool('lab')}
													class="font-mono text-[10px] uppercase tracking-[0.06em] text-[#a1a1aa] hover:text-white"
												>
													Configure in Model Lab →
												</button>
											</div>
										{/if}
											<div class="flex flex-wrap items-center justify-between gap-2">
												<div class="flex flex-wrap items-center gap-1.5">
												{#each [
													{ id: 'image', label: 'Image (16:9)' },
													{ id: 'audio', label: 'Audio Loop (5s)' },
													{ id: 'video', label: 'Motion Clip' },
													{ id: 'cloud', label: 'Cloud video' }
												] as opt (opt.id)}
													<button
														type="button"
														onclick={() => (directGenKind = opt.id as DirectGenKind)}
														class="border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.08em] transition-colors {directGenKind === opt.id
															? 'border-white bg-white text-[#060606]'
															: 'border-[#262626] bg-[#060606] text-[#a3a3a3] hover:border-white hover:text-white'}"
													>
														{opt.label}
													</button>
												{/each}
											</div>
											{#if directGenRunning}
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#4ade80]">
													Generating locally…
												</span>
											{/if}
										</div>

										 {#if directGenKind==='cloud'}
										{#key activeProjectId}
											<CloudVideoPanel projectId={activeProjectId} sceneId={activeSceneId} projectAssets={localAssets} inline bind:prompt={draft} onReloadAll={onRefreshAssets}/>
										{/key}
										{/if}
										{#if directGenError}
											<div class="border border-amber-500/40 bg-[#060606] px-3.5 py-2.5 font-mono text-[11px] text-amber-200">
												{directGenError}
											</div>
										{/if}

										{#if directGenResults.length > 0}
											<div class="space-y-2.5 pt-1" data-testid="direct-generate-preview-area">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													Generated Preview ({directGenResults.length}) · Saved to Assets
												</span>
												<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
													{#each directGenResults as item (item.id)}
														<div class="space-y-2 border border-[#1e1e1e] bg-[#060606] p-3">
															{#if item.kind === 'image'}
																<img
																	src={mediaUrlForPath(item.outputPath)}
																	alt={item.prompt}
																	class="aspect-video w-full border border-[#181818] object-cover"
																/>
															{:else if item.kind === 'video'}
																<video
																	src={mediaUrlForPath(item.outputPath)}
																	controls
																	class="aspect-video w-full border border-[#181818] bg-black"
																>
																	<track kind="captions" />
																</video>
															{:else}
																<audio
																	src={mediaUrlForPath(item.outputPath)}
																	controls
																	class="w-full"
																></audio>
															{/if}
															<div class="flex items-center justify-between gap-2">
																<span class="truncate text-[11px] text-[#d4d4d4]">{item.prompt}</span>
																<span class="shrink-0 font-mono text-[9px] uppercase text-[#737373]">
																	{item.engine}
																</span>
															</div>
														</div>
													{/each}
												</div>
											</div>
										{/if}
									</div>
								{/if}

								{#if isMediaSyncPreset}
									<div class="space-y-3 border-t border-[#181818] pt-3" data-testid="direct-media-sync-setup">
										{#if matchingSyncAssets.length > 0}
											<div class="space-y-1.5">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													Select Local Files ({selectedSyncAssetIds.length}/{matchingSyncAssets.length})
												</span>
												<div class="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
													{#each matchingSyncAssets as asset (asset.id)}
														{const checked = $derived(selectedSyncAssetIds.includes(asset.id))}
														{const isAudioAsset = $derived(asset.kind === 'audio' || asset.kind === 'voice')}
														{const playing = $derived(playingAudioId === asset.id)}
														<div
															class="flex items-center justify-between gap-3 rounded-[8px] border px-2.5 py-2 text-[12px] transition-colors {checked
																? 'border-white/30 bg-white/[0.06] text-white'
																: 'border-[#1e1e1e] bg-[#060606] text-[#d4d4d4] hover:border-white/20'}"
														>
															<label class="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
																<input
																	type="checkbox"
																	{checked}
																	onchange={() => toggleSyncAsset(asset.id)}
																	class="shrink-0 accent-white"
																/>
																{#if isAudioAsset}
																	<button
																		type="button"
																		aria-label={playing ? `Pause ${assetDisplayName(asset)}` : `Play ${assetDisplayName(asset)}`}
																		onclick={(e) => toggleAudioPreview(asset, e)}
																		class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] font-mono text-[10px] text-white transition-colors hover:border-white/40 hover:bg-white/15"
																	>
																		{playing ? '❚❚' : '▶'}
																	</button>
																{:else}
																	<span class="relative h-11 w-20 shrink-0 overflow-hidden rounded-[5px] border border-white/10 bg-black">
																		{#if asset.kind === 'image'}
																			<img
																				src={mediaUrlForPath(asset.outputPath)}
																				alt=""
																				loading="lazy"
																				class="h-full w-full object-cover"
																			/>
																		{:else}
																			<video
																				src={`${mediaUrlForPath(asset.outputPath)}#t=0.5`}
																				muted
																				playsinline
																				preload="metadata"
																				class="h-full w-full object-cover"
																			></video>
																		{/if}
																	</span>
																{/if}
																<span class="min-w-0">
																	<span class="block truncate font-medium text-white">
																		{assetDisplayName(asset)}
																	</span>
																	<span class="block font-mono text-[10px] text-[#737373]">
																		{asset.kind.toUpperCase()}{formatDurationShort(asset.durationSeconds) ? ` · ${formatDurationShort(asset.durationSeconds)}` : ''}
																	</span>
																</span>
															</label>
														</div>
													{/each}
												</div>
											</div>
										{:else}
											<p class="font-mono text-[11px] text-[#737373]">
												No local files yet — click {activePreset.primaryActionLabel} above or drop files onto the canvas.
											</p>
										{/if}

										<div class="flex flex-wrap items-center justify-between gap-2 border border-[#1e1e1e] bg-[#060606] px-3 py-2">
											<span class="font-mono text-[10px] uppercase tracking-[0.06em] text-[#a3a3a3]">
												Ownership Split: <span class="text-white">100% You{cubiEmail ? ` (${cubiEmail})` : ''}</span>
											</span>
											<button
												type="button"
												onclick={() => onOpenTool('splits')}
												class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white"
											>
												Edit Splits →
											</button>
										</div>

										<div class="flex flex-wrap items-center gap-2">
											<input
												type="text"
												bind:value={syncCollectionTitle}
												placeholder={activePreset.id === 'upload-videos-showrunner'
													? 'Series or playlist name on your site (optional)'
													: 'Album or release title on your site (optional)'}
												data-testid="direct-sync-collection-input"
												class="bc-no-ring min-w-[200px] flex-1 border border-[#222222] bg-[#060606] px-3 py-2 text-[12px] text-white placeholder-[#525252] focus:border-white"
											/>
											<button
												type="button"
												disabled={selectedSyncAssetIds.length === 0}
												data-testid="direct-sync-run-btn"
												onclick={() => void runDirectMediaSync()}
												class="bc-pill-cta shrink-0 py-2 text-[12px] disabled:opacity-40"
											>
												{#if !cubiDomain || !cubiEmail}
													Connect Cubi to Publish
												{:else}
													Publish {selectedSyncAssetIds.length} {selectedSyncAssetIds.length === 1 ? 'File' : 'Files'} to {cubiDomain}
												{/if}
											</button>
										</div>

										<div class="space-y-1.5 border-t border-[#181818] pt-2.5">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
													Also Broadcast to Showrunners (e.g. AI Music Video Show)
												</span>
												{#if availableShowrunners.length === 0}
													<button
														type="button"
														onclick={cubiConnected ? () => void loadShowrunnersForSync() : onOpenConnectSite}
														class="font-mono text-[10px] uppercase tracking-[0.06em] text-[#a1a1aa] hover:text-white"
													>
														{loadingSyncShowrunners
															? 'Loading…'
															: cubiConnected
																? 'Refresh Channels'
																: 'Connect Cubi to Load Channels →'}
													</button>
												{/if}
											</div>
											{#if availableShowrunners.length > 0}
												<div class="flex flex-wrap gap-1.5">
													{#each availableShowrunners as sr (sr.siteDid)}
														{const active = $derived(selectedShowrunnerDids.includes(sr.siteDid))}
														<button
															type="button"
															onclick={() => toggleSyncShowrunner(sr.siteDid)}
															class="rounded-full border px-3 py-1 font-mono text-[10px] uppercase tracking-[0.05em] transition-colors {active
																? 'border-white bg-white text-[#060606]'
																: 'border-[#262626] bg-[#060606] text-[#a3a3a3] hover:border-white hover:text-white'}"
														>
															{active ? '✓ ' : ''}{sr.name}
														</button>
													{/each}
												</div>
											{:else if !loadingSyncShowrunners}
												<p class="font-mono text-[11px] text-[#63636b]">
													Connect your Cubi domain above to pick Showrunner broadcast channels in the same upload pass.
												</p>
											{/if}
										</div>
									</div>
								{/if}

								<div class="flex flex-wrap items-center justify-between gap-2 border-t border-[#181818] pt-3">
									<div class="flex flex-wrap items-center gap-2">
										<span class="font-mono text-[10px] uppercase tracking-[0.1em] text-[#525252]">
											Revealed UIs:
										</span>
										{#each activePreset.revealTools as toolId (toolId)}
											<button
												type="button"
												onclick={() =>
													toolId === 'assets' ? onToggleAssetsTray() : onOpenTool(toolId)}
												class="border border-[#262626] bg-[#060606] px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-[#d4d4d4] transition-colors hover:border-white hover:text-white"
											>
												{TOOL_LABELS[toolId] ?? toolId} →
											</button>
										{/each}
									</div>
									{#if !showPromptComposer}
										<button
											type="button"
											onclick={() => {
												customPromptOpen = true;
												if (!draft.trim()) draft = activePreset.starterPrompt;
												queueMicrotask(() => promptTextareaEl?.focus());
											}}
											class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white"
										>
											Or ask agent →
										</button>
									{/if}
								</div>
							</div>
						{/if}
					</div>
				{/if}
			{:else}
				<!-- Active Long-Form Editorial Workflow Thread -->
				<header class="mb-10 space-y-5">
					<div class="flex items-center justify-between gap-4">
						<div class="flex items-center gap-3">
							<button
								type="button"
								data-testid="workflow-back-new-task-btn"
								onclick={() => {
									directBuild = null;
									directSyncJob = null;
									onNewWorkflow?.();
								}}
								class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
							>
								← New Task
							</button>
							<span class="h-3 w-px bg-[#222222]" aria-hidden="true"></span>
							<p class="bc-caption">Task · {connected ? 'Live' : 'Local'}</p>
						</div>
						{#if localAssets.length > 0}
							<button
								type="button"
								onclick={onToggleAssetsTray}
								class="font-mono text-[11px] uppercase tracking-[0.08em] text-[#9a9a9a] hover:text-white"
							>
								{localAssets.length} Local Assets →
							</button>
						{/if}
					</div>
					<h1 class="bc-display text-[clamp(2rem,4vw,2.75rem)]">
						{#if messages.length > 0 || activeTurn}
							{workflowTitle}
						{:else if directBuild}
							Customize My Site
						{:else if directSyncJob}
							Publish &amp; Distribution
						{:else if pendingApprovals.length > 0}
							Action Confirmation
						{:else}
							{workflowTitle}
						{/if}
					</h1>
					<hr class="bc-hairline" />
				</header>

				<div class="space-y-10">
					{#if directSyncJob}
						<article class="space-y-5 border border-[#222222] bg-[#0e0e0e] p-6" data-testid="direct-media-sync-card">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div class="flex items-center gap-2.5">
									<span
										class="h-2 w-2 rounded-full {directSyncJob.status === 'completed'
											? 'bg-[#22c55e]'
											: directSyncJob.status === 'failed'
												? 'bg-amber-400'
												: 'animate-pulse bg-[#22c55e]'}"
										aria-hidden="true"
									></span>
									<span class="bc-caption text-white">
										Media Sync · {directSyncJob.domain}
										{directSyncJob.collectionTitle ? ` · ${directSyncJob.collectionTitle}` : ''}
									</span>
								</div>
								<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
									{directSyncJob.status}
								</span>
							</div>

							<p class="font-mono text-[12px] text-[#9a9a9a]">{directSyncJob.detail}</p>

							<ul class="space-y-1.5 border-t border-[#181818] pt-3">
								{#each directSyncJob.items as item (item.assetId)}
									<li class="flex items-center justify-between gap-3 border border-[#1a1a1a] bg-[#060606] px-3.5 py-2 font-mono text-[11px]">
										<span class="truncate text-[#e5e5e5]">{item.title}</span>
										<span
											class="shrink-0 uppercase {item.status === 'synced'
												? 'text-[#4ade80]'
												: item.status === 'failed'
													? 'text-amber-300'
													: 'text-[#737373]'}"
										>
											{item.status === 'synced'
												? '✓ Synced'
												: item.status === 'uploading'
													? 'Uploading…'
													: item.status === 'failed'
														? `Failed${item.error ? `: ${item.error.slice(0, 60)}` : ''}`
														: 'Queued'}
										</span>
									</li>
								{/each}
							</ul>

							{#if directSyncJob.error}
								<div class="border border-amber-500/40 bg-[#060606] px-4 py-3 font-mono text-[11px] text-amber-200">
									{directSyncJob.error}
								</div>
							{/if}

							<div class="flex flex-wrap items-center gap-3 pt-1">
								{#if directSyncJob.status === 'completed'}
									<a
										href={directSyncJob.liveUrl}
										target="_blank"
										rel="noopener noreferrer"
										class="bc-pill-cta inline-flex items-center gap-2 py-2 text-[12px]"
									>
										<span>Open {directSyncJob.domain}</span>
										<span aria-hidden="true">↗</span>
									</a>
								{/if}
								{#if directSyncJob.status === 'failed'}
									<button
										type="button"
										onclick={onOpenConnectSite}
										class="bc-pill-cta py-2 text-[12px]"
									>
										Check Cubi Connection
									</button>
								{/if}
								<button
									type="button"
									onclick={() => (directSyncJob = null)}
									class="bc-pill-ghost py-2 text-[12px]"
								>
									New Task
								</button>
							</div>
						</article>
					{/if}

					{#if directBuild}
						{const stage = $derived(mapPegasusStageIndex(directBuild.status))}
						<article class="space-y-5 border border-[#222222] bg-[#0e0e0e] p-6" data-testid="pegasus-direct-build-card">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div class="flex items-center gap-2.5">
									<span
										class="h-2 w-2 rounded-full {directBuild.status === 'completed'
											? 'bg-[#22c55e]'
											: directBuild.status === 'failed'
												? 'bg-amber-400'
												: 'animate-pulse bg-[#22c55e]'}"
										aria-hidden="true"
									></span>
									<span class="bc-caption text-white">
										Pegasus Build · {directBuild.domain}
									</span>
								</div>
								<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
									{directBuild.status}
								</span>
							</div>

							<p class="bc-body text-[#d4d4d4]">“{directBuild.prompt}”</p>

							<div class="grid grid-cols-4 gap-2">
								{#each ['Queued', 'Generating', 'Building', 'Live'] as phaseLabel, idx (phaseLabel)}
									<div class="space-y-1.5">
										<div
											class="h-1 w-full transition-colors {directBuild.status === 'failed'
												? 'bg-amber-500/40'
												: idx < stage
													? 'bg-[#22c55e]'
													: idx === stage && directBuild.status !== 'completed'
														? 'animate-pulse bg-white'
														: 'bg-[#222222]'}"
										></div>
										<span
											class="block font-mono text-[9px] uppercase tracking-[0.08em] {idx <= stage
												? 'text-white'
												: 'text-[#525252]'}"
										>
											{phaseLabel}
										</span>
									</div>
								{/each}
							</div>

							<p class="font-mono text-[12px] text-[#9a9a9a]">{directBuild.detail}</p>

							{#if directBuild.error}
								<div class="border border-amber-500/40 bg-[#060606] px-4 py-3 font-mono text-[11px] text-amber-200">
									{directBuild.error}
								</div>
							{/if}

							<div class="flex flex-wrap items-center gap-3 pt-1">
								{#if directBuild.status === 'completed'}
									<a
										href={directBuild.liveUrl}
										target="_blank"
										rel="noopener noreferrer"
										class="bc-pill-cta inline-flex items-center gap-2 py-2 text-[12px]"
									>
										<span>Open {directBuild.domain}</span>
										<span aria-hidden="true">↗</span>
									</a>
								{/if}
								{#if directBuild.status === 'failed'}
									<button
										type="button"
										onclick={onOpenConnectSite}
										class="bc-pill-cta py-2 text-[12px]"
									>
										Check Cubi Connection
									</button>
								{/if}
								<button
									type="button"
									onclick={() => (directBuild = null)}
									class="bc-pill-ghost py-2 text-[12px]"
								>
									New Task
								</button>
							</div>
						</article>
					{/if}

					{#each messages as msg (msg.id)}
						<article class="space-y-3 border-b border-[#181818] pb-8 last:border-b-0">
							<div class="flex items-center justify-between">
								<span class="bc-caption {msg.role === 'operator' ? 'text-white' : 'text-[#737373]'}">
									{msg.role === 'operator' ? 'You' : 'Studio Agent'}
								</span>
								{#if msg.timestamp}
									<span class="font-mono text-[10px] text-[#525252]">
										{formatTime(msg.timestamp)}
									</span>
								{/if}
							</div>
							<div class="bc-body whitespace-pre-wrap text-[#e5e5e5]">
								{msg.text}
							</div>
							{#if msg.role !== 'operator'}
								{const siteLinks = $derived(extractSiteLinks(msg.text))}
								{#if siteLinks.length > 0}
									<div class="flex flex-wrap gap-2 pt-2">
										{#each siteLinks as link (link.url)}
											<a
												href={link.url}
												target="_blank"
												rel="noopener noreferrer"
												class="bc-pill-cta inline-flex items-center gap-2 py-1.5 text-[11px]"
											>
												<span>{link.label}</span>
												<span aria-hidden="true">↗</span>
											</a>
										{/each}
									</div>
								{/if}
							{/if}
						</article>
					{/each}

					{#if activeTurn}
						{const cubiBuilding = $derived(isCubiBuildTurn(activeTurn))}
						{const buildStage = $derived(cubiBuilding ? buildStageProgress(activeTurn) : 0)}
						<article class="space-y-3 border-b border-[#181818] pb-8">
							<div class="flex items-center justify-between">
								<span class="bc-caption text-white">
									{cubiBuilding ? `Building ${cubiDomain || 'CubiCube'} · ${activeTurn.phase}` : `Studio Agent · ${activeTurn.phase}`}
								</span>
								<button
									type="button"
									onclick={() => void onAbort()}
									class="bc-pill-ghost py-1 text-[11px]"
								>
									Stop
								</button>
							</div>
							{#if cubiBuilding}
								<div class="space-y-3 border border-[#222222] bg-[#0e0e0e] p-5" data-testid="cubi-build-progress">
									<div class="flex items-center gap-2.5">
										<span class="h-2 w-2 animate-pulse rounded-full bg-[#22c55e]" aria-hidden="true"></span>
										<span class="font-mono text-[11px] uppercase tracking-[0.08em] text-white">
											{activeTurn.detail || 'Building your CubiCube customization…'}
										</span>
									</div>
									<div class="grid grid-cols-4 gap-2 pt-1">
										{#each ['Pull Code', 'Apply Edits', 'Validate', 'Deploy Preview'] as phaseLabel, idx (phaseLabel)}
											<div class="space-y-1.5">
												<div
													class="h-1 w-full transition-colors {idx < buildStage
														? 'bg-[#22c55e]'
														: idx === buildStage
															? 'animate-pulse bg-white'
															: 'bg-[#222222]'}"
												></div>
												<span
													class="block font-mono text-[9px] uppercase tracking-[0.08em] {idx <= buildStage
														? 'text-white'
														: 'text-[#525252]'}"
												>
													{phaseLabel}
												</span>
											</div>
										{/each}
									</div>
								</div>
							{:else}
								<p class="font-mono text-[12px] text-[#737373]">
									{activeTurn.detail || 'Thinking…'}
								</p>
							{/if}
							{#if activeTurn.steps.length > 0}
								<ul class="space-y-1 border-l border-[#222222] pl-3 font-mono text-[11px] text-[#737373]">
									{#each activeTurn.steps as step (step.id)}
										<li>
											<span class="text-[#a3a3a3]">{step.name}</span>
											{#if step.summary}
												<span> — {step.summary}</span>
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
						</article>
					{/if}

					{#if pendingChoices.length > 0}
						{#each pendingChoices as choice (choice.id)}
							<div class="space-y-4 border border-[#222222] bg-[#0e0e0e] p-6">
								<span class="bc-caption text-white">Decision Needed</span>
								<p class="bc-body text-white">{choice.question}</p>
								<div class="flex flex-wrap gap-2.5 pt-1">
									{#each choice.options as opt (opt.id)}
										<button
											type="button"
											disabled={busyChoiceId === choice.id}
											onclick={() => void handleChoice(choice.id, opt.id)}
											class="bc-pill-ghost text-[12px]"
										>
											{opt.label}
										</button>
									{/each}
								</div>
							</div>
						{/each}
					{/if}

					{#if activeScopes.length > 0}
						<div class="flex flex-wrap items-center gap-2">
							{#each activeScopes as scope (scope.id)}
								<div
									data-testid="workflow-active-scope-pill"
									class="inline-flex items-center gap-3 border border-[#22c55e]/40 bg-[#22c55e]/10 px-3 py-1.5 font-mono text-[11px] text-[#bbf7d0]"
								>
									{#if scope.deploymentWindow}
										<div class="min-w-0">{scope.label}<ActiveDeploymentWindow {scope} /></div>
									{:else}
									<span>✓ {scope.label} · {scope.usedCalls}/{scope.maxCalls} · {formatRemainingMinutes(scope.expiresAt)}</span>
									{/if}
									{#if onRevokeScope}
										<button
											type="button"
											onclick={() => void onRevokeScope(scope.id)}
											class="text-[10px] uppercase tracking-[0.08em] text-[#86efac] underline-offset-2 hover:text-white hover:underline"
										>
											Revoke
										</button>
									{/if}
								</div>
							{/each}
						</div>
					{/if}

					{#if pendingScopes.length > 0 && onDecideScope}
						{#each pendingScopes as scope (scope.id)}
							{const mins = $derived(selectedScopeDurations[scope.id] ?? scopeMinutes(scope))}
							<div
								data-testid="workflow-scope-card"
								data-approval-id={scope.id}
								data-focused-approval={focusedApprovalId === scope.id ? 'true' : undefined}
								class="space-y-4 border bg-[#0e0e0e] p-6 {focusedApprovalId === scope.id
									? 'border-white ring-2 ring-white/70'
									: 'border-[#333333]'}"
							>
								<div class="flex flex-wrap items-center justify-between gap-2">
									<span class="bc-caption text-white">Allow Workflow Scope · {scope.label}</span>
									{#if scope.includesHighRisk}
										<span class="rounded-full border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[#fbbf24]">
											High Risk Included
										</span>
									{/if}
								</div>
								<p class="bc-body text-[#d4d4d4]">{scope.summary}</p>
								<div class="font-mono text-[11px] text-[#737373]">
									{#if scope.deploymentWindow}
									<DeploymentWindow window={scope.deploymentWindow} maxCalls={scope.maxCalls} />
									{:else}
									Target: {formatScopeTarget(scope.target)} · Up to {scope.maxCalls} calls{scope.allowedActions.includes('cubicube_deploy_stack') ? '' : ' · Enables local workspace writes'} · Actions: {scope.allowedActions.join(', ')}
									{/if}
								</div>
								<div class="flex flex-wrap items-center gap-2">
									{#each durationOptions(scope) as opt (opt)}
										<button
											type="button"
											aria-pressed={mins === opt} onclick={() => (selectedScopeDurations = { ...selectedScopeDurations, [scope.id]: opt })}
											class="border px-2.5 py-1 font-mono text-[11px] {mins === opt
												? 'border-white bg-white text-black'
												: 'border-[#262626] bg-[#060606] text-[#a3a3a3] hover:text-white'}"
										>
											{durationLabel(opt)}
										</button>
									{/each}
								</div>
								<div class="flex flex-wrap items-center gap-3 pt-1">
									<button
										type="button"
										onclick={() => void onDecideScope(scope.id, 'approved', mins)}
										class="bc-pill-cta py-2 text-[12px]"
									>
										Approve Scope ({durationLabel(mins)})
									</button>
									<button
										type="button"
										onclick={() => void onDecideScope(scope.id, 'rejected', mins)}
										class="bc-pill-ghost py-2 text-[12px]"
									>
										Decline
									</button>
								</div>
							</div>
						{/each}
					{/if}

					{#if pendingApprovals.length > 0}
						{#each pendingApprovals as approval (approval.id)}
							{const copy = $derived(humanizeApproval(approval.actionName, approval.summary, approval.argsPreview))}
							<div
								data-approval-id={approval.id}
								data-focused-approval={focusedApprovalId === approval.id ? 'true' : undefined}
								class="space-y-4 border bg-[#0e0e0e] p-6 {focusedApprovalId === approval.id
									? 'border-white ring-2 ring-white/70'
									: 'border-[#222222]'}"
							>
								<span class="bc-caption text-white">Confirm Action · {copy.title}</span>
								<p class="bc-body text-[#d4d4d4]">{copy.body}</p>
{#if approval.actionName === 'cubicube_purchase_domain'}
						<DomainRenewalConsent args={approval.argsPreview} bind:checked={renewals[approval.id]} />
					{/if}
{#if cubiApproval(approval.actionName,approval.argsPreview)}<p class="mt-2 whitespace-pre-wrap break-all font-mono text-xs text-[var(--ink-main)]" dir="ltr">{cubiApproval(approval.actionName,approval.argsPreview)}</p>{/if}
								<p class="font-mono text-[11px] text-[#737373]">
									Expires in {formatRemainingMinutes(approval.expiresAt)} · {approval.id}
								</p>
								<div class="flex flex-wrap items-center gap-3 pt-1">
									<button
										type="button"
										onclick={() =>
											void onDecideApproval(
												approval.id,
												approval.actionName,
												approval.argsPreview ?? {},
												'approved',
												approval.source !== 'mcp',
												undefined,
												renewals[approval.id] === true
											)}
										class="bc-pill-cta py-2 text-[12px]"
									>
										{approval.source === 'mcp' ? 'Approve for Agent' : 'Approve & Run'}
									</button>
									{#if approval.source === 'mcp' && canOfferApprovalBundle(approval)}
										<button
											type="button"
											onclick={() =>
												void onDecideApproval(
													approval.id,
													approval.actionName,
													approval.argsPreview ?? {},
													'approved',
													false,
													{ durationMinutes: 45, includeRelated: true }
												)}
											class="bc-pill-ghost py-2 text-[12px]"
										>
											Approve + Allow 45m
										</button>
									{/if}
									<button
										type="button"
										onclick={() =>
											void onDecideApproval(
												approval.id,
												approval.actionName,
												approval.argsPreview ?? {},
												'rejected',
												false
											)}
										class="bc-pill-ghost py-2 text-[12px]"
									>
										Decline
									</button>
								</div>
							</div>
						{/each}
					{/if}

					{#if notice}
						{#if isProviderKeyError}
							<div
								class="space-y-4 border border-[#262626] bg-[#0e0e0e] p-6"
								data-testid="mcp-handoff-card"
							>
								<div class="flex flex-wrap items-center justify-between gap-2">
									<span class="bc-caption text-white">
										Hand Off to Your Connected Agent
									</span>
									{#if connectedMcpClients.length > 0}
										<span class="rounded-full border border-[#22c55e]/50 bg-[#22c55e]/10 px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[#4ade80]">
											{connectedMcpClients.join(' · ')}
										</span>
									{/if}
								</div>
								<p class="bc-body text-[#d4d4d4]">
									{#if connectedMcpClients.length > 0}
										Let your connected tool ({connectedMcpClients.join(' or ')}) take over this multi-step task over MCP — or add a funded API key in Agent Settings to run it right here.
									{:else}
										This multi-step task needs either a connected MCP tool (Antigravity, Gemini CLI, Claude Code) or a funded API key in Agent Settings.
									{/if}
								</p>
								<p class="font-mono text-[11px] text-[#737373]">
									Details: {notice.text}
								</p>
								<div class="flex flex-wrap items-center gap-3 pt-1">
									{#if lastOperatorPrompt}
										<button
											type="button"
											data-testid="copy-mcp-handoff-btn"
											onclick={() => void copyHandoffPrompt()}
											class="bc-pill-cta py-2 text-[12px]"
										>
											{copiedHandoffPrompt ? '✓ Prompt Copied' : 'Copy Prompt for Agent'}
										</button>
									{/if}
									<button
										type="button"
										onclick={onOpenConnectAgent}
										class="bc-pill-ghost py-2 text-[12px]"
									>
										Agent &amp; MCP Settings
									</button>
								</div>
							</div>
						{:else}
							<div class="border border-[#222222] bg-[#0e0e0e] px-5 py-3.5 font-mono text-[12px] text-[#a3a3a3]">
								{notice.text}
							</div>
						{/if}
					{/if}
				</div>
			{/if}
		</div>
	</main>

	<!-- Bottom Chat Composer (only shown inside an active LLM conversation thread) -->
	{#if !isEmptyCanvas && (messages.length > 0 || Boolean(activeTurn))}
		<div class="shrink-0 border-t border-[#1e1e1e] bg-[#060606] px-6 py-4">
			<form
				onsubmit={(e) => {
					e.preventDefault();
					void submitDraft();
				}}
				class="mx-auto flex w-full max-w-[720px] items-end gap-3"
			>
				<div class="min-w-0 flex-1 border border-[#222222] bg-[#0e0e0e] focus-within:border-white">
					<textarea
						bind:value={draft}
						onkeydown={handleKeydown}
						rows={2}
						placeholder="Continue this workflow..."
						aria-label="Follow-up message"
						data-testid="workflow-prompt-input"
						class="bc-body bc-no-ring block w-full resize-none border-0 bg-transparent px-4 py-3 text-white placeholder-[#525252]"
					></textarea>
					<div class="flex items-center gap-4 border-t border-[#181818] px-4 py-1.5">
						<button
							type="button"
							disabled={importingFiles}
							onclick={() => multiFileInputEl?.click()}
							class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] hover:text-white"
						>
							+ Add Files
						</button>
						<button
							type="button"
							disabled={importingFiles}
							onclick={() => folderInputEl?.click()}
							class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] hover:text-white"
						>
							+ Open Folder
						</button>
					</div>
				</div>
				{#if activeTurn}
					<button
						type="button"
						onclick={() => void onAbort()}
						class="bc-pill-ghost shrink-0"
					>
						Stop
					</button>
				{:else}
					<button
						type="submit"
						disabled={sending || !draft.trim()}
						data-testid="workflow-send-btn"
						class="bc-pill-cta shrink-0"
					>
						{sending ? 'Running…' : 'Send'}
					</button>
				{/if}
			</form>
		</div>
	{/if}

	<!-- Quiet Hairline Footer Line -->
	<footer class="shrink-0 border-t border-[#181818] px-6 py-3">
		<div class="mx-auto flex w-full max-w-[720px] flex-wrap items-center justify-between gap-3">
			<button
				type="button"
				onclick={onOpenConnectAgent}
				class="bc-caption text-[#525252] transition-colors hover:text-white"
			>
				Agent · {agentLabel}
			</button>
			<button
				type="button"
				data-testid="footer-connect-site-btn"
				onclick={onOpenConnectSite}
				class={cubiConnected && cubiDomain
					? 'inline-flex items-center gap-2 rounded-full border border-[#22c55e]/60 bg-[#22c55e]/15 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.1em] text-[#4ade80] transition-colors hover:border-[#4ade80] hover:bg-[#22c55e]/25'
					: cubiOffline && cubiDomain
						? 'inline-flex items-center gap-2 rounded-full border border-amber-400/60 bg-amber-500/15 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.1em] text-amber-300 transition-colors hover:border-amber-300 hover:bg-amber-500/25'
						: 'bc-caption text-[#737373] transition-colors hover:text-white'}
			>
				{#if cubiConnected && cubiDomain}
					<span class="h-1.5 w-1.5 rounded-full bg-[#22c55e]" aria-hidden="true"></span>
					<span>Cubi · {cubiDomain}</span>
				{:else if cubiOffline && cubiDomain}
					<span class="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden="true"></span>
					<span>{cubiDomain} · Offline</span>
				{:else if cubiDomain}
					<span>Cubi · {cubiDomain} · Sign In</span>
				{:else}
					<span>Connect Cubi</span>
				{/if}
			</button>
		</div>
	</footer>
</div>
