// SPDX-License-Identifier: MIT
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { escapeXml, sanitizeHexColor } from '$lib/server/net-guard';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { buildMemoryCappedSpawn, streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import type { CreatorProject, RenderReceipt, StudioScene } from '$lib/studio/types';

function assTime(seconds: number): string {
	const clamped = Math.max(0, seconds);
	const h = Math.floor(clamped / 3600);
	const m = Math.floor((clamped % 3600) / 60);
	const s = Math.floor(clamped % 60);
	const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
	return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

const ASS_ESCAPE_MAP: Record<string, string> = {
	'\\': '\\\\',
	'{': '(',
	'}': ')'
};

function escapeAss(text: string): string {
	return text
		.replace(/\0/g, '')
		.replace(/[\\{}]|[\r\n]+/g, (match) => ASS_ESCAPE_MAP[match] ?? '\\N');
}

const FFMPEG_FILTER_ESCAPE_MAP: Record<string, string> = {
	'\\': '\\\\\\\\',
	':': '\\\\:',
	"'": "\\\\\\'",
	'"': '\\\\\\"',
	',': '\\,',
	';': '\\;',
	'[': '\\[',
	']': '\\]',
	'%': '\\%'
};

/**
 * Escape an arbitrary text string or filesystem path for safe interpolation into an
 * unquoted FFmpeg filtergraph option value (e.g., `subtitles=filename=...`,
 * `drawtext=text=...`).
 *
 * Uses a single-pass character-map replacement so backslashes and all FFmpeg
 * filtergraph metacharacters are escaped atomically without double-escaping.
 */
export function escapeFfmpegFilterValue(value: string): string {
	return value
		.replace(/\0/g, '')
		.replace(/[\\:'",;[\]%]|[\r\n]+/g, (match) => FFMPEG_FILTER_ESCAPE_MAP[match] ?? ' ');
}

export function compileSceneAss(options: {
	project: CreatorProject;
	scene: StudioScene;
	durationSeconds: number;
	width?: number;
	height?: number;
}): string {
	const width = options.width ?? 1920;
	const height = options.height ?? 1080;
	const dur = options.durationSeconds;
	const lines: string[] = [
		'[Script Info]',
		'ScriptType: v4.00+',
		`PlayResX: ${width}`,
		`PlayResY: ${height}`,
		'ScaledBorderAndShadow: yes',
		'',
		'[V4+ Styles]',
		'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
		'Style: SceneTitle,Inter,36,&H00F4F4F5,&H003B97C9,&H8009090B,&H8009090B,1,0,0,0,100,100,3,0,1,1.5,0,7,72,72,56,1',
		'Style: Caption,Inter,44,&H00F4F4F5,&H003B97C9,&H9009090B,&H9009090B,0,1,0,0,100,100,1.5,0,1,2,0,2,120,120,110,1',
		'Style: Meta,Inter,24,&H00C4C4CC,&H003B97C9,&H9009090B,&H9009090B,0,0,0,0,100,100,2,0,1,1.5,0,1,72,72,56,1',
		'',
		'[Events]',
		'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
	];

	const titleText = `${String(options.scene.index + 1).padStart(2, '0')} · ${options.scene.title.toUpperCase()}  |  ${options.scene.bpm} BPM  ·  ${options.scene.musicalKey}`;
	lines.push(
		`Dialogue: 2,${assTime(0.25)},${assTime(Math.min(dur - 0.2, 6.5))},SceneTitle,,0,0,0,,{\\fad(400,500)}${escapeAss(titleText)}`
	);

	if (options.scene.captionCue.trim()) {
		const start = Math.min(dur * 0.22, 1.8);
		const end = Math.min(dur - 0.25, start + 4.2);
		lines.push(
			`Dialogue: 3,${assTime(start)},${assTime(end)},Caption,,0,0,0,,{\\fad(450,550)}“${escapeAss(options.scene.captionCue.trim())}”`
		);
	}

	const footer = `HUMAN CREATIVITY STUDIO · ${options.project.title.toUpperCase()} · ${options.scene.genre.toUpperCase()}`;
	lines.push(
		`Dialogue: 1,${assTime(0.4)},${assTime(Math.max(1.2, dur - 0.2))},Meta,,0,0,0,,{\\fad(350,450)}${escapeAss(footer)}`
	);

	return `${lines.join('\n')}\n`;
}

/**
 * Generate a normalized Creator Cubi v2 `peaks.json` waveform payload (0..1 floats)
 * from a scene's BPM envelope (or extracted PCM if an audio file is provided).
 */
export function buildWaveformPeaks(options: {
	bpm: number;
	durationSeconds: number;
	bins?: number;
}): { version: 1; sampleRate: number; durationSeconds: number; peaks: number[] } {
	const bins = Math.max(32, Math.min(512, options.bins ?? 160));
	const bps = options.bpm / 60;
	const peaks: number[] = [];
	for (let i = 0; i < bins; i++) {
		const t = (i / bins) * options.durationSeconds;
		const beat = Math.exp(-((t * bps) % 1) * 4.2);
		const harmonic = 0.25 + 0.2 * Math.sin(t * 2.1 + i * 0.17) + 0.12 * Math.cos(t * 5.3);
		const val = Math.max(0.08, Math.min(1, Number((0.28 + beat * 0.56 + harmonic * 0.22).toFixed(4))));
		peaks.push(val);
	}
	return {
		version: 1,
		sampleRate: 48000,
		durationSeconds: options.durationSeconds,
		peaks
	};
}

function buildBeatVisualizerSvg(options: {
	width: number;
	height: number;
	timeSec: number;
	scene: StudioScene;
}): string {
	const { width, height, timeSec, scene } = options;
	const bg0 = scene.paletteAnchors[0] ?? '#09090B';
	const bg1 = scene.paletteAnchors[1] ?? '#1C1917';
	const accent = scene.paletteAnchors[2] ?? '#C9973B';
	const glow = scene.paletteAnchors[3] ?? '#38BDF8';

	const beatPhase = (timeSec * (scene.bpm / 60)) % 1;
	const beatPulse = Math.exp(-beatPhase * 5.0);
	const cx = width * 0.5;
	const cy = height * 0.48;

	// Equalizer waveform bars locked to scene BPM
	const barCount = 48;
	const barWidth = Math.floor((width * 0.68) / barCount);
	const startX = (width - barCount * barWidth) * 0.5;
	const bars: string[] = [];
	for (let i = 0; i < barCount; i++) {
		const norm = i / (barCount - 1);
		const arch = Math.sin(norm * Math.PI);
		const wave = 0.35 + 0.65 * Math.abs(Math.sin(timeSec * (scene.bpm / 30) + i * 0.42));
		const barH = Math.max(8, (26 + beatPulse * 115 * arch) * wave);
		const x = startX + i * barWidth;
		const y = cy + 120 - barH;
		const color = i % 3 === 0 ? glow : accent;
		bars.push(
			`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(3, barWidth - 4)}" height="${barH.toFixed(1)}" rx="2" fill="${color}" fill-opacity="${(0.35 + beatPulse * 0.5).toFixed(2)}" />`
		);
	}

	// Deterministic orbital particles
	const particles: string[] = [];
	for (let i = 0; i < 64; i++) {
		const angle = (i / 64) * Math.PI * 2 + timeSec * (0.14 + (i % 5) * 0.03);
		const dist = 135 + ((i * 37) % 290) + beatPulse * 12;
		const px = cx + Math.cos(angle) * dist * 1.45;
		const py = cy + Math.sin(angle) * dist * 0.72;
		const r = 1.2 + (i % 3) * 0.7 + beatPulse * 0.6;
		particles.push(
			`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r.toFixed(2)}" fill="${i % 4 === 0 ? glow : '#F4F4F5'}" fill-opacity="${(0.28 + (i % 5) * 0.12).toFixed(2)}" />`
		);
	}

	const coreR = 72 + beatPulse * 12;
	const haloR = 165 + beatPulse * 34;

	const safeBg0 = sanitizeHexColor(bg0, '#09090b');
	const safeBg1 = sanitizeHexColor(bg1, '#141418');
	const safeAccent = sanitizeHexColor(accent, '#468be8');
	const safeGlow = sanitizeHexColor(glow, '#9ec5ff');
	const safeGenre = escapeXml(String(scene.genre ?? 'STUDIO').toUpperCase().slice(0, 64));
	const safeBpm = Math.max(40, Math.min(260, Math.round(Number(scene.bpm) || 120)));

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <radialGradient id="studioBg" cx="50%" cy="48%" r="68%">
      <stop offset="0%" stop-color="${safeBg1}" stop-opacity="0.82" />
      <stop offset="58%" stop-color="${safeBg0}" stop-opacity="0.96" />
      <stop offset="100%" stop-color="#050507" stop-opacity="1" />
    </radialGradient>
    <radialGradient id="pulseHalo" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${safeGlow}" stop-opacity="${(0.35 + beatPulse * 0.25).toFixed(2)}" />
      <stop offset="55%" stop-color="${safeAccent}" stop-opacity="${(0.22 + beatPulse * 0.22).toFixed(2)}" />
      <stop offset="100%" stop-color="${safeBg0}" stop-opacity="0" />
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#studioBg)" />
  <g>${particles.join('')}</g>
  <circle cx="${cx}" cy="${cy - 28}" r="${haloR.toFixed(1)}" fill="url(#pulseHalo)" />
  <circle cx="${cx}" cy="${cy - 28}" r="${coreR.toFixed(1)}" fill="#09090B" stroke="${safeAccent}" stroke-opacity="${(0.55 + beatPulse * 0.4).toFixed(2)}" stroke-width="2" />
  <circle cx="${cx}" cy="${cy - 28}" r="${(coreR * 1.45).toFixed(1)}" fill="none" stroke="${safeGlow}" stroke-opacity="0.22" stroke-dasharray="5 10" stroke-width="1.2" />
  <g>${bars.join('')}</g>
  <text x="${width - 72}" y="76" text-anchor="end" fill="#F4F4F5" fill-opacity="0.76" font-family="Inter, sans-serif" font-size="18" letter-spacing="2.4">HUMAN CREATIVITY STUDIO · BT.709</text>
  <text x="${width - 72}" y="104" text-anchor="end" fill="${safeAccent}" fill-opacity="0.82" font-family="Inter, sans-serif" font-size="15" letter-spacing="2">${safeGenre} · ${safeBpm} BPM · T+${timeSec.toFixed(2)}S</text>
</svg>`;
}

/**
 * Decodes real PCM samples via FFmpeg into mono f32le and computes normalized RMS waveform peaks.
 * Falls back cleanly to `buildWaveformPeaks()` if audio decoding is unavailable.
 */
export function extractAudioWaveformPeaks(options: {
	audioPath: string;
	bpm: number;
	durationSeconds: number;
	bins?: number;
}): { version: number; sampleRate: number; bins: number; durationSeconds: number; peaks: number[] } {
	const bins = Math.max(32, Math.min(512, Math.round(options.bins ?? 160)));
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	try {
		const res = spawnSync(
			ffmpegPath,
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-i',
				options.audioPath,
				'-ac',
				'1',
				'-ar',
				'8000',
				'-f',
				'f32le',
				'pipe:1'
			],
			{ maxBuffer: 64 * 1024 * 1024, timeout: 15_000 }
		);
		if (res.status === 0 && res.stdout && res.stdout.byteLength >= 16) {
			const buf = res.stdout as Buffer;
			const sampleCount = Math.floor(buf.byteLength / 4);
			if (sampleCount >= bins) {
				const samplesPerBin = Math.max(1, Math.floor(sampleCount / bins));
				const rawRms: number[] = [];
				let maxRms = 0;
				for (let b = 0; b < bins; b++) {
					const start = b * samplesPerBin;
					const end = Math.min(sampleCount, start + samplesPerBin);
					let sumSq = 0;
					for (let i = start; i < end; i++) {
						const v = buf.readFloatLE(i * 4);
						sumSq += v * v;
					}
					const rms = Math.sqrt(sumSq / Math.max(1, end - start));
					rawRms.push(rms);
					if (rms > maxRms) maxRms = rms;
				}
				const norm = maxRms > 1e-6 ? maxRms : 1;
				return {
					version: 2,
					sampleRate: 8000,
					bins,
					durationSeconds: Number(options.durationSeconds.toFixed(2)),
					peaks: rawRms.map((v) => Number(Math.max(0.04, Math.min(1, v / norm)).toFixed(4)))
				};
			}
		}
	} catch {
		// fall back to deterministic BPM peaks
	}
	return {
		...buildWaveformPeaks({
			bpm: options.bpm,
			durationSeconds: options.durationSeconds,
			bins
		}),
		bins
	};
}

export async function renderSceneProof(options: {
	projectId: string;
	sceneId: string;
	durationSeconds?: number;
	fps?: number;
	width?: number;
	height?: number;
}): Promise<RenderReceipt> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);
	const scene = project.scenes.find((s) => s.id === options.sceneId);
	if (!scene) throw new Error(`scene_not_found:${options.sceneId}`);

	const duration = Math.max(2, Math.min(12, options.durationSeconds ?? 5));
	const fps = options.fps ?? 30;
	const width = options.width ?? 1280;
	const height = options.height ?? 720;
	const totalFrames = Math.round(duration * fps);

	const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'renders');
	mkdirSync(outDir, { recursive: true });
	const runId = `proof-${scene.id}-${Date.now()}`;
	const assPath = join(outDir, `${runId}.ass`);
	const outMp4 = join(outDir, `${runId}.mp4`);
	const outM4a = join(outDir, `${runId}.m4a`);
	const outPeaks = join(outDir, `${runId}.peaks.json`);

	const assText = compileSceneAss({
		project,
		scene,
		durationSeconds: duration,
		width,
		height
	});
	writeFileSync(assPath, assText, 'utf8');

	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const fontDir = existsSync(join(process.cwd(), 'static', 'fonts'))
		? join(process.cwd(), 'static', 'fonts')
		: '/usr/share/fonts';

	const bps = (scene.bpm / 60).toFixed(4);
	const audioExpr = `0.34*sin(2*PI*55*t)*exp(-4.5*mod(t*${bps},1))+0.09*sin(2*PI*110*t)*exp(-2.2*mod(t*${bps},2))+0.04*sin(2*PI*220*t)`;

	const escapedAss = escapeFfmpegFilterValue(assPath);
	const escapedFonts = escapeFfmpegFilterValue(fontDir);

	const t0 = performance.now();
	const encoder = process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264';
	const codecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '10M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-threads', '0'];

	const ffArgs = [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-f',
		'rawvideo',
		'-pix_fmt',
		'rgba',
		'-s',
		`${width}x${height}`,
		'-r',
		String(fps),
		'-i',
		'pipe:0',
		'-f',
		'lavfi',
		'-i',
		`aevalsrc='${audioExpr}|${audioExpr}':s=48000:d=${duration}`,
		'-vf',
		`subtitles=filename=${escapedAss}:fontsdir=${escapedFonts},scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709`,
		'-map',
		'0:v',
		'-map',
		'1:a',
		'-t',
		String(duration),
		...codecArgs,
		'-color_primaries',
		'bt709',
		'-color_trc',
		'bt709',
		'-colorspace',
		'bt709',
		'-color_range',
		'tv',
		'-bsf:v',
		'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
		'-c:a',
		'aac',
		'-b:a',
		'192k',
		'-ar',
		'48000',
		'-ac',
		'2',
		'-movflags',
		'+faststart+write_colr',
		outMp4
	];

	await new Promise<void>((resolvePromise, rejectPromise) => {
		const spec = buildMemoryCappedSpawn(ffmpegPath, ffArgs, { memoryMaxMb: 4096 });
		const child = spawn(spec.cmd, spec.args, { stdio: ['pipe', 'ignore', 'pipe'] });
		let stderr = '';
		const timeout = setTimeout(() => {
			child.kill('SIGTERM');
			setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
			rejectPromise(new Error('ffmpeg_proof_timeout'));
		}, 120_000);
		child.stderr.on('data', (c) => {
			if (stderr.length < 16_384) stderr += c.toString();
		});
		child.on('error', (err) => {
			clearTimeout(timeout);
			rejectPromise(err);
		});
		child.on('close', (code) => {
			clearTimeout(timeout);
			if (code !== 0) rejectPromise(new Error(`ffmpeg_failed(${code}): ${stderr.slice(-500)}`));
			else resolvePromise();
		});

		(async () => {
			try {
				for (let f = 0; f < totalFrames; f++) {
					const svg = buildBeatVisualizerSvg({
						width,
						height,
						timeSec: f / fps,
						scene
					});
					const raw = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
					if (!child.stdin.write(raw)) {
						await new Promise<void>((r) => child.stdin.once('drain', r));
					}
				}
				child.stdin.end();
			} catch (err) {
				clearTimeout(timeout);
				child.kill('SIGTERM');
				rejectPromise(err);
			}
		})();
	});

	const sha256 = await streamSha256File(outMp4);
	store.rememberDerivative(sha256);
	// Export companion Creator Cubi v2 audio proxy (.m4a) and waveform peaks.json
	const audioProxy = spawnSync(
		ffmpegPath,
		[
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-i',
			outMp4,
			'-vn',
			'-c:a',
			'aac',
			'-b:a',
			'256k',
			'-movflags',
			'+faststart',
			outM4a
		],
		{ encoding: 'utf8', timeout: 60_000 }
	);
	const audioProxyPath = audioProxy.status === 0 && existsSync(outM4a) ? outM4a : null;
	if (existsSync(outM4a)) store.rememberDerivative(await streamSha256File(outM4a));

	const peaksPayload = audioProxyPath
		? extractAudioWaveformPeaks({
				audioPath: audioProxyPath,
				bpm: scene.bpm,
				durationSeconds: duration,
				bins: 160
			})
		: buildWaveformPeaks({ bpm: scene.bpm, durationSeconds: duration, bins: 160 });
	writeFileAtomic(outPeaks, JSON.stringify(peaksPayload), { encoding: 'utf8' });

	const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
	const probe = spawnSync(
		ffprobePath,
		[
			'-v',
			'error',
			'-select_streams',
			'v:0',
			'-show_entries',
			'stream=width,height,color_range,color_space,color_transfer,color_primaries,duration',
			'-of',
			'json',
			outMp4
		],
		{ encoding: 'utf8', timeout: 15_000 }
	);
	let colorMeta = 'bt709';
	if (probe.status === 0) {
		try {
			const parsed = JSON.parse(probe.stdout);
			const s = parsed.streams?.[0] ?? {};
			colorMeta = `${s.width}x${s.height} ${s.color_range}/${s.color_space}/${s.color_transfer}/${s.color_primaries}`;
		} catch {
			// keep default
		}
	}

	store.rememberDerivative(await streamSha256File(outPeaks));
	const receipt: RenderReceipt = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: scene.id,
		kind: 'video-proof',
		status: 'completed',
		outputPath: outMp4,
		audioProxyPath,
		peaksPath: outPeaks,
		sha256,
		durationSeconds: duration,
		encoder,
		colorMeta,
		elapsedSeconds,
		createdAt: new Date().toISOString()
	};
	store.runTransaction(() => {
		store.saveRenderReceipt(receipt);
		const first = store.updateScene(project.id, scene.id, project.revision, {
			renderedVisualPath: outMp4,
			audioProxyPath,
			peaksPath: outPeaks
		});
		if (!first.ok && first.status === 409) {
			const fresh = store.getProject(project.id);
			if (fresh) {
				store.updateScene(fresh.id, scene.id, fresh.revision, {
					renderedVisualPath: outMp4,
					audioProxyPath,
					peaksPath: outPeaks
				});
			}
		}
	});
	return receipt;
}
