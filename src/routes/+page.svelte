<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import StudioHeader from '$lib/components/StudioHeader.svelte';
	import CommandPalette from '$lib/components/CommandPalette.svelte';
	import ProjectSceneRail from '$lib/components/ProjectSceneRail.svelte';
	import SplitHandle from '$lib/components/ui/SplitHandle.svelte';
	import StationHeader from '$lib/components/ui/StationHeader.svelte';
	import BeatCanvasPreview from '$lib/components/BeatCanvasPreview.svelte';
	import StationModelLab from '$lib/components/StationModelLab.svelte';
	import TimelineWorkbench from '$lib/components/TimelineWorkbench.svelte';
	import StationSplitSheet from '$lib/components/StationSplitSheet.svelte';
	import StationOcmeCloud from '$lib/components/StationOcmeCloud.svelte';
	import StationAudioMastering from '$lib/components/StationAudioMastering.svelte';
	import ScreeningRoomReview from '$lib/components/ScreeningRoomReview.svelte';
	import AgentCoDriveRail from '$lib/components/AgentCoDriveRail.svelte';
	import AgentPresenceOverlay from '$lib/components/AgentPresenceOverlay.svelte';
	import ConnectAgentModal from '$lib/components/ConnectAgentModal.svelte';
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
		type RenderReceipt,
		type SplitCollaborator,
		type StationId,
		type StationMeta,
		type StudioTimeline
	} from '$lib/studio/types';

	const skinStore = getStudioSkinStore();

	let activeStation = $state<StationId>('editor');
	let skinId = $derived<HotSkinId>(skinStore.activeSkinId);
	let viewportWidth = $state(1440);
	let isCompactViewport = $derived(viewportWidth < 1100);
	let focusMode = $state(false);
	let paletteOpen = $state(false);
	let leftRailOpen = $state(true);
	let leftRailWidth = $state(244);
	let coDriveOpen = $state(false);
	let coDriveDock = $state<'side' | 'bottom'>('side');
	let coDriveWidth = $state(340);
	let coDriveHeight = $state(280);
	let connectAgentOpen = $state(false);
	let pluginManagerOpen = $state(false);
	let pluginStations = $state<StationMeta[]>([]);
	let activeAddonsCount = $state(0);
	let pendingPairing = $state<PendingCubiPairing | null>(null);
	let pairingBusy = $state(false);
	let pairingError = $state<string | null>(null);
	let agentSnapshot = $state<AgentOsSnapshot | null>(null);
	let agentStreamConnected = $state(false);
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
	let renderError = $state<string | null>(null);
	let statusToast = $state<string | null>(null);
	let peaksPreview = $state<number[]>([]);

	// Splits state
	let splitDrafts = $state<SplitCollaborator[]>([]);
	let splitAllocations = $state<
		Array<{ id: string; label?: string; did?: string; basisPoints: number; percentage: number }>
	>([]);
	let splitError = $state<string | null>(null);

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
	let pendingApprovalsCount = $derived(
		(agentSnapshot?.pendingApprovals ?? []).filter((p) => p.status === 'pending').length
	);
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
		if (command === 'studio.pluginsChanged') {
			void loadPlugins();
			return;
		}
		if (command === 'studio.navigateStation') {
			const station = String(args.station ?? '') as StationId;
			if (allStations.some((s) => s.id === station)) {
				activeStation = station;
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
			activeStation = 'lab';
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

	function applyAgentOsEvent(evt: AgentOsEvent) {
		const evtType = String(evt.type ?? '');
		if ((evtType === 'SNAPSHOT' || evtType === 'STATE_SNAPSHOT') && evt.payload.snapshot) {
			agentSnapshot = evt.payload.snapshot as AgentOsSnapshot;
			return;
		}
		if (evtType === 'UI_COMMAND') {
			const seq = typeof evt.seq === 'number' ? evt.seq : 0;
			if (seq > 0 && seq <= lastUiCommandSeq) return;
			if (seq > 0) lastUiCommandSeq = seq;
			handleAgentUiCommand(
				String(evt.payload.command ?? ''),
				(evt.payload.args as Record<string, unknown>) ?? {}
			);
			return;
		}
		if (!agentSnapshot) return;

		if (evtType === 'STATE_DELTA') {
			const delta = (evt.payload.delta ?? evt.payload) as Partial<AgentOsSnapshot>;
			agentSnapshot = { ...agentSnapshot, ...delta };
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
			const prompt = evt.payload.prompt as ApprovalPrompt;
			const others = agentSnapshot.pendingApprovals.filter((p) => p.id !== prompt.id);
			const nextApprovals =
				prompt.status === 'pending' || prompt.status === 'approved' ? [...others, prompt] : others;
			agentSnapshot = {
				...agentSnapshot,
				pendingApprovals: nextApprovals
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
		const es = new EventSource('/api/local/agent-os/stream');
		es.onopen = () => {
			agentStreamConnected = true;
		};
		es.onerror = () => {
			agentStreamConnected = false;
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
			agentStreamConnected = false;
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
		try {
			const res = await fetch('/api/plugins');
			if (!res.ok) return;
			const data = (await res.json()) as {
				installedPlugins?: Array<{ enabled?: boolean }>;
				registries?: {
					stations?: Array<StationMeta & { order?: number }>;
				};
			};
			const rawStations = data.registries?.stations ?? [];
			const nextPluginStations = rawStations.filter((st) => st.source === 'plugin');
			pluginStations = nextPluginStations;
			activeAddonsCount = (data.installedPlugins ?? []).filter((p) => p.enabled).length;

			const validIds = new Set([...STATIONS.map((s) => s.id), ...nextPluginStations.map((s) => s.id)]);
			if (!validIds.has(activeStation)) {
				activeStation = 'editor';
			}
		} catch {
			// Ignore transient plugin load failure
		}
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
			selectedProjectId = pid;
			const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(pid)}`).then((r) =>
				r.json()
			);
			if (tlRes.ok) timeline = tlRes.timeline;

			syncInputsFromSelection();
		} finally {
			initialLoading = false;
		}
	}

	async function switchProject(projectId: string) {
		selectedProjectId = projectId;
		const proj = projects.find((p) => p.id === projectId);
		if (proj?.scenes[0]) selectedSceneId = proj.scenes[0].id;
		const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(projectId)}`).then((r) => r.json());
		if (tlRes.ok) timeline = tlRes.timeline;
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

	async function handleFileImport(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file || !activeProject) return;
		const fd = new FormData();
		fd.set('file', file);
		fd.set('projectId', activeProject.id);
		if (activeScene) fd.set('sceneId', activeScene.id);
		const res = await fetch('/api/assets', { method: 'POST', body: fd }).then((r) => r.json());
		input.value = '';
		if (res.ok && res.asset) {
			assets = [res.asset, ...assets];
			showToast(`Imported ${file.name} into Take Bin`);
		} else {
			showToast(`Import failed: ${res.error}`);
		}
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

	async function saveTimeline(next: StudioTimeline) {
		const previous = timeline;
		timeline = next;
		try {
			const res = await fetch('/api/timeline', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					timeline: next,
					expectedRevision: previous?.revision
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				timeline?: StudioTimeline;
				error?: string;
				message?: string;
			};
			if (res.ok && data.ok && data.timeline) {
				timeline = data.timeline;
			} else {
				timeline = previous;
				showToast(`Timeline save failed: ${data.message || data.error || `HTTP ${res.status}`}`);
			}
		} catch {
			timeline = previous;
			showToast('Unable to save timeline changes.');
		}
	}

	async function addAssetToTimeline(asset: LocalAssetRecord, busOverride?: 'music' | 'voice' | 'sfx') {
		if (!timeline) return;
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
		await saveTimeline(next);
		showToast(`Added "${asset.engine}" take to Timeline`);
	}

	async function renderTimelineMaster(tl: StudioTimeline) {
		renderingTimeline = true;
		renderError = null;
		try {
			const res = await fetch('/api/timeline', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: tl.projectId, timeline: tl })
			}).then((r) => r.json());
			if (!res.ok) {
				renderError = res.error ?? 'timeline_render_failed';
			} else {
				timeline = res.timeline;
				showToast(
					`Mastered ${res.receipt.durationSeconds}s BT.709 timeline (${res.receipt.elapsedSeconds}s · ${tl.targetLufs} LUFS)`
				);
				await loadAll();
			}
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
			coDriveOpen = !coDriveOpen;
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
		if (!activeProject) return;
		try {
			const res = await fetch('/api/timeline/undo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: activeProject.id })
			});
			const data = await res.json();
			if (res.ok && data.timeline) {
				timeline = data.timeline;
				showToast('Undid timeline change');
			} else if (data.message) {
				showToast(data.message);
			}
		} catch {
			showToast('Unable to undo timeline change');
		}
	}

	async function redoTimeline() {
		if (!activeProject) return;
		try {
			const res = await fetch('/api/timeline/redo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: activeProject.id })
			});
			const data = await res.json();
			if (res.ok && data.timeline) {
				timeline = data.timeline;
				showToast('Redid timeline change');
			} else if (data.message) {
				showToast(data.message);
			}
		} catch {
			showToast('Unable to redo timeline change');
		}
	}

	async function exportTimelineOtio() {
		if (!activeProject) return;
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
		try {
			const text = await file.text();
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
			timeline = data.timeline;
			showToast(`Imported OpenTimelineIO cut from ${file.name}`);
		} catch (err) {
			showToast(`Invalid .otio JSON: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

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
			activeStation = 'publish';
			showToast(`Paired with ${pairedSite} (saved to OS Keyring)`);
		} catch (err) {
			pairingError = err instanceof Error ? err.message : 'Network error completing pairing';
		} finally {
			pairingBusy = false;
		}
	}

	onMount(() => {
		// Detect 1-click Browser -> Open Creator Studio pairing handoff (`/?pair=1#site=...&code=...&k=...`)
		// Immediately scrub URL #fragment so the ephemeral key never stays in browser history.
		try {
			const currentUrl = new URL(window.location.href);
			if (currentUrl.searchParams.get('pair') === '1' && currentUrl.hash.length > 1) {
				const frag = new URLSearchParams(currentUrl.hash.slice(1));
				const siteUrl = frag.get('site')?.trim() ?? '';
				const pairCode = frag.get('code')?.trim() ?? '';
				const ephemeralKey = frag.get('k')?.trim() ?? '';
				window.history.replaceState(null, '', currentUrl.pathname);
				if (siteUrl && pairCode && ephemeralKey && isSafePairingSiteUrl(siteUrl)) {
					pendingPairing = { siteUrl, pairCode, ephemeralKey };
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
		} catch {
			applySkin(skinStore.activeSkinId);
		}
		const params = new URLSearchParams(window.location.search);
		const st = params.get('station') as StationId | null;
		void loadAll().then(() => {
			if (st && allStations.some((s) => s.id === st)) {
				activeStation = st;
			}
		});
	});
</script>

<svelte:window bind:innerWidth={viewportWidth} onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-body)] text-[var(--ink-main)]">
	{#if !focusMode}
		<StudioHeader
			stations={allStations}
			{activeStation}
			onSelectStation={(id) => (activeStation = id)}
			{skinId}
			onSelectSkin={applySkin}
			{activeProject}
			{focusMode}
			{leftRailOpen}
			{coDriveOpen}
			wheelHeld={agentSnapshot?.wheelHeldByOperator ?? false}
			{pendingApprovalsCount}
			{activeAddonsCount}
			onToggleLeftRail={() => setLeftRailOpen(!leftRailOpen)}
			onToggleFocus={() => (focusMode = !focusMode)}
			onToggleCoDrive={() => (coDriveOpen = !coDriveOpen)}
			onOpenConnectAgent={() => (connectAgentOpen = true)}
			onOpenPlugins={() => (pluginManagerOpen = true)}
			onOpenPalette={() => (paletteOpen = true)}
		/>
	{:else}
		<div
			data-testid="focus-stage-bar"
			class="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-[var(--border-panel)] bg-[var(--bg-titlebar)]/95 px-3.5 py-1.5 shadow-2xl backdrop-blur-md"
		>
			<span class="font-mono text-[10px] font-semibold text-[var(--accent-primary-ink)]">
				{activeStationIndex} · {activeStationMeta.shortLabel}
			</span>
			{#if activeProject}
				<span class="hidden max-w-[180px] truncate text-[11px] text-[var(--ink-muted)] sm:inline">
					{activeProject.title}
				</span>
			{/if}
			{#if pendingApprovalsCount > 0}
				<button
					type="button"
					onclick={() => {
						focusMode = false;
						coDriveOpen = true;
					}}
					class="rounded-full border border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-warn-ink)]"
				>
					{pendingApprovalsCount} Approval{pendingApprovalsCount === 1 ? '' : 's'} Pending
				</button>
			{/if}
			<button
				type="button"
				onclick={() => (focusMode = false)}
				class="studio-btn studio-btn-sm studio-btn-accent rounded-full"
			>
				Exit Focus Stage (F)
			</button>
		</div>
	{/if}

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
		onSelectStation={(id) => (activeStation = id)}
		onSelectProject={(id) => void switchProject(id)}
		onSelectScene={(id) => {
			selectedSceneId = id;
			syncInputsFromSelection();
		}}
		onSelectSkin={applySkin}
		onToggleLeftRail={() => setLeftRailOpen(!leftRailOpen)}
		onToggleFocus={() => (focusMode = !focusMode)}
		onToggleCoDrive={() => (coDriveOpen = !coDriveOpen)}
		onOpenConnectAgent={() => (connectAgentOpen = true)}
		onOpenPlugins={() => (pluginManagerOpen = true)}
		onOpenRemixSearch={() => {
			activeStation = 'lab';
			labRemixSearchOpen = true;
		}}
		onGenerateImage={generateImageTake}
		onTriggerProof={triggerProofRender}
	/>

	<ConnectAgentModal
		open={connectAgentOpen}
		onClose={() => (connectAgentOpen = false)}
	/>

	<PluginManagerModal
		open={pluginManagerOpen}
		onClose={() => (pluginManagerOpen = false)}
		onPluginsUpdated={loadPlugins}
		onNavigateStation={(id) => (activeStation = id)}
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
			class="fixed right-4 bottom-4 z-50 rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-titlebar)] px-3.5 py-2 text-[11px] font-medium text-[var(--ink-bright)] shadow-xl"
		>
			{statusToast}
		</div>
	{/if}

	<!-- Main Workspace Body -->
	<div class="relative flex min-h-0 flex-1">
		{#if !focusMode && leftRailOpen}
			{#if isCompactViewport}
				<button
					type="button"
					aria-label="Close projects rail"
					onclick={() => (leftRailOpen = false)}
					class="fixed inset-0 top-[44px] z-30 bg-black/50 backdrop-blur-[1px]"
				></button>
			{/if}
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
				isDrawer={isCompactViewport}
				widthPx={leftRailWidth}
				onSwitchProject={(id) => {
					void switchProject(id);
					if (isCompactViewport) leftRailOpen = false;
				}}
				onCreateProject={() => void createNewProject()}
				onSelectScene={(sceneId) => {
					selectedSceneId = sceneId;
					syncInputsFromSelection();
					if (isCompactViewport) leftRailOpen = false;
				}}
				onClose={() => setLeftRailOpen(false)}
			/>
			{#if !isCompactViewport}
				<SplitHandle
					orientation="vertical"
					value={leftRailWidth}
					min={200}
					max={380}
					label="Resize projects rail"
					onChange={setLeftRailWidth}
					onReset={() => setLeftRailWidth(244)}
				/>
			{/if}
		{/if}

		<!-- Center/Right Active Station Surface + Collapsible Co-Drive Dock -->
		<div class="flex min-h-0 min-w-0 flex-1 {coDriveDock === 'bottom' ? 'flex-col' : 'flex-row'}">
			<main class="@container min-h-0 min-w-0 flex-1 overflow-y-auto p-4 lg:p-5 {focusMode ? 'pb-16' : ''}">
				<div class="{focusMode ? 'max-w-none' : 'mx-auto max-w-[1600px]'}">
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
							subtitle="Beat-locked live stage, multitrack NLE assembly, and $0 local BT.709 H.264 MP4 + .m4a + peaks.json renderer."
						>
							{#snippet actions()}
								<button
									type="button"
									onclick={() => (activeStation = 'lab')}
									class="studio-btn"
								>
									← Open Model Lab
								</button>
								<button
									type="button"
									data-oaei-target="render-proof"
									disabled={renderingProof}
									onclick={triggerProofRender}
									class="studio-btn"
								>
									{renderingProof ? 'Rendering 5s BT.709 Proof…' : 'Render 5s BT.709 Proof + Audio Proxy ($0)'}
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
							<TimelineWorkbench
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
						</div>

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
							{initialLoading ? 'Loading Open Creator Studio…' : 'No active project selected'}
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
						class="fixed inset-0 top-[44px] z-30 bg-black/50 backdrop-blur-[1px]"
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
					bind:snapshot={agentSnapshot}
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
</div>
