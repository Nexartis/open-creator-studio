// SPDX-License-Identifier: MIT
// Pure TypeScript AethrMusik MCP client (https://aethrmusik.com/mcp) for Open Creator Studio.
// Stores the user's personal Bearer key securely in the OS keyring (`secret-tool` on Linux,
// macOS Keychain on Darwin) or reads `AETHR_API_KEY` from env — never stored in SQLite or git.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { assertSafePathSegment } from '@open-creator-studio/desktop-shell';
import { assertSafeOutboundUrl } from './net-guard';
import {
	commitPartFileAtomic,
	isEnospcError,
	safeUnlink,
	streamResponseToPartFile
} from './stream-media-fs';
import { getStudioStore, resolveMediaRoot } from './studio-store';
import type { LocalAssetKind, LocalAssetRecord } from '../studio/types';

export const AETHR_MCP_ENDPOINT = 'https://aethrmusik.com/mcp';
const KEYRING_SERVICE = 'open-creator-studio-aethr';
const KEYRING_ACCOUNT = 'personal-bearer';
const LEGACY_SERVICE = 'aethr-mcp-codex';

export const AETHR_CONNECT_URL = 'https://aethrmusik.com/create/connect';

function lookupKeyring(service: string, account: string): string | null {
	try {
		if (process.platform === 'darwin') {
			const res = spawnSync(
				'/usr/bin/security',
				['find-generic-password', '-s', service, '-a', account, '-w'],
				{ encoding: 'utf8', timeout: 1500 }
			);
			const tok = (res.stdout || '').trim();
			return res.status === 0 && tok ? tok : null;
		}
		if (process.platform === 'linux') {
			const res = spawnSync('secret-tool', ['lookup', 'service', service, 'account', account], {
				encoding: 'utf8',
				timeout: 1500
			});
			const tok = (res.stdout || '').trim();
			return res.status === 0 && tok ? tok : null;
		}
	} catch {
		// keyring unavailable
	}
	return null;
}

export function resolveAethrToken(): { token: string | null; store: string } {
	const envTok = process.env.AETHR_API_KEY?.trim();
	if (envTok) return { token: envTok.replace(/^Bearer\s+/i, '').trim(), store: 'env:AETHR_API_KEY' };

	const primary = lookupKeyring(KEYRING_SERVICE, KEYRING_ACCOUNT);
	if (primary) {
		return {
			token: primary.replace(/^Bearer\s+/i, '').trim(),
			store: process.platform === 'darwin' ? 'macos-keychain' : 'linux-secret-tool'
		};
	}

	const legacy = lookupKeyring(LEGACY_SERVICE, 'default');
	if (legacy) {
		return {
			token: legacy.replace(/^Bearer\s+/i, '').trim(),
			store: 'keyring-legacy'
		};
	}

	return { token: null, store: 'none' };
}

export function saveAethrToken(rawToken: string): { ok: boolean; store: string; error?: string } {
	const cleaned = rawToken.replace(/^Bearer\s+/i, '').trim();
	if (cleaned.length < 12) {
		return { ok: false, store: 'none', error: 'AethrMusik token looks too short.' };
	}
	try {
		if (process.platform === 'darwin') {
			if (/[\r\n"'\\]/.test(cleaned)) {
				return { ok: false, store: 'macos-keychain', error: 'invalid_token_characters' };
			}
			// Pass add-generic-password via stdin (`security -i`) so the bearer token never appears in argv (`ps`).
			const cmd = `add-generic-password -U -s "${KEYRING_SERVICE}" -a "${KEYRING_ACCOUNT}" -w "${cleaned}"\n`;
			const res = spawnSync('/usr/bin/security', ['-i'], {
				input: cmd,
				encoding: 'utf8',
				timeout: 2000
			});
			const stderr = res.stderr || '';
			return res.status === 0 && !stderr.includes('security:')
				? { ok: true, store: 'macos-keychain' }
				: { ok: false, store: 'macos-keychain', error: stderr || 'keychain_store_failed' };
		}
		if (process.platform === 'linux') {
			const res = spawnSync(
				'secret-tool',
				[
					'store',
					'--label=Open Creator Studio (AethrMusik)',
					'service',
					KEYRING_SERVICE,
					'account',
					KEYRING_ACCOUNT
				],
				{ input: `${cleaned}\n`, encoding: 'utf8', timeout: 2000 }
			);
			return res.status === 0
				? { ok: true, store: 'linux-secret-tool' }
				: { ok: false, store: 'linux-secret-tool', error: res.stderr || 'secret_tool_failed' };
		}
		return { ok: false, store: 'unsupported', error: `Unsupported platform ${process.platform}` };
	} catch (err) {
		return { ok: false, store: 'error', error: err instanceof Error ? err.message : String(err) };
	}
}

function parseSseOrJson(raw: string): Record<string, unknown> {
	const trimmed = raw.trim();
	if (trimmed.startsWith('{')) {
		return JSON.parse(trimmed) as Record<string, unknown>;
	}
	// Streamable HTTP SSE format (`data: {...}`)
	const dataLines = trimmed
		.split('\n')
		.filter((l) => l.startsWith('data:'))
		.map((l) => l.slice(5).trim())
		.filter(Boolean);
	if (dataLines.length > 0) {
		return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
	}
	throw new Error(`Unexpected AethrMusik response: ${trimmed.slice(0, 180)}`);
}

export async function callAethrMcp(
	method: string,
	params: Record<string, unknown> = {}
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	const { token } = resolveAethrToken();
	if (!token) return { ok: false, error: 'aethr_key_not_configured' };

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 25_000);
	try {
		const res = await fetch(AETHR_MCP_ENDPOINT, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream'
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: Date.now(),
				method,
				params
			}),
			signal: ctrl.signal
		});
		const text = await res.text();
		if (!res.ok) {
			return { ok: false, error: `aethr_http_${res.status}: ${text.slice(0, 240)}` };
		}
		const body = parseSseOrJson(text);
		if (body.error) {
			return { ok: false, error: JSON.stringify(body.error) };
		}
		const result = body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
		if (result?.isError) {
			const msg = result.content?.map((c) => c.text).join(' ') || 'aethr_tool_error';
			return { ok: false, error: msg };
		}
		const textPayload = result?.content?.find((c) => typeof c.text === 'string')?.text;
		if (textPayload) {
			try {
				return { ok: true, result: JSON.parse(textPayload) };
			} catch {
				return { ok: true, result: textPayload };
			}
		}
		return { ok: true, result };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
	}
}

export async function getAethrStatus(): Promise<Record<string, unknown>> {
	const { token, store } = resolveAethrToken();
	if (!token) {
		return {
			configured: false,
			store,
			connectUrl: AETHR_CONNECT_URL,
			endpoint: AETHR_MCP_ENDPOINT
		};
	}

	const [profileRes, toolsRes] = await Promise.all([
		callAethrMcp('tools/call', { name: 'aethr_get_profile', arguments: {} }),
		callAethrMcp('tools/list', {})
	]);

	const tools =
		toolsRes.ok && toolsRes.result && typeof toolsRes.result === 'object'
			? ((toolsRes.result as { tools?: Array<{ name: string; description?: string }> }).tools ?? [])
			: [];

	return {
		configured: true,
		store,
		connectUrl: AETHR_CONNECT_URL,
		endpoint: AETHR_MCP_ENDPOINT,
		profile: profileRes.ok ? profileRes.result : null,
		tools: tools.map((t) => ({ name: t.name, description: t.description })),
		error: profileRes.ok ? undefined : profileRes.error
	};
}

export async function quoteAethrCreation(options: {
	model: string;
	prompt: string;
	lyrics?: string;
	instrumental?: boolean;
	aspect?: string;
}): Promise<{ ok: boolean; quote?: unknown; error?: string }> {
	const args: Record<string, unknown> = {
		model: options.model,
		prompt: options.prompt
	};
	if (options.lyrics?.trim()) args.lyrics = options.lyrics.trim();
	const opts: Record<string, unknown> = {};
	if (options.instrumental !== undefined) opts.instrumental = options.instrumental;
	if (options.aspect) opts.aspect = options.aspect;
	if (Object.keys(opts).length > 0) args.options = opts;

	const res = await callAethrMcp('tools/call', { name: 'aethr_quote', arguments: args });
	return res.ok ? { ok: true, quote: res.result } : { ok: false, error: res.error };
}

export async function submitAethrCreation(quoteId: string): Promise<{
	ok: boolean;
	jobId?: string;
	raw?: unknown;
	error?: string;
}> {
	const res = await callAethrMcp('tools/call', {
		name: 'aethr_generate',
		arguments: { quote_id: quoteId, approved: true }
	});
	if (!res.ok) return { ok: false, error: res.error };
	const data = (res.result ?? {}) as { job_id?: string; id?: string; job?: { id?: string } };
	const jobId = data.job_id || data.job?.id || data.id;
	return { ok: true, jobId, raw: res.result };
}

export async function checkAndIngestAethrJob(options: {
	jobId: string;
	projectId: string;
	sceneId: string | null;
	prompt: string;
}): Promise<{
	ok: boolean;
	status: string;
	asset?: LocalAssetRecord;
	raw?: unknown;
	error?: string;
}> {
	const res = await callAethrMcp('tools/call', {
		name: 'aethr_get_creation',
		arguments: { job_id: options.jobId }
	});
	if (!res.ok) return { ok: false, status: 'error', error: res.error };

	const root = (res.result ?? {}) as {
		job?: { status?: string; kind?: string; outputs?: Array<{ url?: string; type?: string }> };
		status?: string;
		kind?: string;
		outputs?: Array<{ url?: string; type?: string }>;
	};
	const job = root.job ?? root;
	const status = String(job.status ?? 'unknown').toLowerCase();
	if (status !== 'succeeded' && status !== 'completed') {
		return { ok: true, status, raw: job };
	}

	const output = job.outputs?.find((o) => typeof o.url === 'string' && o.url.startsWith('https://'));
	if (!output?.url) {
		return { ok: false, status, error: 'aethr_job_succeeded_without_output_url', raw: job };
	}

	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) return { ok: false, status, error: `project_not_found:${options.projectId}` };

	const safeJobId = assertSafePathSegment(options.jobId.slice(0, 64), 'jobId');
	const parsedOutputUrl = await assertSafeOutboundUrl(output.url, { resolveDns: true });
	const dl = await fetch(parsedOutputUrl.toString(), {
		redirect: 'error',
		signal: AbortSignal.timeout(300_000)
	});
	if (!dl.ok) return { ok: false, status, error: `aethr_download_http_${dl.status}` };

	const rawExt = extname(parsedOutputUrl.pathname).toLowerCase();
	const kindRaw = String(job.kind ?? output.type ?? '').toLowerCase();
	const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
	const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
	const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.flac', '.ogg']);
	let kind: LocalAssetKind = 'audio';
	let ext = '.mp3';
	if (kindRaw.includes('video') || ALLOWED_VIDEO_EXTS.has(rawExt)) {
		kind = 'video';
		ext = ALLOWED_VIDEO_EXTS.has(rawExt) ? rawExt : '.mp4';
	} else if (kindRaw.includes('image') || ALLOWED_IMAGE_EXTS.has(rawExt)) {
		kind = 'image';
		ext = ALLOWED_IMAGE_EXTS.has(rawExt) ? rawExt : '.png';
	} else {
		kind = 'audio';
		ext = ALLOWED_AUDIO_EXTS.has(rawExt) ? rawExt : '.mp3';
	}

	const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'assets', 'aethr');
	mkdirSync(outDir, { recursive: true });
	let streamed: { partPath: string; byteSize: number; sha256: string };
	try {
		streamed = await streamResponseToPartFile(dl, {
			destDir: outDir,
			partPrefix: `aethr-${safeJobId.slice(0, 12)}`
		});
	} catch (err) {
		return {
			ok: false,
			status,
			error: isEnospcError(err)
				? 'insufficient_storage'
				: `aethr_download_failed:${err instanceof Error ? err.message : String(err)}`
		};
	}
	if (streamed.byteSize === 0) {
		safeUnlink(streamed.partPath);
		return { ok: false, status, error: 'aethr_download_empty_body' };
	}
	const outPath = join(outDir, `aethr-${safeJobId.slice(0, 12)}-${randomUUID().slice(0, 8)}${ext}`);
	commitPartFileAtomic(streamed.partPath, outPath);

	let durationSeconds = 0;
	if (kind === 'audio' || kind === 'video') {
		const ffprobe = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
		const p = spawnSync(
			ffprobe,
			['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', outPath],
			{ encoding: 'utf8', timeout: 5000 }
		);
		const d = Number.parseFloat((p.stdout || '').trim());
		if (Number.isFinite(d) && d > 0) durationSeconds = Number(d.toFixed(2));
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: 'aethrmusik',
		kind,
		prompt: options.prompt,
		outputPath: outPath,
		sha256: streamed.sha256,
		durationSeconds,
		elapsedSeconds: 0,
		hearted: false,
		meta: { jobId: options.jobId, remoteType: job.kind ?? output.type },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return { ok: true, status: 'ingested', asset, raw: job };
}
