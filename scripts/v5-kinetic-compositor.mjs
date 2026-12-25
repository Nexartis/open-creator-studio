#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Open Creator Studio — V5 Kinetic Typography, Keycap HUD & Vulkan Shader Compositor
//
// Reusable, manifest-driven 1080p60 studio renderer that combines:
//   1. Spotify Pedalboard JUCE bus mastering + 2-pass EBU R128 loudnorm (-12.0 LUFS / -0.9 dBTP)
//      + automated silencedetect voice-overlap guard
//   2. 60fps 4-band stem envelope & waveform telemetry (audio-pro-master.py)
//   3. Beat-locked video assembly (supporting full, zoom, stage3d, stage3dR live captures)
//   4. Real-time Borealis Vulkan GLSL shader pass (FFmpeg libplacebo)
//   5. Streaming headless Chromium Canvas2D brutalist typography + tactile Keycap HUD
//      (zero-concat direct stream -> FFmpeg pipe:0 inside OOM-safe systemd cgroup)
//   6. Dual export (Archival CRF 18 BT.709 + X-optimized <45 MB) + 3x3 Contact Sheet
//
// Usage: node scripts/v5-kinetic-compositor.mjs --manifest /path/to/manifest.json

import { spawn, spawnSync } from 'node:child_process';
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = resolve(THIS_DIR, '..');

function parseArgs(argv) {
	const out = {};
	for (let i = 2; i < argv.length; i++) {
		if (argv[i].startsWith('--')) {
			const k = argv[i].slice(2);
			const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
			out[k] = v;
		}
	}
	return out;
}

const args = parseArgs(process.argv);
if (!args.manifest || !existsSync(args.manifest)) {
	console.error('Usage: node scripts/v5-kinetic-compositor.mjs --manifest <manifest.json>');
	process.exit(1);
}

const manifest = JSON.parse(readFileSync(args.manifest, 'utf8'));
const WIDTH = manifest.width ?? 1920;
const HEIGHT = manifest.height ?? 1080;
const FPS = Math.max(12, Math.min(60, Number(manifest.fps ?? 60) || 60));
const OVERLAY_FPS = Math.max(12, Math.min(60, Number(manifest.overlayFps ?? 30) || 30));
const OVERLAY_SCALE = Math.max(0.5, Math.min(1.0, Number(manifest.overlayScale ?? 1.0)));
const OV_WIDTH = OVERLAY_SCALE < 0.999 ? Math.round((WIDTH * OVERLAY_SCALE) / 2) * 2 : WIDTH;
const OV_HEIGHT = OVERLAY_SCALE < 0.999 ? Math.round((HEIGHT * OVERLAY_SCALE) / 2) * 2 : HEIGHT;
const OVERLAY_BATCH = Math.max(1, Math.min(16, Math.round(manifest.overlayBatchSize ?? 8)));
const BPM = manifest.bpm ?? 128;
const TOTAL = manifest.durationSeconds;
const TOTAL_FRAMES = Math.round(TOTAL * OVERLAY_FPS);
const DROP_SEC = manifest.dropSeconds ?? 3.75;
function resolveFontsDir() {
	if (manifest.fontsDir && existsSync(manifest.fontsDir)) return manifest.fontsDir;
	const base = join(homedir(), '.local/share/fonts');
	const preferred = join(base, 'open-creator-studio');
	if (existsSync(join(preferred, 'Unbounded-Variable.ttf'))) return preferred;
	if (existsSync(base)) {
		try {
			for (const entry of readdirSync(base, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const candidate = join(base, entry.name);
				if (existsSync(join(candidate, 'Unbounded-Variable.ttf'))) return candidate;
			}
		} catch {
			// ignore unreadable font subdirs
		}
	}
	return preferred;
}
const FONTS_DIR = resolveFontsDir();
const AUDIO_PRO_PY =
	manifest.audioProPython ?? join(homedir(), 'Projects/toolbox/audio-pro/.venv/bin/python');
const AUDIO_PRO_SCRIPT = join(STUDIO_ROOT, 'scripts', 'audio-pro-master.py');
const SQUIRCLE_BIN =
	manifest.squircleBin ??
	[join(homedir(), 'Projects/squircle/build/squircle'), join(homedir(), '.local/bin/squircle')].find((p) =>
		existsSync(p)
	) ??
	join(homedir(), '.local/bin/squircle');
const MASTER_ENGINE = manifest.masterEngine ?? (existsSync(SQUIRCLE_BIN) ? 'squircle-native' : 'pedalboard');
const SHADERS_DIR = join(STUDIO_ROOT, 'src/lib/server/shaders');
const SHADER_PRESETS = {
	'lunar-v5': join(SHADERS_DIR, 'lunar-v5.glsl'),
	'boiler-cyber-v3': join(SHADERS_DIR, 'boiler-cyber-v3.glsl'),
	'noir-warmth-35mm': join(SHADERS_DIR, 'noir-warmth-35mm.glsl'),
	'vhs-16mm-skate': join(SHADERS_DIR, 'vhs-16mm-skate.glsl'),
	'gold-cel': join(SHADERS_DIR, 'gold-cel.glsl'),
	'monochrome-spot': join(SHADERS_DIR, 'monochrome-spot.glsl')
};
const THEME_DEFAULT_SHADER = {
	goldcel: 'gold-cel',
	noir: 'noir-warmth-35mm',
	vhs: 'vhs-16mm-skate',
	monochrome: 'monochrome-spot',
	cyber: 'boiler-cyber-v3',
	beatgrid: 'lunar-v5'
};
const resolveShaderPath = () => {
	if (manifest.shaderPath === 'none' || manifest.shaderPreset === 'none') return null;
	if (typeof manifest.shaderPath === 'string' && manifest.shaderPath.length > 0) return manifest.shaderPath;
	if (typeof manifest.shaderPreset === 'string' && SHADER_PRESETS[manifest.shaderPreset]) {
		return SHADER_PRESETS[manifest.shaderPreset];
	}
	const themePreset =
		typeof manifest.styleTheme === 'string' ? THEME_DEFAULT_SHADER[manifest.styleTheme] : null;
	if (themePreset && SHADER_PRESETS[themePreset] && existsSync(SHADER_PRESETS[themePreset])) {
		return SHADER_PRESETS[themePreset];
	}
	return SHADER_PRESETS['lunar-v5'];
};
const SHADER_PATH = resolveShaderPath();

// Optional tasteful styleTheme presets (100% backwards-compatible when omitted)
const STYLE_THEMES = {
	goldcel: {
		hudAccent: '#D8A94B',
		hudSecondary: '#3C78F2',
		regMarkColor: 'rgba(216, 169, 75, 0.44)',
		hudFrameStyle: 'goldcel',
		scanlines: 0,
		vignette: 0.18,
		beatgridBar: false
	},
	noir: {
		hudAccent: '#F5C451',
		hudSecondary: '#FF3D6E',
		regMarkColor: 'rgba(245, 196, 81, 0.36)',
		hudFrameStyle: 'noir',
		scanlines: 0,
		vignette: 0.28,
		beatgridBar: false
	},
	swiss: {
		hudAccent: '#D97757',
		hudSecondary: '#00E5FF',
		regMarkColor: 'rgba(255, 255, 255, 0.34)',
		hudFrameStyle: 'swiss',
		scanlines: 0,
		vignette: 0.08,
		beatgridBar: false
	},
	cyber: {
		hudAccent: '#00F6FF',
		hudSecondary: '#D9FF00',
		regMarkColor: 'rgba(0, 246, 255, 0.42)',
		hudFrameStyle: 'cyber',
		scanlines: 0.06,
		vignette: 0.16,
		beatgridBar: false
	},
	vhs: {
		hudAccent: '#FF6B4A',
		hudSecondary: '#54E8D8',
		regMarkColor: 'rgba(255, 210, 170, 0.38)',
		hudFrameStyle: 'vhs',
		scanlines: 0.09,
		vignette: 0.24,
		beatgridBar: false
	},
	miniature: {
		hudAccent: '#C9973B',
		hudSecondary: '#2E5BD6',
		regMarkColor: 'rgba(235, 212, 162, 0.42)',
		hudFrameStyle: 'miniature',
		scanlines: 0,
		vignette: 0.22,
		beatgridBar: false
	},
	monochrome: {
		hudAccent: '#F2F4F8',
		hudSecondary: '#94A3B8',
		regMarkColor: 'rgba(255, 255, 255, 0.40)',
		hudFrameStyle: 'monochrome',
		scanlines: 0,
		vignette: 0.2,
		beatgridBar: false
	},
	imax: {
		hudAccent: '#E8C56B',
		hudSecondary: '#5CC8FF',
		regMarkColor: 'rgba(232, 197, 107, 0.34)',
		hudFrameStyle: 'imax',
		scanlines: 0,
		vignette: 0.22,
		beatgridBar: false
	},
	beatgrid: {
		hudAccent: '#00F6FF',
		hudSecondary: '#FF2D87',
		regMarkColor: 'rgba(0, 246, 255, 0.44)',
		hudFrameStyle: 'beatgrid',
		scanlines: 0.03,
		vignette: 0.14,
		beatgridBar: true
	},
	brutalist: {
		hudAccent: '#FF3B2F',
		hudSecondary: '#D9FF00',
		regMarkColor: 'rgba(255, 255, 255, 0.56)',
		hudFrameStyle: 'brutalist',
		scanlines: 0,
		vignette: 0.12,
		beatgridBar: false
	}
};
const activeThemeKey =
	typeof manifest.styleTheme === 'string' && STYLE_THEMES[manifest.styleTheme] ? manifest.styleTheme : null;
const activeTheme = activeThemeKey
	? STYLE_THEMES[activeThemeKey]
	: {
			hudAccent: '#00f6ff',
			hudSecondary: '#d9ff00',
			regMarkColor: 'rgba(255,255,255,0.24)',
			hudFrameStyle: 'default',
			scanlines: 0,
			vignette: 0,
			beatgridBar: false
		};

const hudTopRight = manifest.hudTopRight ?? 'OPEN CREATOR STUDIO · VULKAN 1.4 · $0 LOCAL';
const hudBottomLeft = manifest.hudBottomLeft ?? 'OPEN CREATOR STUDIO // V5 ENGINE';
const hudTopLeftLabel = manifest.hudTopLeftLabel ?? 'ON AIR';
const hudAccent = manifest.hudAccent ?? activeTheme.hudAccent;
const hudSecondary = manifest.hudSecondary ?? activeTheme.hudSecondary;
const oscLabel =
	manifest.oscLabel ??
	(MASTER_ENGINE.startsWith('squircle')
		? 'ACE-STEP 1.5 XL · SQUIRCLE C++17 DSP · -12.0 LUFS'
		: 'ACE-STEP 1.5 · PEDALBOARD · -12.0 LUFS');

const OUT_MASTER = manifest.outputMasterPath;
const OUT_SOCIAL_X = manifest.outputSocialXPath ?? OUT_MASTER.replace(/\.mp4$/u, '-x.mp4');
const OUT_WEB = manifest.outputWebPath ?? null;
const OUT_CONTACT = manifest.outputContactSheetPath ?? OUT_MASTER.replace(/\.mp4$/u, '-contact-sheet.png');
const OUT_AUDIO_MASTER = manifest.outputAudioMasterPath ?? OUT_MASTER.replace(/\.mp4$/u, '-master.wav');
mkdirSync(dirname(OUT_MASTER), { recursive: true });

const SCRATCH = join(tmpdir(), `dj-v5-${Date.now()}`);
mkdirSync(SCRATCH, { recursive: true });

const HAS_SYSTEMD_RUN =
	process.platform === 'linux' &&
	process.env.OPEN_CREATOR_DISABLE_CGROUP_CAP !== '1' &&
	spawnSync('systemd-run', ['--user', '--scope', '--quiet', '-p', 'MemoryMax=128M', '--', 'true'], {
		stdio: 'ignore',
		timeout: 2500
	}).status === 0;

function runCapped(cmd, cmdArgs, label, memMax = '4G') {
	const t0 = performance.now();
	console.log(`[v5] ${label}...`);
	const res = HAS_SYSTEMD_RUN
		? spawnSync(
				'systemd-run',
				[
					'--user',
					'--scope',
					'--quiet',
					'-p',
					`MemoryHigh=${memMax === '4G' ? '3G' : memMax}`,
					'-p',
					`MemoryMax=${memMax}`,
					'-p',
					'MemorySwapMax=0',
					'-p',
					'OOMPolicy=kill',
					'--',
					cmd,
					...cmdArgs
				],
				{ encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
			)
		: spawnSync(cmd, cmdArgs, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
	const dt = ((performance.now() - t0) / 1000).toFixed(2);
	if (res.status !== 0) {
		console.error(`[v5] FAILED (${label}):\n${(res.stderr || res.stdout || '').slice(-1400)}`);
		process.exit(1);
	}
	console.log(`[v5] OK (${dt}s): ${label}`);
	return res;
}

function runFfmpeg(ffArgs, label) {
	return runCapped('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y', ...ffArgs], label);
}

function probeDuration(file) {
	const r = spawnSync(
		'ffprobe',
		['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
		{ encoding: 'utf8' }
	);
	return Number.parseFloat((r.stdout || '0').trim()) || 0;
}

function measureLufs(file) {
	const r = spawnSync(
		'ffmpeg',
		['-nostdin', '-hide_banner', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
		{ encoding: 'utf8' }
	);
	const s = r.stderr || '';
	const block = s.slice(s.lastIndexOf('Summary:'));
	const iM = /I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(block);
	const tpM = /Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(block);
	const lraM = /LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/.exec(block);
	return {
		lufs: iM ? Number(iM[1]) : -20,
		tp: tpM ? Number(tpM[1]) : -1,
		lra: lraM ? Number(lraM[1]) : 7
	};
}

try {
	// -----------------------------------------------------------------------
	// 1. ZERO-OVERLAP BROADCAST VOICE STEM + SFX + MUSIC + PEDALBOARD + R128
	// -----------------------------------------------------------------------
	const voiceCues = (manifest.voiceCues ?? []).map((c) => {
		const dur = probeDuration(c.file);
		const m = measureLufs(c.file);
		return { ...c, dur, lufs: m.lufs, end: Number((c.start + dur).toFixed(3)) };
	});

	for (let i = 1; i < voiceCues.length; i++) {
		if (voiceCues[i].start < voiceCues[i - 1].end) {
			const maxPrev = Math.max(0.4, voiceCues[i].start - voiceCues[i - 1].start - 0.14);
			console.log(
				`[v5] Guard: trimming voice cue ${voiceCues[i - 1].name} ${voiceCues[i - 1].dur.toFixed(2)}s -> ${maxPrev.toFixed(2)}s`
			);
			voiceCues[i - 1].dur = maxPrev;
			voiceCues[i - 1].end = Number((voiceCues[i - 1].start + maxPrev).toFixed(3));
		}
	}

	const voiceStemWav = join(SCRATCH, 'voice-stem.wav');
	if (voiceCues.length > 0) {
		const inArgs = [];
		const filters = [];
		const tags = [];
		voiceCues.forEach((c, i) => {
			inArgs.push('-i', c.file);
			const gainDb = Math.max(-4, Math.min(14, -10.8 - c.lufs));
			const delayMs = Math.round(c.start * 1000);
			filters.push(
				`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
					`atrim=0:${c.dur.toFixed(3)},asetpts=PTS-STARTPTS,` +
					`highpass=f=85,equalizer=f=280:t=q:w=1.1:g=-2.2,equalizer=f=3200:t=q:w=1.0:g=3.4,equalizer=f=10500:t=q:w=0.8:g=1.9,` +
					`volume=${gainDb.toFixed(2)}dB,` +
					`acompressor=threshold=-15dB:ratio=3.2:attack=6:release=90:makeup=1.5,` +
					`alimiter=limit=0.89:level=false:attack=2:release=35,` +
					`adelay=${delayMs}|${delayMs},apad=whole_dur=${TOTAL.toFixed(3)},atrim=0:${TOTAL.toFixed(3)}[v${i}]`
			);
			tags.push(`[v${i}]`);
		});
		filters.push(
			`${tags.join('')}amix=inputs=${tags.length}:duration=longest:dropout_transition=0:normalize=0,atrim=0:${TOTAL.toFixed(3)}[vstem]`
		);
		runFfmpeg(
			[
				...inArgs,
				'-filter_complex',
				filters.join(';'),
				'-map',
				'[vstem]',
				'-c:a',
				'pcm_f32le',
				'-ar',
				'48000',
				'-ac',
				'2',
				voiceStemWav
			],
			'Building zero-overlap broadcast voice stem'
		);

		const sd = spawnSync(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-i',
				voiceStemWav,
				'-af',
				'silencedetect=n=-35dB:d=0.35',
				'-f',
				'null',
				'-'
			],
			{ encoding: 'utf8' }
		);
		const gaps = (sd.stderr || '').split('\n').filter((l) => l.includes('silence_end'));
		console.log(`[v5] Verified ${gaps.length} clean silence gaps between ${voiceCues.length} voice cues.`);
	} else {
		runFfmpeg(
			[
				'-f',
				'lavfi',
				'-i',
				`anullsrc=r=48000:cl=stereo:d=${TOTAL.toFixed(3)}`,
				'-c:a',
				'pcm_f32le',
				voiceStemWav
			],
			'Creating silent voice bus'
		);
	}

	// Build SFX stem
	const sfxStemWav = join(SCRATCH, 'sfx-stem.wav');
	const sfxCues = manifest.sfxCues ?? [];
	if (sfxCues.length > 0) {
		const inArgs = [];
		const filters = [];
		const tags = [];
		sfxCues.forEach((s, i) => {
			inArgs.push('-i', s.file);
			const delayMs = Math.round(s.start * 1000);
			const gainDb = s.gainDb ?? -4.5;
			const trimDur = s.duration ?? probeDuration(s.file);
			filters.push(
				`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
					`atrim=0:${trimDur.toFixed(3)},asetpts=PTS-STARTPTS,` +
					`afade=t=in:st=0:d=0.015,afade=t=out:st=${Math.max(0.05, trimDur - 0.08).toFixed(3)}:d=0.08,` +
					`volume=${gainDb.toFixed(1)}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${TOTAL.toFixed(3)},atrim=0:${TOTAL.toFixed(3)}[s${i}]`
			);
			tags.push(`[s${i}]`);
		});
		filters.push(
			`${tags.join('')}amix=inputs=${tags.length}:duration=longest:dropout_transition=0:normalize=0,atrim=0:${TOTAL.toFixed(3)}[sstem]`
		);
		runFfmpeg(
			[
				...inArgs,
				'-filter_complex',
				filters.join(';'),
				'-map',
				'[sstem]',
				'-c:a',
				'pcm_f32le',
				'-ar',
				'48000',
				'-ac',
				'2',
				sfxStemWav
			],
			`Building SFX stem (${sfxCues.length} tactical cues)`
		);
	} else {
		runFfmpeg(
			[
				'-f',
				'lavfi',
				'-i',
				`anullsrc=r=48000:cl=stereo:d=${TOTAL.toFixed(3)}`,
				'-c:a',
				'pcm_f32le',
				sfxStemWav
			],
			'Creating silent SFX bus'
		);
	}

	// Mix music (sidechain-ducked smoothly under voice) + SFX + forward voice
	const premasterWav = join(SCRATCH, 'premaster.wav');
	const musicTrimStart = manifest.musicTrimStartSeconds ?? 0;
	const musicGainDb = manifest.musicGainDb ?? -1.5;
	runFfmpeg(
		[
			'-stream_loop',
			'-1',
			'-ss',
			musicTrimStart.toFixed(3),
			'-i',
			manifest.musicPath,
			'-i',
			voiceStemWav,
			'-i',
			sfxStemWav,
			'-filter_complex',
			`[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:${TOTAL.toFixed(3)},asetpts=PTS-STARTPTS,` +
				`afade=t=in:st=0:d=0.25,afade=t=out:st=${(TOTAL - 1.2).toFixed(3)}:d=1.2,volume=${musicGainDb.toFixed(1)}dB[mus];` +
				`[1:a]asplit=2[vsc][vmix];` +
				`[mus][vsc]sidechaincompress=threshold=0.016:ratio=5.2:attack=12:release=240:knee=6[mduck];` +
				`[mduck][2:a]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[bed];` +
				`[bed][vmix]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,volume=1.18,atrim=0:${TOTAL.toFixed(3)}[sum]`,
			'-map',
			'[sum]',
			'-c:a',
			'pcm_f32le',
			'-ar',
			'48000',
			'-ac',
			'2',
			premasterWav
		],
		'Mixing sidechain-ducked ACE-Step 1.5 music + SFX + forward voice'
	);

	// Mastering Chain: Native C++17 `squircle master` (when available & selected) OR Spotify Pedalboard JUCE + Two-Pass EBU R128
	const targetLufs = manifest.targetLufs ?? -12.0;
	const targetTp = manifest.targetTruePeak ?? -0.9;
	if (
		(MASTER_ENGINE === 'squircle-native' || MASTER_ENGINE === 'squircle-lsp-lv2') &&
		existsSync(SQUIRCLE_BIN)
	) {
		const sqProfile = manifest.squircleProfile ?? 'social-x-punch';
		const sqArgs = [
			'master',
			'--in',
			premasterWav,
			'--out',
			OUT_AUDIO_MASTER,
			'--engine',
			MASTER_ENGINE,
			'--profile',
			sqProfile,
			'--target-lufs',
			String(targetLufs),
			'--ceiling',
			String(targetTp),
			'--sub-warmth',
			String(manifest.subWarmth ?? 1.4),
			'--mud-cut',
			String(manifest.mudCut ?? -1.2),
			'--air-shelf',
			String(manifest.airShelf ?? 1.3),
			'--stereo-width',
			String(manifest.stereoWidth ?? 1.05),
			'--tape-drive',
			String(manifest.tapeDrive ?? 0.65),
			'--bit-depth',
			'24',
			'--json'
		];
		const mRes = runCapped(
			SQUIRCLE_BIN,
			sqArgs,
			`Applying native C++17 squircle-master DSP (${MASTER_ENGINE} / ${sqProfile})`
		);
		const probeRes = spawnSync(SQUIRCLE_BIN, ['probe', OUT_AUDIO_MASTER, '--json'], { encoding: 'utf8' });
		if (probeRes.status === 0 && probeRes.stdout.trim()) {
			console.log(`[v5] squircle probe: ${probeRes.stdout.trim().slice(0, 260)}`);
		} else if (mRes.stdout.trim()) {
			console.log(`[v5] squircle master: ${mRes.stdout.trim().slice(0, 260)}`);
		}
	} else {
		let postGlueWav = premasterWav;
		if (existsSync(AUDIO_PRO_PY) && existsSync(AUDIO_PRO_SCRIPT)) {
			postGlueWav = join(SCRATCH, 'premaster-pedalboard.wav');
			runCapped(
				AUDIO_PRO_PY,
				[
					AUDIO_PRO_SCRIPT,
					'master',
					'--input',
					premasterWav,
					'--output',
					postGlueWav,
					'--mode',
					'social-punch'
				],
				'Applying Spotify Pedalboard JUCE studio mastering chain'
			);
		}
		const p1 = spawnSync(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-i',
				postGlueWav,
				'-af',
				`loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=7.5:print_format=json`,
				'-f',
				'null',
				'-'
			],
			{ encoding: 'utf8' }
		);
		const mJson = /\{[\s\S]*"input_i"[\s\S]*\}/.exec(p1.stderr || '');
		let lnFilter = `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=7.5`;
		if (mJson) {
			const d = JSON.parse(mJson[0]);
			lnFilter += `:measured_I=${d.input_i}:measured_TP=${d.input_tp}:measured_LRA=${d.input_lra}:measured_thresh=${d.input_thresh}:offset=${d.target_offset}:linear=true`;
		}
		runFfmpeg(
			[
				'-i',
				postGlueWav,
				'-af',
				`${lnFilter},alimiter=limit=0.90:level=false:attack=2:release=40,aresample=48000`,
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				OUT_AUDIO_MASTER
			],
			`Two-pass EBU R128 master (${targetLufs} LUFS / ${targetTp} dBTP)`
		);
	}
	const finalLufs = measureLufs(OUT_AUDIO_MASTER);
	console.log(
		`[v5] Verified Master Loudness: ${finalLufs.lufs.toFixed(2)} LUFS | True Peak: ${finalLufs.tp.toFixed(2)} dBFS | LRA: ${finalLufs.lra.toFixed(1)} LU`
	);

	// -----------------------------------------------------------------------
	// 2. EXTRACT MULTI-BAND STEM ENVELOPES & WAVEFORMS (MATCHING OVERLAY_FPS)
	// -----------------------------------------------------------------------
	const telemetryPath = join(SCRATCH, 'stem-telemetry.json');
	let telemetry;
	if (existsSync(AUDIO_PRO_PY) && existsSync(AUDIO_PRO_SCRIPT)) {
		runCapped(
			AUDIO_PRO_PY,
			[
				AUDIO_PRO_SCRIPT,
				'analyze',
				'--input',
				OUT_AUDIO_MASTER,
				'--output',
				telemetryPath,
				'--fps',
				String(OVERLAY_FPS)
			],
			`Extracting ${OVERLAY_FPS}fps 4-band stem telemetry (sub/kick/punch/mid/air + waveform)`
		);
		telemetry = JSON.parse(readFileSync(telemetryPath, 'utf8'));
	} else {
		const frames = Array.from({ length: TOTAL_FRAMES }, (_, i) => {
			const t = i / OVERLAY_FPS;
			const phase = ((t * BPM) / 60) % 1;
			const pulse = Math.max(0, 1 - phase * 2.2) ** 2;
			return {
				t,
				sub: 0.25 + 0.65 * pulse,
				punch: 0.2 + 0.7 * pulse,
				mid: 0.35 + 0.3 * Math.abs(Math.sin(t * 2.1)),
				air: 0.25 + 0.35 * Math.abs(Math.cos(t * 3.7)),
				kick: pulse,
				rms: 0.3 + 0.5 * pulse,
				wave: Array.from({ length: 64 }, (_, k) => Math.sin(t * 8 + k * 0.35) * (0.25 + 0.65 * pulse))
			};
		});
		telemetry = { fps: OVERLAY_FPS, bpm: BPM, frames };
	}

	// -----------------------------------------------------------------------
	// 3. ASSEMBLE BEAT-LOCKED MULTITRACK VIDEO (V1 + XFADE TRANSITIONS + V2 PIP) + VULKAN SHADER
	// -----------------------------------------------------------------------
	const cuts = manifest.cuts ?? [];
	const segPaths = [];
	const segRenderDurs = [];
	for (let i = 0; i < cuts.length; i++) {
		const c = cuts[i];
		// If the NEXT cut has an xfade transition into it, extend this cut by nextTrDur so timeline stays 100% beat-locked!
		const nextTrDur =
			i + 1 < cuts.length
				? cuts[i + 1].transition && cuts[i + 1].transition !== 'cut'
					? Math.min(0.8, Math.max(0.12, cuts[i + 1].transitionDur ?? 0.3))
					: 0.02
				: 0.05;
		const renderDur = c.dur + nextTrDur;
		segRenderDurs.push(renderDur);
		const outSeg = join(SCRATCH, `cut-${String(i).padStart(2, '0')}.mp4`);
		const spd = c.speed ?? 1.0;
		const ss = c.ss ?? 0.0;
		if (c.kind === 'image') {
			const frames = Math.max(2, Math.round(renderDur * FPS));
			const zoomStep = (0.12 / frames).toFixed(6);
			runFfmpeg(
				[
					'-i',
					c.src,
					'-t',
					renderDur.toFixed(3),
					'-vf',
					`scale=${WIDTH * 2}:${HEIGHT * 2}:force_original_aspect_ratio=increase:flags=lanczos,crop=${WIDTH * 2}:${HEIGHT * 2},zoompan=z='min(1.16,1.02+on*${zoomStep})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS},setsar=1,unsharp=5:5:0.6:5:5:0.0,format=yuv420p`,
					'-r',
					String(FPS),
					'-an',
					'-c:v',
					'libx264',
					'-preset',
					'fast',
					'-crf',
					'14',
					'-pix_fmt',
					'yuv420p',
					outSeg
				],
				`Rendering editorial image cut ${i + 1}/${cuts.length} (${c.label ?? ''})`
			);
		} else if (c.mode === 'stage3d' || c.mode === 'stage3dR') {
			const xOff = c.mode === 'stage3d' ? 54 : -54;
			const persp = c.mode === 'stage3d' ? '36:24:W-16:0:16:H:W-36:H-24' : '16:0:W-36:24:36:H-24:W-16:H';
			runFfmpeg(
				[
					'-stream_loop',
					'-1',
					'-ss',
					ss.toFixed(2),
					'-i',
					c.src,
					'-t',
					renderDur.toFixed(3),
					'-filter_complex',
					`[0:v]setpts=(PTS-STARTPTS)/${spd.toFixed(3)},fps=${FPS},split=2[bg][fg];` +
						`[bg]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},gblur=sigma=28,eq=brightness=-0.20:saturation=1.40[bgb];` +
						`[fg]scale=1620:912:force_original_aspect_ratio=decrease,pad=1640:932:(ow-iw)/2:(oh-ih)/2:color=0x0d1524@0.92,` +
						`perspective=${persp}:interpolation=linear:sense=destination,unsharp=5:5:0.6:5:5:0.0[fgp];` +
						`[bgb][fgp]overlay=(W-w)/2+${xOff}:(H-h)/2,setsar=1,format=yuv420p[vout]`,
					'-map',
					'[vout]',
					'-r',
					String(FPS),
					'-an',
					'-c:v',
					'libx264',
					'-preset',
					'fast',
					'-crf',
					'14',
					'-pix_fmt',
					'yuv420p',
					outSeg
				],
				`Rendering 3D-staged live capture cut ${i + 1}/${cuts.length} (${c.label ?? ''})`
			);
		} else if (c.mode === 'contain') {
			runFfmpeg(
				[
					'-stream_loop',
					'-1',
					'-ss',
					ss.toFixed(2),
					'-i',
					c.src,
					'-t',
					renderDur.toFixed(3),
					'-filter_complex',
					`[0:v]setpts=(PTS-STARTPTS)/${spd.toFixed(3)},fps=${FPS},split=2[bg][fg];` +
						`[bg]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},gblur=sigma=32,eq=brightness=-0.26:saturation=1.3[bgb];` +
						`[fg]scale=1760:990:force_original_aspect_ratio=decrease:flags=lanczos,unsharp=5:5:0.55:5:5:0.0[fgc];` +
						`[bgb][fgc]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]`,
					'-map',
					'[vout]',
					'-r',
					String(FPS),
					'-an',
					'-c:v',
					'libx264',
					'-preset',
					'fast',
					'-crf',
					'14',
					'-pix_fmt',
					'yuv420p',
					outSeg
				],
				`Rendering clean stage capture cut ${i + 1}/${cuts.length} (${c.label ?? ''})`
			);
		} else {
			const scaleFactor = c.mode === 'zoom' ? 1.12 : 1.0;
			const sw = Math.round((WIDTH * scaleFactor) / 2) * 2;
			const sh = Math.round((HEIGHT * scaleFactor) / 2) * 2;
			runFfmpeg(
				[
					'-stream_loop',
					'-1',
					'-ss',
					ss.toFixed(2),
					'-i',
					c.src,
					'-t',
					renderDur.toFixed(3),
					'-vf',
					`setpts=(PTS-STARTPTS)/${spd.toFixed(3)},fps=${FPS},scale=${sw}:${sh}:force_original_aspect_ratio=increase:flags=lanczos,crop=${WIDTH}:${HEIGHT},setsar=1,unsharp=5:5:0.65:5:5:0.0,format=yuv420p`,
					'-r',
					String(FPS),
					'-an',
					'-c:v',
					'libx264',
					'-preset',
					'fast',
					'-crf',
					'14',
					'-pix_fmt',
					'yuv420p',
					outSeg
				],
				`Rendering ${FPS}fps cinema cut ${i + 1}/${cuts.length} (${c.label ?? ''})`
			);
		}
		segPaths.push(outSeg);
	}

	const hasTransitions = cuts.some((c, i) => i > 0 && c.transition && c.transition !== 'cut');
	const v1TimelineMp4 = join(SCRATCH, 'v1-timeline.mp4');
	if (hasTransitions && segPaths.length > 1) {
		const inArgs = [];
		for (const p of segPaths) inArgs.push('-i', p);
		const xFilters = [];
		// Normalize timebase across all inputs for rock-solid xfade
		segPaths.forEach((_, i) => {
			xFilters.push(`[${i}:v]settb=AVTB,fps=${FPS},format=yuv420p[s${i}]`);
		});
		let prevTag = 's0';
		let cursor = cuts[0].dur;
		for (let i = 1; i < cuts.length; i++) {
			const tr = cuts[i].transition && cuts[i].transition !== 'cut' ? cuts[i].transition : 'fade';
			const trDur =
				cuts[i].transition && cuts[i].transition !== 'cut'
					? Math.min(0.8, Math.max(0.12, cuts[i].transitionDur ?? 0.3))
					: 0.02;
			const outTag = i === cuts.length - 1 ? 'v1out' : `xf${i}`;
			const offset = Math.max(0, cursor - (cuts[i].transition && cuts[i].transition !== 'cut' ? 0 : 0.02));
			xFilters.push(
				`[${prevTag}][s${i}]xfade=transition=${tr}:duration=${trDur.toFixed(3)}:offset=${offset.toFixed(3)}[${outTag}]`
			);
			prevTag = outTag;
			cursor += cuts[i].dur;
		}
		runFfmpeg(
			[
				...inArgs,
				'-filter_complex',
				xFilters.join(';'),
				'-map',
				'[v1out]',
				'-t',
				TOTAL.toFixed(3),
				'-r',
				String(FPS),
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'fast',
				'-crf',
				'14',
				'-pix_fmt',
				'yuv420p',
				v1TimelineMp4
			],
			`Compositing V1 multitrack transitions (${cuts.length} cuts with xfade)`
		);
	} else {
		const concatList = join(SCRATCH, 'cuts.txt');
		writeFileSync(concatList, `${segPaths.map((p) => `file '${p}'`).join('\n')}\n`);
		runFfmpeg(
			[
				'-f',
				'concat',
				'-safe',
				'0',
				'-i',
				concatList,
				'-t',
				TOTAL.toFixed(3),
				'-r',
				String(FPS),
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'fast',
				'-crf',
				'14',
				'-pix_fmt',
				'yuv420p',
				v1TimelineMp4
			],
			`Concatenating V1 timeline (${cuts.length} cuts)`
		);
	}

	// Optional V2 Multitrack Picture-in-Picture / Split Overlay Track (manifest.v2Clips)
	const v2Clips = (manifest.v2Clips ?? []).filter((v) => v?.src && existsSync(v.src));
	let preShaderMp4 = v1TimelineMp4;
	if (v2Clips.length > 0) {
		preShaderMp4 = join(SCRATCH, 'v1v2-multitrack.mp4');
		const inArgs = ['-i', v1TimelineMp4];
		const v2Filters = [];
		let curBase = '0:v';
		v2Clips.forEach((v, idx) => {
			const inpIdx = idx + 1;
			const ss = v.ss ?? 0;
			const dur = v.dur ?? 4.0;
			const start = v.start ?? 0;
			const end = start + dur;
			const pw = Math.round((v.w ?? 520) / 2) * 2;
			const ph = Math.round((v.h ?? 292) / 2) * 2;
			const px = v.x ?? WIDTH - pw - 68;
			const py = v.y ?? 118;
			const borderHex = (v.borderColor ?? hudAccent).replace('#', '0x');
			inArgs.push('-stream_loop', '-1', '-ss', ss.toFixed(2), '-t', dur.toFixed(3), '-i', v.src);
			const nextBase = idx === v2Clips.length - 1 ? 'v2final' : `v2m${idx}`;
			v2Filters.push(
				`[${inpIdx}:v]fps=${FPS},scale=${pw}:${ph}:force_original_aspect_ratio=increase:flags=lanczos,crop=${pw}:${ph},` +
					`pad=${pw + 8}:${ph + 8}:4:4:color=${borderHex},format=rgba,` +
					`fade=t=in:st=0:d=0.28:alpha=1,fade=t=out:st=${Math.max(0.1, dur - 0.28).toFixed(3)}:d=0.28:alpha=1,` +
					`setpts=PTS-STARTPTS+${start.toFixed(3)}/TB[pip${idx}]`
			);
			v2Filters.push(
				`[${curBase}][pip${idx}]overlay=${px}:${py}:eof_action=pass:enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'[${nextBase}]`
			);
			curBase = nextBase;
		});
		runFfmpeg(
			[
				...inArgs,
				'-filter_complex',
				v2Filters.join(';'),
				'-map',
				`[${curBase}]`,
				'-t',
				TOTAL.toFixed(3),
				'-r',
				String(FPS),
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'fast',
				'-crf',
				'14',
				'-pix_fmt',
				'yuv420p',
				preShaderMp4
			],
			`Compositing V2 multitrack PiP layer (${v2Clips.length} overlays)`
		);
	}

	const baseShadedMp4 = join(SCRATCH, 'base-vulkan-shaded.mp4');
	const hasLibplacebo = (() => {
		try {
			const res = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 3000 });
			return res.status === 0 && /\blibplacebo\b/u.test(res.stdout || '');
		} catch {
			return false;
		}
	})();
	if (SHADER_PATH && existsSync(SHADER_PATH) && !hasLibplacebo) {
		console.log('[v5] Skipping Vulkan GLSL shader pass (ffmpeg built without libplacebo); continuing with BT.709 pass.');
	}
	if (SHADER_PATH && existsSync(SHADER_PATH) && hasLibplacebo) {
		runFfmpeg(
			[
				'-i',
				preShaderMp4,
				'-t',
				TOTAL.toFixed(3),
				'-vf',
				`libplacebo=custom_shader_path=${SHADER_PATH},format=yuv420p`,
				'-r',
				String(FPS),
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'fast',
				'-crf',
				'14',
				'-pix_fmt',
				'yuv420p',
				baseShadedMp4
			],
			`Running real-time Borealis Vulkan GLSL shader pass (${TOTAL.toFixed(2)}s)`
		);
	} else {
		runFfmpeg(
			[
				'-i',
				preShaderMp4,
				'-t',
				TOTAL.toFixed(3),
				'-vf',
				'format=yuv420p',
				'-r',
				String(FPS),
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'fast',
				'-crf',
				'14',
				'-pix_fmt',
				'yuv420p',
				baseShadedMp4
			],
			`Finalizing base multitrack video (${TOTAL.toFixed(2)}s)`
		);
	}

	// -----------------------------------------------------------------------
	// 4. FAST ZERO-CONCAT STREAMING CHROMIUM V5 KINETIC COMPOSITOR -> FFMPEG
	// -----------------------------------------------------------------------
	const needsOverlayScale = OV_WIDTH !== WIDTH || OV_HEIGHT !== HEIGHT;
	const overlayFilterGraph = needsOverlayScale
		? `[1:v]scale=${WIDTH}:${HEIGHT}:flags=lanczos[ov];[0:v][ov]overlay=0:0:shortest=1:eof_action=repeat,`
		: `[0:v][1:v]overlay=0:0:shortest=1:eof_action=repeat,`;
	console.log(
		`[v5] Overlay pipeline: ${OV_WIDTH}x${OV_HEIGHT} (scale=${OVERLAY_SCALE.toFixed(4)}) batch=${OVERLAY_BATCH} theme=${activeThemeKey ?? 'default'}${needsOverlayScale ? ` -> lanczos ${WIDTH}x${HEIGHT}` : ''}`
	);

	const finalFfmpegArgs = [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'warning',
		'-y',
		'-i',
		baseShadedMp4,
		'-f',
		'rawvideo',
		'-pix_fmt',
		'rgba',
		'-s',
		`${OV_WIDTH}x${OV_HEIGHT}`,
		'-r',
		String(OVERLAY_FPS),
		'-i',
		'pipe:0',
		'-i',
		OUT_AUDIO_MASTER,
		'-filter_complex',
		`${overlayFilterGraph}` +
			`scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,` +
			`setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709[vout]`,
		'-map',
		'[vout]',
		'-map',
		'2:a:0',
		'-shortest',
		'-r',
		String(FPS),
		'-c:v',
		'libx264',
		'-profile:v',
		'high',
		'-level',
		'4.2',
		'-preset',
		'medium',
		'-crf',
		'18',
		'-color_primaries',
		'bt709',
		'-color_trc',
		'bt709',
		'-colorspace',
		'bt709',
		'-color_range',
		'tv',
		'-af',
		'alimiter=limit=0.841:level=false:attack=1:release=40',
		'-c:a',
		'aac',
		'-b:a',
		'256k',
		'-ar',
		'48000',
		'-ac',
		'2',
		'-movflags',
		'+faststart+write_colr',
		OUT_MASTER
	];
	const ffmpegChild = HAS_SYSTEMD_RUN
		? spawn(
				'systemd-run',
				[
					'--user',
					'--scope',
					'--quiet',
					'-p',
					'MemoryHigh=3G',
					'-p',
					'MemoryMax=4G',
					'-p',
					'MemorySwapMax=0',
					'-p',
					'OOMPolicy=kill',
					'--',
					'ffmpeg',
					...finalFfmpegArgs
				],
				{ stdio: ['pipe', 'inherit', 'inherit'] }
			)
		: spawn('ffmpeg', finalFfmpegArgs, { stdio: ['pipe', 'inherit', 'inherit'] });

	const cleanupOnSignal = () => {
		try {
			ffmpegChild.kill('SIGTERM');
		} catch {
			// already exited
		}
		try {
			rmSync(SCRATCH, { recursive: true, force: true });
		} catch {
			// ignore cleanup error
		}
		process.exit(143);
	};
	process.once('SIGTERM', cleanupOnSignal);
	process.once('SIGINT', cleanupOnSignal);

	let ffmpegStdinClosed = false;
	ffmpegChild.stdin.on('error', (err) => {
		if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
			ffmpegStdinClosed = true;
			return;
		}
		throw err;
	});
	ffmpegChild.stdin.on('close', () => {
		ffmpegStdinClosed = true;
	});

	const ffmpegExitPromise = new Promise((resolveExit, rejectExit) => {
		ffmpegChild.on('error', rejectExit);
		ffmpegChild.on('close', (code) => {
			if (code !== 0) rejectExit(new Error(`Final FFmpeg exited with code ${code}`));
			else resolveExit();
		});
	});

	const overlayHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
@font-face { font-family: 'Unbounded'; src: url('/fonts/Unbounded-Variable.ttf') format('truetype'); font-weight: 100 900; }
@font-face { font-family: 'Syne'; src: url('/fonts/Syne-Variable.ttf') format('truetype'); font-weight: 400 800; }
@font-face { font-family: 'SpaceGrotesk'; src: url('/fonts/SpaceGrotesk-Variable.ttf') format('truetype'); font-weight: 300 700; }
html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
canvas { display: block; width: ${OV_WIDTH}px; height: ${OV_HEIGHT}px; }
</style>
</head>
<body>
<canvas id="c" width="${OV_WIDTH}" height="${OV_HEIGHT}"></canvas>
<script>
const W = ${WIDTH}, H = ${HEIGHT}, OV_W = ${OV_WIDTH}, OV_H = ${OV_HEIGHT}, FPS = ${OVERLAY_FPS}, BPM = ${BPM}, DROP_SEC = ${DROP_SEC};
const SCALE_X = OV_W / W, SCALE_Y = OV_H / H;
const HUD_TR = ${JSON.stringify(hudTopRight)};
const HUD_BL = ${JSON.stringify(hudBottomLeft)};
const HUD_TL = ${JSON.stringify(hudTopLeftLabel)};
const HUD_ACCENT = ${JSON.stringify(hudAccent)};
const HUD_SEC = ${JSON.stringify(hudSecondary)};
const OSC_LABEL = ${JSON.stringify(oscLabel)};
const THEME = ${JSON.stringify(activeTheme)};
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
ctx.scale(SCALE_X, SCALE_Y);

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawRegistrationMarks(sub, beat, kick) {
  ctx.save();
  // Optional subtle vignette for cinema/miniature/noir/goldcel themes
  if (THEME.vignette > 0) {
    const vg = ctx.createRadialGradient(W / 2, H / 2, W * 0.30, W / 2, H / 2, W * 0.68);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(4,6,12,' + THEME.vignette.toFixed(3) + ')');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, W, H);
  }
  // Optional subtle scanlines for cyber/vhs/beatgrid themes
  if (THEME.scanlines > 0) {
    ctx.fillStyle = 'rgba(0, 0, 0, ' + THEME.scanlines.toFixed(3) + ')';
    for (let y = 0; y < H; y += 6) {
      ctx.fillRect(0, y, W, 2);
    }
  }
  // Style-specific framing accents
  const style = THEME.hudFrameStyle || 'default';
  ctx.strokeStyle = THEME.regMarkColor || 'rgba(255,255,255,0.24)';
  ctx.lineWidth = style === 'brutalist' ? 4 : (style === 'swiss' ? 1.2 : 1.6);
  const m = 38, len = style === 'brutalist' ? 34 : 22;
  const corners = [[m, m, 1, 1], [W - m, m, -1, 1], [m, H - m, 1, -1], [W - m, H - m, -1, -1]];
  for (const [x, y, sx, sy] of corners) {
    ctx.beginPath();
    ctx.moveTo(x + sx * len, y); ctx.lineTo(x, y); ctx.lineTo(x, y + sy * len);
    ctx.stroke();
  }
  if (style === 'swiss') {
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(m, 92); ctx.lineTo(W - m, 92);
    ctx.moveTo(m, H - 122); ctx.lineTo(W - m, H - 122);
    ctx.stroke();
  } else if (style === 'goldcel') {
    // Subtle celestial gold/lapis hairline ticks at top & bottom centers
    ctx.strokeStyle = THEME.regMarkColor;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(W / 2 - 120, m); ctx.lineTo(W / 2 + 120, m);
    ctx.moveTo(W / 2 - 80, H - m); ctx.lineTo(W / 2 + 80, H - m);
    ctx.stroke();
    ctx.fillStyle = HUD_ACCENT;
    ctx.beginPath(); ctx.arc(W / 2, m, 3.5, 0, Math.PI * 2); ctx.fill();
  } else if (style === 'miniature') {
    // Tactile warm matte inner border hairline
    ctx.strokeStyle = 'rgba(201, 151, 59, 0.22)';
    ctx.lineWidth = 1.2;
    roundRect(m + 8, m + 8, W - (m + 8) * 2, H - (m + 8) * 2, 12);
    ctx.stroke();
  } else if (style === 'imax') {
    ctx.strokeStyle = 'rgba(232, 197, 107, 0.24)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(m, 96); ctx.lineTo(W - m, 96);
    ctx.moveTo(m, H - 124); ctx.lineTo(W - m, H - 124);
    ctx.stroke();
  }
  if (THEME.beatgridBar) {
    const segs = 16;
    const active = Math.floor(beat * 2) % segs;
    const bw = (W - m * 2 - (segs - 1) * 8) / segs;
    for (let i = 0; i < segs; i++) {
      ctx.fillStyle = i === active ? HUD_ACCENT : (i % 4 === 0 ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.09)');
      ctx.fillRect(m + i * (bw + 8), H - 22, bw, i === active ? 6 + kick * 4 : 4);
    }
  }
  ctx.restore();
}

function drawTopHud(t, rms, sub, kick, beat) {
  ctx.save();
  const blink = Math.floor(beat * 2) % 2 === 0;
  ctx.fillStyle = blink ? HUD_ACCENT : 'rgba(255,255,255,0.28)';
  ctx.beginPath(); ctx.arc(68, 60, 6, 0, Math.PI * 2); ctx.fill();

  const sec = Math.floor(t);
  const fr = Math.floor((t - sec) * FPS);
  const tc = '00:' + String(sec).padStart(2,'0') + ':' + String(fr).padStart(2,'0');
  ctx.font = '700 18px SpaceGrotesk';
  ctx.fillStyle = 'rgba(255,255,255,0.90)';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(HUD_TL + ' // ' + tc + '  ·  ' + BPM.toFixed(1) + ' BPM', 84, 61);

  const activeBeat = Math.floor(beat) % 4;
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = i === activeBeat ? HUD_SEC : 'rgba(255,255,255,0.20)';
    ctx.fillRect(420 + i * 18, 54, 11, 14);
  }

  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,255,255,0.84)';
  ctx.fillText(HUD_TR, W - 64, 61);

  // Dual stem mini-meters
  const mw = 220, mx = W - 64 - mw;
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(mx, 77, mw, 4);
  ctx.fillStyle = kick > 0.55 ? HUD_SEC : HUD_ACCENT;
  ctx.fillRect(mx, 77, mw * Math.min(1, sub * 0.95), 4);
  ctx.restore();
}

function drawOscilloscope(wave, sub, kick, mid, air, dropActive) {
  ctx.save();
  const ox = W - 492, oy = H - 102, ow = 312, oh = 52;
  ctx.fillStyle = 'rgba(5, 8, 16, 0.66)';
  roundRect(ox - 12, oy - 22, ow + 138, oh + 34, 8);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.20)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath(); ctx.moveTo(ox, oy + oh/2); ctx.lineTo(ox + ow, oy + oh/2); ctx.stroke();

  const drawTrace = (color, dy, lw, gain) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    for (let i = 0; i < wave.length; i++) {
      const x = ox + (i / (wave.length - 1)) * ow;
      const amp = Math.max(-1, Math.min(1, wave[i] * gain));
      const y = oy + oh / 2 + amp * (oh * 0.48) + dy;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  drawTrace('rgba(245,196,81,0.58)', -2, 1.8, 1.05 + air * 0.45);
  drawTrace(dropActive ? HUD_ACCENT : HUD_SEC, 0, 2.4, 1.2 + sub * 0.45);

  // Live 4-Band Mastering EQ Meter (SUB · KCK · MID · AIR)
  const bands = [
    { lbl: 'S', val: Math.min(1, sub * 1.05), col: HUD_ACCENT },
    { lbl: 'K', val: Math.min(1, kick * 1.1), col: HUD_SEC },
    { lbl: 'M', val: Math.min(1, (mid || sub * 0.7) * 1.15), col: '#ffffff' },
    { lbl: 'A', val: Math.min(1, air * 1.2), col: '#f5c451' }
  ];
  const eqX = ox + ow + 18;
  for (let b = 0; b < bands.length; b++) {
    const bx = eqX + b * 24;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(bx, oy + 2, 14, oh - 14);
    const bh = Math.max(3, Math.round((oh - 14) * bands[b].val));
    ctx.fillStyle = bands[b].col;
    ctx.fillRect(bx, oy + 2 + (oh - 14 - bh), 14, bh);
    ctx.font = '700 9px SpaceGrotesk';
    ctx.fillStyle = 'rgba(255,255,255,0.60)';
    ctx.textAlign = 'center';
    ctx.fillText(bands[b].lbl, bx + 7, oy + oh + 1);
  }

  ctx.font = '700 12px SpaceGrotesk';
  ctx.fillStyle = 'rgba(255,255,255,0.68)';
  ctx.textAlign = 'left';
  ctx.fillText(OSC_LABEL, ox, oy - 8);

  ctx.font = '700 15px SpaceGrotesk';
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.fillText(HUD_BL, 64, H - 56);
  ctx.restore();
}

function drawKeycap(keyLabel, x, y, size, accent, pressed) {
  ctx.save();
  const dy = pressed ? 4 : 0;
  // Base shadow
  ctx.fillStyle = 'rgba(0,0,0,0.72)';
  roundRect(x, y + 6, size, size, 16);
  ctx.fill();
  // Key body
  ctx.fillStyle = pressed ? accent : 'rgba(14, 19, 32, 0.92)';
  roundRect(x, y + dy, size, size, 16);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  ctx.stroke();
  // Key legend
  ctx.font = '900 ' + Math.round(size * 0.46) + 'px Unbounded';
  ctx.fillStyle = pressed ? '#06080f' : '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(keyLabel, x + size / 2, y + dy + size / 2 + 2);
  ctx.restore();
}

function drawTitle(ev, t, sub, kick) {
  const localT = t - ev.t0;
  const remT = ev.t1 - t;
  const inP = Math.min(1, localT / 0.11);
  const easeIn = 1 - Math.pow(1 - inP, 3);
  const outP = Math.min(1, remT / 0.09);
  const alpha = Math.max(0, Math.min(1, Math.min(inP * 2.6, outP)));
  const kickScale = 1 + kick * 0.028;
  const rgbOff = (1 - easeIn) * 16 + kick * 5;

  ctx.save();
  ctx.globalAlpha = alpha;

  if (ev.flash && localT < 0.065) {
    ctx.fillStyle = ev.accent === '#ffffff' ? 'rgba(255,255,255,0.42)' : 'rgba(0,246,255,0.22)';
    ctx.fillRect(0, 0, W, H);
  }

  const fitFont = (text, fontStr, maxWidth) => {
    const match = /(\\d+(?:\\.\\d+)?)px/.exec(fontStr);
    if (!match || maxWidth <= 100) return fontStr;
    let sz = Math.round(Number(match[1]));
    const targetW = maxWidth * 0.90;
    let candidate = fontStr;
    for (let iter = 0; iter < 30 && sz > 20; iter++) {
      ctx.font = candidate;
      const m = ctx.measureText(text);
      const bboxW = (m.actualBoundingBoxLeft || 0) + (m.actualBoundingBoxRight || 0);
      const measured = Math.max(m.width, bboxW);
      if (measured <= targetW) return candidate;
      const ratio = targetW / measured;
      sz = Math.max(20, Math.min(sz - 2, Math.floor(sz * ratio)));
      candidate = fontStr.replace(/(\\d+(?:\\.\\d+)?)px/, sz + 'px');
    }
    return candidate;
  };

  const drawLine = (text, x, y, fontStr, align, color, slideDir) => {
    if (!text) return;
    ctx.save();
    const safeMaxW = align === 'center' ? W - 200 : align === 'right' ? x - 100 : W - x - 100;
    ctx.font = fitFont(text, fontStr, safeMaxW);
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    const slide = (1 - easeIn) * 60 * slideDir;
    ctx.fillStyle = 'rgba(0,0,0,0.58)';
    ctx.fillText(text, x + 5, y + slide + 5);
    if (rgbOff > 1.2) {
      ctx.globalAlpha = alpha * 0.42;
      ctx.fillStyle = '#ff2344';
      ctx.fillText(text, x - rgbOff, y + slide);
      ctx.fillStyle = '#00f6ff';
      ctx.fillText(text, x + rgbOff, y + slide);
      ctx.globalAlpha = alpha;
    }
    ctx.fillStyle = color;
    ctx.fillText(text, x, y + slide);
    ctx.restore();
  };

  const drawPill = (text, x, y, align, accent) => {
    if (!text) return;
    ctx.save();
    const safeMaxW = align === 'center' ? W - 240 : align === 'right' ? x - 120 : W - x - 120;
    ctx.font = fitFont(text, '700 22px SpaceGrotesk', safeMaxW);
    const tw = ctx.measureText(text).width;
    const pw = tw + 34, ph = 42;
    const px = align === 'center' ? x - pw / 2 : (align === 'right' ? x - pw : x);
    ctx.fillStyle = 'rgba(6, 9, 18, 0.84)';
    roundRect(px, y - ph / 2, pw, ph, 8);
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.fillRect(px, y - ph / 2, 6, ph);
    ctx.fillStyle = '#f0f7ff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px + 20, y + 1);
    ctx.restore();
  };

  const drawLowerLeftScrim = () => {
    ctx.save();
    const g = ctx.createLinearGradient(0, H - 390, 0, H);
    g.addColorStop(0, 'rgba(4, 7, 15, 0)');
    g.addColorStop(0.32, 'rgba(4, 7, 15, 0.72)');
    g.addColorStop(1, 'rgba(4, 7, 15, 0.90)');
    ctx.fillStyle = g;
    ctx.fillRect(0, H - 390, W, 390);
    ctx.restore();
  };

  if (ev.layout === 'invert') {
    const bandH = 220;
    const bw = W * easeIn;
    ctx.fillStyle = ev.accent === '#ffffff' ? '#ffffff' : ev.accent;
    ctx.fillRect((W - bw) / 2, H / 2 - bandH / 2, bw, bandH);
    ctx.font = fitFont(ev.top || '', '900 124px Unbounded', W - 160);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#06080f';
    ctx.fillText(ev.top, W / 2, H / 2 - 14);
    if (ev.sub) {
      ctx.font = '700 25px SpaceGrotesk';
      ctx.fillText(ev.sub, W / 2, H / 2 + 64);
    }
  } else if (ev.layout === 'keycap') {
    drawLowerLeftScrim();
    const pressed = localT < 0.24 || kick > 0.65;
    drawKeycap(ev.key || 'X', 74, H - 294, 112, ev.accent, pressed);
    drawLine(ev.top, 214, H - 262, '900 76px Unbounded', 'left', '#ffffff', 1);
    drawLine(ev.bot, 214, H - 188, '800 54px Syne', 'left', ev.accent, 1);
    drawPill(ev.sub, 214, H - 122, 'left', ev.accent);
    if (ev.badges && ev.badges.length) {
      let bx = 74;
      const by = 114;
      for (let i = 0; i < ev.badges.length; i++) {
        const btxt = ev.badges[i];
        const active = Math.floor((t - ev.t0) * 3.5) % ev.badges.length === i;
        ctx.font = '700 19px SpaceGrotesk';
        const bw = ctx.measureText(btxt).width + 28;
        ctx.fillStyle = active ? ev.accent : 'rgba(7, 11, 22, 0.84)';
        roundRect(bx, by, bw, 38, 8);
        ctx.fill();
        ctx.strokeStyle = active ? ev.accent : 'rgba(255,255,255,0.28)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = active ? '#06080f' : '#eef7ff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(btxt, bx + 14, by + 20);
        bx += bw + 12;
      }
    }
  } else if (ev.layout === 'split') {
    drawLine(ev.top, 78, 220, '900 112px Unbounded', 'left', '#ffffff', 1);
    drawLine(ev.bot, W - 78, H - 250, '900 118px Unbounded', 'right', ev.accent, -1);
    drawPill(ev.sub, 78, 314, 'left', ev.accent);
  } else if (ev.layout === 'massive') {
    ctx.save();
    ctx.translate(W/2, H/2);
    ctx.scale(kickScale, kickScale);
    ctx.translate(-W/2, -H/2);
    drawLine(ev.top, W/2, H/2 - 58, '900 118px Unbounded', 'center', '#ffffff', 1);
    drawLine(ev.bot, W/2, H/2 + 54, '800 90px Syne', 'center', ev.accent, -1);
    ctx.restore();
    drawPill(ev.sub, W/2, H/2 + 150, 'center', ev.accent);
  } else if (ev.layout === 'hudleft') {
    drawLowerLeftScrim();
    drawLine(ev.top, 76, H - 252, '900 80px Unbounded', 'left', '#ffffff', 1);
    drawLine(ev.bot, 76, H - 176, '800 56px Syne', 'left', ev.accent, 1);
    drawPill(ev.sub, 76, H - 114, 'left', ev.accent);
  } else if (ev.layout === 'receipt') {
    const rw = 1480, rh = 420;
    const rx = (W - rw) / 2, ry = (H - rh) / 2;
    ctx.fillStyle = 'rgba(6, 9, 18, 0.88)';
    roundRect(rx, ry, rw, rh, 18);
    ctx.fill();
    ctx.strokeStyle = ev.accent;
    ctx.lineWidth = 3;
    ctx.stroke();
    drawLine(ev.top, W/2, ry + 118, '900 84px Unbounded', 'center', '#ffffff', 1);
    drawLine(ev.bot, W/2, ry + 216, '800 66px Syne', 'center', ev.accent, -1);
    drawPill(ev.sub, W/2, ry + 324, 'center', ev.accent);
  } else if (ev.layout === 'outro') {
    // Dark gradient backing for razor-sharp readability on CTA
    ctx.fillStyle = 'rgba(4, 7, 15, 0.72)';
    roundRect(170, H/2 - 225, W - 340, 450, 22);
    ctx.fill();
    ctx.strokeStyle = ev.accent || HUD_ACCENT;
    ctx.globalAlpha = alpha * 0.65;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.globalAlpha = alpha;
    drawLine(ev.top, W/2, H/2 - 102, '900 104px Unbounded', 'center', '#ffffff', 1);
    drawLine(ev.bot, W/2, H/2 + 8, '800 50px SpaceGrotesk', 'center', ev.accent, -1);
    drawPill(ev.sub, W/2, H/2 + 128, 'center', ev.accent);
  } else if (ev.layout === 'studio_outro') {
    // Classy, understated cinema-house closing slate for Open Creator Studio
    const fadeOut = Math.min(1, remT / 0.35);
    const localAlpha = Math.max(0, Math.min(1, Math.min(inP * 1.4, fadeOut)));
    ctx.globalAlpha = localAlpha;

    // Deep atmospheric velvet scrim
    const vg = ctx.createRadialGradient(W/2, H/2, 80, W/2, H/2, W * 0.65);
    vg.addColorStop(0, 'rgba(6, 9, 16, 0.84)');
    vg.addColorStop(1, 'rgba(3, 5, 10, 0.96)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, W, H);

    // Subtle hairline framing box
    const bx = 260, by = H/2 - 210, bw = W - 520, bh = 420;
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1.5;
    roundRect(bx, by, bw, bh, 20);
    ctx.stroke();

    // Minimal geometric emblem above title
    const ex = W/2, ey = by + 84, es = 26;
    ctx.save();
    ctx.strokeStyle = ev.accent || HUD_ACCENT;
    ctx.lineWidth = 2.4;
    roundRect(ex - es, ey - es, es * 2, es * 2, 16);
    ctx.stroke();
    ctx.fillStyle = ev.accent || HUD_ACCENT;
    ctx.beginPath();
    ctx.arc(ex, ey, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Kicker
    const kickerText = (ev.kicker || 'PRODUCED WITH OPEN CREATOR STUDIO').toUpperCase();
    ctx.font = fitFont(kickerText, '700 20px SpaceGrotesk', bw - 80);
    ctx.fillStyle = ev.accent || HUD_ACCENT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(kickerText, W/2, by + 150);

    // Main classy headline
    const headText = ev.top || 'OPEN CREATOR STUDIO';
    ctx.font = fitFont(headText, '800 58px Syne', bw - 80);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(headText, W/2, by + 226);

    // Refined subtitle
    const botText = ev.bot || 'All assets crafted 100% locally on Vulkan.';
    ctx.font = fitFont(botText, '500 28px SpaceGrotesk', bw - 80);
    ctx.fillStyle = 'rgba(240, 245, 255, 0.88)';
    ctx.fillText(botText, W/2, by + 292);

    // Subtle hairline divider + craft credit footer
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.beginPath();
    ctx.moveTo(W/2 - 260, by + 336);
    ctx.lineTo(W/2 + 260, by + 336);
    ctx.stroke();

    const subText = ev.sub || 'ACE-STEP 1.5 XL · Z-IMAGE-TURBO · WAN 2.2 5B · RIFE 60FPS · LOCAL DSP';
    ctx.font = fitFont(subText, '600 16px SpaceGrotesk', bw - 80);
    ctx.fillStyle = 'rgba(255,255,255,0.56)';
    ctx.fillText(subText, W/2, by + 372);
  }

  ctx.restore();
}

window.runStream = async () => {
  try {
    await Promise.all([
      document.fonts.load('900 100px Unbounded'),
      document.fonts.load('700 32px Unbounded'),
      document.fonts.load('800 80px Syne'),
      document.fonts.load('700 28px SpaceGrotesk'),
      document.fonts.load('500 28px SpaceGrotesk')
    ]);
  } catch {
    // ignore missing custom font files and continue with system fallback
  }
  await document.fonts.ready;
  const meta = await (await fetch('/meta.json')).json();
  const { telemetry, titles, totalFrames } = meta;
  const { rms, sub, kick, mid, air, waveforms } = telemetry;

  // Send batched binary RGBA frames to minimize HTTP round-trip latency
  const BATCH = ${OVERLAY_BATCH};
  const frameBytes = OV_W * OV_H * 4;
  const batchBuf = new Uint8Array(frameBytes * BATCH);
  let batchCount = 0;

  async function flushBatch() {
    if (batchCount === 0) return;
    const view = batchCount === BATCH ? batchBuf : batchBuf.subarray(0, batchCount * frameBytes);
    await fetch('/batch?n=' + batchCount, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: view
    });
    batchCount = 0;
  }

  for (let f = 0; f < totalFrames; f++) {
    const t = f / FPS;
    const beat = t * (BPM / 60);
    const idx = Math.min(f, rms.length - 1);
    const dropActive = t >= DROP_SEC;

    ctx.clearRect(0, 0, W, H);
    drawRegistrationMarks(sub[idx] || 0, beat, kick[idx] || 0);
    drawTopHud(t, rms[idx] || 0, sub[idx] || 0, kick[idx] || 0, beat);
    drawOscilloscope(waveforms[idx] || [], sub[idx] || 0, kick[idx] || 0, (mid && mid[idx]) || 0, air[idx] || 0, dropActive);

    for (const ev of titles) {
      if (t >= ev.t0 && t <= ev.t1) {
        drawTitle(ev, t, sub[idx] || 0, kick[idx] || 0);
        break;
      }
    }

    const img = ctx.getImageData(0, 0, OV_W, OV_H);
    batchBuf.set(img.data, batchCount * frameBytes);
    batchCount++;
    if (batchCount === BATCH) {
      await flushBatch();
    }
  }
  await flushBatch();
  return totalFrames;
};
</script>
</body>
</html>`;

	const metaPayload = JSON.stringify({
		totalFrames: TOTAL_FRAMES,
		telemetry,
		titles: manifest.titleEvents ?? []
	});

	let receivedFrames = 0;
	const server = http.createServer((req, res) => {
		if (req.method === 'GET' && req.url === '/') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(overlayHtml);
			return;
		}
		if (req.method === 'GET' && req.url === '/meta.json') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(metaPayload);
			return;
		}
		if (req.method === 'GET' && req.url?.startsWith('/fonts/')) {
			const fname = req.url.slice('/fonts/'.length).replace(/[^a-zA-Z0-9._-]/g, '');
			const fpath = join(FONTS_DIR, fname);
			if (existsSync(fpath)) {
				res.writeHead(200, { 'content-type': 'font/ttf' });
				createReadStream(fpath).pipe(res);
			} else {
				res.writeHead(404);
				res.end();
			}
			return;
		}
		if (req.method === 'POST' && req.url?.startsWith('/batch')) {
			const urlObj = new URL(req.url, 'http://127.0.0.1');
			const n = Number(urlObj.searchParams.get('n') || '1');
			// Direct zero-concat streaming into FFmpeg stdin with backpressure!
			req.on('data', (chunk) => {
				if (ffmpegStdinClosed || ffmpegChild.stdin.destroyed || ffmpegChild.stdin.writableEnded) return;
				if (!ffmpegChild.stdin.write(chunk)) {
					req.pause();
					ffmpegChild.stdin.once('drain', () => req.resume());
				}
			});
			req.on('end', () => {
				receivedFrames += n;
				if (receivedFrames % 480 === 0 || receivedFrames >= TOTAL_FRAMES) {
					console.log(
						`[v5] Streamed ${receivedFrames}/${TOTAL_FRAMES} ${OV_WIDTH}x${OV_HEIGHT}@${OVERLAY_FPS}fps RGBA frames...`
					);
				}
				res.writeHead(200);
				res.end('ok');
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;

	const resolvedChromeExecutable = [
		process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Chromium.app/Contents/MacOS/Chromium',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/google-chrome',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser'
	].find((p) => p && existsSync(p));

	const browser = await chromium.launch({
		...(resolvedChromeExecutable ? { executablePath: resolvedChromeExecutable } : {}),
		headless: true,
		args: ['--no-sandbox', '--disable-gpu-sandbox', '--use-gl=angle', '--use-angle=swiftshader-webgl']
	});

	const tOverlay = performance.now();
	let overlayStreamSec = 0;
	try {
		const page = await browser.newPage({ viewport: { width: OV_WIDTH, height: OV_HEIGHT } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
		await page.evaluate(() => window.runStream());
		overlayStreamSec = (performance.now() - tOverlay) / 1000;
		console.log(
			`[v5] Chromium V5 batched stream (${OV_WIDTH}x${OV_HEIGHT}, batch=${OVERLAY_BATCH}) finished ${TOTAL_FRAMES} frames in ${overlayStreamSec.toFixed(1)}s!`
		);
	} finally {
		await browser.close();
		server.close();
		ffmpegChild.stdin.end();
	}

	await ffmpegExitPromise;

	// Export X-optimized copy (<45 MB)
	runFfmpeg(
		[
			'-i',
			OUT_MASTER,
			'-c:v',
			'libx264',
			'-profile:v',
			'high',
			'-level',
			'4.2',
			'-preset',
			'medium',
			'-crf',
			'21',
			'-maxrate',
			'9.5M',
			'-bufsize',
			'19M',
			'-pix_fmt',
			'yuv420p',
			'-color_primaries',
			'bt709',
			'-color_trc',
			'bt709',
			'-colorspace',
			'bt709',
			'-color_range',
			'tv',
			'-c:a',
			'copy',
			'-movflags',
			'+faststart+write_colr',
			OUT_SOCIAL_X
		],
		'Exporting X-optimized social master (<45 MB)'
	);

	// Optional web-streaming copy (<8 MB, 1080p30 BT.709 faststart for Cloudflare Workers)
	if (OUT_WEB) {
		mkdirSync(dirname(OUT_WEB), { recursive: true });
		const webMaxrate = manifest.webMaxrate ?? '1.7M';
		const webBufsize = manifest.webBufsize ?? '3.4M';
		runFfmpeg(
			[
				'-i',
				OUT_MASTER,
				'-r',
				String(Math.min(30, FPS)),
				'-c:v',
				'libx264',
				'-profile:v',
				'high',
				'-level',
				'4.1',
				'-preset',
				'slow',
				'-crf',
				'24',
				'-maxrate',
				webMaxrate,
				'-bufsize',
				webBufsize,
				'-pix_fmt',
				'yuv420p',
				'-color_primaries',
				'bt709',
				'-color_trc',
				'bt709',
				'-colorspace',
				'bt709',
				'-color_range',
				'tv',
				'-c:a',
				'aac',
				'-b:a',
				'128k',
				'-ar',
				'48000',
				'-ac',
				'2',
				'-movflags',
				'+faststart+write_colr',
				OUT_WEB
			],
			'Exporting compact web-streaming master (<8 MB BT.709 faststart)'
		);
	}

	// Render 3x3 Visual QA Contact Sheet (explicit timestamp sampling so panel 9 lands squarely on studio_outro)
	const studioOutroEv = (manifest.titleEvents ?? []).find((e) => e?.layout === 'studio_outro');
	const csStart = Math.max(0.2, TOTAL * 0.04);
	let csEnd = Math.max(csStart + 0.8, TOTAL - 1.0);
	if (studioOutroEv) {
		const desiredEnd = Math.max(csStart + 0.8, TOTAL - 1.45);
		const safeMin = (studioOutroEv.t0 ?? TOTAL - 3.0) + 0.65;
		const safeMax = Math.max(safeMin, (studioOutroEv.t1 ?? TOTAL - 0.05) - 0.65);
		csEnd = Math.min(safeMax, Math.max(safeMin, desiredEnd));
	}
	const csTimes = Array.from({ length: 9 }, (_, i) =>
		Number((csStart + ((csEnd - csStart) * i) / 8).toFixed(3))
	);
	const csInputs = [];
	const csScaleParts = [];
	for (let i = 0; i < csTimes.length; i++) {
		csInputs.push('-ss', csTimes[i].toFixed(3), '-i', OUT_MASTER);
		csScaleParts.push(`[${i}:v]scale=640:360[c${i}]`);
	}
	const csFilter = `${csScaleParts.join(';')};[c0][c1][c2][c3][c4][c5][c6][c7][c8]xstack=inputs=9:layout=0_0|640_0|1280_0|0_360|640_360|1280_360|0_720|640_720|1280_720[grid]`;
	runFfmpeg(
		[...csInputs, '-filter_complex', csFilter, '-map', '[grid]', '-frames:v', '1', OUT_CONTACT],
		`Generating 3x3 visual QA contact sheet (${csTimes[0].toFixed(2)}s..${csTimes[8].toFixed(2)}s${studioOutroEv ? ', panel 9 = studio_outro' : ''})`
	);

	// Optional auto-register rendered film + assets in Studio DB
	if (manifest.autoRegisterStudio === true) {
		const registrarPath = resolve(dirname(fileURLToPath(import.meta.url)), 'register-studio-film.mjs');
		if (existsSync(registrarPath)) {
			try {
				const { registerManifestInStudio } = await import(pathToFileURL(registrarPath).href);
				const reg = await registerManifestInStudio(args.manifest);
				console.log(
					`[v5] Auto-registered in Studio DB: set=${reg.setId} chapters=${reg.chapters} receipts+=${reg.receiptsAdded} assets+=${reg.assetsAdded}`
				);
			} catch (regErr) {
				console.warn(`[v5] Studio auto-register warning: ${regErr?.message || regErr}`);
			}
		} else {
			console.warn('[v5] Studio auto-register skipped: register-studio-film.mjs not present in scripts/.');
		}
	}

	const masterMb = (statSync(OUT_MASTER).size / (1024 * 1024)).toFixed(1);
	const xMb = (statSync(OUT_SOCIAL_X).size / (1024 * 1024)).toFixed(1);
	const webMb = OUT_WEB && existsSync(OUT_WEB) ? (statSync(OUT_WEB).size / (1024 * 1024)).toFixed(1) : null;
	console.log(`\n[v5] === RENDER COMPLETE ===`);
	console.log(`[v5] Archival Master : ${OUT_MASTER} (${masterMb} MB)`);
	console.log(`[v5] X Launch Cut    : ${OUT_SOCIAL_X} (${xMb} MB)`);
	if (webMb) console.log(`[v5] Web Master      : ${OUT_WEB} (${webMb} MB)`);
	console.log(`[v5] Contact Sheet   : ${OUT_CONTACT}`);
	console.log(
		`[v5] Overlay Stream  : ${overlayStreamSec.toFixed(1)}s (${OV_WIDTH}x${OV_HEIGHT}, batch=${OVERLAY_BATCH}, theme=${activeThemeKey ?? 'default'})`
	);
	console.log(`[v5] Loudness        : ${finalLufs.lufs.toFixed(2)} LUFS / ${finalLufs.tp.toFixed(2)} dBFS`);
} finally {
	rmSync(SCRATCH, { recursive: true, force: true });
}
