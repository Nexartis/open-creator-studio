// SPDX-License-Identifier: MIT

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	aceMusicEnvironment,
	hasValidAceMusicModelsDir,
	buildCliCaption,
	generateAceMusicSong,
	probeAceMusic,
	readConfinedAbcScore,
	resolveAceMusicServiceUrl
} from '$lib/server/acemusic-client';
import { executeStudioAction, listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';

function buildSilentStereoWav(durationSec = 0.5, sampleRate = 48_000): Buffer {
	const channels = 2;
	const bitsPerSample = 16;
	const numFrames = Math.floor(durationSec * sampleRate);
	const byteRate = sampleRate * channels * (bitsPerSample / 8);
	const blockAlign = channels * (bitsPerSample / 8);
	const dataSize = numFrames * blockAlign;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write('RIFF', 0, 4, 'ascii');
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write('WAVE', 8, 4, 'ascii');
	buf.write('fmt ', 12, 4, 'ascii');
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20); // PCM
	buf.writeUInt16LE(channels, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(byteRate, 28);
	buf.writeUInt16LE(blockAlign, 32);
	buf.writeUInt16LE(bitsPerSample, 34);
	buf.write('data', 36, 4, 'ascii');
	buf.writeUInt32LE(dataSize, 40);
	return buf;
}

const cleanupDirs: string[] = [];
const cleanupServers: Server[] = [];
const ENV_KEYS = [
	'ACEMUSIC_HOST',
	'XDG_CONFIG_HOME',
	'HOME',
	'PATH',
	'OPEN_CREATOR_DATA_DIR',
	'OPEN_CREATOR_MEDIA_ROOT',
	'OPEN_CREATOR_DISABLE_CGROUP_CAP',
	'OPEN_CREATOR_FFMPEG_PATH',
	'OPEN_CREATOR_FFPROBE_PATH'
] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
	}
});

afterEach(async () => {
	resetStudioStoreSingleton();
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	while (cleanupServers.length > 0) {
		const srv = cleanupServers.pop();
		if (srv) {
			await new Promise<void>((res) => srv.close(() => res()));
		}
	}
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('ACE-Music V1 Flash integration', () => {
	it('keeps credentials out of child processes and rejects remote service routing', async () => {
		expect(aceMusicEnvironment({ HOME: '/tmp', GEN_AI_API_TOKEN: 'excluded', OTHER: 'omit' })).toEqual({
			HOME: '/tmp'
		});
		process.env.ACEMUSIC_HOST = 'https://example.org';
		expect(() => aceMusicEnvironment(process.env)).toThrow();
		expect((await probeAceMusic()).ready).toBe(false);
	});

	it('checks the whole local inference chain before advertising a CLI song engine', () => {
		const root = mkdtempSync(join(tmpdir(), 'ocs-song-probe-'));
		cleanupDirs.push(root);
		const file = (name: string, size = 16) => {
			const path = join(root, name);
			mkdirSync(join(path, '..'), { recursive: true });
			writeFileSync(path, '');
			truncateSync(path, size);
		};
		file('gguf/test.gguf', 2_000_000);
		expect(hasValidAceMusicModelsDir(root, 'darwin')).toBe(false);
		file('dit/weights.safetensors', 1_000_000_000);
		file('decoder/weights.safetensors', 100_000_000);
		for (const name of [
			'dit/config.json',
			'decoder/config.json',
			'dit/tokenizer/tokenizer.json',
			'lm-mlx-4bit/config.json',
			'lm-mlx-4bit/tokenizer.json'
		])
			file(name);
		file('lm-mlx-4bit/model.safetensors', 500_000_000);
		expect(hasValidAceMusicModelsDir(root, 'darwin')).toBe(false);
		file('lm-mlx-4bit/loop/weights.safetensors', 1_000_000);
		expect(hasValidAceMusicModelsDir(root, 'darwin')).toBe(true);
		expect(hasValidAceMusicModelsDir(root, 'linux')).toBe(false);
	});

	it('does not silently switch engines when another local model is resident', async () => {
		let state: Record<string, string> = { readiness: 'ready', model: 'yue2' };
		const server = createServer((req, res) => {
			res.end(JSON.stringify(req.url === '/api/identity' ? { service: 'acemusic' } : state));
		});
		cleanupServers.push(server);
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		const addr = server.address();
		if (!addr || typeof addr === 'string') throw new Error('test_listener_unavailable');
		process.env.ACEMUSIC_HOST = `http://127.0.0.1:${addr.port}`;
		expect(await probeAceMusic()).toMatchObject({ ready: false, error: 'acemusic_flash_not_selected' });
		state = {};
		expect((await probeAceMusic()).ready).toBe(false);
		state = { readiness: 'cold', model: 'flash' };
		expect((await probeAceMusic()).ready).toBe(true);
	});

	it('rejects non-loopback ACEMUSIC_HOST overrides and reads active service.json', () => {
		process.env.ACEMUSIC_HOST = 'https://evil.example:23765';
		expect(() => resolveAceMusicServiceUrl()).toThrow(/non_loopback_refused/);

		process.env.ACEMUSIC_HOST = 'http://169.254.169.254/latest/meta-data';
		expect(() => resolveAceMusicServiceUrl()).toThrow(/non_loopback_refused/);

		process.env.ACEMUSIC_HOST = 'http://127.0.0.1:23769/ignored';
		expect(resolveAceMusicServiceUrl()).toBe('http://127.0.0.1:23769');

		delete process.env.ACEMUSIC_HOST;
		const tmpXdg = mkdtempSync(join(tmpdir(), 'ocs-acemusic-xdg-'));
		cleanupDirs.push(tmpXdg);
		process.env.XDG_CONFIG_HOME = tmpXdg;
		const cfgDir = join(tmpXdg, 'acemusic');
		mkdirSync(cfgDir, { recursive: true });
		writeFileSync(
			join(cfgDir, 'service.json'),
			JSON.stringify({ url: 'http://127.0.0.1:23768', port: 23768, pid: process.pid }),
			'utf8'
		);
		expect(resolveAceMusicServiceUrl()).toBe('http://127.0.0.1:23768');
	});

	it('probes loopback ACE-Music service, generates 48 kHz WAV + ABC score, and exposes MCP tool', async () => {
		const wavBytes = buildSilentStereoWav(0.5, 48_000);
		let pollCount = 0;
		const server = createServer((req, res) => {
			const url = req.url ?? '/';
			if (req.method === 'GET' && url === '/api/identity') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ service: 'acemusic', version: '0.1.0' }));
				return;
			}
			if (req.method === 'GET' && url === '/api/info') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						readiness: 'ready',
						busy: false,
						lm_backend: 'mlx',
						flash_precision: '4-bit',
						audio_backend: 'mlx'
					})
				);
				return;
			}
			if (req.method === 'POST' && url === '/api/sessions') {
				let raw = '';
				req.on('data', (c) => (raw += c));
				req.on('end', () => {
					const body = JSON.parse(raw || '{}') as Record<string, unknown>;
					expect(body.caption).toContain('Warm jazz piano');
					expect(body.abc).toBe(true);
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(
						JSON.stringify({
							id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
							status: 'running',
							options: { seed: 42, duration: 20 }
						})
					);
				});
				return;
			}
			if (req.method === 'GET' && url.startsWith('/api/sessions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/events')) {
				pollCount += 1;
				res.writeHead(200, { 'content-type': 'application/json' });
				if (pollCount === 1) {
					res.end(
						JSON.stringify({
							status: 'running',
							events: [
								{
									seq: 1,
									event: 'metadata',
									metadata: { bpm: 118, keyscale: 'C major', duration: 20, language: 'en' }
								}
							]
						})
					);
				} else {
					res.end(
						JSON.stringify({
							status: 'complete',
							events: [
								{ seq: 2, event: 'abc_final', text: 'X:1\nM:4/4\nK:C\nCDEF GABc|' },
								{ seq: 3, event: 'status', status: 'complete', seed: 42 }
							]
						})
					);
				}
				return;
			}
			if (req.method === 'GET' && url === '/api/sessions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/wav') {
				res.writeHead(200, { 'content-type': 'audio/wav' });
				res.end(wavBytes);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		cleanupServers.push(server);

		await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
		const addr = server.address();
		if (!addr || typeof addr === 'string') throw new Error('expected_tcp_address');

		const tempRoot = mkdtempSync(join(tmpdir(), 'ocs-acemusic-run-'));
		cleanupDirs.push(tempRoot);
		process.env.ACEMUSIC_HOST = `http://127.0.0.1:${addr.port}`;
		process.env.OPEN_CREATOR_DATA_DIR = join(tempRoot, 'data');
		process.env.OPEN_CREATOR_MEDIA_ROOT = join(tempRoot, 'media');
		process.env.OPEN_CREATOR_DISABLE_CGROUP_CAP = '1';
		resetStudioStoreSingleton();

		const probe = await probeAceMusic();
		expect(probe.serviceRunning).toBe(true);
		expect(probe.ready).toBe(true);
		expect(probe.lmBackend).toBe('mlx');

		const asset = await generateAceMusicSong({
			projectId: 'proj-creator-launch',
			sceneId: 'sc-01-music-video',
			caption: 'Warm jazz piano, brushed drums',
			durationSeconds: 20,
			abc: true,
			seed: 42
		});

		expect(asset.engine).toBe('acemusic-v1-flash');
		expect(asset.kind).toBe('audio');
		expect(existsSync(asset.outputPath)).toBe(true);
		expect(asset.sha256.length).toBe(64);
		const scorePath = asset.meta?.scorePath as string | undefined;
		expect(scorePath).toBeTruthy();
		if (scorePath) {
			expect(existsSync(scorePath)).toBe(true);
			expect(readFileSync(scorePath, 'utf8')).toContain('X:1');
		}

		const mcpTool = listMcpToolDefinitions().find((t) => t.name === 'studio_generate_song_acemusic');
		expect(mcpTool).toBeDefined();

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);

		const regAction = await executeStudioAction('studio_model_registry', {}, { hub, consent });
		expect(regAction.ok).toBe(true);
		const regRes = regAction.data as {
			curated: Array<{
				id: string;
				ready: boolean;
				mcpTool?: string;
				parameterHints?: Record<string, string>;
			}>;
		};
		const flashSpec = regRes.curated.find((m) => m.id === 'acemusic-v1-flash');
		expect(flashSpec?.ready).toBe(true);
		expect(flashSpec?.mcpTool).toBe('studio_generate_song_acemusic');
		expect(flashSpec?.parameterHints?.durationSeconds).toBe('10..600');

		const listAction = await executeStudioAction(
			'studio_list_assets',
			{ projectId: 'proj-creator-launch', kind: 'audio' },
			{ hub, consent }
		);
		expect(listAction.ok).toBe(true);
		const listRes = listAction.data as { assets: Array<{ id: string }>; total: number };
		expect(listRes.total).toBeGreaterThanOrEqual(1);
		expect(listRes.assets.some((a) => a.id === asset.id)).toBe(true);

		const addClipAction = await executeStudioAction(
			'studio_add_timeline_clip',
			{
				projectId: 'proj-creator-launch',
				track: 'audio',
				assetId: asset.id,
				bus: 'music',
				label: 'Flash Theme'
			},
			{ hub, consent }
		);
		expect(addClipAction.ok, addClipAction.error).toBe(true);
		const addClipRes = addClipAction.data as {
			clip: { id: string; bus: string };
			timeline: { audioClips: Array<{ id: string }> };
		};
		expect(addClipRes.clip.bus).toBe('music');
		expect(addClipRes.timeline.audioClips.some((c) => c.id === addClipRes.clip.id)).toBe(true);

		const updClipAction = await executeStudioAction(
			'studio_update_timeline_clip',
			{ projectId: 'proj-creator-launch', clipId: addClipRes.clip.id, gainDb: -3 },
			{ hub, consent }
		);
		expect(updClipAction.ok).toBe(true);
		const updClipRes = updClipAction.data as { clip: { gainDb: number } };
		expect(updClipRes.clip.gainDb).toBe(-3);

		const settingsAction = await executeStudioAction(
			'studio_set_timeline_settings',
			{ projectId: 'proj-creator-launch', targetLufs: -14, width: 1920, height: 1080 },
			{ hub, consent }
		);
		expect(settingsAction.ok).toBe(true);
		const settingsRes = settingsAction.data as { timeline: { width: number; height: number } };
		expect(settingsRes.timeline.width).toBe(1920);

		const rmClipAction = await executeStudioAction(
			'studio_remove_timeline_clip',
			{ projectId: 'proj-creator-launch', clipId: addClipRes.clip.id },
			{ hub, consent }
		);
		expect(rmClipAction.ok).toBe(true);
		const rmClipRes = rmClipAction.data as {
			removed: boolean;
			timeline: { audioClips: Array<{ id: string }> };
		};
		expect(rmClipRes.removed).toBe(true);
		expect(rmClipRes.timeline.audioClips.some((c) => c.id === addClipRes.clip.id)).toBe(false);
	}, 20_000);

	it('fails closed on tampered service.json URL/protocol and ignores stale dead-PID service.json', () => {
		const tmpXdg = mkdtempSync(join(tmpdir(), 'ocs-acemusic-sec-'));
		cleanupDirs.push(tmpXdg);
		process.env.XDG_CONFIG_HOME = tmpXdg;
		delete process.env.ACEMUSIC_HOST;
		const cfgDir = join(tmpXdg, 'acemusic');
		mkdirSync(cfgDir, { recursive: true });

		// Tampered protocol with live PID -> must fail closed instead of falling back
		writeFileSync(
			join(cfgDir, 'service.json'),
			JSON.stringify({ url: 'file:///etc/passwd', port: 23765, pid: process.pid }),
			'utf8'
		);
		expect(() => resolveAceMusicServiceUrl()).toThrow(/invalid_acemusic_protocol/);

		// Tampered non-loopback host with live PID -> must fail closed
		writeFileSync(
			join(cfgDir, 'service.json'),
			JSON.stringify({ url: 'http://169.254.169.254:23765', port: 23765, pid: process.pid }),
			'utf8'
		);
		expect(() => resolveAceMusicServiceUrl()).toThrow(/acemusic_non_loopback_refused/);

		// Dead PID -> falls back cleanly to default loopback
		writeFileSync(
			join(cfgDir, 'service.json'),
			JSON.stringify({ url: 'http://127.0.0.1:29999', port: 29999, pid: 999_999_991 }),
			'utf8'
		);
		expect(resolveAceMusicServiceUrl()).toBe('http://127.0.0.1:23765');
	});

	it('sanitizes leading dashes in CLI captions and confines score_file reads to runDir', () => {
		expect(buildCliCaption('---lyrics-file=/etc/passwd', 124, '--C minor')).toBe(
			'lyrics-file=/etc/passwd, 124 BPM, C minor'
		);

		const runDir = mkdtempSync(join(tmpdir(), 'ocs-acemusic-rundir-'));
		const outsideDir = mkdtempSync(join(tmpdir(), 'ocs-acemusic-outside-'));
		cleanupDirs.push(runDir, outsideDir);

		const insideScore = join(runDir, 'score.abc');
		writeFileSync(insideScore, 'X:1\nM:4/4\nK:C\nCDEF|\n', 'utf8');
		expect(readConfinedAbcScore(runDir, 'score.abc')).toContain('X:1');

		const outsideFile = join(outsideDir, 'secret.txt');
		writeFileSync(outsideFile, 'SECRET', 'utf8');
		expect(() => readConfinedAbcScore(runDir, outsideFile)).toThrow(/escaped_rundir/);
		expect(() => readConfinedAbcScore(runDir, '../escaped.abc')).not.toThrow(); // non-existent returns undefined
		const parentEscape = join(runDir, '..', 'escape-check.abc');
		writeFileSync(parentEscape, 'X:1\n', 'utf8');
		try {
			expect(() => readConfinedAbcScore(runDir, '../escape-check.abc')).toThrow(/escaped_rundir/);
		} finally {
			rmSync(parentEscape, { force: true });
		}
	});

	it('fails fast on events HTTP 404, stopped status, invalid sessionId, bad WAV header, and drains >128 events', async () => {
		const wavBytes = buildSilentStereoWav(0.3, 48_000);
		let mode: 'http404' | 'stopped' | 'bad_id' | 'bad_wav' | 'drain_130' = 'drain_130';
		let pollPage = 0;

		const server = createServer((req, res) => {
			const url = req.url ?? '/';
			if (req.method === 'GET' && url === '/api/identity') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ service: 'acemusic', version: '0.1.0' }));
				return;
			}
			if (req.method === 'GET' && url === '/api/info') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ readiness: 'ready', busy: false }));
				return;
			}
			if (req.method === 'POST' && url === '/api/sessions') {
				pollPage = 0;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						id: mode === 'bad_id' ? '../evil' : 'sess_drain_test_1',
						status: 'running',
						options: { seed: 7 }
					})
				);
				return;
			}
			if (req.method === 'GET' && url.includes('/events')) {
				pollPage += 1;
				if (mode === 'http404') {
					res.writeHead(404, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'session_missing' }));
					return;
				}
				if (mode === 'stopped') {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ status: 'stopped', events: [] }));
					return;
				}
				if (pollPage === 1) {
					const batch = Array.from({ length: 130 }, (_, i) => ({
						seq: i + 1,
						event: 'token'
					}));
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ status: 'complete', events: batch }));
					return;
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						status: 'complete',
						events: [{ seq: 131, event: 'abc_final', text: 'X:1\nK:Am\nABcd|\n' }]
					})
				);
				return;
			}
			if (req.method === 'GET' && url.endsWith('/wav')) {
				res.writeHead(200, { 'content-type': 'audio/wav' });
				res.end(mode === 'bad_wav' ? Buffer.alloc(64, 0x41) : wavBytes);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		cleanupServers.push(server);
		await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
		const addr = server.address();
		if (!addr || typeof addr === 'string') throw new Error('expected_tcp_address');

		const tempRoot = mkdtempSync(join(tmpdir(), 'ocs-acemusic-edge-'));
		cleanupDirs.push(tempRoot);
		process.env.ACEMUSIC_HOST = `http://127.0.0.1:${addr.port}`;
		process.env.OPEN_CREATOR_DATA_DIR = join(tempRoot, 'data');
		process.env.OPEN_CREATOR_MEDIA_ROOT = join(tempRoot, 'media');
		process.env.OPEN_CREATOR_DISABLE_CGROUP_CAP = '1';
		resetStudioStoreSingleton();

		// 1. Drains >128 events when status is already complete on page 1 to capture trailing abc_final
		mode = 'drain_130';
		const drained = await generateAceMusicSong({
			projectId: 'proj-creator-launch',
			sceneId: 'sc-01-music-video',
			caption: 'Drain pagination test',
			abc: true
		});
		expect(readFileSync(drained.meta?.scorePath as string, 'utf8')).toContain('K:Am');

		// 2. Fail fast on HTTP 404
		mode = 'http404';
		await expect(
			generateAceMusicSong({
				projectId: 'proj-creator-launch',
				sceneId: 'sc-01-music-video',
				caption: '404 fail fast'
			})
		).rejects.toThrow(/session_missing|acemusic_events_http_404/);

		// 3. Stopped terminal status must fail rather than succeed
		mode = 'stopped';
		await expect(
			generateAceMusicSong({
				projectId: 'proj-creator-launch',
				sceneId: 'sc-01-music-video',
				caption: 'Stopped status fail'
			})
		).rejects.toThrow(/acemusic_generation_stopped/);

		// 4. Reject invalid sessionId traversal characters
		mode = 'bad_id';
		await expect(
			generateAceMusicSong({
				projectId: 'proj-creator-launch',
				sceneId: 'sc-01-music-video',
				caption: 'Bad session id'
			})
		).rejects.toThrow(/acemusic_invalid_session_id/);

		// 5. Reject non-RIFF/WAVE payload
		mode = 'bad_wav';
		await expect(
			generateAceMusicSong({
				projectId: 'proj-creator-launch',
				sceneId: 'sc-01-music-video',
				caption: 'Bad wav header'
			})
		).rejects.toThrow(/acemusic_wav_invalid_header/);

		// 6. Reject coverAudioPath outside mediaRoots
		const outsideCover = join(tmpdir(), `outside-cover-${Date.now()}.wav`);
		writeFileSync(outsideCover, wavBytes);
		try {
			await expect(
				generateAceMusicSong({
					projectId: 'proj-creator-launch',
					sceneId: 'sc-01-music-video',
					caption: 'Outside cover test',
					coverAudioPath: outsideCover
				})
			).rejects.toThrow(/outside all configured media roots/i);
		} finally {
			rmSync(outsideCover, { force: true });
		}
	}, 20_000);

	it('enforces project existence, clip bounds, and audio/video track separation in timeline MCP actions', async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'ocs-acemusic-tl-neg-'));
		cleanupDirs.push(tempRoot);
		process.env.OPEN_CREATOR_DATA_DIR = join(tempRoot, 'data');
		process.env.OPEN_CREATOR_MEDIA_ROOT = join(tempRoot, 'media');
		resetStudioStoreSingleton();

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);

		const unknownSettings = await executeStudioAction(
			'studio_set_timeline_settings',
			{ projectId: 'proj-does-not-exist', width: 1920 },
			{ hub, consent }
		);
		expect(unknownSettings.ok).toBe(false);
		expect(unknownSettings.error).toContain('project_not_found');

		const unknownUpdate = await executeStudioAction(
			'studio_update_timeline_clip',
			{ projectId: 'proj-does-not-exist', clipId: 'clip-1', gainDb: -3 },
			{ hub, consent }
		);
		expect(unknownUpdate.ok).toBe(false);
		expect(unknownUpdate.error).toContain('project_not_found');

		const missingClip = await executeStudioAction(
			'studio_remove_timeline_clip',
			{ projectId: 'proj-creator-launch', clipId: 'clip-missing' },
			{ hub, consent }
		);
		expect(missingClip.ok).toBe(false);
		expect(missingClip.error).toContain('timeline_clip_not_found');

		// Cannot place an audio asset on the video track
		const mediaRoot = join(tempRoot, 'media', 'audio');
		mkdirSync(mediaRoot, { recursive: true });
		const dummyWav = join(mediaRoot, 'dummy.wav');
		writeFileSync(dummyWav, buildSilentStereoWav(0.2, 48_000));
		const store = getStudioStore();
		store.saveLocalAsset({
			id: 'aud-1',
			projectId: 'proj-creator-launch',
			sceneId: 'sc-01-music-video',
			engine: 'acemusic-v1-flash',
			kind: 'audio',
			prompt: 'Audio asset',
			outputPath: dummyWav,
			sha256: 'a'.repeat(64),
			durationSeconds: 1,
			elapsedSeconds: 0.1,
			hearted: false,
			meta: {},
			createdAt: new Date().toISOString()
		});
		const wrongTrack = await executeStudioAction(
			'studio_add_timeline_clip',
			{ projectId: 'proj-creator-launch', track: 'video', assetId: 'aud-1' },
			{ hub, consent }
		);
		expect(wrongTrack.ok).toBe(false);
		expect(wrongTrack.error).toContain('cannot_place_audio_asset_on_video_track');
	});
});
