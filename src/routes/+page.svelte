<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import type { BriefCut } from '$lib/studio/local-project-brief';
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount, untrack } from 'svelte';
	import { hasWebMcpFleetTool, registerStudioWebMcpTools, type WebMcpPlugin } from '$lib/webmcp/register';
	import { setSongSession, type SongSession } from '$lib/studio/song-session';
	import BlankCanvasSidebar, {
		type ActiveTaskItem,
		type AgentControlState,
		type RevealableTool,
		type WorkflowThread
	} from '$lib/components/BlankCanvasSidebar.svelte';
	import { watchStudioDoor } from '$lib/studio/door-presence';
	import ApprovalInbox from '$lib/components/ApprovalInbox.svelte';
	import ApprovalCards from '$lib/components/ApprovalCards.svelte';
	import { approvalQueue, type ApprovalConnection, type ApprovalNotice } from '$lib/studio/approvals';
	import BlankCanvasWorkflow from '$lib/components/BlankCanvasWorkflow.svelte';
	import BlankCanvasAssetsTray from '$lib/components/BlankCanvasAssetsTray.svelte';
	import CommandPalette from '$lib/components/CommandPalette.svelte';
	import ProjectSceneRail from '$lib/components/ProjectSceneRail.svelte';
	import SplitHandle from '$lib/components/ui/SplitHandle.svelte';
	import StationHeader from '$lib/components/ui/StationHeader.svelte';
	import BeatCanvasPreview from '$lib/components/BeatCanvasPreview.svelte';
	import StationModelLab from '$lib/components/StationModelLab.svelte';
	import CompareCuts from '$lib/components/CompareCuts.svelte';
	import TimelineWorkbench from '$lib/components/TimelineWorkbench.svelte';
	import StationSplitSheet from '$lib/components/StationSplitSheet.svelte';
	import StationOcmeCloud from '$lib/components/StationOcmeCloud.svelte';
	import StationAudioMastering from '$lib/components/StationAudioMastering.svelte';
	import RenderCueReview from '$lib/components/RenderCueReview.svelte';
	import ScreeningRoomReview from '$lib/components/ScreeningRoomReview.svelte';
	import AgentCoDriveRail from '$lib/components/AgentCoDriveRail.svelte';
	import AgentPresenceOverlay from '$lib/components/AgentPresenceOverlay.svelte';
	import ConnectAgentModal from '$lib/components/ConnectAgentModal.svelte';
	import ConnectSiteModal from '$lib/components/ConnectSiteModal.svelte';
	import PluginManagerModal from '$lib/components/PluginManagerModal.svelte';
	import CubiCubeManagerStation from '$lib/components/CubiCubeManagerStation.svelte';
	import CubiPairingModal, {
		type PendingCubiPairing
	} from '$lib/components/CubiPairingModal.svelte';
	import { getStudioSkinStore } from '$lib/skins/store.svelte';
	import type { HotSkinId } from '$lib/skins/types';
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
	import { isTypingTarget } from '$lib/studio/format';
	import {
		createOperatorTelemetryController,
		type OperatorTelemetryController
	} from '@open-creator-studio/agent-os/client-telemetry';
	import type {
		ActiveTurnState,
		AgentOsEvent,
		AgentOsSnapshot,
		AgentPresence,
		AgentSpotlight,
		ApprovalPrompt,
		ApprovalScopeGrant,
		AutonomyMode,
		CoDriveMessage,
		InteractiveChoicePrompt,
		OaeiReceipt,
		OperatorTelemetry,
		ReceiptDepth
	} from '@open-creator-studio/agent-os/types';
	import {
		STATIONS,
		type CreatorProject,
		type LocalAssetRecord,
		type OpenToolboxStatus,
		type PalettePreset,
		type RenderCueSheet,
		type RenderReceipt,
		type SplitCollaborator,
		type StationId,
		type StationMeta,
		type StudioTimeline
	} from '$lib/studio/types';

	const skinStore = getStudioSkinStore();

	let activeStation = $state<StationId>('editor');
	let viewMode = $state<'workflow' | 'tool'>('workflow');
	let projectsDrawerOpen = $state(false);
	let focusedAsset = $state('');
	async function viewCloudAsset(id: string) {
		const data = await fetch('/api/assets?assetId=' + encodeURIComponent(id)).then((r) => r.json());
		const asset: LocalAssetRecord | undefined = data.assets?.find((a: LocalAssetRecord) => a.id === id);
		if (!asset) return showToast('This clip is no longer in Assets.');
		if (selectedProjectId !== asset.projectId) await switchProject(asset.projectId);
		assets = [asset, ...assets.filter((a) => a.id !== id)];
		focusedAsset = id;
		assetsTrayOpen = true;
	}
	let assetsTrayOpen = $state(false);
	let workflows = $state<WorkflowThread[]>([]);
	let activeWorkflowId = $state<string | null>(null);
	let revealedToolIds = $state<string[]>([]);
	let workflowSending = $state(false);
	let workflowNotice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);
	let workflowInitialPrompt = $state<string | null>(null);
	let importingFiles = $state(false);
	let importProgress = $state<string | null>(null);
	let agentBackendLabel = $state('Local Router');
	let skinId = $derived<HotSkinId>(skinStore.activeSkinId);
	let viewportWidth = $state(1440);
	let isCompactViewport = $derived(viewportWidth < 1100);
	let focusMode = $state(false);
	let paletteOpen = $state(false);
	let leftRailOpen = $state(true);
	let leftRailWidth = $state(244);
	let coDriveOpen = $state(false);
	let focusedApprovalId = $state<string | null>(null);
	let coDriveDock = $state<'side' | 'bottom'>('side');
	let coDriveWidth = $state(340);
	let coDriveHeight = $state(280);
	let connectAgentOpen = $state(false);
	let connectSiteOpen = $state(false);
	let fleetDomains = $state<
		Array<{ origin: string; domainName: string; title: string; readinessStatus?: string }>
	>([]);
	let pluginManagerOpen = $state(false);

	async function loadFleetDomains() {
		try {
			const res = await fetch('/api/plugins/cubicube-manager/state').then((r) => r.json());
			const raw = Array.isArray(res?.state?.cubicubes)
				? (res.state.cubicubes as Array<Record<string, unknown>>)
				: [];
			fleetDomains = raw
				.map((item) => ({
					origin: String(item.origin ?? '').trim(),
					domainName: String(item.domainName ?? item.origin ?? '').trim(),
					title: String(item.title ?? item.domainName ?? item.origin ?? '').trim(),
					readinessStatus:
						item.readiness && typeof item.readiness === 'object'
							? String((item.readiness as Record<string, unknown>).status ?? '')
							: undefined
				}))
				.filter((d) => Boolean(d.origin) && Boolean(d.domainName));
		} catch {
			// non-fatal
		}
	}
	let pluginStations = $state<StationMeta[]>([]);
	let activeAddonsCount = $state(0);
	let pluginLoadRevision = 0;
	let fleetAvailable = $state(false);
	onMount(() => registerStudioWebMcpTools());
	$effect(() => {
		if (fleetAvailable) return registerStudioWebMcpTools({ scope: 'fleet' });
	});
	let pendingPairing = $state<PendingCubiPairing | null>(null);
	let pairingBusy = $state(false);
	let pairingError = $state<string | null>(null);
	let agentSnapshot = $state<AgentOsSnapshot | null>(null);
	let voyagerAvailable = $state(false);
	let approvalConnection = $state<ApprovalConnection>('connecting');
	let agentStreamConnected = $derived(approvalConnection === 'live');
	let streamRevision = $state(0);
	let inboxOpen = $state(false);
	let inboxRevision = $state(0);
	// Choices belong to this window and request, even if the inbox closes or the stream reconnects.
	const approvalBusy = new SvelteSet<string>();
	const scopeDurations = new SvelteMap<string, number>();
	const delegatedSelections = new SvelteMap<string, string[]>();
	let approvalNotice = $state<ApprovalNotice>(null);
	let approvalClock = $state(Date.now());
	let queue = $derived(approvalQueue(agentSnapshot, Math.max(Date.now(), approvalClock)));
	// An opened link must not expose the decision buttons for a different request.
	const displayedQueue = $derived.by(() => {
		if (!inboxOpen || !focusedApprovalId) return queue;
		const scopes = queue.scopes.filter(item => item.id === focusedApprovalId);
		const prompts = queue.prompts.filter(item => item.id === focusedApprovalId);
		const delegated = queue.delegated.filter(item => item.id === focusedApprovalId);
		return { ...queue, scopes, prompts, delegated, count: scopes.length + prompts.length + delegated.length };
	});

	$effect(() => {
		if (!Number.isFinite(queue.nextExpiry)) return;
		const timeout = setTimeout(() => (approvalClock = Date.now()),
			Math.max(10, Math.min(60_000, queue.nextExpiry - Date.now())));
		return () => clearTimeout(timeout);
	});

	function readApprovalId(value: unknown): string | null {
		const id = typeof value === 'string' ? value.trim() : '';
		return /^(?:[a-zA-Z0-9_-]{4,64}|dar_[a-zA-Z0-9_-]{6,64})$/.test(id) ? id : null;
	}

	function openApprovals(id: string | null = null) {
		approvalClock = Date.now();
		focusedApprovalId = id;
		inboxRevision += 1;
		if (!approvalBusy.size) approvalNotice = null;
		inboxOpen = true;
	}

	// The HTTP acknowledgement can beat its live event. Remove only that exact
	// request before releasing its click guard. Never replace a newer active scope.
	function confirmDecision(
		kind: 'prompt' | 'scope' | 'delegated' | 'revoke',
		id: string,
		active?: ApprovalScopeGrant
	) {
		if (!agentSnapshot) return;
		// A live expiry or a decision elsewhere must leave a stale link isolated.
		// Only our own acknowledged action may return to the full list automatically.
		if (focusedApprovalId === id) focusedApprovalId = null;
		if (kind === 'prompt') {
			agentSnapshot = {
				...agentSnapshot,
				pendingApprovals: agentSnapshot.pendingApprovals.filter((p) => p.id !== id)
			};
		} else if (kind === 'delegated') {
			delegatedSelections.delete(id);
			agentSnapshot = {
				...agentSnapshot,
				delegatedApprovals: agentSnapshot.delegatedApprovals?.filter((p) => p.id !== id)
			};
		} else {
			scopeDurations.delete(id);
			const previous = kind === 'revoke' ? 'active' : 'pending';
			agentSnapshot = {
				...agentSnapshot,
				approvalScopes: agentSnapshot.approvalScopes?.flatMap((item) =>
					item.id !== id || item.status !== previous ? [item] : active ? [active] : []
				)
			};
		}
	}

	function toggleCoDrive() {
		if (viewMode === 'workflow' || focusMode) openApprovals();
		else coDriveOpen = !coDriveOpen;
	}
	let cubiSiteReachable = $state<'unknown' | 'online' | 'offline'>('unknown');
	let lastProbedCubiOrigin = '';
	let cubiProbeAttempt = $state(0);
	$effect(() => {
		const siteUrl = activeProject?.cubiSiteUrl || health?.cubiAuth?.siteUrl || '';
		const domain = pairedDomainLabel;
		const attempt = cubiProbeAttempt;
		if (!domain || !siteUrl) {
			cubiSiteReachable = 'unknown';
			lastProbedCubiOrigin = '';
			return;
		}
		const probeKey = `${siteUrl}#${attempt}`;
		if (probeKey === lastProbedCubiOrigin) return;
		lastProbedCubiOrigin = probeKey;
		const controller = new AbortController();
		void fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'probe', siteUrl }),
			signal: controller.signal
		})
			.then((r) => r.json())
			.then((res: { ok?: boolean }) => {
				if (lastProbedCubiOrigin !== probeKey) return;
				cubiSiteReachable = res?.ok ? 'online' : 'offline';
			})
			.catch(() => {
				if (controller.signal.aborted || lastProbedCubiOrigin !== probeKey) return;
				// Transient network/HMR abort: retry once before marking offline
				if (attempt < 1) {
					setTimeout(() => {
						cubiProbeAttempt = attempt + 1;
					}, 1200);
				} else {
					cubiSiteReachable = 'offline';
				}
			});
		return () => controller.abort();
	});

	let selfDevBranch = $state<string | null>(null);
	let selfDevVerified = $state(false);
	let labRemixSearchOpen = $state(false);
	let beatStageCollapsed = $state(false);
	let initialLoading = $state(true);
	let telemetryController: OperatorTelemetryController | null = null;
	let lastCompactState: boolean | null = null;

	function persistLayout(key: string, val: string) {
		if (typeof localStorage === 'undefined') return;
		try {
			localStorage.setItem(key, val);
		} catch {
			// ignore storage restriction
		}
	}

	function setLeftRailOpen(next: boolean) {
		leftRailOpen = next;
		if (!isCompactViewport) persistLayout('ocs.layout.leftRailOpen', String(next));
	}

	function setLeftRailWidth(next: number) {
		leftRailWidth = next;
		persistLayout('ocs.layout.leftWidth', String(next));
	}

	function setCoDriveWidth(next: number) {
		coDriveWidth = next;
		persistLayout('ocs.layout.coDriveWidth', String(next));
	}

	function setCoDriveHeight(next: number) {
		coDriveHeight = next;
		persistLayout('ocs.layout.coDriveHeight', String(next));
	}

	$effect(() => {
		const compact = isCompactViewport;
		if (lastCompactState !== compact) {
			if (compact) {
				leftRailOpen = false;
			} else if (lastCompactState === true) {
				try {
					const saved = localStorage.getItem('ocs.layout.leftRailOpen');
					leftRailOpen = saved === null ? true : saved === 'true';
				} catch {
					leftRailOpen = true;
				}
			}
			lastCompactState = compact;
		}
	});

	let health = $state<Record<string, any> | null>(null);
	let toolbox = $state<OpenToolboxStatus | null>(null);
	let projects = $state<CreatorProject[]>([]);
	let palettes = $state<PalettePreset[]>([]);
	let receipts = $state<RenderReceipt[]>([]);
	let assets = $state<LocalAssetRecord[]>([]);
	let timeline = $state<StudioTimeline | null>(null);
	let selectedProjectId = $state<string>('proj-creator-launch');
	let selectedSceneId = $state<string>('sc-01-music-video');
	let newProjectOpen = $state(false);
	let newProjectTitle = $state('');
	let newProjectCategory = $state<
		'music-video' | 'dj-set' | 'short-film' | 'action-sports' | 'audio-release' | 'channel-promo'
	>('music-video');
	let newProjectBpm = $state(122);
	let creatingProject = $state(false);

	// Scene & Open Model Lab state
	const songSession = $state<SongSession>({
		submitting: false, polling: false, unconfirmed: false, job: null
	});
	setSongSession(songSession);
	let editCaption = $state('');
	let editBpm = $state(118);
	let genPrompt = $state('Obsidian broadcast stage, dramatic rim light, kinetic geometric horizon');
	let preferOpenModel = $state(false);
	let generatingImage = $state(false);
	let generatingAudio = $state(false);
	let generatingVoice = $state(false);
	let scanningAssets = $state(false);
	let refiningPrompt = $state(false);
	let animatingAssetId = $state<string | null>(null);

	// Render & Timeline state
	let renderingProof = $state(false);
	let renderingTimeline = $state(false);
	let review = $state<{ sheet: RenderCueSheet; path: string; revision: number } | null>(null);
	let workbench = $state<{ openSong: () => void; pauseAndSeek: (seconds?: number) => number }>();
	let renderError = $state<string | null>(null);
	let statusToast = $state<string | null>(null);
	let peaksPreview = $state<number[]>([]);

	// Splits state
	let splitDrafts = $state<SplitCollaborator[]>([]);
	let splitAllocations = $state<
		Array<{ id: string; label?: string; did?: string; basisPoints: number; percentage: number }>
	>([]);
	let splitError = $state<string | null>(null);

	// Scope local rehearsal choices to this page instance. Never serialize them into a project or agent prompt.
	const projectBriefs = new SvelteMap<string, BriefCut>();
	let activeProject = $derived(
		projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null
	);
	let activeScene = $derived(
		activeProject?.scenes.find((s) => s.id === selectedSceneId) ?? activeProject?.scenes[0] ?? null
	);
	let projectAssets = $derived(
		activeProject ? assets.filter((a) => a.projectId === activeProject.id) : assets
	);
	let projectReceipts = $derived(
		activeProject ? receipts.filter((r) => r.projectId === activeProject.id) : receipts
	);
	let latestVideoPath = $derived(timeline?.lastMasterPath ?? activeScene?.renderedVisualPath ?? null);
	let persistedPegasusBuild = $state<{
		domain: string;
		status: 'submitting' | 'queued' | 'building' | 'deploying' | 'completed' | 'failed';
		detail: string;
	} | null>(null);
	let backgroundStudioJobs = $state<
		Array<{
			id: string;
			projectId?: string;
			payload?: { stage?: string; label?: string };
			result?: { assetId?: string };
			kind?: string;
			status?: string;
			progressPct?: number;
			detail?: string;
			title?: string;
		}>
	>([]);
	function syncPersistedPegasusBuildFromStorage() {
		if (typeof window === 'undefined') return;
		try {
			const raw = window.sessionStorage.getItem('ocs_active_pegasus_build_v1');
			if (!raw) {
				persistedPegasusBuild = null;
				return;
			}
			const parsed = JSON.parse(raw) as {
				domain?: string;
				status?: 'submitting' | 'queued' | 'building' | 'deploying' | 'completed' | 'failed';
				detail?: string;
			};
			if (parsed?.domain && parsed?.status) {
				persistedPegasusBuild = {
					domain: parsed.domain,
					status: parsed.status,
					detail: parsed.detail || `Status: ${parsed.status}`
				};
			} else {
				persistedPegasusBuild = null;
			}
		} catch {
			persistedPegasusBuild = null;
		}
	}

	// A second window, MCP client or local worker can finish a take while the editor
	// is open. Merge new IDs only so a late fetch cannot roll back hearts or edits.
	async function discoverEditorMedia(id: string) {
		if (!id) return;
		try {
			const [library, renders] = await Promise.all([
				fetch('/api/assets?projectId=' + encodeURIComponent(id), { cache: 'no-store' }).then((r) => r.json()),
				fetch('/api/projects', { cache: 'no-store' }).then((r) => r.json())
			]);
			if (id !== selectedProjectId) return;
			if (library.ok && Array.isArray(library.assets)) {
				const known = new Set(assets.map((a) => a.id));
				const added = library.assets.filter((a: LocalAssetRecord) => a.projectId === id && !known.has(a.id));
				if (added.length) assets = [...added, ...assets];
			}
			if (renders.ok && Array.isArray(renders.receipts)) {
				const known = new Set(receipts.map((r) => r.id));
				const added = renders.receipts.filter((r: RenderReceipt) => r.status === 'completed' && !known.has(r.id));
				if (added.length) receipts = [...added, ...receipts];
			}
		} catch {
			// Keep the current cut usable. Retry on the next visit or window focus.
		}
	}
	function onStudioFocus() {
		void refreshBackgroundJobs();
		if (viewMode === 'tool' && activeStation === 'editor') void discoverEditorMedia(selectedProjectId);
	}

	async function refreshCloudAssets() {
		const data = await fetch('/api/assets').then((r) => r.json());
		if (data.ok) assets = data.assets;
	}
	async function refreshBackgroundJobs() {
		try {
			const res = await fetch('/api/jobs?limit=10').then((r) => r.json());
			if (res?.ok && Array.isArray(res.jobs)) {
				const next = res.jobs as typeof backgroundStudioJobs;
				const completed = next.some(
					(j) =>
						j.kind === 'cloud_generation' &&
						j.result?.assetId &&
						!backgroundStudioJobs.some((old) => old.result?.assetId === j.result?.assetId)
				);
				backgroundStudioJobs = next;
				if (completed) await refreshCloudAssets();
			}
		} catch {
			// non-fatal
		}
	}

	$effect(() => {
		if (typeof window === 'undefined') return;
		syncPersistedPegasusBuildFromStorage();
		void refreshBackgroundJobs();
		const onBuildUpdate = () => syncPersistedPegasusBuildFromStorage();
		const view = (event: Event) => void viewCloudAsset((event as CustomEvent<string>).detail);
		window.addEventListener('ocs:view-asset', view);
		window.addEventListener('ocs:cloud-updated', refreshBackgroundJobs);
		window.addEventListener('focus', onStudioFocus);
		window.addEventListener('ocs:pegasus-build-updated', onBuildUpdate);
		window.addEventListener('storage', onBuildUpdate);
		return () => {
			window.removeEventListener('ocs:view-asset', view);
			window.removeEventListener('ocs:cloud-updated', refreshBackgroundJobs);
			window.removeEventListener('focus', onStudioFocus);
			window.removeEventListener('ocs:pegasus-build-updated', onBuildUpdate);
			window.removeEventListener('storage', onBuildUpdate);
		};
	});

	$effect(() => {
		const hasActiveJob = backgroundStudioJobs.some((j) => j.status === 'queued' || j.status === 'running');
		const timer = setInterval(() => void refreshBackgroundJobs(), hasActiveJob ? 4000 : 15000);
		return () => clearInterval(timer);
	});
	function humanizeSidebarAction(actionName: string): string {
		const map: Record<string, string> = {
			studio_ocme_upload_publish: 'Upload & Register on OCME',
			studio_publish_showrunner: 'Send to Showrunner',
			studio_batch_publish_showrunners: 'Send to Showrunners',
			studio_render_director_cut: 'Render Director Cut',
			studio_render_timeline: 'Render Timeline',
			cubi_code_pull: 'Download Site Files',
			cubi_code_push_preview: 'Build Live Preview',
			cubi_code_promote_preview: 'Publish Site Live',
			cubicube_deploy_stack: 'Deploy CubiCube'
		};
		if (map[actionName]) return map[actionName];
		return actionName
			.replace(/^(studio_|cubi_code_|cubicube_)/, '')
			.replace(/_/g, ' ')
			.replace(/\b\w/g, (c) => c.toUpperCase());
	}

	let liveActiveTasks = $derived.by<ActiveTaskItem[]>(() => {
		const items: ActiveTaskItem[] = [];
		for (const s of queue.scopes) {
			items.push({
				id: `scope:${s.id}`,
				title: `Scope · ${s.label}`,
				stage:
					s.source === 'mcp'
						? 'External agent requesting workflow scope'
						: 'Workflow scope waiting for approval',
				status: 'approval',
				kind: 'approval',
				origin: s.source === 'mcp' ? 'external-mcp' : 'studio-llm',
				updatedAt: s.createdAt
			});
		}
		for (const p of queue.prompts) {
			items.push({
				id: `approval:${p.id}`,
				title: humanizeSidebarAction(p.actionName),
				stage: p.source === 'mcp' ? 'External agent waiting for approval' : 'Waiting for your approval',
				status: 'approval',
				kind: 'approval',
				origin: p.source === 'mcp' ? 'external-mcp' : 'studio-llm',
				updatedAt: p.createdAt
			});
		}
		for (const request of queue.delegated) {
			items.push({
				id: `delegated:${request.id}`,
				title: humanizeSidebarAction(request.actionName),
				stage: 'Delegated permission request',
				status: 'approval',
				kind: 'approval',
				updatedAt: request.createdAt
			});
		}
		for (const c of (agentSnapshot?.pendingChoices ?? []).filter((ch) => ch.status === 'pending')) {
			items.push({
				id: `choice:${c.id}`,
				title: c.question || 'Decision Needed',
				stage: 'Waiting for your choice',
				status: 'decision',
				kind: 'choice',
				origin: 'studio-llm'
			});
		}
		if (agentSnapshot?.activeTurn) {
			items.push({
				id: `turn:${agentSnapshot.activeTurn.turnId}`,
				title: `Studio Agent · ${agentBackendLabel}`,
				stage: agentSnapshot.activeTurn.detail || `Phase: ${agentSnapshot.activeTurn.phase}`,
				status: 'running',
				kind: 'turn',
				origin: 'studio-llm'
			});
		}
		if (persistedPegasusBuild) {
			const st = persistedPegasusBuild.status;
			items.push({
				id: `pegasus:${persistedPegasusBuild.domain}`,
				title: `Customize ${persistedPegasusBuild.domain}`,
				stage: persistedPegasusBuild.detail,
				status: st === 'completed' ? 'completed' : st === 'failed' ? 'failed' : 'running',
				kind: 'pegasus',
				origin: 'you'
			});
		}
		for (const job of backgroundStudioJobs) {
			if (job.kind === 'cloud_generation') {
				const stage = job.payload?.stage;
				const attention = stage === 'paused' || stage === 'submission_unknown';
				const title = projects.find((p) => p.id === job.projectId)?.title;
				items.push({
					id: 'job:' + job.id,
					title: job.payload?.label ?? 'Cloud video',
					stage:
						(title ? title + ' · ' : '') +
						(attention ? 'Needs attention' : job.result?.assetId ? 'Ready in Assets' : (stage ?? 'Queued')),
					status: attention
						? 'decision'
						: job.result?.assetId
							? 'completed'
							: job.status === 'failed'
								? 'failed'
								: 'running',
					kind: 'job'
				});
				continue;
			}
			if (job.status === 'queued' || job.status === 'running') {
				const pct = typeof job.progressPct === 'number' ? ` · ${Math.round(job.progressPct)}%` : '';
				items.push({
					id: `job:${job.id}`,
					title: job.payload?.label || job.title || humanizeSidebarAction(job.kind || 'Background Job'),
					stage: `${job.payload?.stage || job.detail || job.status}${pct}`,
					status: 'running',
					kind: 'job',
					origin: 'you'
				});
			}
		}
		return items;
	});

	let liveControlState = $derived.by<AgentControlState>(() => {
		if (agentSnapshot?.wheelHeldByOperator) {
			return {
				actor: 'you',
				label: 'You Have Control',
				detail: 'Agent paused by operator',
				paused: true
			};
		}
		const pendingMcp = queue.prompts.find((a) => a.source === 'mcp');
		const presence = agentSnapshot?.presence;
		const isExternalPresence = Boolean(
			presence &&
				(presence.agentId === 'ocs_mcp' ||
					presence.agentId?.startsWith('ocs_mcp_') ||
					presence.name?.toLowerCase().includes('mcp')) &&
				(presence.status === 'acting' || presence.status === 'thinking')
		);
		if (isExternalPresence || pendingMcp) {
			return {
				actor: 'external-mcp',
				label: 'External Agent (MCP)',
				detail:
					presence?.activeTool
						? `Running ${humanizeSidebarAction(presence.activeTool)}`
						: pendingMcp
							? `Waiting to run ${humanizeSidebarAction(pendingMcp.actionName)}`
							: presence?.message || 'Orchestrating via MCP'
			};
		}
		const pendingLocal = queue.prompts.find((a) => a.source !== 'mcp');
		if (agentSnapshot?.activeTurn || pendingLocal) {
			return {
				actor: 'studio-llm',
				label: `Studio Agent (${agentBackendLabel})`,
				detail:
					agentSnapshot?.activeTurn?.detail ||
					(pendingLocal ? `Waiting to run ${humanizeSidebarAction(pendingLocal.actionName)}` : 'Running inside Studio')
			};
		}
		return { actor: 'you', label: 'You' };
	});

	async function takeControlFromAgent() {
		try {
			const res = await fetch('/api/local/agent-os/mode', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'take_wheel', reason: 'operator_pause_button' })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) acceptAgentResponse(data.snapshot);
			}
		} catch {
			// non-fatal
		}
	}

	async function resumeAgentControl() {
		try {
			const res = await fetch('/api/local/agent-os/mode', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'resume_wheel' })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) acceptAgentResponse(data.snapshot);
			}
		} catch {
			// non-fatal
		}
	}

	let liveAttentionTasksCount = $derived(
		liveActiveTasks.filter((t) => t.status === 'decision' || t.status === 'running').length
	);

	function handleOpenActiveTask(_task: ActiveTaskItem) {
		if (_task.kind === 'approval') {
			openApprovals(_task.id.slice(_task.id.indexOf(':') + 1));
			return;
		}
		const job = backgroundStudioJobs.find((j) => 'job:' + j.id === _task.id);
		if (job?.kind === 'cloud_generation' && job.projectId) {
			if (job.result?.assetId) {
				void viewCloudAsset(job.result.assetId);
				return;
			}
			if (selectedProjectId !== job.projectId) void switchProject(job.projectId);
			openTool('lab');
			return;
		}
		viewMode = 'workflow';
		projectsDrawerOpen = false;
		if (isCompactViewport) setLeftRailOpen(false);
	}
	let allStations = $derived<StationMeta[]>([...STATIONS, ...pluginStations]);
	let activeStationIndex = $derived(Math.max(1, allStations.findIndex((s) => s.id === activeStation) + 1));
	let activeStationMeta = $derived(allStations.find((s) => s.id === activeStation) ?? allStations[1] ?? STATIONS[1]);
	let activePluginStation = $derived(
		pluginStations.find((s) => s.id === activeStation) ?? null
	);

	function showToast(msg: string) {
		statusToast = msg;
		setTimeout(() => {
			if (statusToast === msg) statusToast = null;
		}, 4000);
	}

	function applySkin(next: HotSkinId | string) {
		const def = skinStore.setSkin(next);
		if (typeof localStorage !== 'undefined') {
			try {
				localStorage.setItem('open-creator-studio:skin', def.id);
			} catch {
				// ignore storage restriction
			}
		}
	}

	function handleAgentUiCommand(command: string, args: Record<string, unknown>) {
		if (command === 'studio.openApprovals') {
			openApprovals();
			return;
		}
		if (command === 'studio.reviewApproval') {
			const id = readApprovalId(args.approvalId);
			if (id) openApprovals(id);
			return;
		}
		if (command === 'studio.mediaCreated') {
			if (args.projectId === selectedProjectId) void discoverEditorMedia(selectedProjectId);
			return;
		}
		if (command === 'studio.timelineChanged') {
			if (args.projectId === selectedProjectId) void refreshEditorCut(selectedProjectId);
			return;
		}
		if (command === 'studio.pluginsChanged') {
			void loadPlugins();
			return;
		}
		if (command === 'studio.navigateStation') {
			const station = String(args.station ?? '') as StationId;
			if (allStations.some((s) => s.id === station)) {
				openTool(station);
				const meta = allStations.find((s) => s.id === station);
				showToast(`Co-Drive navigated to ${meta?.label ?? station}`);
			}
			return;
		}
		if (command === 'studio.setSkin' && typeof args.skinId === 'string') {
			const def = skinStore.setSkin(args.skinId);
			showToast(`Co-Drive switched skin to ${def.name}`);
			return;
		}
		if (command === 'studio.openRemixSearch') {
			openTool('lab');
			labRemixSearchOpen = true;
			showToast('Co-Drive opened Federated OCME Remix Search');
			return;
		}
		if (command === 'studio.transport' || command === 'studio.player') {
			const action = String(args.action ?? '');
			const seekSec =
				typeof args.seconds === 'number'
					? args.seconds
					: typeof args.timeSec === 'number'
						? args.timeSec
						: undefined;
			const media =
				typeof document !== 'undefined'
					? (document.querySelector('main video, main audio') as HTMLMediaElement | null)
					: null;
			if (media) {
				if (action === 'play') {
					void media.play().catch(() => {});
				} else if (action === 'pause') {
					media.pause();
				} else if (action === 'stop') {
					media.pause();
					media.currentTime = 0;
				} else if (action === 'toggle') {
					if (media.paused) void media.play().catch(() => {});
					else media.pause();
				} else if (action === 'seek' && typeof seekSec === 'number' && Number.isFinite(seekSec)) {
					media.currentTime = Math.max(0, seekSec);
				}
			}
			showToast(
				action === 'seek' && typeof seekSec === 'number'
					? `Co-Drive seeked to ${seekSec.toFixed(1)}s`
					: `Co-Drive transport: ${action}`
			);
		}
	}

	let lastUiCommandSeq = 0;
	let scopeSnapshotSeq = 0;

	// Only the ordered event stream owns permissions. A late response to an unrelated
	// chat or settings change must not replace a newer request or undo a decision.
	function acceptAgentResponse(next: AgentOsSnapshot | null) {
		if (!next) return;
		if (!agentSnapshot) {
			agentSnapshot = next;
			return;
		}
		if (next.sessionId !== agentSnapshot.sessionId) return;
		const { pendingApprovals, approvalScopes, delegatedApprovals } = agentSnapshot;
		agentSnapshot = { ...next, pendingApprovals, approvalScopes, delegatedApprovals };
	}

	function applyAgentOsEvent(evt: AgentOsEvent) {
		const evtType = String(evt.type ?? '');
		if ((evtType === 'SNAPSHOT' || evtType === 'STATE_SNAPSHOT') && evt.payload.snapshot) {
			scopeSnapshotSeq = evt.seq;
			const next = evt.payload.snapshot as AgentOsSnapshot;
			if (agentSnapshot && next.sessionId !== agentSnapshot.sessionId) {
				lastUiCommandSeq = 0;
				scopeDurations.clear();
				delegatedSelections.clear();
			}
			approvalClock = Date.now();
			approvalConnection = 'live';
			agentSnapshot = next;
			if (agentSnapshot.approvalScopes?.some(s => s.status === 'pending' && s.deploymentWindow)) {
				coDriveOpen = true;
			}
			return;
		}
		if (evtType === 'UI_COMMAND') {
			const { command, args } = evt.payload;
			if (typeof command !== 'string') return;
			const seq = typeof evt.seq === 'number' ? evt.seq : 0;
			// Reconnect replays missed events after the snapshot. Only a live click
			// in this session may open the inbox or move keyboard focus.
			if ((command === 'studio.reviewApproval' || command === 'studio.openApprovals') &&
				(!agentStreamConnected || evt.sessionId !== agentSnapshot?.sessionId ||
					!Number.isSafeInteger(seq) || seq <= scopeSnapshotSeq)) return;
			if (seq > 0 && seq <= lastUiCommandSeq) return;
			if (seq > 0) lastUiCommandSeq = seq;
			handleAgentUiCommand(command, (args as Record<string, unknown>) ?? {});
			return;
		}
		if (!agentSnapshot) return;

		// Only live review frames carry the current, client-safe summaries.
		// Apply just the relevant field so unrelated UI state stays intact.
		if (evtType === 'DELEGATED_APPROVAL_UPDATED' || evtType === 'PLAYLIST_REVIEW_UPDATED' ||
			evtType === 'DOOR_PRESENCE_UPDATE') {
			if (evt.seq <= scopeSnapshotSeq) return;
			const update = evt.payload as Partial<AgentOsSnapshot>;
			if (evtType === 'DELEGATED_APPROVAL_UPDATED' && Array.isArray(update.delegatedApprovals)) {
				for (const id of delegatedSelections.keys()) {
					if (!update.delegatedApprovals.some((req) => req.id === id && req.status === 'pending')) {
						delegatedSelections.delete(id);
					}
				}
				agentSnapshot = { ...agentSnapshot, delegatedApprovals: update.delegatedApprovals };
			} else if (evtType === 'PLAYLIST_REVIEW_UPDATED' && Array.isArray(update.stagedPlaylistReviews)) {
				agentSnapshot = { ...agentSnapshot, stagedPlaylistReviews: update.stagedPlaylistReviews };
			} else if (evtType === 'DOOR_PRESENCE_UPDATE' && update.doorPresence !== undefined) {
				agentSnapshot = { ...agentSnapshot, doorPresence: update.doorPresence };
			}
			return;
		}

		if (evtType === 'STATE_DELTA') {
			const delta = (evt.payload.delta ?? evt.payload) as Partial<AgentOsSnapshot>;
			acceptAgentResponse({ ...agentSnapshot, ...delta });
			return;
		}
		if (evtType === 'MODE_CHANGED') {
			agentSnapshot = {
				...agentSnapshot,
				...(typeof evt.payload.mode === 'string' ? { mode: evt.payload.mode as AutonomyMode } : {}),
				...(typeof evt.payload.receiptDepth === 'string'
					? { receiptDepth: evt.payload.receiptDepth as ReceiptDepth }
					: {})
			};
			return;
		}
		if (evtType === 'WHEEL_STATE') {
			agentSnapshot = {
				...agentSnapshot,
				wheelHeldByOperator: Boolean(evt.payload.wheelHeldByOperator),
				wheelReason:
					typeof evt.payload.wheelReason === 'string' || evt.payload.wheelReason === null
						? (evt.payload.wheelReason as string | null)
						: agentSnapshot.wheelReason
			};
			return;
		}
		if (evtType === 'PRESENCE_UPDATE' && evt.payload.presence) {
			agentSnapshot = {
				...agentSnapshot,
				presence: evt.payload.presence as AgentPresence
			};
			return;
		}
		if (evtType === 'SPOTLIGHT_UPDATE' && evt.payload.spotlight) {
			agentSnapshot = {
				...agentSnapshot,
				presence: {
					...agentSnapshot.presence,
					spotlight: evt.payload.spotlight as AgentSpotlight
				}
			};
			return;
		}
		if (evtType === 'TELEMETRY_UPDATE' && evt.payload.telemetry) {
			agentSnapshot = {
				...agentSnapshot,
				telemetry: evt.payload.telemetry as OperatorTelemetry
			};
			return;
		}
		if ((evtType === 'APPROVAL_REQUESTED' || evtType === 'APPROVAL_DECIDED') && evt.payload.prompt) {
			if (evt.seq <= scopeSnapshotSeq) return;
			const prompt = evt.payload.prompt as ApprovalPrompt;
			if (evtType === 'APPROVAL_REQUESTED' && prompt.status === 'pending') {
				coDriveOpen = true;
			}
			const others = agentSnapshot.pendingApprovals.filter((p) => p.id !== prompt.id);
			const nextApprovals =
				prompt.status === 'pending' || prompt.status === 'approved' ? [...others, prompt] : others;
			agentSnapshot = {
				...agentSnapshot,
				pendingApprovals: nextApprovals
			};
			return;
		}
		if (
			(evtType === 'APPROVAL_SCOPE_REQUESTED' || evtType === 'APPROVAL_SCOPE_UPDATED') &&
			evt.payload.scope
		) {
			// Reconnect sends the latest snapshot before replaying missed events.
			if (evt.seq <= scopeSnapshotSeq) return;
			const scope = evt.payload.scope as ApprovalScopeGrant;
			if (evtType === 'APPROVAL_SCOPE_REQUESTED' && scope.status === 'pending') {
				coDriveOpen = true;
			}
			if (scope.status !== 'pending') scopeDurations.delete(scope.id);
			const others = (agentSnapshot.approvalScopes ?? []).filter((s) => s.id !== scope.id);
			const nextScopes =
				scope.status === 'pending' || scope.status === 'active' ? [...others, scope] : others;
			agentSnapshot = {
				...agentSnapshot,
				approvalScopes: nextScopes
			};
			return;
		}
		if (evtType === 'RECEIPT' && evt.payload.receipt) {
			const receipt = evt.payload.receipt as OaeiReceipt;
			const nextReceipts = [
				receipt,
				...agentSnapshot.recentReceipts.filter((r) => r.id !== receipt.id)
			].slice(0, 80);
			agentSnapshot = {
				...agentSnapshot,
				recentReceipts: nextReceipts
			};
			return;
		}
		if (evtType === 'TURN_STATE') {
			agentSnapshot = {
				...agentSnapshot,
				activeTurn: (evt.payload.activeTurn as ActiveTurnState | null) ?? null
			};
			return;
		}
		if (evtType === 'HISTORY_CLEARED') {
			agentSnapshot = {
				...agentSnapshot,
				messages: []
			};
			return;
		}
		if ((evtType === 'CHOICE_REQUESTED' || evtType === 'CHOICE_ANSWERED') && evt.payload.choice) {
			const choice = evt.payload.choice as InteractiveChoicePrompt;
			const others = (agentSnapshot.pendingChoices ?? []).filter((c) => c.id !== choice.id);
			const nextChoices = choice.status === 'pending' ? [...others, choice] : others;
			agentSnapshot = {
				...agentSnapshot,
				pendingChoices: nextChoices
			};
			return;
		}
		if (evtType === 'TEXT_MESSAGE' && evt.payload.message) {
			const message = evt.payload.message as CoDriveMessage;
			const nextMessages = [
				...agentSnapshot.messages.filter((m) => m.id !== message.id),
				message
			].slice(-100);
			agentSnapshot = {
				...agentSnapshot,
				messages: nextMessages
			};
		}
	}

	// Keep the Agent OS EventSource alive at the page shell level so collapsing Co-Drive
	// never drops external MCP UI commands or live AgentPresenceOverlay updates.
	$effect(() => {
		if (typeof EventSource === 'undefined') return;
		void streamRevision;
		approvalConnection = 'connecting';
		const doorId = crypto.randomUUID();
		const es = new EventSource(`/api/local/agent-os/stream?window=${doorId}`);
		const stopPresence = watchStudioDoor(es, doorId, (available) => { voyagerAvailable = available; });
		es.onerror = () => {
			approvalConnection = 'offline';
		};

		const handleSseFrame = (raw: MessageEvent) => {
			try {
				const evt = JSON.parse(raw.data) as AgentOsEvent;
				applyAgentOsEvent(evt);
			} catch {
				// ignore malformed SSE frame
			}
		};

		for (const evtType of [
			'SNAPSHOT',
			'STATE_SNAPSHOT',
			'STATE_DELTA',
			'MODE_CHANGED',
			'WHEEL_STATE',
			'PRESENCE_UPDATE',
			'SPOTLIGHT_UPDATE',
			'TELEMETRY_UPDATE',
			'APPROVAL_REQUESTED',
			'APPROVAL_DECIDED',
			'APPROVAL_SCOPE_REQUESTED',
			'APPROVAL_SCOPE_UPDATED',
			'DELEGATED_APPROVAL_UPDATED',
			'PLAYLIST_REVIEW_UPDATED',
			'DOOR_PRESENCE_UPDATE',
			'CHOICE_REQUESTED',
			'CHOICE_ANSWERED',
			'TURN_STATE',
			'HISTORY_CLEARED',
			'RECEIPT',
			'TEXT_MESSAGE',
			'UI_COMMAND'
		]) {
			es.addEventListener(evtType, handleSseFrame as EventListener);
		}

		return () => {
			stopPresence();
			es.close();
		};
	});

	async function loadSelfDevStatus() {
		try {
			const res = await fetch('/api/local/agent-os/self-dev');
			if (!res.ok) return;
			const data = (await res.json()) as {
				ok?: boolean;
				status?: {
					branch?: string;
					worktrees?: Array<{ path: string; branch: string | null }>;
					lastVerification?: { ok?: boolean } | null;
				};
			};
			if (data.ok && data.status) {
				const extraWt = (data.status.worktrees ?? []).slice(1).find((w) => w.branch);
				selfDevBranch = extraWt?.branch ?? (data.status.lastVerification ? (data.status.branch ?? null) : null);
				selfDevVerified = Boolean(data.status.lastVerification?.ok);
			}
		} catch {
			// offline or disabled
		}
	}

	$effect(() => {
		if (typeof document === 'undefined') return;
		const initial = untrack(() => ({
			station: activeStation,
			projectId: selectedProjectId,
			sceneId: selectedSceneId
		}));
		const controller = createOperatorTelemetryController({
			throttleMs: 300,
			initialContext: initial,
			onEmit: (telemetry) => {
				void fetch('/api/local/agent-os/telemetry', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(telemetry)
				}).catch(() => {});
			},
			onHumanActivity: () => {
				if (agentSnapshot?.presence.status === 'acting') {
					void fetch('/api/local/agent-os/telemetry', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							humanInterrupt: true,
							station: activeStation,
							projectId: selectedProjectId,
							sceneId: selectedSceneId
						})
					}).catch(() => {});
				}
			}
		});
		telemetryController = controller;
		controller.start();
		return () => {
			controller.stop();
			if (telemetryController === controller) {
				telemetryController = null;
			}
		};
	});

	$effect(() => {
		telemetryController?.setContext({
			station: activeStation,
			projectId: selectedProjectId,
			sceneId: selectedSceneId
		});
	});

	$effect(() => {
		if (coDriveOpen) {
			void loadSelfDevStatus();
		}
	});

	function syncInputsFromSelection() {
		if (activeScene) {
			editCaption = activeScene.captionCue;
			editBpm = activeScene.bpm;
			if (!genPrompt.trim()) genPrompt = activeScene.audioPrompt;
			if (activeScene.peaksPath) {
				void loadPeaks(activeScene.peaksPath);
			} else if (projectReceipts[0]?.peaksPath) {
				void loadPeaks(projectReceipts[0].peaksPath);
			} else {
				peaksPreview = [];
			}
		}
		if (activeProject) {
			splitDrafts = activeProject.splits.map((s) => ({ ...s }));
			void recalculateSplits(splitDrafts);
		}
	}

	async function loadPeaks(peaksPath: string) {
		try {
			const res = await fetch(`/api/media?path=${encodeURIComponent(peaksPath)}`);
			if (res.ok) {
				const data = (await res.json()) as { peaks?: number[] };
				peaksPreview = data.peaks ?? [];
			}
		} catch {
			peaksPreview = [];
		}
	}

	async function loadPlugins() {
		const revision = ++pluginLoadRevision;
		try {
			const res = await fetch('/api/plugins');
			if (!res.ok) {
				if (revision === pluginLoadRevision) fleetAvailable = false;
				return;
			}
			const data = (await res.json()) as {
				installedPlugins?: WebMcpPlugin[];
				registries?: {
					stations?: Array<StationMeta & { order?: number }>;
				};
			};
			// A late response must not restore an add-on that was just disabled.
			if (revision !== pluginLoadRevision) return;
			fleetAvailable = hasWebMcpFleetTool(data.installedPlugins);
			const rawStations = data.registries?.stations ?? [];
			const nextPluginStations = rawStations.filter((st) => st.source === 'plugin');
			pluginStations = nextPluginStations;
			activeAddonsCount = (data.installedPlugins ?? []).filter((p) => p.enabled).length;

			const validIds = new Set([...STATIONS.map((s) => s.id), ...nextPluginStations.map((s) => s.id)]);
			if (!validIds.has(activeStation)) {
				activeStation = 'editor';
			}
		} catch {
			if (revision === pluginLoadRevision) fleetAvailable = false;
		}
	}

	// The project rail can switch while a previous fetch, render or undo is in flight.
	function adoptTimeline(next: StudioTimeline) {
		if (next.projectId !== selectedProjectId) return;
		if (pendingCuts.has(next.projectId)) {
			if (timeline?.projectId !== next.projectId) timeline = pendingDrafts.get(next.projectId) ?? next;
			return;
		}
		if (timeline?.projectId === next.projectId && (next.revision ?? 0) < (timeline.revision ?? 0)) return;
		timeline = next;
	}

	async function loadAll() {
		try {
			const [hRes, pRes, tRes, aRes] = await Promise.all([
				fetch('/api/health').then((r) => r.json()),
				fetch('/api/projects').then((r) => r.json()),
				fetch('/api/toolbox').then((r) => r.json()),
				fetch('/api/assets').then((r) => r.json()),
				loadPlugins()
			]);
			health = hRes;
			projects = pRes.projects ?? [];
			palettes = pRes.palettes ?? [];
			receipts = pRes.receipts ?? [];
			toolbox = tRes;
			assets = aRes.assets ?? [];

			const pid =
				projects.find((p) => p.id === selectedProjectId)?.id ??
				projects[0]?.id ??
				'proj-creator-launch';
			if (timeline?.projectId !== pid) timeline = null;
			selectedProjectId = pid;
			const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(pid)}`).then((r) =>
				r.json()
			);
			if (tlRes.ok && tlRes.timeline) adoptTimeline(tlRes.timeline);

			syncInputsFromSelection();
		} finally {
			initialLoading = false;
		}
	}

	async function switchProject(projectId: string) {
		if (timeline?.projectId !== projectId) timeline = null;
		selectedProjectId = projectId;
		void discoverEditorMedia(projectId);
		const proj = projects.find((p) => p.id === projectId);
		if (proj?.scenes[0]) selectedSceneId = proj.scenes[0].id;
		const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(projectId)}`).then((r) => r.json());
		if (tlRes.ok && tlRes.timeline) adoptTimeline(tlRes.timeline);
		syncInputsFromSelection();
	}

	async function createNewProject() {
		if (!newProjectTitle.trim()) return;
		creatingProject = true;
		try {
			const res = await fetch('/api/projects', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					title: newProjectTitle.trim(),
					category: newProjectCategory,
					bpm: Number(newProjectBpm) || 120,
					cubiSiteUrl: activeProject?.cubiSiteUrl || DEFAULT_CUBI_SITE_URL
				})
			}).then((r) => r.json());
			if (res.ok && res.project) {
				projects = [res.project, ...projects];
				newProjectTitle = '';
				newProjectOpen = false;
				await switchProject(res.project.id);
				showToast(`Created project "${res.project.title}"`);
			} else {
				showToast(`Create project failed: ${res.error}`);
			}
		} finally {
			creatingProject = false;
		}
	}

	async function generateImageTake() {
		if (!activeProject || !activeScene) return;
		generatingImage = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'generate_image',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					prompt: genPrompt.trim() || activeScene.title,
					preferOpenModel
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Generated 16:9 keyframe (${res.asset.engine} · ${res.asset.elapsedSeconds}s)`);
			} else {
				showToast(`Image generation failed: ${res.error}`);
			}
		} finally {
			generatingImage = false;
		}
	}

	async function generateAudioTake() {
		if (!activeProject || !activeScene) return;
		generatingAudio = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'generate_audio',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					prompt: genPrompt.trim() || activeScene.audioPrompt,
					bpm: activeScene.bpm,
					durationSeconds: 5,
					preferOpenModel
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Generated ${res.asset.durationSeconds}s audio take (${res.asset.engine})`);
			} else {
				showToast(`Audio generation failed: ${res.error}`);
			}
		} finally {
			generatingAudio = false;
		}
	}

	async function generateVoiceTake() {
		if (!activeProject || !activeScene) return;
		const text = genPrompt.trim() || activeScene.captionCue || activeProject.title;
		generatingVoice = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'generate_voice',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					text
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Synthesized ${res.asset.durationSeconds.toFixed(1)}s local voice cue (${res.asset.engine})`);
			} else {
				showToast(`Voice synthesis failed: ${res.error}`);
			}
		} finally {
			generatingVoice = false;
		}
	}

	async function scanProjectAssets() {
		if (!activeProject) return;
		scanningAssets = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'scan_assets',
					projectId: activeProject.id,
					sceneId: activeScene?.id
				})
			}).then((r) => r.json());
			if (res.ok) {
				if (res.registered > 0) await loadAll();
				showToast(`Scanned ${res.scanned} file(s); registered ${res.registered} new local asset(s).`);
			} else {
				showToast(`Folder scan failed: ${res.error}`);
			}
		} finally {
			scanningAssets = false;
		}
	}

	async function animateStillTake(asset: LocalAssetRecord) {
		if (!activeProject || !activeScene) return;
		animatingAssetId = asset.id;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'animate_still',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					imagePath: asset.outputPath,
					durationSeconds: 3,
					zoomEnd: 1.14
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Animated still → ${res.asset.durationSeconds}s BT.709 motion clip`);
			} else {
				showToast(`Animate failed: ${res.error}`);
			}
		} finally {
			animatingAssetId = null;
		}
	}

	async function refineWithOllama() {
		refiningPrompt = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'refine_prompt', prompt: genPrompt, goal: 'video' })
			}).then((r) => r.json());
			if (res.ok && res.refined) {
				genPrompt = res.refined;
				showToast(`Refined prompt locally via Ollama (${res.model})`);
			} else {
				showToast(`Ollama unavailable: ${res.error}`);
			}
		} finally {
			refiningPrompt = false;
		}
	}

	const SUPPORTED_MEDIA_EXT_RE = /\.(png|jpe?g|webp|mp4|webm|mov|wav|m4a|mp3|flac)$/i;

	async function importLocalFiles(files: FileList | File[]) {
		if (!activeProject) {
			showToast('No active project available for local import.');
			return;
		}
		const all = Array.from(files);
		const supported = all.filter(
			(f) => f.name && !f.name.startsWith('.') && SUPPORTED_MEDIA_EXT_RE.test(f.name)
		);
		if (supported.length === 0) {
			showToast('No supported video, audio, or image files found.');
			return;
		}

		importingFiles = true;
		let importedCount = 0;
		let failedCount = 0;
		const created: LocalAssetRecord[] = [];
		try {
			for (let i = 0; i < supported.length; i += 1) {
				const file = supported[i];
				importProgress = `Importing locally ${i + 1} / ${supported.length}: ${file.name} (not published)`;
				try {
					const fd = new FormData();
					fd.set('file', file);
					fd.set('projectId', activeProject.id);
					if (activeScene) fd.set('sceneId', activeScene.id);
					const res = await fetch('/api/assets', { method: 'POST', body: fd }).then((r) => r.json());
					if (res.ok && res.asset) {
						created.push(res.asset as LocalAssetRecord);
						importedCount += 1;
					} else {
						failedCount += 1;
					}
				} catch {
					failedCount += 1;
				}
			}
			if (created.length > 0) {
				assets = [...created.reverse(), ...assets];
				assetsTrayOpen = true;
			}
			const skipped = all.length - supported.length;
			const parts = [`Imported ${importedCount} local ${importedCount === 1 ? 'file' : 'files'}`];
			if (skipped > 0) parts.push(`${skipped} non-media skipped`);
			if (failedCount > 0) parts.push(`${failedCount} failed`);
			showToast(`${parts.join(' · ')} (Local Only)`);
		} finally {
			importingFiles = false;
			importProgress = null;
		}
	}

	async function handleFileImport(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const files = input.files;
		if (!files || files.length === 0) return;
		await importLocalFiles(files);
		input.value = '';
	}

	async function toggleAssetHeart(asset: LocalAssetRecord) {
		const next = !asset.hearted;
		assets = assets.map((a) => (a.id === asset.id ? { ...a, hearted: next } : a));
		const res = await fetch('/api/assets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'heart', assetId: asset.id, hearted: next })
		}).then((r) => r.json());
		if (!res.ok) {
			assets = assets.map((a) => (a.id === asset.id ? { ...a, hearted: !next } : a));
		}
	}

	// MCP saves arrive over SSE. Do not roll back newer revisions or switch projects on a late response.
	async function refreshEditorCut(id: string, message = 'Timeline updated by Co-Drive.') {
		try {
			const res = await fetch('/api/timeline?projectId=' + encodeURIComponent(id), { cache: 'no-store' });
			const { timeline: next } = (await res.json()) as { timeline?: StudioTimeline };
			if (!res.ok || next?.projectId !== id) throw Error();
			if (selectedProjectId !== id || timeline?.projectId !== id) return;
			if ((next.revision ?? 0) > (timeline.revision ?? 0)) {
				timeline = next;
				showToast(message);
			}
		} catch {
			if (selectedProjectId === id) showToast('Unable to refresh the cut. Reopen the project to see changes.');
		}
	}

	// A second edit can arrive before the first PUT finishes. Chain only this
	// project's own saves, never rebase a draft onto a concurrent MCP edit.
	const pendingCuts = new Map<string, Promise<StudioTimeline | null>>();
	const pendingDrafts = new Map<string, StudioTimeline>();

	async function editsSaved(id: string) {
		while (pendingCuts.has(id)) {
			if (!(await pendingCuts.get(id))) return false;
		}
		return selectedProjectId === id;
	}

	async function saveTimeline(next: StudioTimeline) {
		const previous = timeline;
		if (!previous || next.projectId !== previous.projectId) return false;
		const id = next.projectId;
		const pending = pendingCuts.get(id);
		next = { ...next, lastMasterPath: null };
		timeline = next;
		pendingDrafts.set(id, next);
		const save = (async () => {
			const base = pending ? await pending : previous;
			if (!base) return null;
			try {
				const res = await fetch('/api/timeline', {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ timeline: next, expectedRevision: base.revision })
				});
				const data = await res.json();
				if (res.ok && data.ok && data.timeline?.projectId === id) return data.timeline as StudioTimeline;
				throw new Error(data.message || 'Refresh the cut before retrying.');
			} catch (error) {
				if (timeline?.projectId === id) {
					if ((timeline.revision ?? 0) <= (base.revision ?? 0)) timeline = base;
					await refreshEditorCut(id);
					showToast(error instanceof Error ? `Timeline save failed: ${error.message}` : 'Unable to save timeline changes.');
				}
				return null;
			}
		})();
		pendingCuts.set(id, save);
		const saved = await save;
		if (pendingCuts.get(id) === save) {
			pendingCuts.delete(id);
			pendingDrafts.delete(id);
			if (saved) adoptTimeline(saved);
		}
		return !!saved;
	}

	async function addAssetToTimeline(asset: LocalAssetRecord, busOverride?: 'music' | 'voice' | 'sfx') {
		if (!timeline || timeline.projectId !== asset.projectId) return;
		let next: StudioTimeline;
		if (asset.kind === 'video' || asset.kind === 'image') {
			const clip = {
				id: `v-${Date.now().toString(36)}`,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				kind: asset.kind,
				startSeconds: timeline.videoClips.reduce((maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds), 0),
				durationSeconds: asset.durationSeconds > 0.5 ? Math.min(30, asset.durationSeconds) : 4,
				transitionIn: (timeline.videoClips.length === 0 ? 'cut' : 'fade') as 'cut' | 'fade',
				caption: ''
			};
			next = { ...timeline, videoClips: [...timeline.videoClips, clip] };
		} else {
			const bus: 'music' | 'voice' | 'sfx' =
				busOverride ??
				(asset.kind === 'voice' || /kokoro|qwen|dia|chatterbox/i.test(asset.engine)
					? 'voice'
					: /tangoflux|sfx/i.test(asset.engine)
						? 'sfx'
						: 'music');
			const busClips = timeline.audioClips.filter((c) => c.bus === bus);
			const nextStart = busClips.reduce(
				(maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds),
				0
			);
			const clip = {
				id: `a-${Date.now().toString(36)}`,
				bus,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: Number(nextStart.toFixed(3)),
				durationSeconds: Math.max(1, asset.durationSeconds || 5),
				gainDb: 0,
				muted: false
			};
			next = { ...timeline, audioClips: [...timeline.audioClips, clip] };
		}
		if (await saveTimeline(next)) showToast(`Added "${asset.engine}" take to Timeline`);
	}

	function adoptMaster(result: { timeline: StudioTimeline; receipt: RenderReceipt; cueSheet?: RenderCueSheet }) {
		const { timeline: next, receipt, cueSheet } = result;
		if (next.projectId !== selectedProjectId || receipt.projectId !== next.projectId) return;
		adoptTimeline(next);
		if (
			cueSheet?.projectId === next.projectId &&
			cueSheet.sha256 === receipt.sha256 &&
			next.revision === cueSheet.inputRevision + 1 &&
			timeline?.revision === next.revision &&
			timeline.lastMasterPath === receipt.outputPath
		) {
			review = { sheet: cueSheet, path: receipt.outputPath, revision: next.revision };
		}
	}

	async function renderTimelineMaster(tl: StudioTimeline) {
		renderingTimeline = true;
		renderError = null;
		try {
			const pending = pendingCuts.get(tl.projectId);
			const cut = pending ? await pending : tl;
			if (!cut || cut.projectId !== selectedProjectId) return;
			const res = await fetch('/api/timeline', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: cut.projectId,
					expectedRevision: cut.revision,
					runMasterQc: true
				})
			}).then((r) => r.json());
			if (!res.ok) {
				renderError = res.message ?? res.error ?? 'timeline_render_failed';
			} else {
				adoptMaster(res);
				showToast(
					res.timeline.lastMasterPath !== res.receipt.outputPath
						? 'Earlier cut rendered. Your latest edits are still in Live Cut.'
						: !res.qc?.ok || !res.receipt.qcPassed
							? 'Private render only. Check the soundtrack and final file before delivery.'
							: `Mastered ${res.receipt.durationSeconds}s BT.709 timeline (${res.receipt.elapsedSeconds}s · target ${cut.targetLufs} LUFS)`
				);
				await loadAll();
			}
		} catch {
			renderError = 'Unable to confirm the render. Check the project before trying again.';
		} finally {
			renderingTimeline = false;
		}
	}

	async function applyPaletteToScene(preset: PalettePreset) {
		if (!activeProject || !activeScene) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				sceneId: activeScene.id,
				expectedRevision: activeProject.revision,
				patch: {
					paletteId: preset.id,
					paletteAnchors: [...preset.anchors]
				}
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Applied ${preset.name} to "${activeScene.title}" (rev ${res.project.revision})`);
		} else {
			showToast(`Update refused: ${res.error}`);
		}
	}

	async function saveSceneEdits() {
		if (!activeProject || !activeScene) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				sceneId: activeScene.id,
				expectedRevision: activeProject.revision,
				patch: {
					captionCue: editCaption.trim(),
					bpm: Math.max(60, Math.min(200, Number(editBpm) || activeScene.bpm))
				}
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Saved scene "${activeScene.title}" (rev ${res.project.revision})`);
		} else {
			showToast(`Save refused: ${res.error}`);
		}
	}

	async function triggerProofRender() {
		if (!activeProject || !activeScene) return;
		renderingProof = true;
		renderError = null;
		try {
			const res = await fetch('/api/render/proof', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: activeProject.id,
					sceneId: activeScene.id,
					durationSeconds: 5
				})
			}).then((r) => r.json());
			if (!res.ok) {
				renderError = res.error ?? 'render_failed';
			} else {
				showToast(
					`Rendered 5s BT.709 proof + .m4a + peaks.json (${res.receipt.elapsedSeconds}s · ${res.receipt.encoder})`
				);
				await loadAll();
			}
		} finally {
			renderingProof = false;
		}
	}

	async function recalculateSplits(list: SplitCollaborator[]) {
		splitError = null;
		try {
			const res = await fetch('/api/splits/allocate', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					participants: list.map((s) => ({
						id: s.id,
						label: s.label,
						did: s.did || undefined,
						weight: Number(s.weight) || 0
					}))
				})
			}).then((r) => r.json());
			if (res.ok) splitAllocations = res.allocations;
			else splitError = res.error ?? 'split_error';
		} catch (err) {
			splitError = err instanceof Error ? err.message : String(err);
		}
	}

	function handleUpdateSplitDrafts(next: SplitCollaborator[]) {
		splitDrafts = next;
		void recalculateSplits(next);
	}

	async function saveSplitsToProject() {
		if (!activeProject) return;
		await recalculateSplits(splitDrafts);
		if (splitError) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				expectedRevision: activeProject.revision,
				patch: { splits: splitDrafts }
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Saved 10,000-bps split sheet (rev ${res.project.revision})`);
		} else {
			showToast(`Split save failed: ${res.error}`);
		}
	}

	async function saveCubiSiteUrl(nextUrl: string) {
		if (!activeProject || !nextUrl || activeProject.cubiSiteUrl === nextUrl) return;
		const saved = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				expectedRevision: activeProject.revision,
				patch: { cubiSiteUrl: nextUrl }
			})
		}).then((r) => r.json());
		if (saved.ok && saved.project) {
			projects = projects.map((p) => (p.id === saved.project.id ? saved.project : p));
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (inboxOpen || (e.target instanceof Element && e.target.closest('dialog[open]'))) return;
		const typing = isTypingTarget(e.target);

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			paletteOpen = !paletteOpen;
			return;
		}
		if (paletteOpen || connectAgentOpen || pluginManagerOpen) return;

		if (e.key === 'Escape') {
			if (isCompactViewport && leftRailOpen) {
				e.preventDefault();
				leftRailOpen = false;
				return;
			}
			if (isCompactViewport && coDriveOpen && coDriveDock === 'side') {
				e.preventDefault();
				coDriveOpen = false;
				return;
			}
			if (focusMode) {
				e.preventDefault();
				focusMode = false;
				return;
			}
		}

		if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing && e.key.toLowerCase() === 'z') {
			if (activeStation === 'editor' && activeProject) {
				e.preventDefault();
				void (e.shiftKey ? redoTimeline() : undoTimeline());
				return;
			}
		}
		if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !typing && e.key.toLowerCase() === 'y') {
			if (activeStation === 'editor' && activeProject) {
				e.preventDefault();
				void redoTimeline();
				return;
			}
		}
		if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing && e.key.toLowerCase() === 'b') {
			e.preventDefault();
			setLeftRailOpen(!leftRailOpen);
			return;
		}
		if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing && e.key.toLowerCase() === 'j') {
			e.preventDefault();
			toggleCoDrive();
			return;
		}
		if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			focusMode = !focusMode;
			return;
		}
		if (e.altKey && !e.ctrlKey && !e.metaKey) {
			const idx = Number(e.key) - 1;
			if (idx >= 0 && idx < allStations.length) {
				e.preventDefault();
				activeStation = allStations[idx].id;
				return;
			}
		}
	}

	async function undoTimeline() {
		if (!activeProject || !(await editsSaved(activeProject.id))) return;
		try {
			const res = await fetch('/api/timeline/undo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: activeProject.id })
			});
			const data = await res.json();
			if (res.ok && data.timeline) {
				adoptTimeline(data.timeline);
				showToast('Undid timeline change');
			} else if (data.message) {
				showToast(data.message);
			}
		} catch {
			showToast('Unable to undo timeline change');
		}
	}

	async function redoTimeline() {
		if (!activeProject || !(await editsSaved(activeProject.id))) return;
		try {
			const res = await fetch('/api/timeline/redo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: activeProject.id })
			});
			const data = await res.json();
			if (res.ok && data.timeline) {
				adoptTimeline(data.timeline);
				showToast('Redid timeline change');
			} else if (data.message) {
				showToast(data.message);
			}
		} catch {
			showToast('Unable to redo timeline change');
		}
	}

	async function exportTimelineOtio() {
		if (!activeProject || !(await editsSaved(activeProject.id))) return;
		try {
			const res = await fetch(`/api/timeline/otio?projectId=${encodeURIComponent(activeProject.id)}`);
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				otio?: unknown;
				error?: string;
			};
			if (!res.ok || !data.ok || !data.otio) {
				showToast(`OTIO export failed: ${data.error || `HTTP ${res.status}`}`);
				return;
			}
			const blob = new Blob([JSON.stringify(data.otio, null, 2)], { type: 'application/json' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `${activeProject.slug || activeProject.id}.otio`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			URL.revokeObjectURL(url);
			showToast(`Exported ${activeProject.slug || activeProject.id}.otio`);
		} catch {
			showToast('Unable to export OpenTimelineIO file.');
		}
	}

	async function importTimelineOtio(file: File) {
		if (!activeProject) return;
		const projectId = activeProject.id;
		try {
			const text = await file.text();
			if (!(await editsSaved(projectId))) return;
			const parsed = JSON.parse(text) as Record<string, unknown>;
			const res = await fetch('/api/timeline/otio', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: activeProject.id, otio: parsed })
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				timeline?: StudioTimeline;
				error?: string;
				message?: string;
			};
			if (!res.ok || !data.ok || !data.timeline) {
				showToast(`OTIO import failed: ${data.message || data.error || `HTTP ${res.status}`}`);
				return;
			}
			adoptTimeline(data.timeline);
			showToast(`Imported OpenTimelineIO cut from ${file.name}`);
		} catch (err) {
			showToast(`Invalid .otio JSON: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	let revealableTools = $derived<RevealableTool[]>([
		...allStations.map((s) => ({
			id: s.id,
			label: s.label,
			hint: s.hint,
			badge: s.source === 'plugin' ? 'Add-On' : undefined
		})),
		{
			id: 'projects',
			label: 'Projects & Scenes',
			hint: 'Switch projects, create scenes, and inspect local media counts'
		}
	]);

	let activeWorkflow = $derived<WorkflowThread | null>(
		activeWorkflowId ? (workflows.find((w) => w.id === activeWorkflowId) ?? null) : null
	);

	let activeWorkflowMessages = $derived<CoDriveMessage[]>(
		activeWorkflow ? activeWorkflow.messages : []
	);

	let pairedDomainLabel = $derived.by(() => {
		const isAuthed = Boolean(health?.cubiAuth?.configured);
		const raw = (activeProject?.cubiSiteUrl || health?.cubiAuth?.siteUrl || '').trim();
		if (!raw) return null;
		let host = raw;
		try {
			host = new URL(raw).host;
		} catch {
			host = raw;
		}
		const defaultHost = (() => {
			try {
				return new URL(DEFAULT_CUBI_SITE_URL).host.toLowerCase();
			} catch {
				return 'creatorcubi.link';
			}
		})();
		// Never display the seeded default placeholder as a connected domain unless actually authenticated.
		if (!isAuthed && host.toLowerCase() === defaultHost) {
			return null;
		}
		return host;
	});

	function persistWorkflows(next: WorkflowThread[]) {
		persistLayout('ocs.blankCanvas.workflows.v1', JSON.stringify(next.slice(0, 40)));
	}

	function persistRevealedTools(next: string[]) {
		persistLayout('ocs.blankCanvas.revealedTools.v1', JSON.stringify(next));
	}

	async function loadAgentBackendLabel() {
		try {
			const res = await fetch('/api/local/agent-os/backend');
			if (!res.ok) return;
			const data = (await res.json()) as {
				backend?: { provider?: string; model?: string; providers?: Array<{ id: string; label: string }> };
			};
			const b = data.backend;
			if (!b) return;
			const match = b.providers?.find((p) => p.id === b.provider);
			agentBackendLabel = match ? match.label.replace(/\s*\([^)]*\)\s*$/, '') : b.provider || 'Local Router';
		} catch {
			// keep fallback label
		}
	}

	function revealTools(toolIds: string[]) {
		let changed = false;
		const next = [...revealedToolIds];
		for (const id of toolIds) {
			if (!next.includes(id)) {
				next.push(id);
				changed = true;
			}
		}
		if (changed) {
			revealedToolIds = next;
			persistRevealedTools(next);
		}
	}

	function startWorkflowWithAsset(asset: LocalAssetRecord) {
		const name = asset.outputPath.split(/[\\/]/).pop() || asset.prompt || asset.id;
		activeWorkflowId = null;
		viewMode = 'workflow';
		projectsDrawerOpen = false;
		workflowInitialPrompt =
			asset.kind === 'audio'
				? `Work with my local audio "${name}" — check mastering/loudness and help me prep splits or a release.`
				: asset.kind === 'video'
					? `Work with my local video "${name}" — place it on the timeline for editing/QC and prepare it for release.`
					: `Work with my local image "${name}" — animate it into motion or use it in a timeline cut.`;
	}

	function toggleRevealTool(toolId: string) {
		const isShown = revealedToolIds.includes(toolId);
		const next = isShown
			? revealedToolIds.filter((id) => id !== toolId)
			: [...revealedToolIds, toolId];
		revealedToolIds = next;
		persistRevealedTools(next);
		if (isShown && viewMode === 'tool' && (activeStation === toolId || (toolId === 'projects' && projectsDrawerOpen))) {
			projectsDrawerOpen = false;
			viewMode = 'workflow';
		}
	}

	let songRequested = $state<string | null>(null);
	$effect(() => {
		if (!songRequested) return;
		if (viewMode !== 'tool' || activeStation !== 'editor' || activeProject?.id !== songRequested) {
			songRequested = null;
		} else if (workbench && timeline?.projectId === songRequested) {
			songRequested = null;
			untrack(() => workbench?.openSong());
		}
	});

	function openTool(toolId: string) {
		if (toolId === 'create-song') {
			if (!activeProject) return openTool('projects');
			songRequested = activeProject.id;
			toolId = 'editor';
		}
		if (!revealedToolIds.includes(toolId)) {
			const next = [...revealedToolIds, toolId];
			revealedToolIds = next;
			persistRevealedTools(next);
		}
		if (toolId === 'projects') {
			projectsDrawerOpen = true;
			if (isCompactViewport) leftRailOpen = false;
			return;
		}
		activeStation = toolId as StationId;
		viewMode = 'tool';
		projectsDrawerOpen = false;
		if (isCompactViewport) leftRailOpen = false;
	}

	async function startNewWorkflow() {
		activeWorkflowId = null;
		viewMode = 'workflow';
		projectsDrawerOpen = false;
		workflowNotice = null;
		if (isCompactViewport) leftRailOpen = false;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'clear_history' })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) acceptAgentResponse(data.snapshot);
			}
		} catch {
			// non-fatal
		}
	}

	function selectWorkflow(id: string) {
		activeWorkflowId = id;
		viewMode = 'workflow';
		projectsDrawerOpen = false;
		workflowNotice = null;
		if (isCompactViewport) leftRailOpen = false;
	}

	function deleteWorkflow(id: string) {
		const next = workflows.filter((w) => w.id !== id);
		workflows = next;
		persistWorkflows(next);
		if (activeWorkflowId === id) {
			activeWorkflowId = null;
		}
	}

	function deriveWorkflowTitle(text: string): string {
		const clean = text.replace(/\s+/g, ' ').trim();
		if (!clean) return 'Untitled Workflow';
		return clean.length > 48 ? `${clean.slice(0, 48).trimEnd()}…` : clean;
	}

	// Keep editor, review and local-only conversations out of workflow copies.
	function workflowHistory(snapshot: AgentOsSnapshot | null) {
		return (snapshot?.messages ?? [])
			.filter((message) => !message.projectId && !message.reviewOnly && !message.localOnly)
			.slice(-40);
	}

	function mergeThreadMessages(existing: CoDriveMessage[], incoming: CoDriveMessage[]): CoDriveMessage[] {
		const map = new Map<string, CoDriveMessage>();
		for (const m of existing) map.set(m.id, m);
		for (const m of incoming) map.set(m.id, m);
		return [...map.values()];
	}

	async function sendWorkflowMessage(text: string) {
		const msg = text.trim();
		if (!msg || workflowSending) return;
		workflowNotice = null;
		workflowSending = true;

		const now = Date.now();
		let targetId = activeWorkflowId;
		const optimisticId = `local_${now}`;
		const optimisticMsg: CoDriveMessage = {
			id: optimisticId,
			role: 'operator',
			text: msg,
			timestamp: new Date(now).toISOString()
		};

		if (!targetId) {
			targetId = `wf_${now}_${Math.random().toString(36).slice(2, 7)}`;
			const created: WorkflowThread = {
				id: targetId,
				title: deriveWorkflowTitle(msg),
				createdAt: now,
				updatedAt: now,
				messages: [optimisticMsg]
			};
			workflows = [created, ...workflows];
			activeWorkflowId = targetId;
			persistWorkflows(workflows);
		} else {
			workflows = workflows.map((w) =>
				w.id === targetId
					? { ...w, updatedAt: now, messages: [...w.messages, optimisticMsg] }
					: w
			);
			persistWorkflows(workflows);
		}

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
			if (data.snapshot) {
				acceptAgentResponse(data.snapshot);
				const snapMsgs = workflowHistory(data.snapshot);
				if (snapMsgs.length > 0) {
					workflows = workflows.map((w) => {
						if (w.id !== targetId) return w;
						const withoutOptimistic = w.messages.filter((m) => m.id !== optimisticId);
						return {
							...w,
							updatedAt: Date.now(),
							messages: mergeThreadMessages(withoutOptimistic, snapMsgs)
						};
					});
					persistWorkflows(workflows);
				}
			}
			if (res.status === 409) {
				workflowNotice = {
					tone: 'info',
					text: 'A turn is already running. Click Stop to cancel it first.'
				};
			} else if (!res.ok || data.ok === false) {
				workflowNotice = {
					tone: 'error',
					text: data.error || `Workflow request failed (HTTP ${res.status}).`
				};
			}
		} catch (err) {
			workflowNotice = {
				tone: 'error',
				text: err instanceof Error ? err.message : 'Unable to reach local Agent OS.'
			};
		} finally {
			workflowSending = false;
		}
	}

	async function abortWorkflowTurn() {
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'abort_turn', reason: 'operator_stop_button' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) acceptAgentResponse(data.snapshot);
		}
	}

	async function answerWorkflowChoice(choiceId: string, optionId: string) {
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'answer_choice', choiceId, optionId })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) acceptAgentResponse(data.snapshot);
		}
	}

	$effect(() => {
		const targetId = activeWorkflowId;
		const snapMsgs = workflowHistory(agentSnapshot);
		if (!targetId || snapMsgs.length === 0) return;
		untrack(() => {
			const current = workflows.find((w) => w.id === targetId);
			if (!current) return;
			const merged = mergeThreadMessages(
				current.messages.filter((m) => !m.id.startsWith('local_')),
				snapMsgs
			);
			if (merged.length !== current.messages.length) {
				workflows = workflows.map((w) =>
					w.id === targetId ? { ...w, updatedAt: Date.now(), messages: merged } : w
				);
				persistWorkflows(workflows);
			}
		});
	});

	function isSafePairingSiteUrl(raw: string): boolean {
		try {
			const parsed = new URL(raw);
			if (parsed.username || parsed.password) return false;
			if (parsed.protocol === 'https:') return true;
			const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
			return parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '::1');
		} catch {
			return false;
		}
	}

	async function completeAutoPairing(pairing: PendingCubiPairing): Promise<boolean> {
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'complete_pairing',
					siteUrl: pairing.siteUrl,
					pairCode: pairing.pairCode,
					ephemeralKey: pairing.ephemeralKey,
					allowCustomOrigin: false,
					projectId: activeProject?.id || selectedProjectId
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				siteUrl?: string;
			};
			if (!res.ok || !data.ok) return false;
			await loadAll();
			let host = data.siteUrl || pairing.siteUrl;
			try {
				host = new URL(host).host;
			} catch {
				// keep raw
			}
			showToast(`Auto-connected to ${host}`);
			return true;
		} catch {
			return false;
		}
	}

	async function checkAutoConnectBootstrap() {
		if (health?.cubiAuth?.configured) return;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'check_auto_connect',
					projectId: activeProject?.id || selectedProjectId
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				connected?: boolean;
				siteUrl?: string;
			};
			if (res.ok && data.connected) {
				await loadAll();
				let host = data.siteUrl || 'your site';
				try {
					host = new URL(host).host;
				} catch {
					// keep raw
				}
				showToast(`Auto-connected to ${host}`);
			}
		} catch {
			// non-fatal
		}
	}

	async function approveCubiPairing(opts?: { allowCustomOrigin?: boolean }) {
		if (!pendingPairing || pairingBusy) return;
		pairingBusy = true;
		pairingError = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'complete_pairing',
					siteUrl: pendingPairing.siteUrl,
					pairCode: pendingPairing.pairCode,
					ephemeralKey: pendingPairing.ephemeralKey,
					allowCustomOrigin: Boolean(opts?.allowCustomOrigin),
					projectId: activeProject?.id ?? undefined
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				siteUrl?: string;
				error?: string;
			};
			if (!res.ok || !data.ok) {
				pairingError = data.error || 'Pairing failed. Click 1-Click Pair in your Cubi again.';
				return;
			}
			const pairedSite = data.siteUrl || pendingPairing.siteUrl;
			pendingPairing = null;
			await loadAll();
			let host = pairedSite;
			try {
				host = new URL(pairedSite).host;
			} catch {
				// keep raw
			}
			showToast(`Connected to ${host} (saved to OS Keyring)`);
		} catch (err) {
			pairingError = err instanceof Error ? err.message : 'Network error completing pairing';
		} finally {
			pairingBusy = false;
		}
	}

	onMount(() => {
		// Detect 1-click Browser -> Open Creator Studio pairing handoff (`/?pair=1#site=...&code=...&k=...`)
		// Immediately scrub URL #fragment so the ephemeral key never stays in browser history.
		let autoPairCandidate: PendingCubiPairing | null = null;
		try {
			const currentUrl = new URL(window.location.href);
			if (currentUrl.searchParams.get('pair') === '1' && currentUrl.hash.length > 1) {
				const frag = new URLSearchParams(currentUrl.hash.slice(1));
				const siteUrl = frag.get('site')?.trim() ?? '';
				const pairCode = frag.get('code')?.trim() ?? '';
				const ephemeralKey = frag.get('k')?.trim() ?? '';
				window.history.replaceState(null, '', currentUrl.pathname);
				if (siteUrl && pairCode && ephemeralKey && isSafePairingSiteUrl(siteUrl)) {
					// Try silent completion first; the server only accepts already-trusted origins
					// (allowCustomOrigin: false) and rejects before the single-use code is consumed,
					// in which case the site trust approval modal is shown.
					autoPairCandidate = { siteUrl, pairCode, ephemeralKey };
				}
			}
		} catch {
			// Ignore malformed pairing hash
		}
		viewportWidth = window.innerWidth;
		try {
			const savedHot = localStorage.getItem('ocs.hot-skin.v1');
			const savedLegacy = localStorage.getItem('open-creator-studio:skin');
			if (savedHot) {
				applySkin(savedHot);
			} else if (savedLegacy) {
				applySkin(savedLegacy);
			} else {
				applySkin(skinStore.activeSkinId);
			}
			const savedLeftW = Number(localStorage.getItem('ocs.layout.leftWidth'));
			if (Number.isFinite(savedLeftW) && savedLeftW >= 200 && savedLeftW <= 380) {
				leftRailWidth = savedLeftW;
			}
			const savedCoW = Number(localStorage.getItem('ocs.layout.coDriveWidth'));
			if (Number.isFinite(savedCoW) && savedCoW >= 280 && savedCoW <= 520) {
				coDriveWidth = savedCoW;
			}
			const savedCoH = Number(localStorage.getItem('ocs.layout.coDriveHeight'));
			if (Number.isFinite(savedCoH) && savedCoH >= 180 && savedCoH <= 520) {
				coDriveHeight = savedCoH;
			}
			const savedLeftOpen = localStorage.getItem('ocs.layout.leftRailOpen');
			if (window.innerWidth < 1100) {
				leftRailOpen = false;
			} else if (savedLeftOpen !== null) {
				leftRailOpen = savedLeftOpen === 'true';
			}
			const savedWorkflows = localStorage.getItem('ocs.blankCanvas.workflows.v1');
			if (savedWorkflows) {
				const parsedWfs = JSON.parse(savedWorkflows) as WorkflowThread[];
				if (Array.isArray(parsedWfs)) workflows = parsedWfs;
			}
			const savedTools = localStorage.getItem('ocs.blankCanvas.revealedTools.v1');
			if (savedTools) {
				const parsedTools = JSON.parse(savedTools) as string[];
				if (Array.isArray(parsedTools)) revealedToolIds = parsedTools;
			}
		} catch {
			applySkin(skinStore.activeSkinId);
		}
		void loadAgentBackendLabel();
		const params = new URLSearchParams(window.location.search);
		const st = params.get('station') as StationId | null;
		const coDriveParam = params.get('codrive');
		const validApprovalId = readApprovalId(params.get('approval'));
		if (validApprovalId || (coDriveParam === '1' && !st)) {
			openApprovals(validApprovalId);
		} else if (coDriveParam === '1') {
			coDriveOpen = true;
		}
		void loadAll().then(async () => {
			if (autoPairCandidate) {
				const ok = await completeAutoPairing(autoPairCandidate);
				if (!ok) {
					pendingPairing = autoPairCandidate;
				}
			} else {
				void checkAutoConnectBootstrap();
			}
			void loadFleetDomains();
			if (st && allStations.some((s) => s.id === st)) {
				openTool(st);
			}
		});
	});
</script>

{#snippet approvalEntry()}
	<button type="button" data-testid="open-approvals" aria-haspopup="dialog"
		aria-expanded={inboxOpen} onclick={() => openApprovals()}
		class="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-lg border border-[#38584e] bg-[#132620] px-3 text-[13px] font-medium text-[#89e8c8] hover:bg-[#203b32] focus-visible:outline-2 focus-visible:outline-[#89e8c8]">
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
			stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d="M12 2 4 5v6c0 5 3.5 8.5 8 11 4.5-2.5 8-6 8-11V5zM8.5 12l2.5 2.5 4.5-5" />
		</svg>
		Approvals
		<span aria-live="polite" aria-atomic="true">
			{#if agentStreamConnected}
				<span class={queue.count ? 'rounded-full bg-[#89e8c8] px-1.5 py-0.5 font-semibold text-[#10211c]' : 'text-[#abc6bf]'}>{queue.count}</span>
				<span class="sr-only"> pending</span>
			{:else}
				<span class="sr-only">{approvalConnection}</span><span aria-hidden="true">{approvalConnection === 'offline' ? '!' : '…'}</span>
			{/if}
		</span>
	</button>
{/snippet}

{#snippet cards(view: 'pending' | 'active' | 'all')}
	<ApprovalCards queue={displayedQueue} {view} onConfirmed={confirmDecision} connected={agentStreamConnected}
		busy={approvalBusy} bind:notice={approvalNotice}
		durations={scopeDurations} narrowedScopeMap={delegatedSelections}
		focusedApprovalId={inboxOpen ? focusedApprovalId : null} />
{/snippet}

{#snippet inlineApprovals()}
	{#if !inboxOpen && (queue.count || queue.active.length || approvalNotice || approvalBusy.size)}
		<div data-oaei-ignore="true" class="max-h-[60vh] min-h-0 overflow-y-auto p-3">
			{@render cards('all')}
		</div>
	{/if}
{/snippet}

{#if inboxOpen}
	<ApprovalInbox {voyagerAvailable} {queue} showAll={() => openApprovals()} connection={approvalConnection} {focusedApprovalId} {inboxRevision} {cards}
		reconnect={() => (streamRevision += 1)}
		onClose={() => {
			inboxOpen = false;
			focusedApprovalId = null;
		}} />
{/if}

<svelte:window bind:innerWidth={viewportWidth} onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col overflow-hidden bg-[#060606] text-white">
	<CommandPalette
		open={paletteOpen}
		stations={allStations}
		{skinId}
		{projects}
		{activeProject}
		{focusMode}
		{leftRailOpen}
		{coDriveOpen}
		onClose={() => (paletteOpen = false)}
		onSelectStation={(id) => openTool(id)}
		onSelectProject={(id) => void switchProject(id)}
		onSelectScene={(id) => {
			selectedSceneId = id;
			syncInputsFromSelection();
		}}
		onSelectSkin={applySkin}
		onToggleLeftRail={() => setLeftRailOpen(!leftRailOpen)}
		onToggleFocus={() => (focusMode = !focusMode)}
		onToggleCoDrive={viewMode === 'tool' && !focusMode ? toggleCoDrive : undefined}
		onOpenApprovals={() => openApprovals()}
		onOpenConnectAgent={() => (connectAgentOpen = true)}
		onOpenPlugins={() => (pluginManagerOpen = true)}
		onOpenRemixSearch={() => {
			openTool('lab');
			labRemixSearchOpen = true;
		}}
		onGenerateImage={generateImageTake}
		onTriggerProof={triggerProofRender}
	/>

	<ConnectAgentModal
		open={connectAgentOpen}
		cubiDomain={pairedDomainLabel}
		cubiEmail={health?.cubiAuth?.email ?? null}
		projectTitle={activeProject?.title ?? null}
		onClose={() => {
			connectAgentOpen = false;
			void loadAgentBackendLabel();
		}}
	/>

	<ConnectSiteModal
		open={connectSiteOpen}
		projectId={activeProject?.id ?? null}
		currentSiteUrl={activeProject?.cubiSiteUrl || health?.cubiAuth?.siteUrl || ''}
		isConnected={Boolean(pairedDomainLabel)}
		authStatus={health?.cubiAuth ?? null}
		onClose={() => {
			connectSiteOpen = false;
			void loadFleetDomains();
		}}
		onSaveSiteUrl={async (url) => {
			lastProbedCubiOrigin = '';
			await saveCubiSiteUrl(url);
			void loadFleetDomains();
		}}
		onRefreshAuth={async () => {
			lastProbedCubiOrigin = '';
			await loadAll();
			void loadFleetDomains();
		}}
		onOpenOcmeCloud={() => openTool('publish')}
		onOpenCubiCubesManager={() => openTool('cubicubes')}
		onStartWorkflowPrompt={(prompt) => {
			viewMode = 'workflow';
			workflowInitialPrompt = prompt;
		}}
		onToast={showToast}
	/>

	<PluginManagerModal
		open={pluginManagerOpen}
		onClose={() => (pluginManagerOpen = false)}
		onPluginsUpdated={loadPlugins}
		onNavigateStation={(id) => openTool(id)}
	/>

	{#if pendingPairing}
		<CubiPairingModal
			pending={pendingPairing}
			busy={pairingBusy}
			error={pairingError}
			onApprove={approveCubiPairing}
			onCancel={() => {
				pendingPairing = null;
				pairingError = null;
			}}
		/>
	{/if}

	<AgentPresenceOverlay presence={agentSnapshot?.presence ?? null} />

	{#if statusToast}
		<div
			role="status"
			aria-live="polite"
			class="fixed right-5 bottom-5 z-50 border border-[#222222] bg-[#0e0e0e] px-4 py-2.5 font-mono text-[11px] text-white"
		>
			{statusToast}
		</div>
	{/if}

	<!-- Blank Canvas Shell: Left Sidebar (Workflows + Tools) + Main Stage -->
	<div class="relative flex min-h-0 flex-1">
		{#if !focusMode}
			<BlankCanvasSidebar
				open={leftRailOpen}
				isDrawer={isCompactViewport}
				{viewMode}
				{workflows}
				{activeWorkflowId}
				activeTasks={liveActiveTasks}
				controlState={liveControlState}
				allTools={revealableTools}
				{revealedToolIds}
				activeToolId={projectsDrawerOpen ? 'projects' : activeStation}
				agentLabel={agentBackendLabel}
				cubiDomain={pairedDomainLabel}
				cubiConnected={Boolean(health?.cubiAuth?.configured && pairedDomainLabel && cubiSiteReachable === 'online')}
				cubiOffline={Boolean(pairedDomainLabel && cubiSiteReachable === 'offline')}
				pendingApprovalsCount={agentStreamConnected ? queue.count : 0}
				onOpenApprovals={() => openApprovals()}
				onNewWorkflow={() => void startNewWorkflow()}
				onSelectWorkflow={selectWorkflow}
				onDeleteWorkflow={deleteWorkflow}
				onOpenActiveTask={handleOpenActiveTask}
				onTakeControl={() => void takeControlFromAgent()}
				onResumeAgent={() => void resumeAgentControl()}
				onSelectTool={openTool}
				onToggleRevealTool={toggleRevealTool}
				onOpenConnectAgent={() => (connectAgentOpen = true)}
				onOpenConnectSite={() => (connectSiteOpen = true)}
				onOpenPalette={() => (paletteOpen = true)}
				onClose={() => setLeftRailOpen(false)}
			/>
		{/if}

		<!-- Projects & Scenes Drawer (only when revealed & selected from Tools) -->
		{#if projectsDrawerOpen}
			<button
				type="button"
				aria-label="Close projects drawer"
				onclick={() => (projectsDrawerOpen = false)}
				class="fixed inset-0 z-30 bg-black/65"
			></button>
			<div class="fixed inset-y-0 left-0 z-40 flex h-full">
				<ProjectSceneRail
					{projects}
					{activeProject}
					{selectedProjectId}
					{selectedSceneId}
					{activeStation}
					projectAssetCount={projectAssets.length}
					projectReceiptCount={projectReceipts.length}
					hostPlatform={health?.platform ?? 'local'}
					hostArch={health?.arch ?? ''}
					hwEncoder={health?.hardwareAcceleration ?? 'cpu'}
					bind:newProjectOpen
					bind:newProjectTitle
					bind:newProjectCategory
					bind:newProjectBpm
					{creatingProject}
					isDrawer={true}
					widthPx={280}
					onSwitchProject={(id) => {
						void switchProject(id);
						projectsDrawerOpen = false;
					}}
					onCreateProject={() => void createNewProject()}
					onSelectScene={(sceneId) => {
						selectedSceneId = sceneId;
						syncInputsFromSelection();
						projectsDrawerOpen = false;
					}}
					onClose={() => (projectsDrawerOpen = false)}
				/>
			</div>
		{/if}

		{#if viewMode === 'workflow'}
			<BlankCanvasWorkflow
				{projectBriefs}
				workflowTitle={activeWorkflow ? activeWorkflow.title : 'New Workflow'}
				messages={activeWorkflowMessages}
				snapshot={agentSnapshot}
				{approvalEntry}
				approvalCards={inlineApprovals}
				pendingCount={queue.count}
				connected={agentStreamConnected}
				sending={workflowSending}
				agentLabel={agentBackendLabel}
				cubiDomain={pairedDomainLabel}
				cubiEmail={health?.cubiAuth?.email ?? null}
				cubiConnected={Boolean(health?.cubiAuth?.configured && pairedDomainLabel && cubiSiteReachable === 'online')}
				cubiOffline={Boolean(pairedDomainLabel && cubiSiteReachable === 'offline')}
				{fleetDomains}
				onSelectDomain={async (origin) => {
					lastProbedCubiOrigin = '';
					await saveCubiSiteUrl(origin);
					showToast(`Switched active domain to ${origin.replace(/^https?:\/\//i, '')}`);
				}}
				sidebarOpen={leftRailOpen}
				activeTasksCount={liveAttentionTasksCount}
				controlState={liveControlState}
				{assetsTrayOpen}
				notice={workflowNotice}
				localAssets={projectAssets}
				{importingFiles}
				{importProgress}
				initialPromptDraft={workflowInitialPrompt}
				onConsumeInitialPrompt={() => (workflowInitialPrompt = null)}
				onSend={sendWorkflowMessage}
				onAbort={abortWorkflowTurn}
				onAnswerChoice={answerWorkflowChoice}
				onToggleSidebar={() => setLeftRailOpen(!leftRailOpen)}
				onTakeControl={() => void takeControlFromAgent()}
				onResumeAgent={() => void resumeAgentControl()}
				onToggleAssetsTray={() => (assetsTrayOpen = !assetsTrayOpen)}
				onOpenPalette={() => (paletteOpen = true)}
				onOpenConnectAgent={() => (connectAgentOpen = true)}
				onOpenConnectSite={() => (connectSiteOpen = true)}
				onImportFiles={importLocalFiles}
				onRevealTools={revealTools}
				onOpenTool={openTool}
				onNewWorkflow={() => void startNewWorkflow()}
				onRefreshAssets={refreshCloudAssets}
				activeProjectId={activeProject?.id ?? null}
				timelineTarget={timeline && timeline.projectId === activeProject?.id ? timeline.targetLufs : activeProject?.targetLufs}
				activeProjectTitle={activeProject?.title ?? null}
				projectsLoading={initialLoading}
				activeSceneId={activeScene?.id ?? null}
				onMasterRendered={adoptMaster}
				onAutoCutFailure={(id) => {
					if (review?.sheet.projectId === id) review = null;
					if (id === selectedProjectId) void refreshEditorCut(id, 'Auto-Cut saved edits before rendering stopped.');
				}}
				onAssetGenerated={(asset) => {
					assets = [asset, ...assets];
					showToast(`Generated ${asset.kind} take (${asset.engine})`);
				}}
			/>
		{:else}
			<!-- Revealed Tool Viewport (One page at a time, preserving all existing functionality) -->
			<div class="flex min-h-0 min-w-0 flex-1 flex-col bg-[#060606]">
				<div class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[#1e1e1e] px-3 py-1">
					<div class="flex min-w-0 max-w-full items-center gap-3">
						{#if !leftRailOpen}
							<button
								type="button"
								onclick={() => setLeftRailOpen(true)}
								class="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373] transition-colors hover:text-white"
							>
								☰ Menu
							</button>
						{/if}
						<button
							type="button"
							onclick={() => (viewMode = 'workflow')}
							class="font-mono text-[11px] uppercase tracking-[0.1em] text-[#9a9a9a] transition-colors hover:text-white"
						>
							← Workflow
						</button>
						{@render approvalEntry()}
						<span class="bc-caption min-w-0 truncate text-white">{activeStationMeta.label}</span>
					</div>
					<div class="flex max-w-full min-w-0 items-center gap-3 whitespace-nowrap">
						<button
							type="button"
							onclick={() => (projectsDrawerOpen = !projectsDrawerOpen)}
							class="min-w-0 max-w-48 truncate font-mono text-[11px] uppercase tracking-[0.08em] text-[#a3a3a3] transition-colors hover:text-white"
						>
							{activeProject?.title ?? 'Projects'}
						</button>
						<span class="h-3 w-px bg-[#222222]" aria-hidden="true"></span>
						<button
							type="button"
							data-testid="top-assets-tray-btn"
							aria-expanded={assetsTrayOpen}
							onclick={() => (assetsTrayOpen = !assetsTrayOpen)}
							class="font-mono text-[11px] uppercase tracking-[0.1em] transition-colors {assetsTrayOpen
								? 'text-white'
								: 'text-[#737373] hover:text-white'}"
						>
							Assets · {projectAssets.length}
						</button>
						<span class="h-3 w-px bg-[#222222]" aria-hidden="true"></span>
						<button
							type="button"
							onclick={() => (paletteOpen = true)}
							class="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373] transition-colors hover:text-white"
						>
							⌘K
						</button>
					</div>
				</div>

				<div class="flex min-h-0 min-w-0 flex-1 {coDriveDock === 'bottom' ? 'flex-col' : 'flex-row'}">
					<main class="@container min-h-0 min-w-0 flex-1 overflow-y-auto p-5 lg:p-8">
						<div class="{focusMode ? 'max-w-none' : 'mx-auto max-w-[1440px]'}">
				{#if activeStation === 'lab' && activeScene}
					<StationModelLab
						{activeProject}
						{activeScene}
						{toolbox}
						{projectAssets}
						{palettes}
						bind:labRemixSearchOpen
						bind:preferOpenModel
						bind:genPrompt
						bind:editCaption
						bind:editBpm
						{generatingImage}
						{generatingAudio}
						{generatingVoice}
						{scanningAssets}
						{refiningPrompt}
						{animatingAssetId}
						onToast={showToast}
						onReloadAll={loadAll}
						onAssetCreated={(asset) => {
							assets = [asset, ...assets];
						}}
						onFileImport={handleFileImport}
						onGenerateImage={generateImageTake}
						onGenerateAudio={generateAudioTake}
						onGenerateVoice={generateVoiceTake}
						onScanAssets={scanProjectAssets}
						onRefineWithOllama={refineWithOllama}
						onToggleAssetHeart={toggleAssetHeart}
						onAddAssetToTimeline={addAssetToTimeline}
						onAnimateStill={animateStillTake}
						onSaveSceneEdits={saveSceneEdits}
						onApplyPalette={applyPaletteToScene}
					/>

				{:else if activeStation === 'editor' && activeProject && activeScene}
					<div class="space-y-4">
						<StationHeader
							title="Station 2 · Timeline & Visual Editor"
							subtitle={`Collab · ${activeProject.title} · ${timeline?.bpm ?? activeScene.bpm} BPM · ${timeline?.fps ?? 30} fps`}
						>
							{#snippet actions()}
								<CompareCuts {receipts} {projects} projectId={activeProject.id} onPosition={(seconds) => {
									document.querySelectorAll<HTMLMediaElement>('main video, main audio').forEach((media)=>media.pause());
									return workbench?.pauseAndSeek(seconds) ?? 0;
								}} />
								<button
									type="button"
									onclick={() => (activeStation = 'lab')}
									class="studio-btn"
								>
									Model Lab
								</button>
								<button
									type="button"
									data-oaei-target="render-proof"
									disabled={renderingProof}
									onclick={triggerProofRender}
									class="studio-btn"
								>
									{renderingProof ? 'Rendering…' : 'Render 5s proof'}
								</button>
							{/snippet}
						</StationHeader>

						{#if renderError}
							<div class="studio-alert studio-alert-danger">
								Render Error: {renderError}
							</div>
						{/if}

						<!-- Multitrack NLE Video & Audio Editor (Primary Above-the-Fold Surface) -->
						<div data-oaei-target="timeline-workbench">
							{#key timeline?.projectId}
							<TimelineWorkbench
								bind:this={workbench}
								{activeScene}
								onAssetCreated={(asset) => {
									assets = [asset, ...assets.filter((a) => a.id !== asset.id)];
								}}
								projectName={activeProject.title}
								snapshot={agentSnapshot}
								pendingCount={agentStreamConnected ? queue.count : 0}
								backend={agentBackendLabel}
								connected={agentStreamConnected}
								onConnect={() => (connectAgentOpen = true)}
								onSnapshot={acceptAgentResponse}
								onOpenLab={() => openTool('lab')}
								onReview={() => {
									if (queue.count && !agentSnapshot?.pendingChoices?.some((c) => c.status === 'pending')) {
										openApprovals();
										return;
									}
									focusMode = false;
									coDriveOpen = true;
								}}
								{timeline}
								assets={projectAssets}
								fallbackVideoPath={latestVideoPath}
								rendering={renderingTimeline}
								onSaveTimeline={saveTimeline}
								onRenderTimeline={renderTimelineMaster}
								onUndo={undoTimeline}
								onRedo={redoTimeline}
								onExportOtio={exportTimelineOtio}
								onImportOtio={importTimelineOtio}
							/>
							{/key}
						</div>

						{#if review && review.sheet.projectId === activeProject.id && timeline?.projectId === activeProject.id && timeline.revision === review.revision && timeline.lastMasterPath === review.path}
							{#key review}
								<RenderCueReview sheet={review.sheet} />
							{/key}
						{/if}

						<!-- Keyboard Screening Room & Packet-Exact Layer Review -->
						<ScreeningRoomReview receipts={projectReceipts} />

						<!-- Live Beat Stage & Active Scene Deck (Collapsible for Focus) -->
						<div class="studio-panel">
							<div class="studio-panel-head">
								<div class="flex items-center gap-2">
									<div class="studio-panel-title">Live Beat Stage &amp; Active Scene · {activeScene.title}</div>
									<span class="studio-pill studio-pill-accent">{activeScene.bpm} BPM · {activeScene.musicalKey}</span>
								</div>
								<button
									type="button"
									aria-expanded={!beatStageCollapsed}
									onclick={() => (beatStageCollapsed = !beatStageCollapsed)}
									class="studio-btn studio-btn-sm"
								>
									{beatStageCollapsed ? 'Expand Stage' : 'Hide Stage'}
								</button>
							</div>
							{#if !beatStageCollapsed}
								<div class="grid gap-4 p-3.5 @3xl:grid-cols-12">
									<div class="@3xl:col-span-7">
										<BeatCanvasPreview scene={activeScene} projectTitle={activeProject.title} />
									</div>

									<div class="space-y-3 @3xl:col-span-5">
										<div class="studio-panel" data-oaei-target="scene-inspector">
											<div class="studio-panel-head">
												<div class="studio-panel-title">Scene Notes</div>
												<span class="font-mono text-[10px] text-[var(--ink-label)]">{activeScene.genre} · {activeScene.paletteId}</span>
											</div>
											<div class="space-y-2 p-3 text-[11px]">
												<p class="italic text-[var(--ink-bright)]">“{activeScene.captionCue}”</p>
												<p class="text-[var(--ink-muted)]">{activeScene.productionNotes}</p>
											</div>
										</div>
									</div>
								</div>
							{/if}
						</div>
					</div>

				{:else if activeStation === 'audio' && activeProject && activeScene}
					<StationAudioMastering
						timelineTarget={timeline?.projectId === activeProject.id ? timeline.targetLufs : undefined}
						{activeProject}
						{activeScene}
						assets={projectAssets}
						receipts={projectReceipts}
						{peaksPreview}
						onAssetsChanged={() => void loadAll()}
					/>

				{:else if activeStation === 'splits' && activeProject}
					<div data-oaei-target="station-splits-panel">
						<StationSplitSheet
							{activeProject}
							{splitDrafts}
							{splitAllocations}
							{splitError}
							ownerEmail={health?.cubiAuth?.email ?? ''}
							cubiSiteUrl={activeProject.cubiSiteUrl || DEFAULT_CUBI_SITE_URL}
							onUpdateDrafts={handleUpdateSplitDrafts}
							onSaveSplits={saveSplitsToProject}
							onGoToPublish={() => (activeStation = 'publish')}
							onToast={showToast}
						/>
					</div>

				{:else if activeStation === 'publish'}
					<div data-oaei-target="station-publish-panel">
						<StationOcmeCloud
							{activeProject}
							receipts={projectReceipts}
							assets={projectAssets}
							{splitDrafts}
							{splitAllocations}
							authStatus={health?.cubiAuth ?? null}
							onSaveSiteUrl={saveCubiSiteUrl}
							onGoToSplits={() => (activeStation = 'splits')}
							onToast={showToast}
							onRefreshAuth={loadAll}
						/>
					</div>

				{:else if activePluginStation}
					{#if activePluginStation.componentKey === 'cubicube-manager'}
						<CubiCubeManagerStation
							{activeProject}
							authStatus={health?.cubiAuth ?? null}
							onSaveSiteUrl={saveCubiSiteUrl}
							onOpenPlugins={() => (pluginManagerOpen = true)}
							onGoToPublish={() => (activeStation = 'publish')}
							onToast={showToast}
						/>
					{:else}
						<div class="space-y-4">
							<StationHeader
								title={activePluginStation.label}
								subtitle={activePluginStation.hint}
							>
								{#snippet badges()}
									<span class="studio-pill studio-pill-accent">
										External Add-On: {activePluginStation.pluginId ?? activePluginStation.id}
									</span>
								{/snippet}
								{#snippet actions()}
									<button
										type="button"
										onclick={() => (pluginManagerOpen = true)}
										class="studio-btn studio-btn-sm"
									>
										Manage Add-Ons
									</button>
								{/snippet}
							</StationHeader>
							<div class="studio-panel p-5 text-[12px] text-[var(--ink-muted)]">
								External add-on station <span class="font-mono text-[var(--ink-bright)]">{activePluginStation.id}</span> is active and mounted.
							</div>
						</div>
					{/if}

				{:else}
					<div class="studio-empty mx-auto my-12 max-w-md space-y-2">
						<div class="text-[13px] font-semibold text-[var(--ink-bright)]">
							{initialLoading ? `Loading ${STUDIO_DISPLAY_NAME}…` : 'No active project selected'}
						</div>
						<p class="text-[11px] text-[var(--ink-label)]">
							{initialLoading
								? 'Connecting to local FFmpeg, toolbox readiness, and project workspace.'
								: 'Open the Projects rail (Ctrl+B) to select or create a creator project.'}
						</p>
						{#if !initialLoading}
							<button
								type="button"
								onclick={() => setLeftRailOpen(true)}
								class="studio-btn studio-btn-primary mt-2"
							>
								Open Projects Rail
							</button>
						{/if}
					</div>
				{/if}
				</div>
			</main>

				{#if !focusMode && coDriveOpen}
					{#if coDriveDock === 'side' && isCompactViewport}
						<button
							type="button"
							aria-label="Close Co-Drive rail"
							onclick={() => (coDriveOpen = false)}
							class="fixed inset-0 top-12 z-30 bg-black/65"
						></button>
					{:else if coDriveDock === 'side'}
						<SplitHandle
							orientation="vertical"
							inverted
							value={coDriveWidth}
							min={280}
							max={520}
							label="Resize Co-Drive rail"
							onChange={setCoDriveWidth}
							onReset={() => setCoDriveWidth(340)}
						/>
					{:else}
						<SplitHandle
							orientation="horizontal"
							inverted
							value={coDriveHeight}
							min={180}
							max={520}
							label="Resize Co-Drive dock"
							onChange={setCoDriveHeight}
							onReset={() => setCoDriveHeight(280)}
						/>
					{/if}
					<AgentCoDriveRail
						bind:dock={coDriveDock}
						bind:snapshot={() => agentSnapshot, acceptAgentResponse}
						approvalCards={inlineApprovals}
						connected={agentStreamConnected}
						{activeStation}
						{selfDevBranch}
						{selfDevVerified}
						isDrawer={coDriveDock === 'side' && isCompactViewport}
						widthPx={coDriveWidth}
						heightPx={coDriveHeight}
						onOpenConnectModal={() => (connectAgentOpen = true)}
						onClose={() => (coDriveOpen = false)}
					/>
				{/if}
				</div>
			</div>
		{/if}

		<!-- Collapsible Right-Side Assets Tray -->
		{#key focusedAsset}
        <BlankCanvasAssetsTray
            {focusedAsset}
			open={assetsTrayOpen}
			isDrawer={isCompactViewport}
			assets={projectAssets}
			cubiSiteUrl={activeProject?.cubiSiteUrl || health?.cubiAuth?.siteUrl || DEFAULT_CUBI_SITE_URL}
			cubiDomain={pairedDomainLabel}
			authConfigured={Boolean(health?.cubiAuth?.configured)}
			importing={importingFiles}
			{importProgress}
			{animatingAssetId}
			onClose={() => {assetsTrayOpen=false;focusedAsset='';}}
			onImportFiles={importLocalFiles}
			onScanAssets={scanProjectAssets}
			onToggleHeart={toggleAssetHeart}
			onAddToTimeline={addAssetToTimeline}
			onAnimateStill={animateStillTake}
			onStartWorkflowWithAsset={(asset) => {
				startWorkflowWithAsset(asset);
				if (isCompactViewport) assetsTrayOpen = false;
			}}
			onOpenTool={openTool}
			onOpenConnectSite={() => (connectSiteOpen = true)}
		/>
        {/key}
	</div>
</div>
