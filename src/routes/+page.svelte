<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import StudioHeader from '$lib/components/StudioHeader.svelte';
	import CommandPalette from '$lib/components/CommandPalette.svelte';
	import BeatCanvasPreview from '$lib/components/BeatCanvasPreview.svelte';
	import AssetTakeBin from '$lib/components/AssetTakeBin.svelte';
	import AethrMusicDeck from '$lib/components/AethrMusicDeck.svelte';
	import TimelineWorkbench from '$lib/components/TimelineWorkbench.svelte';
	import StationSplitSheet from '$lib/components/StationSplitSheet.svelte';
	import StationOcmeCloud from '$lib/components/StationOcmeCloud.svelte';
	import OcmeRemixSearchPanel from '$lib/components/OcmeRemixSearchPanel.svelte';
	import AgentCoDriveRail from '$lib/components/AgentCoDriveRail.svelte';
	import AgentPresenceOverlay from '$lib/components/AgentPresenceOverlay.svelte';
	import ConnectAgentModal from '$lib/components/ConnectAgentModal.svelte';
	import { getStudioSkinStore } from '$lib/skins/store.svelte';
	import type { HotSkinId } from '$lib/skins/types';
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
	import {
		createOperatorTelemetryController,
		type OperatorTelemetryController
	} from '@open-creator-studio/agent-os/client-telemetry';
	import type {
		AgentOsEvent,
		AgentOsSnapshot,
		AgentPresence,
		AgentSpotlight,
		ApprovalPrompt,
		AutonomyMode,
		CoDriveMessage,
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
		type StudioTimeline
	} from '$lib/studio/types';

	const skinStore = getStudioSkinStore();

	let activeStation = $state<StationId>('editor');
	let skinId = $derived<HotSkinId>(skinStore.activeSkinId);
	let focusMode = $state(false);
	let paletteOpen = $state(false);
	let coDriveOpen = $state(false);
	let coDriveDock = $state<'side' | 'bottom'>('side');
	let connectAgentOpen = $state(false);
	let agentSnapshot = $state<AgentOsSnapshot | null>(null);
	let agentStreamConnected = $state(false);
	let selfDevBranch = $state<string | null>(null);
	let selfDevVerified = $state(false);
	let labRemixSearchOpen = $state(false);
	let telemetryController: OperatorTelemetryController | null = null;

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
	let newProjectCategory = $state<'music-video' | 'action-sports' | 'audio-release' | 'channel-promo'>('music-video');
	let newProjectBpm = $state(122);
	let creatingProject = $state(false);

	// Scene & Open Model Lab state
	let editCaption = $state('');
	let editBpm = $state(118);
	let genPrompt = $state('Obsidian broadcast stage, dramatic rim light, kinetic geometric horizon');
	let preferOpenModel = $state(false);
	let generatingImage = $state(false);
	let generatingAudio = $state(false);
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
		if (command === 'studio.navigateStation') {
			const station = String(args.station ?? '') as StationId;
			if (STATIONS.some((s) => s.id === station)) {
				activeStation = station;
				const meta = STATIONS.find((s) => s.id === station);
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
		if (command === 'studio.transport') {
			const action = String(args.action ?? '');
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
				} else if (action === 'seek' && typeof args.seconds === 'number' && Number.isFinite(args.seconds)) {
					media.currentTime = Math.max(0, args.seconds);
				}
			}
			showToast(
				action === 'seek' && typeof args.seconds === 'number'
					? `Co-Drive seeked to ${args.seconds.toFixed(1)}s`
					: `Co-Drive transport: ${action}`
			);
		}
	}

	function applyAgentOsEvent(evt: AgentOsEvent) {
		const evtType = String(evt.type ?? '');
		if ((evtType === 'SNAPSHOT' || evtType === 'STATE_SNAPSHOT') && evt.payload.snapshot) {
			agentSnapshot = evt.payload.snapshot as AgentOsSnapshot;
			return;
		}
		if (evtType === 'UI_COMMAND') {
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
			} else if (receipts[0]?.peaksPath) {
				void loadPeaks(receipts[0].peaksPath);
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

	async function loadAll() {
		const [hRes, pRes, tRes, aRes] = await Promise.all([
			fetch('/api/health').then((r) => r.json()),
			fetch('/api/projects').then((r) => r.json()),
			fetch('/api/toolbox').then((r) => r.json()),
			fetch('/api/assets').then((r) => r.json())
		]);
		health = hRes;
		projects = pRes.projects ?? [];
		palettes = pRes.palettes ?? [];
		receipts = pRes.receipts ?? [];
		toolbox = tRes;
		assets = aRes.assets ?? [];

		const pid = projects.find((p) => p.id === selectedProjectId)?.id ?? projects[0]?.id ?? 'proj-creator-launch';
		selectedProjectId = pid;
		const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(pid)}`).then((r) => r.json());
		if (tlRes.ok) timeline = tlRes.timeline;

		syncInputsFromSelection();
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
		timeline = next;
		const res = await fetch('/api/timeline', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ timeline: next })
		}).then((r) => r.json());
		if (res.ok && res.timeline) timeline = res.timeline;
	}

	async function addAssetToTimeline(asset: LocalAssetRecord) {
		if (!timeline) return;
		let next: StudioTimeline;
		if (asset.kind === 'video' || asset.kind === 'image') {
			const clip = {
				id: `v-${Date.now().toString(36)}`,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				kind: asset.kind,
				startSeconds: timeline.videoClips.reduce((acc, c) => acc + c.durationSeconds, 0),
				durationSeconds: asset.durationSeconds > 0.5 ? Math.min(5, asset.durationSeconds) : 3,
				transitionIn: (timeline.videoClips.length === 0 ? 'cut' : 'fade') as 'cut' | 'fade',
				caption: ''
			};
			next = { ...timeline, videoClips: [...timeline.videoClips, clip] };
		} else {
			const clip = {
				id: `a-${Date.now().toString(36)}`,
				bus: (asset.kind === 'voice' ? 'voice' : 'music') as 'music' | 'voice' | 'sfx',
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: 0,
				durationSeconds: Math.max(2, asset.durationSeconds || 5),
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
		const target = e.target as HTMLElement | null;
		const typing = target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			paletteOpen = !paletteOpen;
			return;
		}
		if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			focusMode = !focusMode;
			return;
		}
		if ((e.altKey || e.ctrlKey) && !e.metaKey) {
			const idx = Number(e.key) - 1;
			if (idx >= 0 && idx < STATIONS.length) {
				e.preventDefault();
				activeStation = STATIONS[idx].id;
				return;
			}
		}
		if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
			e.preventDefault();
			const cur = STATIONS.findIndex((s) => s.id === activeStation);
			const delta = e.key === 'ArrowRight' ? 1 : -1;
			activeStation = STATIONS[(cur + delta + STATIONS.length) % STATIONS.length].id;
		}
	}

	onMount(() => {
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
		} catch {
			applySkin(skinStore.activeSkinId);
		}
		const params = new URLSearchParams(window.location.search);
		const st = params.get('station') as StationId | null;
		if (st && STATIONS.some((s) => s.id === st)) activeStation = st;
		void loadAll();
	});
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col bg-[var(--bg-body)] text-[var(--ink-main)]">
	{#if !focusMode}
		<StudioHeader
			{activeStation}
			onSelectStation={(id) => (activeStation = id)}
			{skinId}
			onSelectSkin={applySkin}
			{activeProject}
			{toolbox}
			{focusMode}
			{coDriveOpen}
			wheelHeld={agentSnapshot?.wheelHeldByOperator ?? false}
			onToggleFocus={() => (focusMode = !focusMode)}
			onToggleCoDrive={() => (coDriveOpen = !coDriveOpen)}
			onOpenConnectAgent={() => (connectAgentOpen = true)}
			onOpenPalette={() => (paletteOpen = true)}
		/>
	{:else}
		<div class="fixed top-3 right-3 z-40">
			<button
				type="button"
				onclick={() => (focusMode = false)}
				class="studio-btn studio-btn-sm shadow-lg"
			>
				Exit Focus Stage (F)
			</button>
		</div>
	{/if}

	<CommandPalette
		open={paletteOpen}
		{skinId}
		{activeProject}
		{focusMode}
		{coDriveOpen}
		onClose={() => (paletteOpen = false)}
		onSelectStation={(id) => (activeStation = id)}
		onSelectScene={(id) => {
			selectedSceneId = id;
			syncInputsFromSelection();
		}}
		onSelectSkin={applySkin}
		onToggleFocus={() => (focusMode = !focusMode)}
		onToggleCoDrive={() => (coDriveOpen = !coDriveOpen)}
		onOpenConnectAgent={() => (connectAgentOpen = true)}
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

	<AgentPresenceOverlay presence={agentSnapshot?.presence ?? null} />

	{#if statusToast}
		<div
			class="fixed right-4 bottom-4 z-50 rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-titlebar)] px-3.5 py-2 text-[11px] font-medium text-[var(--ink-bright)] shadow-xl"
		>
			{statusToast}
		</div>
	{/if}

	<!-- Main Workspace Body -->
	<div class="flex min-h-0 flex-1">
		{#if !focusMode}
			<!-- Left Scene Rail -->
			<aside
				class="hidden w-56 shrink-0 flex-col border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] md:flex lg:w-64"
			>
				<div class="border-b border-[var(--border-subtle)] px-3 py-2.5 space-y-2">
					<div class="flex items-center justify-between gap-1.5">
						<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
							Projects ({projects.length})
						</div>
						<button
							type="button"
							data-testid="new-project-toggle"
							onclick={() => (newProjectOpen = !newProjectOpen)}
							class="studio-btn studio-btn-sm studio-btn-accent !h-5 !px-1.5"
						>
							{newProjectOpen ? 'Cancel' : '+ New'}
						</button>
					</div>

					{#if newProjectOpen}
						<div class="space-y-1.5 rounded-[5px] border border-[var(--border-panel)] bg-[var(--bg-inspector)] p-2">
							<input
								type="text"
								bind:value={newProjectTitle}
								data-testid="new-project-title"
								placeholder="Project title…"
								class="studio-input"
							/>
							<div class="flex gap-1">
								<select bind:value={newProjectCategory} class="studio-select flex-1">
									<option value="music-video">Music Video</option>
									<option value="audio-release">Audio Single</option>
									<option value="action-sports">Action Sports</option>
									<option value="channel-promo">Channel Promo</option>
								</select>
								<input type="number" bind:value={newProjectBpm} min="60" max="200" class="studio-input !w-14 font-mono" />
							</div>
							<button
								type="button"
								disabled={creatingProject || !newProjectTitle.trim()}
								onclick={createNewProject}
								data-testid="create-project-btn"
								class="studio-btn studio-btn-sm studio-btn-primary w-full"
							>
								{creatingProject ? 'Creating…' : 'Create Project'}
							</button>
						</div>
					{:else}
						<select
							aria-label="Active project"
							data-oaei-target="project-selector"
							value={selectedProjectId}
							onchange={(e) => void switchProject((e.currentTarget as HTMLSelectElement).value)}
							class="studio-select w-full"
						>
							{#each projects as p (p.id)}
								<option value={p.id}>{p.title}</option>
							{/each}
						</select>
					{/if}
				</div>
				<div class="flex-1 space-y-1.5 overflow-y-auto p-2.5">
					{#if activeProject}
						{#each activeProject.scenes as sc (sc.id)}
							<button
								type="button"
								data-oaei-target="scene-card"
								data-oaei-item-id={sc.id}
								onclick={() => {
									selectedSceneId = sc.id;
									syncInputsFromSelection();
								}}
								class="w-full rounded-[6px] border p-2.5 text-left transition-colors {selectedSceneId === sc.id
									? 'border-[var(--accent-primary-border)] bg-[var(--state-active)]'
									: 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-panel)]'}"
							>
								<div class="flex items-center justify-between font-mono text-[10px]">
									<span class="text-[var(--accent-primary-ink)]">0{sc.index + 1} · {sc.bpm} BPM</span>
									<span class="text-[var(--ink-label)]">{sc.musicalKey}</span>
								</div>
								<div class="mt-1 text-[12px] font-semibold text-[var(--ink-bright)]">{sc.title}</div>
								<div class="mt-0.5 text-[10px] text-[var(--ink-label)]">
									{sc.genre} · {sc.paletteId}
								</div>
								<div class="mt-2 flex items-center gap-1">
									{#each sc.paletteAnchors as hex}
										<span
											class="h-2 w-4 rounded-sm border border-white/10"
											style="background-color: {hex}"
										></span>
									{/each}
									{#if sc.renderedVisualPath}
										<span class="ml-auto font-mono text-[9px] text-[var(--accent-ready-ink)]">READY</span>
									{/if}
								</div>
							</button>
						{/each}
					{/if}
				</div>
				<div class="border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[10px] text-[var(--ink-label)]">
					<div class="truncate">
						Host: <span class="font-mono text-[var(--ink-main)]">{health?.platform}/{health?.arch} · {health?.hardwareAcceleration}</span>
					</div>
					<div class="mt-0.5 truncate">
						Assets: <span class="font-mono text-[var(--accent-primary-ink)]">{assets.length} takes</span> · <span class="font-mono">{receipts.length} renders</span>
					</div>
				</div>
			</aside>
		{/if}

		<!-- Center/Right Active Station Surface + Collapsible Co-Drive Dock -->
		<div class="flex min-h-0 min-w-0 flex-1 {coDriveDock === 'bottom' ? 'flex-col' : 'flex-row'}">
			<main class="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 lg:p-5">
				{#if activeStation === 'lab' && activeScene}
					<div class="mx-auto max-w-6xl space-y-4">
						<div class="flex flex-wrap items-center justify-between gap-3">
							<div>
								<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 1 · Open Model Lab &amp; Media Ingest</h1>
								<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
									Run open-source local models (sd.cpp, Wan2.2, ACE-Step, SA3, Kokoro, ComfyUI, Ollama), pull cleared OCME remix stems, or run built-in FFmpeg/Sharp generators.
								</p>
							</div>
							<div class="flex flex-wrap items-center gap-2">
								<button
									type="button"
									data-testid="lab-remix-search-toggle"
									data-oaei-target="ocme-remix-search"
									aria-expanded={labRemixSearchOpen}
									onclick={() => (labRemixSearchOpen = !labRemixSearchOpen)}
									class="studio-btn {labRemixSearchOpen ? 'studio-btn-accent' : ''}"
								>
									<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
										<circle cx="11" cy="11" r="7" />
										<path d="m20 20-3.5-3.5" />
										<path d="M11 8v6M8 11h6" />
									</svg>
									<span>{labRemixSearchOpen ? 'Hide OCME Remix Search' : 'OCME Remix Search'}</span>
								</button>
								<label class="studio-btn cursor-pointer" data-oaei-target="import-local-media">
									<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
										<path d="M8 3v10M3 8h10" />
									</svg>
									<span>Import Local Media</span>
									<input
										type="file"
										accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,.mov,.wav,.m4a,.mp3,.flac"
										onchange={handleFileImport}
										class="hidden"
									/>
								</label>
							</div>
						</div>

						{#if labRemixSearchOpen}
							<div data-oaei-target="ocme-remix-panel">
								<OcmeRemixSearchPanel
									projectId={activeProject?.id ?? null}
									sceneId={activeScene.id}
									cubiSiteUrl={activeProject?.cubiSiteUrl || DEFAULT_CUBI_SITE_URL}
									onToast={showToast}
									onImported={loadAll}
								/>
							</div>
						{/if}

					<!-- Full-Song Music Deck (AethrMusik MCP + Local ACE-Step 1.5) -->
					{#if activeProject}
						<AethrMusicDeck
							{activeProject}
							{activeScene}
							{toolbox}
							onAssetCreated={(asset) => {
								assets = [asset, ...assets];
							}}
							onToast={showToast}
						/>
					{/if}

					<!-- Visual & Beat Loop Generator Bar -->
					<div class="studio-panel" data-oaei-target="model-lab-generator">
						<div class="studio-panel-head">
							<div>
								<div class="studio-panel-title">Generate Local Take (Zero Cloud Lock-In)</div>
								<div class="studio-panel-sub">Generates keyframes, Ken Burns motion clips, or beat-locked WAV loops into your local Take Bin.</div>
							</div>
							<label class="flex items-center gap-1.5 text-[10px] text-[var(--ink-muted)] cursor-pointer">
								<input type="checkbox" bind:checked={preferOpenModel} />
								<span>Prefer local GGUF model (sd-cli / sa3) if installed</span>
							</label>
						</div>
						<div class="space-y-3 p-3.5">
							<textarea
								bind:value={genPrompt}
								rows="2"
								placeholder="Describe your keyframe, video motion, or audio loop…"
								class="studio-input resize-none font-mono"
							></textarea>
							<div class="flex flex-wrap items-center gap-2">
								<button
									type="button"
									data-oaei-target="generate-keyframe"
									disabled={generatingImage}
									onclick={generateImageTake}
									class="studio-btn studio-btn-primary"
								>
									{generatingImage ? 'Generating Keyframe…' : 'Generate 16:9 Keyframe ($0)'}
								</button>
								<button
									type="button"
									data-oaei-target="generate-audio"
									disabled={generatingAudio}
									onclick={generateAudioTake}
									class="studio-btn studio-btn-accent"
								>
									{generatingAudio ? 'Generating Audio…' : `Generate 5s Audio Loop (${activeScene.bpm} BPM)`}
								</button>
								{#if toolbox?.capabilities.find((c) => c.id === 'ollama')?.ready}
									<button
										type="button"
										disabled={refiningPrompt}
										onclick={refineWithOllama}
										class="studio-btn"
									>
										{refiningPrompt ? 'Refining…' : 'Refine with Local Ollama'}
									</button>
								{/if}
							</div>
						</div>
					</div>

					<!-- Asset Take Bin -->
					<AssetTakeBin
						assets={projectAssets}
						{animatingAssetId}
						onToggleHeart={toggleAssetHeart}
						onAddToTimeline={addAssetToTimeline}
						onAnimateStill={animateStillTake}
					/>

					<!-- Open-Model Local Engine Readiness Grid -->
					{#if toolbox}
						<div class="studio-panel">
							<div class="studio-panel-head">
								<div>
									<div class="studio-panel-title">
										Open-Source Local Model &amp; Tool Readiness ({toolbox.readyCount}/{toolbox.totalCount} Ready)
									</div>
									<div class="studio-panel-sub">
										Auto-discovered on macOS Apple Silicon (Metal/VideoToolbox) &amp; Linux Omarchy (Vulkan/VA-API).
									</div>
								</div>
								<span class="font-mono text-[10px] text-[var(--ink-label)]">
									Models: {toolbox.modelsRoot}
								</span>
							</div>
							<div class="grid gap-2.5 p-3 md:grid-cols-2 lg:grid-cols-3">
								{#each toolbox.capabilities as cap (cap.id)}
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
										<div class="flex items-center justify-between gap-2">
											<span class="text-[11px] font-semibold text-[var(--ink-bright)]">{cap.name}</span>
											<span class="studio-pill {cap.ready ? 'studio-pill-ready' : ''}">
												{cap.ready ? 'READY' : 'OPTIONAL'}
											</span>
										</div>
										<div class="mt-1 font-mono text-[9px] text-[var(--accent-primary-ink)]">
											{cap.backend} · {cap.license}
										</div>
										<p class="mt-1.5 text-[10px] text-[var(--ink-muted)]">{cap.notes}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}

					<!-- Scene Properties & Palette Presets -->
					<div class="studio-panel" data-oaei-target="scene-inspector">
						<div class="studio-panel-head">
							<div class="studio-panel-title">Scene Settings &amp; Palette Presets · {activeScene.title}</div>
							<button type="button" onclick={saveSceneEdits} class="studio-btn studio-btn-sm studio-btn-primary">
								Save Scene
							</button>
						</div>
						<div class="space-y-3 p-3.5">
							<div class="grid gap-3 md:grid-cols-3">
								<label class="block md:col-span-2">
									<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">On-Screen Caption Cue</span>
									<input type="text" bind:value={editCaption} class="studio-input mt-1" />
								</label>
								<label class="block">
									<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Tempo (BPM)</span>
									<input type="number" min="60" max="200" bind:value={editBpm} class="studio-input mt-1 font-mono" />
								</label>
							</div>
							<div class="grid gap-2 md:grid-cols-5">
								{#each palettes as preset (preset.id)}
									<button
										type="button"
										onclick={() => applyPaletteToScene(preset)}
										class="rounded-[6px] border p-2 text-left transition-colors {activeScene.paletteId === preset.id
											? 'border-[var(--accent-primary-border)] bg-[var(--state-active)]'
											: 'border-[var(--border-subtle)] bg-[var(--bg-toolbar)] hover:border-[var(--border-panel)]'}"
									>
										<div class="text-[11px] font-semibold text-[var(--ink-bright)]">{preset.name}</div>
										<div class="mt-1.5 flex gap-1">
											{#each preset.anchors as hex}
												<span class="h-3 flex-1 rounded-sm border border-white/10" style="background-color: {hex}"></span>
											{/each}
										</div>
									</button>
								{/each}
							</div>
						</div>
					</div>
				</div>

			{:else if activeStation === 'editor' && activeProject && activeScene}
				<div class="mx-auto max-w-6xl space-y-4">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 2 · Timeline &amp; Visual Editor</h1>
							<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
								Beat-locked live stage, multitrack NLE assembly, and $0 local BT.709 H.264 MP4 + <code>.m4a</code> + <code>peaks.json</code> renderer.
							</p>
						</div>
						<div class="flex items-center gap-2">
							<button
								type="button"
								onclick={() => (activeStation = 'lab')}
								class="studio-btn"
							>
								Open Model Lab →
							</button>
							<button
								type="button"
								data-oaei-target="render-proof"
								disabled={renderingProof}
								onclick={triggerProofRender}
								class="studio-btn studio-btn-primary"
							>
								{renderingProof ? 'Rendering 5s BT.709 Proof…' : 'Render 5s BT.709 Proof + Audio Proxy ($0)'}
							</button>
						</div>
					</div>

					{#if renderError}
						<div class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] p-3 text-[11px] text-[var(--accent-danger-ink)]">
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
						/>
					</div>

					<!-- Live Beat Stage & Active Scene Deck -->
					<div class="grid gap-4 lg:grid-cols-12">
						<div class="lg:col-span-7">
							<BeatCanvasPreview scene={activeScene} projectTitle={activeProject.title} />
						</div>

						<div class="space-y-3 lg:col-span-5">
							<div class="studio-panel" data-oaei-target="scene-inspector">
								<div class="studio-panel-head">
									<div class="studio-panel-title">Active Scene · {activeScene.title}</div>
									<span class="studio-pill studio-pill-accent">{activeScene.bpm} BPM · {activeScene.musicalKey}</span>
								</div>
								<div class="space-y-2 p-3 text-[11px]">
									<p class="italic text-[var(--ink-bright)]">“{activeScene.captionCue}”</p>
									<p class="text-[var(--ink-muted)]">{activeScene.productionNotes}</p>
								</div>
							</div>
						</div>
					</div>
				</div>

			{:else if activeStation === 'audio' && activeProject && activeScene}
				<div class="mx-auto max-w-5xl space-y-4" data-oaei-target="audio-loudness">
					<div>
						<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 3 · Audio, Loudness &amp; Waveform Peaks</h1>
						<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
							Creator Cubi v2 audio-ready exports: <code>.m4a</code> AAC 256k proxy + normalized <code>peaks.json</code> waveform + EBU R128 loudness targets.
						</p>
					</div>

					<div class="grid gap-3 md:grid-cols-3">
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--accent-primary-ink)] uppercase">Web Target</div>
							<div class="mt-1 font-mono text-lg font-bold text-[var(--ink-bright)]">{activeProject.targetLufs} LUFS</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">Creator Cubi v2 streaming &amp; lossless audio storefronts.</p>
						</div>
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--accent-ready-ink)] uppercase">Broadcast TV Target</div>
							<div class="mt-1 font-mono text-lg font-bold text-[var(--ink-bright)]">-23.0 LUFS</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">EBU R128 linear broadcast delivery for Broadcaster Cubi v2.</p>
						</div>
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--ink-label)] uppercase">Audio Proxy Status</div>
							<div class="mt-1 text-[13px] font-semibold text-[var(--ink-bright)]">
								{activeScene.audioProxyPath || receipts[0]?.audioProxyPath ? 'AAC .m4a + peaks.json Ready' : 'Render a Proof or Timeline'}
							</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">Ready for <code>PUT /api/workspace/renditions</code>.</p>
						</div>
					</div>

					{#if activeScene.audioProxyPath || receipts[0]?.audioProxyPath}
						{@const proxyPath = activeScene.audioProxyPath || receipts[0]?.audioProxyPath}
						<div class="studio-panel p-4 space-y-3">
							<div class="flex items-center justify-between text-[11px]">
								<span class="font-semibold text-[var(--accent-ready-ink)]">Companion Audio Proxy</span>
								<span class="font-mono text-[10px] text-[var(--ink-label)]">AAC 256 kbps · 48 kHz Stereo</span>
							</div>
							<audio controls src={`/api/media?path=${encodeURIComponent(proxyPath!)}`} class="w-full"></audio>
							{#if peaksPreview.length > 0}
								<div>
									<div class="mb-1.5 text-[10px] text-[var(--ink-label)] uppercase">
										Normalized Waveform (<code>peaks.json</code> · {peaksPreview.length} bins)
									</div>
									<div class="flex h-20 items-end gap-[2px] rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
										{#each peaksPreview.slice(0, 120) as p}
											<div
												class="flex-1 rounded-t-sm bg-[var(--accent-primary)]/80"
												style="height: {Math.max(8, Math.round(p * 100))}%"
											></div>
										{/each}
									</div>
								</div>
							{/if}
						</div>
					{/if}
				</div>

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
			{/if}
			</main>

			{#if !focusMode && coDriveOpen}
				<AgentCoDriveRail
					bind:dock={coDriveDock}
					bind:snapshot={agentSnapshot}
					connected={agentStreamConnected}
					{selfDevBranch}
					{selfDevVerified}
					onOpenConnectModal={() => (connectAgentOpen = true)}
					onClose={() => (coDriveOpen = false)}
				/>
			{/if}
		</div>
	</div>
</div>
