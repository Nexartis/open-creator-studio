// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as probes from '$lib/server/audio-mastering-probe';
import { mixAndMasterTimelineAudio } from '$lib/server/audio-mastering-service';
import { bulkPortLocalFilesToOcme, resolveProjectAttributionLineage, uploadAndPublishToOcme, uploadRenditionToCreatorCubi } from '$lib/server/creator-cubi-client';
import { observeMasterInputs } from '$lib/server/master-sources';
import * as guard from '$lib/server/process-guard';
import { generateOpenAudioLoop } from '$lib/server/open-toolbox';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { renderSceneProof } from '$lib/server/visual-engines';
import { verifyMasterFile } from '$lib/server/master-qc';
import { renderProjectTimeline, resolveMasteringPreset } from '$lib/server/timeline-render';
import type { StudioTimeline, TimelineAudioClip } from '$lib/studio/types';
import { POST as audition } from '../../src/routes/api/mastering/audition/+server';
import { POST as renderWave } from '../../src/routes/api/mastering/render/+server';
import { POST as renderCut } from '../../src/routes/api/timeline/+server';

const root = resolveMediaRoot();
const first = join(root, 'stepped.mkv');
const next = join(root, 'second.mkv');
const silent = join(root, 'picture-only.mkv');
const music = join(root, 'bed.wav');

function ffmpeg(...args: string[]) {
	return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { maxBuffer: 4_000_000 });
}

beforeAll(() => {
	mkdirSync(root, { recursive: true });
	const image = ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=30:d=4'];
	const video = ['-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1'];
	ffmpeg(...image, '-f', 'lavfi', '-i',
		"aevalsrc='0.15*sin(2*PI*if(lt(t,1),330,660)*t)':s=48000:d=4", ...video, '-c:a', 'pcm_s16le', first);
	ffmpeg(...image, '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=4', ...video, '-c:a', 'pcm_s16le', next);
	ffmpeg(...image, ...video, '-an', silent);
	ffmpeg('-f', 'lavfi', '-i', 'sine=f=1100:r=48000:d=6', music);
});

afterEach(() => { vi.restoreAllMocks(); });

function cut() {
	const store = getStudioStore();
	const project = store.createProject({ title: 'Audio intent', bpm: 120, genre: 'Test', category: 'music-video' });
	const tl: StudioTimeline = {
		...store.getTimeline(project.id), width: 320, height: 240, fps: 30, keepClipAudio: true,
		videoClips: [
			{ id: 'one', label: 'One', sourcePath: first, kind: 'video', startSeconds: 0,
				durationSeconds: 2, trimStartSeconds: 1, transitionIn: 'cut', caption: '' },
			{ id: 'two', label: 'Two', sourcePath: next, kind: 'video', startSeconds: 2,
				durationSeconds: 2, transitionIn: 'dissolve', caption: '' }
		],
		audioClips: []
	};
	return tl;
}

const bed: TimelineAudioClip = {
	id: 'extra', label: 'Extra', bus: 'music', sourcePath: music, gainDb: 0,
	startSeconds: 0, durationSeconds: 4, fadeOutSeconds: 0.6, muted: false
};

function decoded(path: string) {
	const bytes = ffmpeg('-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-');
	return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
}

// A 100ms window contains an integer number of cycles for every fixture frequency.
function level(samples: Int16Array, start: number, frequency: number) {
	let re = 0, im = 0;
	for (let i = 0; i < 4800; i++) {
		const phase = (2 * Math.PI * i * frequency) / 48000;
		const value = samples[Math.round(start * 48000) + i];
		re += value * Math.cos(phase);
		im += value * Math.sin(phase);
	}
	return Math.hypot(re, im) / 4800;
}

const sendOptions = {
	siteUrl: 'https://creatorcubi.link', token: 'test-only', syncManifest: false, attachRenditions: false,
	allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, role: 'primary' as const }]
};

async function refuseCopiedFiles(paths: string[]) {
	const fetchImpl = vi.fn();
	const files = paths.map((path, index) => {
		const localPath = join(root, `copied-${index}${extname(path)}`);
		copyFileSync(path, localPath);
		return { localPath };
	});
	for (const { localPath } of files) {
		expect(await uploadAndPublishToOcme({ ...sendOptions, localFilePath: localPath, title: 'Copied', fetchImpl }))
			.toMatchObject({ ok: false, error: 'proof_or_proxy_not_publishable' });
	}
	const batch = await bulkPortLocalFilesToOcme({ ...sendOptions, files, allowedRoots: [root], fetchImpl });
	expect(batch.failedCount).toBe(paths.length);
	expect(batch.results.every((r) => r.error === 'proof_or_proxy_not_publishable')).toBe(true);
	expect(fetchImpl).not.toHaveBeenCalled();
}

function waveRequest(projectId: string, preview = false, busControl?: { voiceSolo?: boolean; musicMuted?: boolean }) {
	const request = new Request(`http://localhost/api/mastering/${preview ? 'audition' : 'render'}`, {
		method: 'POST', body: JSON.stringify({ projectId, durationSec: 4, busControl })
	});
	return preview ? audition({ request } as Parameters<typeof audition>[0])
		: renderWave({ request } as Parameters<typeof renderWave>[0]);
}

describe('timeline audio intent', () => {
	it('keeps the local 118 BPM loop continuous at envelope resets on both channels', async () => {
		const { projectId } = cut();
		const sceneId = getStudioStore().getProject(projectId)!.scenes[0].id;
		const loop = await generateOpenAudioLoop({
			projectId, sceneId, prompt: 'Clock test', bpm: 118, durationSeconds: 5, preferOpenModel: false
		});
		expect(loop.engine).toBe('synth-loop');
		const pcm = ffmpeg('-i', loop.outputPath, '-f', 's16le', '-');
		expect(pcm.length).toBe(5 * 48000 * 4);
		for (const channel of [0, 2]) {
			let peak = 0;
			let step = 0;
			for (let i = channel + 4; i < pcm.length; i += 4) {
				const sample = pcm.readInt16LE(i);
				peak = Math.max(peak, Math.abs(sample));
				step = Math.max(step, Math.abs(sample - pcm.readInt16LE(i - 4)));
			}
			expect(peak / 32768).toBeGreaterThan(0.3);
			expect(step / 32768).toBeLessThan(0.02);
		}
	}, 15_000);

	it('holds the MP4 and copies after a downstream companion encoder failure', async () => {
		const store = getStudioStore();
		const timeline = store.saveTimeline(cut());
		const original = guard.buildMemoryCappedSpawn;
		let output = '';
		vi.spyOn(guard, 'buildMemoryCappedSpawn').mockImplementation((cmd, args, options) => {
			const file = args.at(-1);
			if (file?.endsWith('.m4a')) {
				output = `${file.slice(0, -4)}.mp4`;
				return original(cmd, ['-fail-this-companion'], options);
			}
			return original(cmd, args, options);
		});
		await expect(renderProjectTimeline(timeline.projectId)).rejects.toThrow('timeline_ffmpeg_exit');
		expect(store.listRenderReceipts(timeline.projectId)).toHaveLength(0);
		expect(existsSync(output)).toBe(true);
		const fetchImpl = vi.fn();
		expect(await uploadAndPublishToOcme({
			...sendOptions, localFilePath: output, title: 'Unfinished', projectId: timeline.projectId, fetchImpl
		})).toMatchObject({ ok: false, error: 'proof_or_proxy_not_publishable' });
		expect(fetchImpl).not.toHaveBeenCalled();
		await refuseCopiedFiles([output]);
	}, 15_000);

	it.each([{ musicMuted: true }, { voiceSolo: true }])(
		'binds WAV attribution only to heard clips with %o', async (controls) => {
			const store = getStudioStore();
			const timeline = cut();
			timeline.keepClipAudio = 'musicMuted' in controls;
			timeline.audioClips = [
				{ ...bed, bus: 'voice', id: 'spoken' },
				{ ...bed, bus: 'music', id: 'music', sourcePath: next }
			];
			store.saveTimeline(timeline);
			const projectId = timeline.projectId;
			const createdAt = new Date().toISOString();
			for (const [name, path] of [['spoken', music], ['music', next], ['picture', first]]) {
				const id = `${name}-${projectId}`;
				const sha256 = await guard.streamSha256File(path);
				store.saveLocalAsset({
					id, projectId, sceneId: null, engine: 'fixture', kind: path === music ? 'audio' : 'video',
					prompt: '', outputPath: path, sha256, durationSeconds: 6, elapsedSeconds: 1, hearted: false, meta: {}, createdAt
				});
				store.saveAttributionGrant({
					id: `grant-${id}`, projectId, assetId: id, contentDid: `did:webvh:example.com:content:${name}`,
					sourceSiteOrigin: 'https://example.com', sourceSiteTitle: null, creatorName: 'Test',
					creatorEmail: 'fixture@example.com', creatorDid: null, licenseRuleId: 'fixture', policyVersion: '1',
					consentReceiptSha256: sha256, revShareMode: 'pro_rata_audible', minAudioPoolBps: 0, minVisualPoolBps: 0,
					allowDjSetDerivative: true, allowMusicVideoSync: true, allowOcmeBroadcast: true, allowAiTraining: false,
					attributionText: null, upstreamSplits: [], importedSha256: sha256, createdAt
				});
			}
			const rendered = await (await waveRequest(projectId, false, controls)).json();
			expect(rendered.ok, rendered.error).toBe(true);
			const canonicalPath = rendered.outputWavPath;
			const sources = await observeMasterInputs(store, projectId, canonicalPath);
			expect(Array.from(sources!.keys())).toEqual([music]);
			const lineage = resolveProjectAttributionLineage(projectId, store, {
				canonicalPath, sha256: rendered.sha256, sources
			});
			expect(lineage.attributionSegments).toMatchObject([{
				sourceContentDid: 'did:webvh:example.com:content:spoken', derivationType: 'dj_set_mix',
				derivedStartMs: 0, derivedEndMs: 3550
			}]);
			expect(lineage.derivations).toHaveLength(1);
		}
	);

	it('refuses a WAV with an embedded source interval that contradicts the trim', async () => {
		const timeline = cut();
		Object.assign(timeline.videoClips[0], { sourceStartMs: 0, sourceEndMs: 2000 });
		getStudioStore().saveTimeline(timeline);
		const rendered = await (await waveRequest(timeline.projectId)).json();
		expect(rendered.ok, rendered.error).toBe(true);
		const fetchImpl = vi.fn();
		await expect(uploadAndPublishToOcme({
			...sendOptions, localFilePath: rendered.outputWavPath, projectId: timeline.projectId,
			title: 'Conflicting trim', fetchImpl
		})).rejects.toThrow('explicit bounds disagree');
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('keeps the onset at full level on a zero-fade hard cut', async () => {
		const timeline = cut();
		timeline.videoClips[1].transitionIn = 'cut';
		const res = await mixAndMasterTimelineAudio({ timeline, outputWavPath: join(root, 'hard-cut.wav') });
		const samples = decoded(res.outputWavPath);
		for (const [start, frequency] of [[0, 660], [2, 880]]) {
			const early = level(samples, start + 0.02, frequency);
			const steady = level(samples, start + 0.75, frequency);
			expect(early / steady).toBeGreaterThan(0.85);
			expect(early / steady).toBeLessThan(1.15);
		}
	});

	it('keeps an explicit QC opt-out private and measurements absent', async () => {
		const timeline = cut();
		const store = getStudioStore();
		store.saveTimeline(timeline);
		const result = await renderProjectTimeline(timeline.projectId, { runMasterQc: false, includeCueSheet: true });
		expect(result.receipt.qcPassed).toBe(false);
		expect(result.qc).toBeUndefined();
		const path = result.receipt.outputPath.replace(/\.mp4$/, '.omarchy-media.json');
		expect(JSON.parse(readFileSync(path, 'utf8')).technical).toMatchObject({ integrated_lufs: null, true_peak_dbtp: null });
		await refuseCopiedFiles([result.receipt.audioProxyPath!]);
	}, 15_000);

	it('blocks renamed dry and wet auditions and sends only a measured current WAV', async () => {
		const store = getStudioStore();
		const timeline = store.saveTimeline(cut());
		const preview = await (await waveRequest(timeline.projectId, true)).json();
		expect(preview.ok, preview.error).toBe(true);
		await refuseCopiedFiles([preview.dryWavPath, preview.outputWavPath]);
		const rendered = await (await waveRequest(timeline.projectId)).json();
		expect(rendered.ok, rendered.error).toBe(true);
		expect(rendered.asset.meta.timelineRevision).toBe(timeline.revision);
		expect(rendered.asset.durationSeconds).toBeCloseTo(3.55, 3);
		expect(rendered.asset.sha256).toBe(await guard.streamSha256File(rendered.asset.outputPath));
		const fetchImpl = vi.fn(async () => Response.json({
			success: true, data: { contentDid: 'did:webvh:ocmeregistry.com:content:wave' }
		}));
		const publish = () => uploadAndPublishToOcme({
			...sendOptions, localFilePath: rendered.outputWavPath, projectId: timeline.projectId, title: 'WAV', fetchImpl
		});
		expect((await publish()).ok).toBe(true);
		await refuseCopiedFiles([rendered.outputWavPath]);
		store.saveTimeline({ ...timeline, keepClipAudio: false });
		expect((await publish()).ok).toBe(false);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	}, 15_000);

	it.each(['zero', 'short', 'changed', 'edited'])('holds an invalid WAV and its copies (%s)', async (failure) => {
		const store = getStudioStore();
		const timeline = store.saveTimeline(cut());
		const probe = probes.probeAudioMasteringMetrics;
		let output = '';
		vi.spyOn(probes, 'probeAudioMasteringMetrics').mockImplementation(async (path, options) => {
			const result = await probe(path, options);
			if (options?.requireFullDecode) {
				output = path;
				if (failure === 'edited') store.saveTimeline({ ...timeline, keepClipAudio: false });
				else if (failure === 'changed') copyFileSync(music, path);
				else result.probe.durationSec = failure === 'zero' ? 0 : 1;
			}
			return result;
		});
		const result = await (await waveRequest(timeline.projectId)).json();
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/mastering_(output_incomplete|output_changed|edit_changed)/);
		expect(store.listLocalAssets(timeline.projectId)).toHaveLength(0);
		await refuseCopiedFiles([output]);
	});

	it('keeps the proof and its companion private under new names', async () => {
		const store = getStudioStore();
		const project = store.createProject({ title: 'Proof copies', bpm: 120, genre: 'Test', category: 'music-video' });
		const receipt = await renderSceneProof({
			projectId: project.id, sceneId: project.scenes[0].id, durationSeconds: 2, width: 320, height: 240, fps: 12
		});
		expect(receipt.audioProxyPath).toBeTruthy();
		await refuseCopiedFiles([receipt.outputPath, receipt.audioProxyPath!]);
	}, 15_000);

	it.each(['metadata', 'decode'])('rejects parseable results from a failed %s process', async (failed) => {
		const original = guard.buildMemoryCappedSpawn;
		vi.spyOn(guard, 'buildMemoryCappedSpawn').mockImplementation((cmd, args, options) => {
			if (args.includes('-show_entries') === (failed === 'metadata')) {
				const sample = failed === 'metadata'
					? 'console.log(JSON.stringify({streams:[{sample_rate:48000,channels:2}],format:{format_name:"wav",duration:6}}))'
					: 'console.error(JSON.stringify({input_i:-14,input_tp:-2,input_lra:1,input_thresh:-25}))';
				return original(process.execPath, ['-e', sample + ';process.exitCode=1'], options);
			}
			return original(cmd, args, options);
		});
		await expect(probes.probeAudioMasteringMetrics(music, { requireFullDecode: true }))
			.rejects.toThrow(`audio_probe_${failed}_failed`);
	});

	it('keeps trimmed clip sound, overlaps both sources, mixes the extra track and fades at picture end', async () => {
		const timeline = cut();
		timeline.audioClips = [bed];
		const response = await renderCut({ request: new Request('http://localhost/api/timeline', {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ timeline, runMasterQc: true })
		}) } as Parameters<typeof renderCut>[0]);
		const result = await response.json();
		expect(response.status, JSON.stringify(result)).toBe(200);
		expect(result.timeline.keepClipAudio).toBe(true);
		expect(result.qc.ok, JSON.stringify(result.qc.issues)).toBe(true);
		expect(result.cueSheet.cues.slice(-2)).toMatchObject([
			{ sourceStartMs: 1000, startMs: 0, endMs: 2000 },
			{ startMs: 1550, endMs: 3550 }
		]);
		const dryWavPath = join(root, 'dry-mix.wav');
		const wave = await mixAndMasterTimelineAudio({
			timeline, outputWavPath: join(root, 'mix.wav'), profileId: 'spoken-edu', dryWavPath
		});
		for (const [stage, file] of [['dry', dryWavPath], ['WAV', wave.outputWavPath], ['MP4', result.receipt.outputPath]]) {
			const pcm = decoded(file);
			expect(level(pcm, 0.4, 1100), `${stage} bed before dissolve`).toBeGreaterThan(200);
			expect(level(pcm, 0.4, 660)).toBeGreaterThan(200);
			expect(level(pcm, 0.4, 330)).toBeLessThan(20);
			expect(level(pcm, 1.7, 660)).toBeGreaterThan(100);
			expect(level(pcm, 1.7, 880)).toBeGreaterThan(100);
			expect(level(pcm, 2.4, 880)).toBeGreaterThan(200);
			expect(level(pcm, 2.4, 1100), `${stage} bed after dissolve`).toBeGreaterThan(200);
			expect(level(pcm, 3.4, 1100)).toBeLessThan(level(pcm, 2.4, 1100) * 0.4);
		}
	}, 20_000);

	it('requires QC on this revision and this master, including manual and automatic renditions', async () => {
		const timeline = cut();
		const store = getStudioStore();
		store.saveTimeline(timeline);
		const { receipt } = await renderProjectTimeline(timeline.projectId);
		expect(receipt.qcPassed).toBe(true);
		expect(store.listRenderReceipts(timeline.projectId)[0].qcPassed).toBe(true);
		const contentDid = 'did:webvh:ocmeregistry.com:content:tested';
		const calls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith('check-duplicate')) return Response.json({ success: true, data: { contentDid } });
			if (url.pathname.endsWith('renditions')) {
				calls.push(url.searchParams.get('hint')!);
				await new Response(init?.body).arrayBuffer();
				return Response.json({ ok: true });
			}
			throw new Error('unexpected request');
		});
		const common = { siteUrl: 'https://creatorcubi.link', token: 'test-only', fetchImpl, renderReceiptId: receipt.id };
		const audio = {
			...common, contentDid, fileHash: receipt.sha256, hint: 'audio_proxy' as const,
			localFilePath: receipt.audioProxyPath!
		};
		const publish = () => uploadAndPublishToOcme({
			...common, projectId: timeline.projectId, localFilePath: receipt.outputPath,
			title: 'Master fixture', audioProxyPath: receipt.audioProxyPath, syncManifest: false,
			allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, role: 'primary' }]
		});
		const marker = `render_qc_v1:${receipt.id}`;
		const evidence = store.getMeta(marker)!;
		// Simulate old renders carrying the valid sources-v1 reference alone.
		for (const value of [
			'', JSON.stringify({ ...JSON.parse(evidence), sha256: '1'.repeat(64) }),
			JSON.stringify({ ...JSON.parse(evidence), id: 'foreign-receipt' })
		]) {
			store.setMeta(marker, value);
			expect(await publish()).toMatchObject({ ok: false, error: 'render_receipt_mismatch' });
			expect((await uploadRenditionToCreatorCubi(audio)).ok).toBe(false);
		}
		store.setMeta(marker, evidence);
		expect((await uploadRenditionToCreatorCubi({ ...audio, fileHash: '0'.repeat(64) })).ok).toBe(false);
		expect((await uploadRenditionToCreatorCubi({ ...audio, localFilePath: music })).ok).toBe(false);
		expect(fetchImpl).not.toHaveBeenCalled();
		expect((await uploadRenditionToCreatorCubi(audio)).ok).toBe(true);
		expect(calls).toEqual(['audio_proxy']);
		for (const response of [
			Response.json({ ok: false }), Response.json({ success: false }), Response.json({ ok: true, data: { success: false } }),
			Response.json({}), Response.json(null), new Response('invalid')
		]) {
			fetchImpl.mockImplementationOnce(async (_input, init) => {
				await new Response(init?.body).arrayBuffer();
				return response;
			});
			expect(await uploadRenditionToCreatorCubi(audio)).toMatchObject({ ok: false, status: 502 });
		}
		await refuseCopiedFiles([audio.localFilePath]);
		const original = readFileSync(audio.localFilePath);
		// A second, full-length M4A must still match the recorded bytes.
		ffmpeg('-i', music, '-t', '3.55', '-c:a', 'aac', audio.localFilePath);
		expect((await uploadRenditionToCreatorCubi(audio)).ok).toBe(false);
		const uploaded = await publish();
		expect(uploaded.ok).toBe(true);
		expect(uploaded.renditionsAttached).not.toContain('stream.m4a');
		expect(calls.filter((hint) => hint === 'audio_proxy')).toHaveLength(1);
		writeFileSync(audio.localFilePath, original);
		expect((await publish()).renditionsAttached).toContain('stream.m4a');
		const detached = 'did:webvh:ocmeregistry.com:content:partial-attachments';
		fetchImpl.mockImplementationOnce(async () => Response.json({ success: true, data: { contentDid: detached } }));
		fetchImpl.mockImplementationOnce(async () => { throw new Error('disconnected'); });
		const partial = await uploadAndPublishToOcme({
			...common, ...sendOptions, attachRenditions: true, projectId: timeline.projectId,
			localFilePath: receipt.outputPath, title: 'Attach independently',
			audioProxyPath: receipt.audioProxyPath, peaksPath: receipt.peaksPath
		});
		expect(partial.ok).toBe(true);
		expect(partial.renditionsFailed).toContain('stream.m4a');
		expect(partial.renditionsAttached).toContain('peaks.json');
		expect(store.listPublishedReleases(timeline.projectId).some((r) => r.contentDid === detached)).toBe(true);
		const otherDid = 'did:webvh:ocmeregistry.com:content:other-master';
		store.rememberReleaseHash(common.siteUrl, otherDid, '0'.repeat(64));
		const before = fetchImpl.mock.calls.length;
		expect((await uploadRenditionToCreatorCubi({ ...audio, contentDid: otherDid })).ok).toBe(false);
		expect(fetchImpl.mock.calls).toHaveLength(before);
		fetchImpl.mockImplementationOnce(async () => {
			store.saveTimeline({ ...store.getTimeline(timeline.projectId), keepClipAudio: false });
			return Response.json({ success: true, data: { contentDid } });
		});
		expect(await publish()).toMatchObject({ ok: false, error: 'selected_upload_changed' });
		expect(store.listRenderReceipts(timeline.projectId)[0].qcPassed).toBe(false);
		expect((await uploadRenditionToCreatorCubi(audio)).ok).toBe(false);
		expect(await publish()).toMatchObject({ ok: false, error: 'render_receipt_mismatch' });
	}, 20_000);

	it('selects delayed embedded audio in media time through the last source sample', async () => {
		const delayed = join(root, 'delayed.mkv');
		ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=30:d=3',
			'-itsoffset', '0.5', '-f', 'lavfi', '-i',
			"aevalsrc='0.15*sin(2*PI*if(lt(t,0.5),330,if(lt(t,1),660,880))*t)':s=48000:d=2.5",
			'-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-c:a', 'pcm_s16le', delayed);
		const start = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
			'-show_entries', 'stream=start_time', '-of', 'csv=p=0', delayed]);
		expect(Number(start.toString().trim())).toBe(0.5);
		const timeline = cut();
		timeline.videoClips = [{ ...timeline.videoClips[0], sourcePath: delayed }];
		getStudioStore().saveTimeline(timeline);
		const video = await renderProjectTimeline(timeline.projectId);
		const wave = await mixAndMasterTimelineAudio({ timeline, outputWavPath: join(root, 'delayed.wav') });
		for (const path of [video.receipt.outputPath, wave.outputWavPath]) {
			const pcm = decoded(path);
			expect(level(pcm, 0.2, 660)).toBeGreaterThan(200);
			expect(level(pcm, 0.2, 880)).toBeLessThan(20);
			expect(level(pcm, 1.8, 880)).toBeGreaterThan(200);
		}
	}, 15_000);

	it('uses only audio before a shortened picture end, even when the preview clock pads to two seconds', async () => {
		const timeline = cut();
		timeline.videoClips = [{ ...timeline.videoClips[0], durationSeconds: 1.5 }];
		timeline.keepClipAudio = false;
		const tail = { ...bed, sourcePath: join(root, 'discarded.wav'), startSeconds: 1.5, durationSeconds: 0 };
		timeline.audioClips = [tail, { ...bed, id: 'in-cut', trimStartSeconds: 4.5 },
			{ ...tail, id: 'later', startSeconds: 1.75 }];
		const store = getStudioStore();
		store.saveTimeline(timeline);
		const video = await renderProjectTimeline(timeline.projectId, { includeCueSheet: true });
		expect(video.cueSheet?.cues.map((cue) => cue.lane)).toEqual(['video', 'music']);
		const wave = await mixAndMasterTimelineAudio({ timeline, outputWavPath: join(root, 'short-cut.wav') });
		for (const path of [video.receipt.outputPath, wave.outputWavPath]) {
			const pcm = decoded(path);
			expect(level(pcm, 0.5, 1100)).toBeGreaterThan(200);
			expect(level(pcm, 0.5, 660)).toBeLessThan(20);
		}
	}, 15_000);

	it('keeps an out-of-cut soundtrack private and refuses to master it alone', async () => {
		const timeline = cut();
		timeline.keepClipAudio = false;
		timeline.audioClips = [{ ...bed, startSeconds: 3.55 }];
		getStudioStore().saveTimeline(timeline);
		const video = await renderProjectTimeline(timeline.projectId, { includeCueSheet: true });
		expect(video.cueSheet?.silent).toBe(true);
		expect(video.receipt.qcPassed).toBe(false);
		expect(decoded(video.receipt.outputPath).some((sample) => sample !== 0)).toBe(false);
		await expect(mixAndMasterTimelineAudio({
			timeline, outputWavPath: join(root, 'out-of-cut.wav')
		})).rejects.toThrow('no_active_audio_clips_to_master');
	}, 15_000);

	it('keeps a muted cut silent and private even when another audio asset exists', async () => {
		const timeline = cut();
		timeline.keepClipAudio = false;
		timeline.audioClips = [{ ...bed, muted: true }];
		const store = getStudioStore();
		store.saveTimeline(timeline);
		const result = await renderProjectTimeline(timeline.projectId, { includeCueSheet: true });
		expect(result.cueSheet?.silent).toBe(true);
		expect(decoded(result.receipt.outputPath).some((sample) => sample !== 0)).toBe(false);
		await expect(observeMasterInputs(store, timeline.projectId, result.receipt.outputPath)).rejects.toThrow();
		const response = await renderWave({ request: new Request('http://localhost/api/mastering/render', {
			method: 'POST', body: JSON.stringify({ projectId: timeline.projectId })
		}) } as Parameters<typeof renderWave>[0]);
		expect(await response.json()).toMatchObject({ ok: false, error: 'no_active_audio_clips_to_master' });
	}, 15_000);

	it('refuses a missing embedded stream even if another track is audible', async () => {
		const timeline = cut();
		timeline.videoClips[0].sourcePath = silent;
		timeline.audioClips = [bed];
		const store = getStudioStore();
		store.saveTimeline(timeline);
		await expect(renderProjectTimeline(timeline.projectId)).rejects.toThrow(/timeline_ffmpeg_exit/);
		expect(store.listRenderReceipts(timeline.projectId)).toHaveLength(0);
	});

	it.each(['embedded', 'bed'])('rejects an undersized %s window before output padding', async (kind) => {
		const timeline = cut();
		timeline.videoClips = [{ ...timeline.videoClips[0], durationSeconds: 4, trimStartSeconds: 0,
			speed: kind === 'embedded' ? 2 : 1 }];
		timeline.audioClips = [{ ...bed, trimStartSeconds: kind === 'bed' ? 4 : 0 }];
		const store = getStudioStore();
		store.saveTimeline(timeline);
		await expect(renderProjectTimeline(timeline.projectId)).rejects.toThrow(/timeline_ffmpeg_exit/);
		expect(store.listRenderReceipts(timeline.projectId)).toHaveLength(0);
		await expect(mixAndMasterTimelineAudio({
			timeline, outputWavPath: join(root, 'too-short.wav')
		})).rejects.toThrow('dry_mix_failed');
	});

	it('skips fixed native presets for a custom numeric target', async () => {
		const timeline = { ...cut(), targetLufs: -11 };
		vi.stubEnv('OPEN_CREATOR_SQUIRCLE_BIN', process.execPath);
		const spy = vi.spyOn(guard, 'buildMemoryCappedSpawn');
		try {
			const result = await mixAndMasterTimelineAudio({ timeline, outputWavPath: join(root, 'custom.wav') });
			expect(result.engine).toBe('ffmpeg-ebur128');
			expect(result.profile.targetLufs).toBe(-11);
			expect(result.compliancePass).toBe(true);
			expect(spy.mock.calls.some(([cmd, args]) => cmd === process.execPath && args[0] === 'master')).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('keeps legacy numeric targets exact and uses the sponsor ceiling for a measured sponsor cut', async () => {
		expect(resolveMasteringPreset(null, -11).targetI).toBe(-11);
		expect(resolveMasteringPreset('club-dj', -11).targetI).toBe(-9);
		const review = await verifyMasterFile(silent, { targetLufs: -16, requireBt709: false });
		expect(review.issues).toContain('missing_audio_stream');
		expect(review.loudness).toMatchObject({ compliant: false, targetTruePeak: -1.5 });
		expect(review.ok).toBe(false);
		const soundOnly = await verifyMasterFile(music);
		expect(soundOnly.ok).toBe(false);
		expect(soundOnly.issues).toContain('missing_video_stream');
	});

	it('keeps the soundtrack alone when embedded sound is disabled and refuses a missing selected track', async () => {
		const timeline = cut();
		timeline.keepClipAudio = false;
		timeline.audioClips = [bed];
		const outputWavPath = join(root, 'only-extra.wav');
		await mixAndMasterTimelineAudio({ timeline, outputWavPath, profileId: 'spoken-edu' });
		const pcm = decoded(outputWavPath);
		expect(level(pcm, 0.5, 1100)).toBeGreaterThan(200);
		expect(level(pcm, 0.5, 660)).toBeLessThan(20);
		timeline.audioClips.push({ ...bed, id: 'missing', sourcePath: join(root, 'missing.wav') });
		await expect(mixAndMasterTimelineAudio({
			timeline, outputWavPath: join(root, 'partial.wav'), profileId: 'spoken-edu'
		})).rejects.toThrow();
	});

	it('never copies a dry mix into a failed second pass', async () => {
		const timeline = cut();
		const outputWavPath = join(root, 'failed.wav');
		const dryWavPath = join(root, 'dry.wav');
		const original = guard.buildMemoryCappedSpawn;
		vi.spyOn(guard, 'buildMemoryCappedSpawn').mockImplementation((cmd, args, options) =>
			original(cmd, args.includes(outputWavPath) ? ['-fail-this-encode'] : args, options)
		);
		await expect(mixAndMasterTimelineAudio({
			timeline, outputWavPath, dryWavPath, profileId: 'spoken-edu'
		})).rejects.toThrow('mastering_pass_two_failed');
		expect(existsSync(dryWavPath)).toBe(true);
		expect(existsSync(outputWavPath)).toBe(false);
	});
});
