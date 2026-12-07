// SPDX-License-Identifier: MIT
// Full NLE Multitrack Video + Audio Assembly & EBU R128 Mastering Renderer.
// Supports V1 clip trims, playback speed, FX presets (beat-zoom, neon-grade, glitch-rgb),
// transitions (cut, fade, flash), burned-in kinetic captions (impact, hud, lyric),
// multi-bus A1/A2/A3 audio mixing (trims, fades, gain, beat-timed offsets),
// EBU R128 loudnorm (-14 / -23 / -11 LUFS), companion .m4a proxy, and peaks.json.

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
import type { RenderReceipt, StudioTimeline, TimelineVideoClip } from '$lib/studio/types';

function runFfmpeg(args: string[], timeoutMs = 240_000): Promise<void> {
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
			if (code !== 0) rejectPromise(new Error(`timeline_ffmpeg_exit_${code}: ${stderr.slice(-500)}`));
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

function findFontFile(): string | null {
	const candidates = [
		join(process.cwd(), 'static', 'fonts', 'inter-700-normal.ttf'),
		join(process.cwd(), 'static', 'fonts', 'poppins-700-normal.ttf'),
		'/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
		'/System/Library/Fonts/Supplemental/Arial Bold.ttf'
	];
	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	return null;
}

function escapeDrawtext(text: string): string {
	return text
		.replace(/\\/g, '\\\\')
		.replace(/:/g, '\\:')
		.replace(/'/g, "\\'")
		.replace(/%/g, '\\%')
		.replace(/\r?\n/g, ' ');
}

function buildClipFxChain(clip: TimelineVideoClip, width: number, height: number, dur: number): string[] {
	const chain: string[] = [];

	// Visual FX preset
	if (clip.fx === 'neon-grade') {
		chain.push('eq=contrast=1.14:saturation=1.32:brightness=0.02');
	} else if (clip.fx === 'glitch-rgb') {
		chain.push('rgbashift=rh=4:bh=-4,eq=contrast=1.12');
	} else if (clip.fx === 'beat-zoom' && clip.kind === 'video') {
		chain.push(`scale=iw*1.04:ih*1.04,crop=${width}:${height}`);
	}

	// Transition In
	if (clip.transitionIn === 'fade') {
		chain.push(`fade=t=in:st=0:d=${Math.min(0.45, dur * 0.25).toFixed(2)}`);
	} else if (clip.transitionIn === 'flash') {
		chain.push(`fade=t=in:st=0:d=${Math.min(0.18, dur * 0.15).toFixed(2)}:color=white`);
	}

	// Burned-in Kinetic Caption
	const capText = clip.caption?.trim();
	const style = clip.captionStyle && clip.captionStyle !== 'none' ? clip.captionStyle : capText ? 'lyric' : 'none';
	if (capText && style !== 'none') {
		const font = findFontFile();
		const fontArg = font ? `fontfile='${escapeDrawtext(font)}':` : '';
		const safeText = escapeDrawtext(style === 'impact' ? capText.toUpperCase() : capText);
		if (style === 'impact') {
			chain.push(
				`drawtext=${fontArg}text='${safeText}':fontsize=${Math.round(height * 0.068)}:fontcolor=white:borderw=3:bordercolor=black@0.8:x=(w-text_w)/2:y=(h-text_h)/2`
			);
		} else if (style === 'hud') {
			chain.push(
				`drawtext=${fontArg}text='${safeText}':fontsize=${Math.round(height * 0.03)}:fontcolor=#9EC5FF:box=1:boxcolor=black@0.55:boxborderw=10:x=48:y=42`
			);
		} else {
			chain.push(
				`drawtext=${fontArg}text='${safeText}':fontsize=${Math.round(height * 0.042)}:fontcolor=white:borderw=2:bordercolor=black@0.85:x=(w-text_w)/2:y=h-${Math.round(height * 0.12)}`
			);
		}
	}

	return chain;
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
			? ['-c:v', 'h264_videotoolbox', '-b:v', '12M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-threads', '0'];

	try {
		// 1. Render each V1 clip with trim, speed, FX, transition, and kinetic caption
		const segPaths: string[] = [];
		for (let i = 0; i < timeline.videoClips.length; i++) {
			const clip = timeline.videoClips[i];
			const src = assertSafeMediaPath(clip.sourcePath);
			const dur = Math.max(0.5, Math.min(180, clip.durationSeconds));
			const trimStart = Math.max(0, clip.trimStartSeconds ?? 0);
			const speed = Math.max(0.25, Math.min(4, clip.speed ?? 1));
			const segPath = join(scratch, `seg-${String(i).padStart(3, '0')}.mp4`);
			const fxExtra = buildClipFxChain(clip, width, height, dur);

			const colorTail = [
				'scale=in_range=auto:out_range=tv:out_color_matrix=bt709',
				'format=yuv420p',
				'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
			];

			if (clip.kind === 'image') {
				const frames = Math.round(dur * fps);
				const zoomRate = clip.fx === 'beat-zoom' ? '0.14' : '0.07';
				const vf = [
					`scale=${width}:${height}:force_original_aspect_ratio=increase`,
					`crop=${width}:${height}`,
					`scale=${width * 2}:${height * 2}`,
					`zoompan=z='1+${zoomRate}*on/${Math.max(1, frames - 1)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`,
					...fxExtra,
					...colorTail
				].join(',');
				await runFfmpeg([
					'-loop',
					'1',
					'-i',
					src,
					'-vf',
					vf,
					'-t',
					String(dur),
					...codecArgs,
					'-an',
					segPath
				]);
			} else {
				const pts = speed !== 1 ? [`setpts=${(1 / speed).toFixed(4)}*PTS`] : [];
				const vf = [
					...pts,
					`scale=${width}:${height}:force_original_aspect_ratio=increase`,
					`crop=${width}:${height}`,
					`fps=${fps}`,
					...fxExtra,
					...colorTail
				].join(',');
				await runFfmpeg([
					'-stream_loop',
					'-1',
					...(trimStart > 0 ? ['-ss', String(trimStart)] : []),
					'-i',
					src,
					'-t',
					String(dur),
					'-vf',
					vf,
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

		// 3. Mix & EBU R128 master A1/A2/A3 audio buses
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
				const trimStart = Math.max(0, clip.trimStartSeconds ?? 0);
				const dur = Math.max(0.5, clip.durationSeconds);
				const gain = Number.isFinite(clip.gainDb) ? clip.gainDb : 0;
				const fadeIn = Math.max(0, Math.min(3, clip.fadeInSeconds ?? 0.03));
				const fadeOut = Math.max(0, Math.min(3, clip.fadeOutSeconds ?? 0.1));
				const fadeOutStart = Math.max(0, dur - fadeOut);
				const voiceHp = clip.bus === 'voice' ? ',highpass=f=85' : '';

				filters.push(
					`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${trimStart}:duration=${dur},asetpts=PTS-STARTPTS${voiceHp},afade=t=in:st=0:d=${fadeIn.toFixed(2)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOut.toFixed(2)},volume=${gain}dB,adelay=${delayMs}|${delayMs}[a${idx}]`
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
