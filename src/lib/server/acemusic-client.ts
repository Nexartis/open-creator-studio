// SPDX-License-Identifier: MIT
// ACE-Music V1 Flash Local Music Generation Client (Loopback HTTP Service + CLI Fallback).
//
// Connects exclusively to local loopback instances (`ACEMUSIC_HOST`, `service.json`, or
// `http://127.0.0.1:23765`) validated with `assertSafeLocalServiceUrl` or invokes the local
// `acemusic` binary under GPU serialization & cgroup memory caps.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	accessSync,
	constants,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import {
	aceMusicRuntime,
	findInToolbox,
	findModelsSubdir,
	hasFileMinBytes
} from '$lib/server/model-registry';
import { assertSafeLocalServiceUrl } from '$lib/server/net-guard';
import {
	defaultFfmpegMemoryCap,
	defaultGpuWorkerMemoryCap,
	streamSha256File,
	withGpuLock
} from '$lib/server/process-guard';
import { songWorkerEnvironment } from './song-worker';
import { runSubprocess } from '$lib/server/process-runner';
import { commitPartFileAtomic, safeUnlink, streamResponseToPartFile } from '$lib/server/stream-media-fs';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import type { LocalAssetRecord } from '$lib/studio/types';

const DEFAULT_ACEMUSIC_URL = 'http://127.0.0.1:23765';
const PROBE_TIMEOUT_MS = 2_000;
const WAKE_TIMEOUT_MS = 180_000;
const GENERATION_TIMEOUT_MS = 600_000;
const MAX_CONFIG_JSON_BYTES = 64 * 1024;
const MAX_ABC_SCORE_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_DRAIN_PAGES = 64;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface AceMusicProbeStatus {
	serviceUrl: string;
	serviceRunning: boolean;
	version: string | null;
	readiness: string | null;
	lmBackend: string | null;
	flashPrecision: string | null;
	audioBackend: string | null;
	binaryPath: string | null;
	modelsDir: string | null;
	binaryReady: boolean;
	modelsReady: boolean;
	ready: boolean;
	error?: string;
}

export interface AceMusicGenerateOptions {
	projectId: string;
	sceneId: string;
	caption: string;
	lyrics?: string;
	bpm?: number;
	durationSeconds?: number;
	keyscale?: string;
	seed?: number;
	abc?: boolean;
	wholeSong?: boolean;
	coverAudioPath?: string;
	signal?: AbortSignal;
}

function getAceMusicConfigDir(): string {
	const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
	const base = xdgConfig && xdgConfig.length > 0 ? xdgConfig : join(homedir(), '.config');
	return join(base, 'acemusic');
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === 'EPERM';
	}
}

function readBoundedRegularJson(filePath: string): Record<string, unknown> | null {
	try {
		const st = lstatSync(filePath);
		if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_CONFIG_JSON_BYTES) {
			return null;
		}
		const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * Resolves the loopback URL for ACE-Music V1 Flash.
 * Rejects non-loopback overrides via `assertSafeLocalServiceUrl` (fail-closed).
 */
export function resolveAceMusicServiceUrl(): string {
	const envHost = process.env.ACEMUSIC_HOST?.trim();
	if (envHost) {
		return assertSafeLocalServiceUrl(envHost, 'acemusic').origin;
	}

	const serviceJsonPath = join(getAceMusicConfigDir(), 'service.json');
	const parsed = readBoundedRegularJson(serviceJsonPath);
	if (
		parsed &&
		typeof parsed.pid === 'number' &&
		isProcessAlive(parsed.pid) &&
		typeof parsed.url === 'string' &&
		parsed.url.trim().length > 0
	) {
		return assertSafeLocalServiceUrl(parsed.url, 'acemusic').origin;
	}

	return DEFAULT_ACEMUSIC_URL;
}

function whichBinary(name: string): string | null {
	const locator = process.platform === 'win32' ? 'where.exe' : 'which';
	const res = spawnSync(locator, [name], {
		env: songWorkerEnvironment(process.env),
		encoding: 'utf8',
		timeout: 1_200
	});
	if (res.status !== 0 || !res.stdout.trim()) return null;
	return (
		res.stdout
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.find(Boolean) ?? null
	);
}

export function findAceMusicBinary(): string | null {
	const exe = process.platform === 'win32' ? 'acemusic.exe' : 'acemusic';
	const candidates = [
		findInToolbox(join('acemusic', exe)),
		join(homedir(), '.local', 'bin', exe),
		whichBinary(exe)
	];
	return (
		candidates.find((p): p is string => {
			if (!p || !isAbsolute(p)) return false;
			try {
				accessSync(p, constants.X_OK);
				return statSync(p).isFile();
			} catch {
				return false;
			}
		}) ?? null
	);
}

// The CLI starts several models together. A partial DiT, a lone GGUF or a
// language model for a different architecture cannot produce a Flash song.
// Alternative runtimes can report their readiness via the loopback service.
export function hasValidAceMusicModelsDir(
	dir: string,
	platform: NodeJS.Platform = process.platform
): boolean {
	const has = (path: string, minBytes = 1) => hasFileMinBytes(join(dir, path), minBytes);
	if (
		!has('dit/weights.safetensors', 1_000_000_000) ||
		!has('decoder/weights.safetensors', 100_000_000) ||
		!has('dit/config.json') ||
		!has('decoder/config.json') ||
		!has('dit/tokenizer/tokenizer.json')
	) {
		return false;
	}
	const variants =
		platform === 'darwin'
			? ['lm-mlx-4bit', 'lm-mlx-8bit', 'lm']
			: ['lm', 'lm-fp8', 'lm-int4', 'lm-int8', 'lm-mxfp8'];
	return variants.some(
		(lm) =>
			has(lm + '/model.safetensors', 500_000_000) &&
			has(lm + '/loop/weights.safetensors', 1_000_000) &&
			has(lm + '/config.json') &&
			has(lm + '/tokenizer.json')
	);
}

export function findAceMusicModelsDir(): string | null {
	const candidates: string[] = [];
	const fromRegistry = findModelsSubdir('acemusic', join('dit', 'weights.safetensors'), 10_000_000);
	if (fromRegistry) candidates.push(fromRegistry);
	const fromRegistryAny = findModelsSubdir('acemusic');
	if (fromRegistryAny) candidates.push(fromRegistryAny);

	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const dataBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	candidates.push(join(dataBase, 'acemusic', 'models'));

	const settingsPath = join(getAceMusicConfigDir(), 'settings.json');
	const settings = readBoundedRegularJson(settingsPath);
	if (settings && typeof settings.models === 'string' && settings.models.trim().length > 0) {
		candidates.push(settings.models.trim());
	}

	return candidates.find((dir) => hasValidAceMusicModelsDir(dir)) ?? null;
}

async function fetchLoopbackJson<T = Record<string, unknown>>(
	baseUrl: string,
	path: string,
	init?: RequestInit,
	timeoutMs = PROBE_TIMEOUT_MS,
	signal?: AbortSignal
): Promise<{ status: number; data: T | null }> {
	if (signal?.aborted) {
		throw new Error('acemusic_generation_aborted');
	}
	const safeBase = assertSafeLocalServiceUrl(baseUrl, 'acemusic');
	const target = new URL(path, safeBase);
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const res = await fetch(target.toString(), {
		...init,
		redirect: 'error',
		signal: combinedSignal
	});
	const text = await res.text();
	let data: T | null = null;
	try {
		data = text ? (JSON.parse(text) as T) : null;
	} catch {
		data = null;
	}
	return { status: res.status, data };
}

export async function probeAceMusic(): Promise<AceMusicProbeStatus> {
	const binaryPath = findAceMusicBinary();
	const modelsDir = findAceMusicModelsDir();
	const binaryReady = Boolean(binaryPath);
	const modelsReady = Boolean(modelsDir);

	let serviceUrl = DEFAULT_ACEMUSIC_URL;
	try {
		serviceUrl = resolveAceMusicServiceUrl();
	} catch (err) {
		const message = err instanceof Error ? err.message : 'invalid_acemusic_url';
		return {
			serviceUrl: DEFAULT_ACEMUSIC_URL,
			serviceRunning: false,
			version: null,
			readiness: null,
			lmBackend: null,
			flashPrecision: null,
			audioBackend: null,
			binaryPath,
			modelsDir,
			binaryReady,
			modelsReady,
			ready: false,
			error: message
		};
	}

	let serviceRunning = false;
	let incompatible = false;
	let version: string | null = null;
	let readiness: string | null = null;
	let lmBackend: string | null = null;
	let flashPrecision: string | null = null;
	let audioBackend: string | null = null;

	try {
		const identity = await fetchLoopbackJson<{ service?: string; version?: string }>(
			serviceUrl,
			'/api/identity'
		);
		if (identity.status === 200 && identity.data?.service === 'acemusic') {
			serviceRunning = true;
			version = typeof identity.data.version === 'string' ? identity.data.version : null;

			const info = await fetchLoopbackJson<{
				model?: string;
				readiness?: string;
				lm_backend?: string;
				flash_precision?: string;
				audio_backend?: string;
			}>(serviceUrl, '/api/info');
			if (info.status === 200 && info.data) {
				incompatible = info.data.model !== undefined && info.data.model !== 'flash';
				readiness = typeof info.data.readiness === 'string' ? info.data.readiness : null;
				lmBackend = typeof info.data.lm_backend === 'string' ? info.data.lm_backend : null;
				flashPrecision = typeof info.data.flash_precision === 'string' ? info.data.flash_precision : null;
				audioBackend = typeof info.data.audio_backend === 'string' ? info.data.audio_backend : null;
			}
		}
	} catch {
		// If identity succeeded but the model state could not be verified, never
		// fall through to a CLI that could reuse that incompatible service.
	}

	const ready = serviceRunning
		? !incompatible && ['ready', 'cold', 'warming'].includes(readiness ?? '')
		: binaryReady && modelsReady;

	return {
		serviceUrl,
		serviceRunning,
		version,
		readiness,
		lmBackend,
		flashPrecision,
		audioBackend,
		binaryPath,
		modelsDir,
		binaryReady,
		modelsReady,
		ready,
		...(incompatible ? { error: 'acemusic_flash_not_selected' } : {})
	};
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new Error('acemusic_generation_aborted'));
	}
	return new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolvePromise();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			rejectPromise(new Error('acemusic_generation_aborted'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function probeDurationSeconds(filePath: string): number {
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const res = spawnSync(
		ffprobePath,
		[
			'-v',
			'error',
			'-show_entries',
			'format=duration',
			'-of',
			'default=noprint_wrappers=1:nokey=1',
			filePath
		],
		{ env: songWorkerEnvironment(process.env), encoding: 'utf8', timeout: 4_000 }
	);
	if (res.status === 0) {
		const val = Number.parseFloat((res.stdout || '').trim());
		if (Number.isFinite(val) && val > 0) return Number(val.toFixed(2));
	}
	return 0;
}

export function buildCliCaption(caption: string, bpm?: number, keyscale?: string): string {
	// Strip leading option-like dashes so positional caption cannot be parsed as a CLI flag.
	const cleanCaption = caption.trim().replace(/^[-\s]+/u, '') || 'Minimalist organic house anthem';
	const parts = [cleanCaption];
	if (bpm && !/\bbpm\b/iu.test(cleanCaption)) {
		parts.push(`${Math.round(bpm)} BPM`);
	}
	if (keyscale?.trim() && !cleanCaption.toLowerCase().includes(keyscale.trim().toLowerCase())) {
		const cleanKey = keyscale.trim().replace(/^[-\s]+/u, '');
		if (cleanKey) parts.push(cleanKey);
	}
	return parts.filter(Boolean).join(', ');
}

export function readConfinedAbcScore(runDir: string, rawScoreFile: string): string | undefined {
	const realRunDir = realpathSync(runDir);
	const candidate = resolve(realRunDir, rawScoreFile);
	if (!existsSync(candidate)) return undefined;
	const st = lstatSync(candidate);
	if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_ABC_SCORE_BYTES) {
		throw new Error('acemusic_score_file_invalid');
	}
	const realCandidate = realpathSync(candidate);
	const rel = relative(realRunDir, realCandidate);
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
		throw new Error('acemusic_score_file_escaped_rundir');
	}
	return readFileSync(realCandidate, 'utf8');
}

interface HttpSessionResult {
	rawWavPath: string;
	sessionId: string;
	seed?: number;
	plan?: Record<string, unknown>;
	abcText?: string;
}

async function runViaLoopbackService(
	serviceUrl: string,
	initialReadiness: string | null,
	runDir: string,
	params: {
		caption: string;
		lyrics: string;
		isInstrumental: boolean;
		duration: number;
		bpm?: number;
		keyscale?: string;
		seed?: number;
		abc: boolean;
		wholeSong: boolean;
		signal?: AbortSignal;
	}
): Promise<HttpSessionResult> {
	const safeBase = assertSafeLocalServiceUrl(serviceUrl, 'acemusic').origin;

	if (params.signal?.aborted) {
		throw new Error('acemusic_generation_aborted');
	}

	if (initialReadiness === 'cold') {
		const wakeRes = await fetchLoopbackJson<{ error?: string }>(
			safeBase,
			'/api/model/wake',
			{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
			5_000,
			params.signal
		);
		if (wakeRes.status >= 400) {
			throw new Error(wakeRes.data?.error || `acemusic_wake_failed:${wakeRes.status}`);
		}
	}

	if (initialReadiness === 'cold' || initialReadiness === 'warming') {
		const wakeDeadline = Date.now() + WAKE_TIMEOUT_MS;
		let ready = false;
		while (Date.now() < wakeDeadline) {
			const info = await fetchLoopbackJson<{ readiness?: string }>(
				safeBase,
				'/api/info',
				undefined,
				PROBE_TIMEOUT_MS,
				params.signal
			);
			if (info.status >= 400) {
				throw new Error(`acemusic_wake_info_failed:${info.status}`);
			}
			if (info.data?.readiness === 'ready') {
				ready = true;
				break;
			}
			if (info.data?.readiness === 'failed') {
				throw new Error('acemusic_service_failed_to_load_models');
			}
			await sleep(1_000, params.signal);
		}
		if (!ready) {
			throw new Error('acemusic_wake_timeout');
		}
	}

	const sessionBody: Record<string, unknown> = {
		caption: params.caption,
		lyrics: params.isInstrumental ? '' : params.lyrics,
		duration: params.duration,
		streaming: !params.wholeSong
	};
	if (params.abc) sessionBody.abc = true;
	if (params.bpm !== undefined) sessionBody.bpm = params.bpm;
	if (params.keyscale) sessionBody.keyscale = params.keyscale;
	if (params.seed !== undefined && params.seed >= 0) sessionBody.seed = params.seed;

	const createRes = await fetchLoopbackJson<{
		id?: string;
		options?: { seed?: number };
		error?: string;
	}>(
		safeBase,
		'/api/sessions',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(sessionBody)
		},
		10_000,
		params.signal
	);

	if (createRes.status >= 400 || !createRes.data?.id) {
		throw new Error(createRes.data?.error || `acemusic_session_create_failed:${createRes.status}`);
	}

	const sessionId = createRes.data.id;
	if (!SESSION_ID_RE.test(sessionId)) {
		throw new Error('acemusic_invalid_session_id');
	}
	let seed =
		typeof createRes.data.options?.seed === 'number' && createRes.data.options.seed >= 0
			? createRes.data.options.seed
			: params.seed !== undefined && params.seed >= 0
				? params.seed
				: undefined;
	let plan: Record<string, unknown> | undefined;
	let abcText: string | undefined;
	let lastError: string | undefined;
	let seq = 0;
	let consecutiveTransportErrors = 0;
	let drainPages = 0;

	const deadline = Date.now() + GENERATION_TIMEOUT_MS;
	let terminalStatus = '';
	try {
		while (Date.now() < deadline) {
			const prevSeq = seq;
			let page: {
				status: number;
				data: { events?: Array<Record<string, unknown>>; status?: string; error?: string } | null;
			};
			try {
				page = await fetchLoopbackJson<{
					events?: Array<Record<string, unknown>>;
					status?: string;
					error?: string;
				}>(
					safeBase,
					`/api/sessions/${encodeURIComponent(sessionId)}/events?since=${seq}`,
					undefined,
					5_000,
					params.signal
				);
				consecutiveTransportErrors = 0;
			} catch (err) {
				if (params.signal?.aborted) throw new Error('acemusic_generation_aborted');
				consecutiveTransportErrors += 1;
				if (consecutiveTransportErrors >= 3) {
					throw err instanceof Error ? err : new Error('acemusic_events_poll_failed');
				}
				await sleep(500, params.signal);
				continue;
			}

			if (page.status >= 400) {
				throw new Error(page.data?.error || `acemusic_events_http_${page.status}`);
			}

			const events = page.data?.events ?? [];
			for (const ev of events) {
				if (typeof ev.seq === 'number' && ev.seq > seq) {
					seq = ev.seq;
				}
				if (ev.event === 'status' && typeof ev.seed === 'number' && ev.seed >= 0) {
					seed = ev.seed;
				} else if (ev.event === 'metadata' && ev.metadata && typeof ev.metadata === 'object') {
					plan = ev.metadata as Record<string, unknown>;
				} else if (ev.event === 'abc_final' && typeof ev.text === 'string') {
					abcText = ev.text;
				} else if (ev.event === 'abc' && typeof ev.text === 'string') {
					if (!abcText || ev.text.length >= abcText.length) {
						abcText = ev.text;
					}
				} else if (ev.event === 'error' && typeof ev.message === 'string') {
					lastError = ev.message;
				}
			}

			const status = page.data?.status ?? '';
			const isTerminal =
				status === 'complete' ||
				status === 'stopped' ||
				status === 'paused' ||
				status === 'failed' ||
				status === 'error';
			if (isTerminal) {
				if (events.length > 0 && seq > prevSeq && drainPages < MAX_EVENT_DRAIN_PAGES) {
					drainPages += 1;
					continue;
				}
				terminalStatus = status;
				break;
			}
			await sleep(seq > prevSeq && events.length >= 128 ? 25 : 500, params.signal);
		}

		if (!terminalStatus) {
			throw new Error('acemusic_generation_timeout');
		}
	} catch (error) {
		// Cancel only the session created for this request. Never stop the
		// resident service or interrupt another operator's job.
		if (params.signal?.aborted || Date.now() >= deadline) {
			await fetchLoopbackJson(
				safeBase,
				`/api/sessions/${encodeURIComponent(sessionId)}/stop`,
				{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
				2_000
			).catch(() => undefined);
		}
		throw error;
	}
	if (terminalStatus !== 'complete') {
		throw new Error(lastError || `acemusic_generation_${terminalStatus}`);
	}

	const wavUrl = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/wav`, safeBase);
	const wavTimeout = AbortSignal.timeout(300_000);
	const wavSignal = params.signal ? AbortSignal.any([params.signal, wavTimeout]) : wavTimeout;
	const wavRes = await fetch(wavUrl.toString(), {
		redirect: 'error',
		signal: wavSignal
	});
	if (!wavRes.ok) {
		throw new Error(`acemusic_wav_download_failed:${wavRes.status}`);
	}
	const streamed = await streamResponseToPartFile(wavRes, {
		destDir: runDir,
		partPrefix: 'generated-wav',
		headerPrefixBytes: 44,
		signal: wavSignal
	});
	if (
		streamed.byteSize < 44 ||
		streamed.headerPrefix.byteLength < 12 ||
		streamed.headerPrefix.subarray(0, 4).toString('ascii') !== 'RIFF' ||
		streamed.headerPrefix.subarray(8, 12).toString('ascii') !== 'WAVE'
	) {
		safeUnlink(streamed.partPath);
		throw new Error('acemusic_wav_invalid_header');
	}
	const rawWavPath = join(runDir, 'generated.wav');
	commitPartFileAtomic(streamed.partPath, rawWavPath);

	return { rawWavPath, sessionId, seed, plan, abcText };
}

export function aceMusicEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const child = songWorkerEnvironment(env);
	if (env.ACEMUSIC_PYTHON) child.ACEMUSIC_PYTHON = env.ACEMUSIC_PYTHON;
	if (env.ACEMUSIC_LOW_VRAM) child.ACEMUSIC_LOW_VRAM = env.ACEMUSIC_LOW_VRAM;
	if (env.ACEMUSIC_HOST?.trim()) {
		child.ACEMUSIC_HOST = assertSafeLocalServiceUrl(env.ACEMUSIC_HOST.trim(), 'acemusic').origin;
	}
	return child;
}

export async function generateAceMusicSong(options: AceMusicGenerateOptions): Promise<LocalAssetRecord> {
	if (options.signal?.aborted) throw new Error('acemusic_generation_aborted');
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	if (!project.scenes.some((scene) => scene.id === options.sceneId)) throw new Error('scene_not_found');
	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const safeSlug = assertSafePathSegment(project.slug, 'projectSlug');
	const duration = Math.max(10, Math.min(600, Math.round(options.durationSeconds ?? 60)));
	const bpm =
		options.bpm !== undefined && Number.isFinite(options.bpm)
			? Math.max(40, Math.min(260, Math.round(options.bpm)))
			: undefined;
	const keyscale = options.keyscale?.trim() || undefined;
	const caption = options.caption.trim() || 'Minimalist organic house anthem';
	const rawLyrics = options.lyrics?.trim() ?? '';
	const isInstrumental = !rawLyrics || rawLyrics.toLowerCase() === '[instrumental]';
	const abc = Boolean(options.abc);
	const wholeSong = Boolean(options.wholeSong);

	let safeCoverPath: string | undefined;
	if (options.coverAudioPath?.trim()) {
		const roots = resolveMediaRoots(process.env, resolveMediaRoot());
		safeCoverPath = assertPathWithinMediaRoots(options.coverAudioPath.trim(), roots).realPath;
	}

	const probe = await probeAceMusic();
	if (options.signal?.aborted) throw new Error('acemusic_generation_aborted');
	const runtime = aceMusicRuntime(probe);
	const useLoopback = runtime.service && !safeCoverPath;
	const canUseCli = runtime.cli;
	if (probe.serviceRunning && !probe.ready) throw new Error(probe.error ?? 'acemusic_service_unavailable');
	if (!useLoopback && !canUseCli) {
		throw new Error(
			'acemusic_not_installed: start acemusic service on 127.0.0.1:23765 or install acemusic CLI & weights.'
		);
	}

	const outDir = join(resolveMediaRoot(), 'projects', safeSlug, 'assets', 'audio');
	mkdirSync(outDir, { recursive: true });
	const assetFileBase = `${safeSceneId}-acemusic-flash-${randomUUID()}`;
	const outWav = join(outDir, `${assetFileBase}.wav`);
	const outAbc = join(outDir, `${assetFileBase}.abc`);
	const runDir = mkdtempSync(join(tmpdir(), 'ocs-acemusic-'));

	const t0 = performance.now();
	let sessionId: string | undefined;
	let resolvedSeed =
		typeof options.seed === 'number' && Number.isInteger(options.seed) && options.seed >= 0
			? options.seed
			: undefined;
	let plan: Record<string, unknown> | undefined;
	let abcText: string | undefined;
	let backendUsed = useLoopback ? 'http-loopback' : 'cli';

	try {
		await withGpuLock(async () => {
			let rawWavPath: string;
			if (useLoopback) {
				const httpRes = await runViaLoopbackService(probe.serviceUrl, probe.readiness, runDir, {
					caption,
					lyrics: rawLyrics,
					isInstrumental,
					duration,
					bpm,
					keyscale,
					seed: resolvedSeed,
					abc,
					wholeSong,
					signal: options.signal
				});
				rawWavPath = httpRes.rawWavPath;
				sessionId = httpRes.sessionId;
				if (httpRes.seed !== undefined && httpRes.seed >= 0) {
					resolvedSeed = httpRes.seed;
				}
				plan = httpRes.plan;
				abcText = httpRes.abcText;
			} else if (probe.binaryPath) {
				backendUsed = 'cli';
				rawWavPath = join(runDir, 'generated.wav');
				const cliArgs = [
					'run',
					'--duration',
					String(duration),
					'--format',
					'wav',
					'-o',
					rawWavPath,
					'--json',
					'--quiet'
				];
				if (!isInstrumental) {
					const lyricsPath = join(runDir, 'lyrics.txt');
					writeFileSync(lyricsPath, rawLyrics, 'utf8');
					cliArgs.push('--lyrics-file', lyricsPath);
				}
				if (resolvedSeed !== undefined) {
					cliArgs.push('--seed', String(resolvedSeed));
				}
				if (abc) cliArgs.push('--abc');
				if (wholeSong) cliArgs.push('--whole-song');
				if (safeCoverPath) cliArgs.push('--cover', safeCoverPath);
				cliArgs.push('--', buildCliCaption(caption, bpm, keyscale));

				const cliRes = await runSubprocess(probe.binaryPath, cliArgs, {
					cwd: runDir,
					env: aceMusicEnvironment(process.env),
					timeoutMs: GENERATION_TIMEOUT_MS,
					signal: options.signal,
					memoryCap: defaultGpuWorkerMemoryCap()
				});
				if (cliRes.code !== 0) {
					throw new Error(
						`acemusic_cli_exit_${cliRes.code}: ${(cliRes.stderr || cliRes.stdout).trim().slice(-400)}`
					);
				}
				let parsed: {
					id?: string;
					seed?: number;
					plan?: Record<string, unknown>;
					score_file?: string;
				} | null = null;
				try {
					parsed = JSON.parse(cliRes.stdout.trim()) as {
						id?: string;
						seed?: number;
						plan?: Record<string, unknown>;
						score_file?: string;
					};
				} catch {
					parsed = null;
				}
				if (parsed) {
					sessionId = parsed.id;
					if (typeof parsed.seed === 'number' && parsed.seed >= 0) {
						resolvedSeed = parsed.seed;
					}
					if (parsed.plan && typeof parsed.plan === 'object') plan = parsed.plan;
					if (typeof parsed.score_file === 'string' && parsed.score_file.trim().length > 0) {
						abcText = readConfinedAbcScore(runDir, parsed.score_file);
					}
				}
				if (!existsSync(rawWavPath)) {
					throw new Error('acemusic_cli_did_not_emit_audio');
				}
			} else {
				throw new Error('acemusic_not_installed');
			}

			const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
			const ffRes = await runSubprocess(
				ffmpegPath,
				[
					'-nostdin',
					'-hide_banner',
					'-loglevel',
					'error',
					'-y',
					'-i',
					rawWavPath,
					'-c:a',
					'pcm_s24le',
					'-ar',
					'48000',
					'-ac',
					'2',
					outWav
				],
				{
					timeoutMs: 120_000,
					env: songWorkerEnvironment(process.env),
					signal: options.signal,
					memoryCap: defaultFfmpegMemoryCap()
				}
			);
			if (ffRes.code !== 0) {
				throw new Error(`ffmpeg_exit_${ffRes.code}: ${(ffRes.stderr || ffRes.stdout).trim().slice(-400)}`);
			}
		});
		let scorePath: string | undefined;
		if (abcText && abcText.trim().length > 0) {
			writeFileSync(outAbc, abcText, 'utf8');
			scorePath = outAbc;
		}

		const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
		const asset: LocalAssetRecord = {
			id: randomUUID(),
			projectId: project.id,
			sceneId: safeSceneId,
			engine: 'acemusic-v1-flash',
			kind: 'audio',
			prompt: caption,
			outputPath: outWav,
			sha256: await streamSha256File(outWav),
			durationSeconds: probeDurationSeconds(outWav) || duration,
			elapsedSeconds,
			hearted: false,
			meta: {
				bpm: plan?.bpm ?? bpm,
				keyscale: plan?.keyscale ?? keyscale,
				seed: resolvedSeed,
				abc,
				wholeSong,
				sessionId,
				backend: backendUsed,
				lmBackend: probe.lmBackend,
				flashPrecision: probe.flashPrecision,
				scorePath,
				plan,
				hasLyrics: !isInstrumental
			},
			createdAt: new Date().toISOString()
		};
		if (options.signal?.aborted) throw new Error('acemusic_generation_aborted');
		store.saveLocalAsset(asset);
		return asset;
	} catch (err) {
		safeUnlink(outAbc);
		safeUnlink(outWav);
		throw err;
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
}
