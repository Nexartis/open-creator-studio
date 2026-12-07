// SPDX-License-Identifier: MIT
// Trimmed, OOM-safe Multitrack Timeline Assembly & EBU R128 Mastering Renderer.
// Concatenates V1 video/image clips into BT.709 H.264 MP4, mixes A1/A2 audio buses
// with EBU R128 loudness normalization, and exports companion .m4a proxy + peaks.json.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	streamSha256File
} from '$lib/server/process-guard';
import { buildWaveformPeaks } from '$lib/server/visual-engines';
import type { RenderReceipt, StudioTimeline } from '$lib/studio/types';

function runFfmpeg(args: string[], timeoutMs = 180_000): Promise<void> {
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	const guarded = buildMemoryCappedSpawn(
		ffmpegPath,
		['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
		defaultFfmpegMemoryCap()
	);
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(guarded.cmd, guarded.args, { stdio: ['ignore', 'ignore', 'pipe'] });
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill('SIGTERM');
				rejectPromise(new Error('timeline_ffmpeg_timeout'));
			}
		}, timeoutMs);
		child.stderr.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
		child.on('error', (err) => {
			clearTimeout(timer);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			if (code !== 0) rejectPromise(new Error(`timeline_ffmpeg_exit_${code}: ${stderr.slice(-400)}`));
			else resolvePromise();
		});
	});
}

function assertSafeMediaPath(rawPath: string): string {
	const allowed = resolveMediaRoot();
	const abs = resolve(rawPath);
	if (!existsSync(abs) || !abs.startsWith(allowed)) {
		throw new Error(`media_path_not_allowed:${rawPath}`);
	}
	return abs;
}

export async function renderProjectTimeline(projectId: string): Promise<{
	receipt: RenderReceipt;
	timeline: StudioTimeline;
}> {
	const store = getStudioStore();
	const project = store.getProject(projectId);
	if (!project) throw new Error(`project_not_found:${projectId}`);
	const timeline = store.getTimeline(projectId);
	if (timeline.videoClips.length === 0) {
		throw new Error('timeline_has_no_video_clips');
	}

	const t0 = performance.now();
	const width = timeline.width || 1280;
	const height = timeline.height || 720;
	const fps = timeline.fps || 30;
	const targetLufs = timeline.targetLufs || -14;
	const totalDuration = Math.max(
		2,
		timeline.videoClips.reduce((acc, c) => acc + Math.max(0.5, c.durationSeconds), 0)
	);

	const scratch = await mkdtemp(join(tmpdir(), 'open-creator-tl-'));
	const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'renders');
	mkdirSync(outDir, { recursive: true });
	const runId = `master-${Date.now()}`;
	const outMp4 = join(outDir, `${runId}.mp4`);
	const outM4a = join(outDir, `${runId}.m4a`);
	const outPeaks = join(outDir, `${runId}.peaks.json`);

	const encoder = process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264';
	const codecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '10M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-threads', '0'];

	try {
		// 1. Normalize each V1 clip into a uniform BT.709 segment
		const segPaths: string[] = [];
		for (let i = 0; i < timeline.videoClips.length; i++) {
			const clip = timeline.videoClips[i];
			const src = assertSafeMediaPath(clip.sourcePath);
			const dur = Math.max(0.5, Math.min(30, clip.durationSeconds));
			const segPath = join(scratch, `seg-${String(i).padStart(3, '0')}.mp4`);

			const baseScale = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709`;
			const fadeFilter =
				clip.transitionIn === 'fade' ? `,fade=t=in:st=0:d=${Math.min(0.35, dur * 0.25).toFixed(2)}` : '';

			if (clip.kind === 'image') {
				const frames = Math.round(dur * fps);
				await runFfmpeg([
					'-loop',
					'1',
					'-i',
					src,
					'-vf',
					`scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},scale=${width * 2}:${height * 2},zoompan=z='1+0.08*on/${Math.max(1, frames - 1)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps},scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709${fadeFilter}`,
					'-t',
					String(dur),
					...codecArgs,
					'-an',
					segPath
				]);
			} else {
				await runFfmpeg([
					'-stream_loop',
					'-1',
					'-i',
					src,
					'-t',
					String(dur),
					'-vf',
					`${baseScale}${fadeFilter}`,
					...codecArgs,
					'-an',
					segPath
				]);
			}
			segPaths.push(segPath);
		}

		// 2. Concatenate V1 video track
		const concatList = join(scratch, 'concat.txt');
		writeFileSync(
			concatList,
			segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
			'utf8'
		);
		const concatVideo = join(scratch, 'video-only.mp4');
		await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', concatVideo]);

		// 3. Mix & EBU R128 master audio track (from active A1/A2 clips or clean beat bed)
		const activeAudio = timeline.audioClips.filter((c) => !c.muted);
		const masterWav = join(scratch, 'master-audio.wav');
		if (activeAudio.length > 0) {
			const inputArgs: string[] = [];
			const filters: string[] = [];
			const mixLabels: string[] = [];
			activeAudio.forEach((clip, idx) => {
				const src = assertSafeMediaPath(clip.sourcePath);
				inputArgs.push('-i', src);
				const delayMs = Math.max(0, Math.round(clip.startSeconds * 1000));
				const gain = Number.isFinite(clip.gainDb) ? clip.gainDb : 0;
				filters.push(
					`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${Math.max(0.5, clip.durationSeconds)},asetpts=PTS-STARTPTS,volume=${gain}dB,adelay=${delayMs}|${delayMs}[a${idx}]`
				);
				mixLabels.push(`[a${idx}]`);
			});
			const amix =
				mixLabels.length === 1
					? `${mixLabels[0]}apad=whole_dur=${totalDuration.toFixed(2)},atrim=0:${totalDuration.toFixed(2)},loudnorm=I=${targetLufs}:TP=-1.0:LRA=11[aout]`
					: `${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0,apad=whole_dur=${totalDuration.toFixed(2)},atrim=0:${totalDuration.toFixed(2)},loudnorm=I=${targetLufs}:TP=-1.0:LRA=11[aout]`;

			await runFfmpeg([
				...inputArgs,
				'-filter_complex',
				`${filters.join(';')};${amix}`,
				'-map',
				'[aout]',
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				masterWav
			]);
		} else {
			const bps = (Math.max(60, timeline.bpm || 120) / 60).toFixed(4);
			const expr = `0.32*sin(2*PI*55*t)*exp(-4.5*mod(t*${bps},1))+0.08*sin(2*PI*110*t)*exp(-2.2*mod(t*${bps},2))`;
			await runFfmpeg([
				'-f',
				'lavfi',
				'-i',
				`aevalsrc='${expr}|${expr}':s=48000:d=${totalDuration.toFixed(2)}`,
				'-af',
				`loudnorm=I=${targetLufs}:TP=-1.0:LRA=11`,
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				masterWav
			]);
		}

		// 4. Mux final BT.709 MP4 + AAC 256k audio proxy + peaks.json
		await runFfmpeg([
			'-i',
			concatVideo,
			'-i',
			masterWav,
			'-map',
			'0:v:0',
			'-map',
			'1:a:0',
			'-c:v',
			'copy',
			'-c:a',
			'aac',
			'-b:a',
			'256k',
			'-ar',
			'48000',
			'-ac',
			'2',
			'-color_primaries',
			'bt709',
			'-color_trc',
			'bt709',
			'-colorspace',
			'bt709',
			'-color_range',
			'tv',
			'-shortest',
			'-movflags',
			'+faststart+write_colr',
			outMp4
		]);

		await runFfmpeg(['-i', masterWav, '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', outM4a]);

		const peaks = buildWaveformPeaks({
			bpm: timeline.bpm || 120,
			durationSeconds: totalDuration,
			bins: 160
		});
		writeFileSync(outPeaks, JSON.stringify(peaks), 'utf8');

		const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
		const probe = spawnSync(
			ffprobePath,
			[
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'stream=width,height,color_range,color_space,color_transfer,color_primaries',
				'-of',
				'json',
				outMp4
			],
			{ encoding: 'utf8' }
		);
		let colorMeta = `${width}x${height} bt709 · ${targetLufs} LUFS`;
		if (probe.status === 0) {
			try {
				const s = JSON.parse(probe.stdout).streams?.[0] ?? {};
				colorMeta = `${s.width}x${s.height} ${s.color_range}/${s.color_space}/${s.color_transfer}/${s.color_primaries} · ${targetLufs} LUFS`;
			} catch {
				// keep default
			}
		}

		const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
		const sha256 = await streamSha256File(outMp4);
		const receipt: RenderReceipt = {
			id: randomUUID(),
			projectId: project.id,
			sceneId: null,
			kind: 'timeline-master',
			status: 'completed',
			outputPath: outMp4,
			audioProxyPath: outM4a,
			peaksPath: outPeaks,
			sha256,
			durationSeconds: Number(totalDuration.toFixed(2)),
			encoder,
			colorMeta,
			elapsedSeconds,
			createdAt: new Date().toISOString()
		};
		store.saveRenderReceipt(receipt);
		const savedTimeline = store.saveTimeline({
			...timeline,
			lastMasterPath: outMp4
		});
		return { receipt, timeline: savedTimeline };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
