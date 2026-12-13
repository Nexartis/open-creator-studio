// SPDX-License-Identifier: MIT
// Cloud Clip Service: wires the `@open-creator-studio/media-generation` package
// (fal catalog, per-model input mapping, spend-ceiling ledger) into the desktop app.
//
// - The creator's own fal key lives in the OS keychain (same pattern as AethrMusik),
//   never in SQLite, env files, logs, or API responses.
// - Every submission goes through `submitWithSpendGuard` daily ceiling.
// - Live catalog models are image-to-video endpoints, so a start keyframe from the
//   project's local assets is required (generate one locally for $0 or import one).
// - Finished clips download into `<mediaRoot>/projects/<slug>/assets/cloud-clips/`
//   and are registered as local video assets so they appear in the Assets tray.

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
	CLIP_MODELS,
	type ClipModel,
	createSpendLedger,
	estimateCost,
	falSubmit,
	getClipModel,
	type SpendLedger,
	submitWithSpendGuard
} from '@open-creator-studio/media-generation';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from '$lib/server/keyring';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';
import { getStudioStore, resolveMediaRoot, resolveStudioDataDir } from '$lib/server/studio-store';
import type { LocalAssetRecord } from '$lib/studio/types';

const KEYRING_SERVICE = 'open-creator-studio-fal';
const KEYRING_ACCOUNT = 'personal-key';
const CEILING_META_KEY = 'cloud_clip_daily_ceiling_usd_v1';
const DEFAULT_CEILING_USD = 25;
const MAX_START_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024;
const POLL_INTERVAL_MS = 5_000;
const MAX_JOB_MS = 20 * 60_000;

const IMAGE_MIME: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp'
};

export type CloudClipJobStatus = 'queued' | 'running' | 'downloading' | 'succeeded' | 'failed';

export interface CloudClipJob {
	id: string;
	modelId: string;
	modelLabel: string;
	projectId: string;
	sceneId: string | null;
	prompt: string;
	durationSeconds: number;
	estimatedUsd: number;
	status: CloudClipJobStatus;
	createdAt: string;
	updatedAt: string;
	assetId?: string;
	error?: string;
}

interface InternalJob extends CloudClipJob {
	statusUrl?: string;
	responseUrl?: string;
}

const jobs = new Map<string, InternalJob>();

// ---------- Key management (OS keychain) ----------

export function readFalKey(): string | null {
	try {
		const fromKeyring = getKeyringSecret(KEYRING_SERVICE, KEYRING_ACCOUNT).secret;
		if (fromKeyring) return fromKeyring;
	} catch {
		// fall through
	}
	const env = process.env.FAL_KEY?.trim();
	return env ? env : null;
}

export function falKeyStatus(): { configured: boolean; source: 'keychain' | 'env' | 'none' } {
	try {
		const res = getKeyringSecret(KEYRING_SERVICE, KEYRING_ACCOUNT);
		if (res.secret) return { configured: true, source: 'keychain' };
	} catch {
		// ignore
	}
	if (process.env.FAL_KEY?.trim()) return { configured: true, source: 'env' };
	return { configured: false, source: 'none' };
}

export function saveFalKey(raw: string): { ok: boolean; store?: string; error?: string } {
	const cleaned = raw.replace(/^Key\s+/i, '').trim();
	if (cleaned.length < 16 || /\s/.test(cleaned)) {
		return { ok: false, error: 'That does not look like a fal API key.' };
	}
	const res = setKeyringSecret(KEYRING_SERVICE, KEYRING_ACCOUNT, cleaned, {
		label: 'Open Creator Studio (fal cloud video)'
	});
	return res.ok ? { ok: true, store: res.store } : { ok: false, error: res.error ?? 'keychain_write_failed' };
}

export function clearFalKey(): { ok: boolean } {
	return deleteKeyringSecret(KEYRING_SERVICE, KEYRING_ACCOUNT);
}

// ---------- Spend ceiling (daily ledger) ----------

export function readDailyCeilingUsd(): number {
	try {
		const raw = Number(getStudioStore().getMeta(CEILING_META_KEY));
		if (Number.isFinite(raw) && raw > 0) return raw;
	} catch {
		// ignore
	}
	const env = Number(process.env.MAX_DAILY_SPEND_USD);
	return Number.isFinite(env) && env > 0 ? env : DEFAULT_CEILING_USD;
}

const EXTENDED_ASPECT_RATIOS = [
	'16:9',
	'9:16',
	'1:1',
	'21:9',
	'7:3',
	'4:3',
	'3:4',
	'3:2',
	'2:3',
	'4:5'
] as const;
const CUSTOM_FAL_MODEL_ID = 'fal-custom';
const FAL_ENDPOINT_RE = /^[a-z0-9][a-z0-9._/-]{2,140}$/i;
const ASPECT_RATIO_RE = /^\d{1,2}:\d{1,2}$/;

interface ExtendedFalPreset {
	id: string;
	endpoint: string;
	label: string;
	notes: string;
	durations: number[];
	resolutions: string[];
	audioOut: boolean;
	usdPerSecondHint: number;
}

const EXTENDED_FAL_I2V_PRESETS: ExtendedFalPreset[] = [
	{
		id: 'fal-kling-o3-std',
		endpoint: 'fal-ai/kling-video/o3/standard/image-to-video',
		label: 'Kling O3 Standard',
		notes: 'Fast, smooth Kling O3 image-to-video via fal.ai.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.12
	},
	{
		id: 'fal-kling-26-pro',
		endpoint: 'fal-ai/kling-video/v2.6/pro/image-to-video',
		label: 'Kling 2.6 Pro',
		notes: 'High-fidelity Kling 2.6 Pro with native audio support.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.14
	},
	{
		id: 'fal-kling-25-turbo',
		endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
		label: 'Kling 2.5 Turbo Pro',
		notes: 'Rapid cinema motion generation at lower cost.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.07
	},
	{
		id: 'fal-kling-21-master',
		endpoint: 'fal-ai/kling-video/v2.1/master/image-to-video',
		label: 'Kling 2.1 Master',
		notes: 'Cinematic physics and fluid camera motion.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.28
	},
	{
		id: 'fal-kling-16-pro',
		endpoint: 'fal-ai/kling-video/v1.6/pro/image-to-video',
		label: 'Kling 1.6 Pro',
		notes: 'Classic reliable Kling 1.6 Pro image-to-video.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.095
	},
	{
		id: 'fal-sora-2',
		endpoint: 'fal-ai/sora-2/image-to-video',
		label: 'Sora 2',
		notes: 'OpenAI Sora 2 image-to-video via fal.ai.',
		durations: [4, 8, 12],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.1
	},
	{
		id: 'fal-sora-2-pro',
		endpoint: 'fal-ai/sora-2/image-to-video/pro',
		label: 'Sora 2 Pro',
		notes: 'OpenAI Sora 2 Pro flagship image-to-video.',
		durations: [4, 8, 12],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.3
	},
	{
		id: 'fal-seedance-15-pro',
		endpoint: 'fal-ai/bytedance/seedance/v1.5/pro/image-to-video',
		label: 'Seedance 1.5 Pro',
		notes: 'ByteDance Seedance 1.5 Pro — expressive character & music motion.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.12
	},
	{
		id: 'fal-seedance-1-pro',
		endpoint: 'fal-ai/bytedance/seedance/v1/pro/image-to-video',
		label: 'Seedance 1.0 Pro',
		notes: 'ByteDance Seedance 1.0 Pro image-to-video.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.12
	},
	{
		id: 'fal-hailuo-23',
		endpoint: 'fal-ai/minimax/hailuo-2.3/standard/image-to-video',
		label: 'MiniMax Hailuo 2.3',
		notes: 'Latest MiniMax Hailuo 2.3 cinematic image-to-video.',
		durations: [6, 10],
		resolutions: ['768p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.05
	},
	{
		id: 'fal-hailuo-02',
		endpoint: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
		label: 'MiniMax Hailuo 02',
		notes: 'Smooth camera dynamics and character fidelity.',
		durations: [6, 10],
		resolutions: ['768p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.045
	},
	{
		id: 'fal-minimax-live',
		endpoint: 'fal-ai/minimax/video-01-live/image-to-video',
		label: 'MiniMax Video-01 Live',
		notes: 'Stylized animation & illustration-friendly motion.',
		durations: [6],
		resolutions: ['720p'],
		audioOut: false,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-luma-ray2',
		endpoint: 'fal-ai/luma-dream-machine/ray-2/image-to-video',
		label: 'Luma Ray 2',
		notes: 'Luma Dream Machine Ray 2 realistic lighting & motion.',
		durations: [5, 9],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.1
	},
	{
		id: 'fal-luma-ray2-flash',
		endpoint: 'fal-ai/luma-dream-machine/ray-2-flash/image-to-video',
		label: 'Luma Ray 2 Flash',
		notes: 'Fast, budget-friendly Luma Ray 2 Flash.',
		durations: [5, 9],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.04
	},
	{
		id: 'fal-wan-22-a14b',
		endpoint: 'fal-ai/wan/v2.2-a14b/image-to-video',
		label: 'Wan 2.2 A14B',
		notes: 'Open-weights Wan 2.2 MoE image-to-video on fal.ai.',
		durations: [5, 8],
		resolutions: ['480p', '720p'],
		audioOut: false,
		usdPerSecondHint: 0.05
	},
	{
		id: 'fal-wan-25-preview',
		endpoint: 'fal-ai/wan-25-preview/image-to-video',
		label: 'Wan 2.5 Preview',
		notes: 'Wan 2.5 image-to-video with native audio.',
		durations: [5, 10],
		resolutions: ['480p', '720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-wan-pro',
		endpoint: 'fal-ai/wan-pro/image-to-video',
		label: 'Wan Pro (1080p)',
		notes: 'High-resolution 1080p Wan Pro image-to-video.',
		durations: [6],
		resolutions: ['1080p'],
		audioOut: false,
		usdPerSecondHint: 0.13
	},
	{
		id: 'fal-pixverse-v6',
		endpoint: 'fal-ai/pixverse/v6/image-to-video',
		label: 'PixVerse v6',
		notes: 'PixVerse v6 dynamic camera & stylized motion.',
		durations: [5, 8],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-pixverse-v35-fast',
		endpoint: 'fal-ai/pixverse/v3.5-fast/image-to-video',
		label: 'PixVerse v3.5 Fast',
		notes: 'Fast PixVerse image-to-video for rapid iteration.',
		durations: [5, 8],
		resolutions: ['540p', '720p'],
		audioOut: false,
		usdPerSecondHint: 0.04
	},
	{
		id: 'fal-ovi-i2v',
		endpoint: 'fal-ai/ovi/image-to-video',
		label: 'Ovi Image-to-Video',
		notes: 'Synchronized audio + video generation from a still frame.',
		durations: [5],
		resolutions: ['720p'],
		audioOut: true,
		usdPerSecondHint: 0.06
	}
];

function findExtendedFalPreset(id: string): ExtendedFalPreset | undefined {
	return EXTENDED_FAL_I2V_PRESETS.find((p) => p.id === id);
}

export function setDailyCeilingUsd(value: number): { ok: boolean; ceilingUsd?: number; error?: string } {
	if (!Number.isFinite(value) || value <= 0 || value > 10_000) {
		return { ok: false, error: 'Daily cap must be between $1 and $10,000.' };
	}
	const rounded = Math.round(value * 100) / 100;
	getStudioStore().setMeta(CEILING_META_KEY, String(rounded));
	return { ok: true, ceilingUsd: rounded };
}

function spendLedger(): SpendLedger {
	return createSpendLedger(join(resolveStudioDataDir(), 'cloud-clips'), {
		ceilingUsd: readDailyCeilingUsd()
	});
}

// ---------- Catalog ----------

export function liveCloudClipModels(): ClipModel[] {
	return CLIP_MODELS.filter((m) => m.status === 'live' && m.provider === 'fal' && m.providerModelId);
}

export function cloudClipOverview() {
	const ledger = spendLedger();
	return {
		key: falKeyStatus(),
		spentTodayUsd: ledger.spentToday(),
		dailyCeilingUsd: ledger.ceiling(),
		models: [
			...liveCloudClipModels().map((m) => ({
				id: m.id,
				label: m.label,
				notes: m.notes ?? '',
				durations: m.durations,
				resolutions: m.resolutions,
				aspects: [...new Set([...m.aspects, ...EXTENDED_ASPECT_RATIOS])],
				audioOut: m.caps.audioOut,
				usdPerSecondHint: estimateCost(m.id, 1).usd
			})),
			...EXTENDED_FAL_I2V_PRESETS.map((p) => ({
				id: p.id,
				label: p.label,
				notes: p.notes,
				durations: p.durations,
				resolutions: p.resolutions,
				aspects: [...EXTENDED_ASPECT_RATIOS],
				audioOut: p.audioOut,
				usdPerSecondHint: p.usdPerSecondHint
			})),
			{
				id: CUSTOM_FAL_MODEL_ID,
				label: 'Custom fal.ai Model (Any Endpoint)',
				notes:
					'Run any fal.ai queue model endpoint with your own key (e.g. fal-ai/kling-video/v2.1/pro/image-to-video, fal-ai/wan/v2.2-a14b/image-to-video).',
				durations: [4, 5, 6, 8, 10],
				resolutions: ['720p', '1080p', '480p'],
				aspects: [...EXTENDED_ASPECT_RATIOS],
				audioOut: false,
				usdPerSecondHint: 0.1
			}
		],
		jobs: listCloudClipJobs()
	};
}

export function listCloudClipJobs(projectId?: string): CloudClipJob[] {
	return [...jobs.values()]
		.filter((j) => !projectId || j.projectId === projectId)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.slice(0, 30)
		.map(publicJob);
}

function publicJob(j: InternalJob): CloudClipJob {
	const { statusUrl: _s, responseUrl: _r, ...rest } = j;
	return { ...rest };
}

// ---------- Helpers ----------

function isFalHost(rawUrl: string | undefined): rawUrl is string {
	if (!rawUrl) return false;
	try {
		const u = new URL(rawUrl);
		const host = u.hostname.toLowerCase();
		return u.protocol === 'https:' && (host === 'fal.run' || host.endsWith('.fal.run'));
	} catch {
		return false;
	}
}

function sanitizeSlug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'cloud-clip'
	);
}

function probeDurationSeconds(filePath: string, fallback: number): number {
	const ffprobe = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	try {
		const res = spawnSync(
			ffprobe,
			[
				'-v',
				'error',
				'-show_entries',
				'format=duration',
				'-of',
				'default=noprint_wrappers=1:nokey=1',
				filePath
			],
			{ encoding: 'utf8', timeout: 5000 }
		);
		if (res.status === 0) {
			const parsed = Number.parseFloat((res.stdout || '').trim());
			if (Number.isFinite(parsed) && parsed > 0) return Number(parsed.toFixed(2));
		}
	} catch {
		// ignore
	}
	return fallback;
}

function extractVideoUrl(result: unknown): string | undefined {
	if (!result || typeof result !== 'object') return undefined;
	const r = result as Record<string, unknown>;
	const video = r.video;
	if (video && typeof video === 'object') {
		const url = (video as Record<string, unknown>).url;
		if (typeof url === 'string') return url;
	}
	if (typeof r.url === 'string') return r.url;
	return undefined;
}

function touch(job: InternalJob, patch: Partial<InternalJob>) {
	Object.assign(job, patch, { updatedAt: new Date().toISOString() });
}

// ---------- Submit ----------

export interface SubmitCloudClipInput {
	projectId: string;
	sceneId?: string | null;
	modelId: string;
	customFalEndpoint?: string;
	prompt: string;
	startAssetId: string;
	durationSeconds?: number;
	aspect?: string;
	resolution?: string;
	negativePrompt?: string;
}

export async function submitCloudClip(input: SubmitCloudClipInput): Promise<{
	ok: boolean;
	job?: CloudClipJob;
	estimatedUsd?: number;
	error?: string;
	code?: string;
}> {
	const key = readFalKey();
	if (!key) return { ok: false, code: 'fal_key_missing', error: 'Add your fal key first.' };

	const isCustomFal = input.modelId === CUSTOM_FAL_MODEL_ID;
	const extendedPreset = isCustomFal ? undefined : findExtendedFalPreset(input.modelId);
	const customEndpoint = isCustomFal
		? (input.customFalEndpoint ?? '').trim().replace(/^\/+|\/+$/g, '')
		: (extendedPreset?.endpoint ?? '');
	const isDirectFalEndpoint = isCustomFal || Boolean(extendedPreset);
	const model = isDirectFalEndpoint ? null : getClipModel(input.modelId);
	if (isCustomFal) {
		if (!customEndpoint || customEndpoint.includes('..') || !FAL_ENDPOINT_RE.test(customEndpoint)) {
			return {
				ok: false,
				code: 'invalid_fal_endpoint',
				error: 'Enter a valid fal.ai model endpoint (e.g. fal-ai/kling-video/v2.1/pro/image-to-video).'
			};
		}
	} else if (
		!extendedPreset &&
		(model?.status !== 'live' || model.provider !== 'fal' || !model.providerModelId)
	) {
		return { ok: false, code: 'model_unavailable', error: 'That cloud model is not available yet.' };
	}

	const prompt = input.prompt.trim();
	if (!prompt) return { ok: false, code: 'prompt_required', error: 'Describe the motion you want.' };

	const store = getStudioStore();
	const project = store.getProject(input.projectId);
	if (!project) return { ok: false, code: 'project_not_found', error: 'Project not found.' };

	// Only use a registered local image asset as the start frame (no arbitrary path reads).
	const startAsset = store
		.listLocalAssets(project.id)
		.find((a) => a.id === input.startAssetId && a.kind === 'image');
	if (!startAsset) {
		return { ok: false, code: 'start_image_required', error: 'Pick a keyframe image from your assets.' };
	}
	const mime = IMAGE_MIME[extname(startAsset.outputPath).toLowerCase()];
	if (!mime || !existsSync(startAsset.outputPath)) {
		return { ok: false, code: 'start_image_invalid', error: 'Start image must be a PNG, JPG, or WebP.' };
	}
	if (statSync(startAsset.outputPath).size > MAX_START_IMAGE_BYTES) {
		return { ok: false, code: 'start_image_too_large', error: 'Start image must be under 10 MB.' };
	}
	const dataUri = `data:${mime};base64,${readFileSync(startAsset.outputPath).toString('base64')}`;

	const duration = isDirectFalEndpoint
		? typeof input.durationSeconds === 'number' && input.durationSeconds >= 1 && input.durationSeconds <= 30
			? input.durationSeconds
			: (extendedPreset?.durations[0] ?? 5)
		: typeof input.durationSeconds === 'number' && model!.durations.includes(input.durationSeconds)
			? input.durationSeconds
			: model!.durations[0];
	const aspect =
		input.aspect && ASPECT_RATIO_RE.test(input.aspect.trim())
			? input.aspect.trim()
			: isDirectFalEndpoint
				? '16:9'
				: model!.aspects[0];
	const resolution = isDirectFalEndpoint
		? input.resolution?.trim() || extendedPreset?.resolutions[0] || '720p'
		: input.resolution && model!.resolutions.includes(input.resolution)
			? input.resolution
			: model!.resolutions[0];

	let submission: { statusUrl?: string; responseUrl?: string };
	let estimatedUsd = 0;
	try {
		if (isDirectFalEndpoint) {
			const rate = extendedPreset?.usdPerSecondHint ?? 0.1;
			estimatedUsd = Math.round(duration * rate * 100) / 100;
			const ledger = spendLedger();
			ledger.assertUnderCeiling(estimatedUsd);

			const payload: Record<string, unknown> = {
				prompt,
				image_url: dataUri,
				duration: String(duration),
				aspect_ratio: aspect,
				resolution
			};
			if (input.negativePrompt?.trim()) payload.negative_prompt = input.negativePrompt.trim();
			submission = await falSubmit(customEndpoint, payload, { apiKey: key });
			ledger.recordSpend({
				modelId: extendedPreset ? extendedPreset.id : customEndpoint,
				usd: estimatedUsd
			});
		} else {
			const submitted = await submitWithSpendGuard({
				modelId: model!.id,
				job: {
					prompt,
					negative: input.negativePrompt?.trim() || undefined,
					startImage: dataUri,
					duration,
					aspect,
					resolution
				},
				spendLedger: spendLedger(),
				submitter: (_modelId, providerInput) =>
					falSubmit(model!.providerModelId as string, providerInput, { apiKey: key })
			});
			submission = submitted.submission;
			estimatedUsd = submitted.estimatedUsd;
		}
	} catch (err) {
		const code = (err as { code?: string } | null | undefined)?.code ?? 'submit_failed';
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, code, error: message.replaceAll(key, '[redacted]') };
	}

	if (!isFalHost(submission.statusUrl) || !isFalHost(submission.responseUrl)) {
		return {
			ok: false,
			code: 'unexpected_provider_response',
			error: 'fal accepted the job but returned no trusted status URL.'
		};
	}

	const now = new Date().toISOString();
	const job: InternalJob = {
		id: `clip-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
		modelId: extendedPreset ? extendedPreset.id : isCustomFal ? customEndpoint : model!.id,
		modelLabel: extendedPreset ? extendedPreset.label : isCustomFal ? customEndpoint : model!.label,
		projectId: project.id,
		sceneId: input.sceneId ?? startAsset.sceneId ?? null,
		prompt,
		durationSeconds: duration,
		estimatedUsd,
		status: 'queued',
		createdAt: now,
		updatedAt: now,
		statusUrl: submission.statusUrl,
		responseUrl: submission.responseUrl
	};
	jobs.set(job.id, job);
	void runPollLoop(job, key, startAsset.id);
	return { ok: true, job: publicJob(job), estimatedUsd };
}

// ---------- Poll + download ----------

async function runPollLoop(job: InternalJob, key: string, startAssetId: string) {
	const started = Date.now();
	while (Date.now() - started < MAX_JOB_MS) {
		await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
		try {
			const st = await fetch(job.statusUrl as string, {
				headers: { Authorization: `Key ${key}` },
				redirect: 'error'
			});
			if (!st.ok) {
				touch(job, { status: 'failed', error: `fal status ${st.status}` });
				return;
			}
			const body = (await st.json()) as Record<string, unknown>;
			const raw = String(body.status ?? '').toUpperCase();
			if (raw === 'IN_QUEUE') {
				touch(job, { status: 'queued' });
				continue;
			}
			if (raw === 'IN_PROGRESS') {
				touch(job, { status: 'running' });
				continue;
			}
			if (raw === 'COMPLETED') {
				await downloadResult(job, key, startAssetId);
				return;
			}
			if (raw === 'FAILED' || raw === 'ERROR' || raw === 'CANCELLED') {
				touch(job, { status: 'failed', error: 'fal reported the job failed.' });
				return;
			}
		} catch (err) {
			touch(job, {
				status: 'failed',
				error: (err instanceof Error ? err.message : String(err)).replaceAll(key, '[redacted]')
			});
			return;
		}
	}
	touch(job, { status: 'failed', error: 'Timed out waiting for fal (20 min).' });
}

const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export async function fetchWithSafeRedirects(
	initialUrl: string,
	options?: {
		fetchImpl?: typeof fetch;
		maxRedirects?: number;
		timeoutMs?: number;
	}
): Promise<{ response: Response; finalUrl: string }> {
	const fetchImpl = options?.fetchImpl ?? fetch;
	const maxRedirects = options?.maxRedirects ?? MAX_DOWNLOAD_REDIRECTS;
	const timeoutMs = options?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
	let currentUrl = (await assertSafeOutboundUrl(initialUrl, { resolveDns: true })).toString();

	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		const response = await fetchImpl(currentUrl, {
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs)
		});
		if (
			response.status === 301 ||
			response.status === 302 ||
			response.status === 303 ||
			response.status === 307 ||
			response.status === 308
		) {
			await response.body?.cancel().catch(() => {});
			if (hop >= maxRedirects) {
				throw new Error('Too many redirects while downloading generated video.');
			}
			const location = response.headers.get('location')?.trim();
			if (!location) {
				throw new Error('Redirect response missing Location header.');
			}
			const resolvedNext = new URL(location, currentUrl).toString();
			currentUrl = (await assertSafeOutboundUrl(resolvedNext, { resolveDns: true })).toString();
			continue;
		}
		return { response, finalUrl: currentUrl };
	}

	throw new Error('Too many redirects while downloading generated video.');
}

async function downloadResult(job: InternalJob, key: string, startAssetId: string) {
	touch(job, { status: 'downloading' });
	const rr = await fetch(job.responseUrl as string, {
		headers: { Authorization: `Key ${key}` },
		redirect: 'error'
	});
	if (!rr.ok) {
		const detail = await rr.text().catch(() => '');
		touch(job, {
			status: 'failed',
			error: `fal result ${rr.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`
		});
		return;
	}
	const videoUrl = extractVideoUrl(await rr.json());
	if (!videoUrl) {
		touch(job, { status: 'failed', error: 'fal finished but returned no video URL.' });
		return;
	}
	// Media CDN download: never send the fal key here, and validate every redirect hop.
	const { response: media, finalUrl } = await fetchWithSafeRedirects(videoUrl);
	if (!media.ok || !media.body) {
		touch(job, { status: 'failed', error: `Video download failed (${media.status}).` });
		return;
	}
	const declared = Number(media.headers.get('content-length') ?? '0');
	if (Number.isFinite(declared) && declared > MAX_OUTPUT_BYTES) {
		touch(job, { status: 'failed', error: 'Generated video is larger than 500 MB.' });
		return;
	}
	const reader = media.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) {
			total += value.byteLength;
			if (total > MAX_OUTPUT_BYTES) {
				await reader.cancel().catch(() => {});
				touch(job, { status: 'failed', error: 'Generated video is larger than 500 MB.' });
				return;
			}
			chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
	}
	const bytes = Buffer.concat(chunks, total);
	if (bytes.length === 0) {
		touch(job, { status: 'failed', error: 'Downloaded video was empty.' });
		return;
	}

	const store = getStudioStore();
	const project = store.getProject(job.projectId);
	if (!project) {
		touch(job, { status: 'failed', error: 'Project was removed before the clip finished.' });
		return;
	}
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	const destDir = join(resolveMediaRoot(), 'projects', project.slug, 'assets', 'cloud-clips');
	mkdirSync(destDir, { recursive: true });
	const ext = extname(new URL(finalUrl).pathname).toLowerCase() === '.webm' ? '.webm' : '.mp4';
	const outputPath = join(destDir, `${sanitizeSlug(job.prompt)}-${job.modelId}-${sha256.slice(0, 10)}${ext}`);
	writeFileAtomic(outputPath, bytes);

	const asset: LocalAssetRecord = {
		id: `asset-cloud-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
		projectId: project.id,
		sceneId: job.sceneId,
		engine: `fal:${job.modelId}`,
		kind: 'video',
		prompt: job.prompt,
		outputPath,
		sha256,
		durationSeconds: probeDurationSeconds(outputPath, job.durationSeconds),
		elapsedSeconds: Math.round((Date.now() - Date.parse(job.createdAt)) / 1000),
		hearted: false,
		meta: {
			source: 'cloud-clip',
			provider: 'fal',
			modelId: job.modelId,
			modelLabel: job.modelLabel,
			startAssetId,
			estimatedUsd: job.estimatedUsd
		},
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	touch(job, { status: 'succeeded', assetId: asset.id });
}
