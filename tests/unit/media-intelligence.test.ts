// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
	analyzeMediaIntelligence,
	analyzeMonoPcmEnergyAndBpm,
	buildSonicDspVector,
	CONTEXTUAL_INTELLIGENCE_SCHEMA,
	cosineSimilarity,
	DEFAULT_WHISPER_MAX_DURATION_SEC,
	embedTextLocal,
	generateKeyframeContactSheet,
	parseBlackIntervals,
	parseLoudnormJson,
	parseSignalStatsOutput,
	parseSilenceIntervals,
	readCachedMediaIntelligence,
	readIntelligenceSidecarSync,
	reciprocalRankFusion,
	resolveMediaAnalysisPaths,
	resolveOnnxModelDir,
	resolveWhisperCapabilities,
	sanitizeWhisperSegments,
	SONIC_DSP_DIM,
	synthesizeDirectorDossier,
	transcribeWithLocalWhisper
} from '@open-creator-studio/media-intelligence';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ocs-mi-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('@open-creator-studio/media-intelligence', () => {
	it('resolves whisper binary and model paths across Linux XDG, PATH, macOS, and Windows', () => {
		const root = makeTempDir();
		const home = join(root, 'home');
		const xdgData = join(root, 'xdg-data');
		const binDir = join(root, 'bin');
		const explicitBin = join(root, 'custom-whisper-cli');
		mkdirSync(binDir, { recursive: true });
		mkdirSync(join(xdgData, 'open-creator-studio', 'models', 'whisper'), { recursive: true });
		writeFileSync(explicitBin, '#!/bin/sh\nexit 0\n');
		const pathBin = join(binDir, 'whisper-cli');
		writeFileSync(pathBin, '#!/bin/sh\nexit 0\n');
		const modelFile = join(xdgData, 'open-creator-studio', 'models', 'whisper', 'ggml-small.bin');
		writeFileSync(modelFile, 'ggml-stub');

		const fromEnv = resolveWhisperCapabilities({
			platform: 'linux',
			homeDir: home,
			env: { WHISPER_CLI_PATH: explicitBin, XDG_DATA_HOME: xdgData, PATH: binDir }
		});
		expect(fromEnv.whisperBin).toBe(explicitBin);
		expect(fromEnv.modelPath).toBe(modelFile);
		expect(fromEnv.modelName).toBe('whisper-small');

		const fromPath = resolveWhisperCapabilities({
			platform: 'linux',
			homeDir: home,
			env: { XDG_DATA_HOME: xdgData, PATH: `${binDir}${delimiter}/usr/bin` }
		});
		expect(fromPath.whisperBin).toBe(pathBin);

		const linuxOnnx = resolveOnnxModelDir(undefined, {
			platform: 'linux',
			homeDir: home,
			env: { XDG_DATA_HOME: xdgData }
		});
		expect(linuxOnnx).toBe(join(xdgData, 'open-creator-studio', 'models', 'onnx'));

		const macOnnx = resolveOnnxModelDir(undefined, {
			platform: 'darwin',
			homeDir: home,
			env: {}
		});
		expect(macOnnx).toBe(join(home, 'Library', 'Application Support', 'Open Creator Studio', 'models', 'onnx'));

		const winOnnx = resolveOnnxModelDir(undefined, {
			platform: 'win32',
			homeDir: home,
			env: { LOCALAPPDATA: join(root, 'AppData', 'Local') }
		});
		expect(winOnnx).toBe(join(root, 'AppData', 'Local', 'Open Creator Studio', 'models', 'onnx'));
	});

	it('sanitizes Whisper stage directions and hallucination loops in EN and ES', () => {
		const res = sanitizeWhisperSegments([
			{ startSec: 0, endSec: 2, text: '[BLANK_AUDIO] (upbeat electronic music)' },
			{ startSec: 2, endSec: 5, text: 'Welcome to orbital mechanics 101.' },
			{ startSec: 5, endSec: 8, text: '(música ambiental) Bienvenidos al laboratorio.' },
			{ startSec: 8, endSec: 10, text: 'hello world hello world hello world hello world hello world' },
			{ startSec: 10, endSec: 12, text: 'Repeat loop' },
			{ startSec: 12, endSec: 14, text: 'Repeat loop' },
			{ startSec: 14, endSec: 16, text: 'Repeat loop' },
			{ startSec: 16, endSec: 18, text: 'Repeat loop' }
		]);

		expect(res.segments.length).toBe(5);
		expect(res.text).toContain('Welcome to orbital mechanics 101.');
		expect(res.text).toContain('Bienvenidos al laboratorio.');
		expect(res.text).not.toContain('BLANK_AUDIO');
		expect(res.text).not.toContain('música ambiental');
		expect(res.wordCount).toBeGreaterThan(8);
	});

	it('invokes whisper-cli with -l auto and default 1200s maxDurationSec', async () => {
		const root = makeTempDir();
		const fakeMedia = join(root, 'clip.mp4');
		const fakeWhisper = join(root, 'whisper-cli');
		const fakeModel = join(root, 'ggml-small.bin');
		writeFileSync(fakeMedia, 'mp4');
		writeFileSync(fakeWhisper, 'bin');
		writeFileSync(fakeModel, 'model');

		expect(DEFAULT_WHISPER_MAX_DURATION_SEC).toBe(1200);

		const recordedCalls: Array<{ bin: string; args: readonly string[] }> = [];
		const result = await transcribeWithLocalWhisper({
			filePath: fakeMedia,
			scratchDir: join(root, 'scratch'),
			hasAudio: true,
			whisperBin: fakeWhisper,
			modelPath: fakeModel,
			runExec: async (bin, args) => {
				recordedCalls.push({ bin, args });
				if (bin === fakeWhisper) {
					const ofIdx = args.indexOf('-of');
					const outPrefix = args[ofIdx + 1];
					writeFileSync(
						`${outPrefix}.json`,
						JSON.stringify({
							result: { language: 'es' },
							transcription: [
								{ offsets: { from: 0, to: 3500 }, text: 'La misión Apolo cambió la historia.' }
							]
						})
					);
				} else {
					const wavPath = args[args.length - 1];
					writeFileSync(wavPath, 'RIFF');
				}
			}
		});

		expect(result).not.toBeNull();
		expect(result?.language).toBe('es');
		expect(result?.text).toContain('La misión Apolo');
		expect(recordedCalls[0]?.args).toContain('1200');
		expect(recordedCalls[1]?.args).toContain('-l');
		expect(recordedCalls[1]?.args).toContain('auto');
	});

	it('parses FFmpeg 4-pass outputs, computes 16d DSP vector, and writes SHA-256 disk sidecar', async () => {
		const root = makeTempDir();
		const artifactRoot = join(root, 'artifacts');
		const sha256 = 'a'.repeat(64);

		// Generate 10s of 8kHz mono float32 PCM with rhythmic 120 BPM pulses
		const sampleRate = 8000;
		const totalSamples = sampleRate * 10;
		const pcm = Buffer.alloc(totalSamples * 4);
		for (let i = 0; i < totalSamples; i++) {
			const beatPos = (i % (sampleRate / 2)) / sampleRate;
			const amp = beatPos < 0.08 ? 0.45 : 0.04;
			pcm.writeFloatLE(Math.sin(i * 0.25) * amp, i * 4);
		}

		const pcmStats = analyzeMonoPcmEnergyAndBpm(pcm, sampleRate);
		expect(pcmStats.energy).toBeGreaterThan(0);
		expect(pcmStats.bpm).not.toBeNull();

		const audioStderr = [
			'[silencedetect @ 0x1] silence_start: 0.0',
			'[silencedetect @ 0x1] silence_end: 0.9 | silence_duration: 0.9',
			'{ "input_i": "-16.5", "input_tp": "-1.2", "input_lra": "13.4" }'
		].join('\n');
		const videoStderr = '[blackdetect @ 0x1] black_start:0 black_end:0.6 black_duration:0.6';
		const signalStdout = [
			'lavfi.signalstats.YAVG=58',
			'lavfi.signalstats.UAVG=136',
			'lavfi.signalstats.VAVG=118',
			'lavfi.signalstats.SATAVG=42',
			'lavfi.signalstats.YDIF=28',
			'lavfi.signalstats.YAVG=62',
			'lavfi.signalstats.UAVG=135',
			'lavfi.signalstats.VAVG=120',
			'lavfi.signalstats.SATAVG=45',
			'lavfi.signalstats.YDIF=6'
		].join('\n');

		expect(parseSilenceIntervals(audioStderr, 60).length).toBe(1);
		expect(parseBlackIntervals(videoStderr).length).toBe(1);
		expect(parseLoudnormJson(audioStderr).integratedLufs).toBe(-16.5);
		expect(parseSignalStatsOutput(signalStdout, 60)?.dominantPalette).toBe('cool_cyan');

		const record = await analyzeMediaIntelligence({
			filePath: join(root, 'apollo.mp4'),
			sha256,
			durationSeconds: 60,
			artifactRoot,
			metadataText: 'Apollo 11 moon orbit documentary archive',
			runText: async (args) => {
				const joined = args.join(' ');
				if (joined.includes('silencedetect')) return { stdout: '', stderr: audioStderr };
				if (joined.includes('blackdetect')) return { stdout: '', stderr: videoStderr };
				return { stdout: signalStdout, stderr: '' };
			},
			runBuffer: async () => pcm
		});

		expect(record.schema).toBe(CONTEXTUAL_INTELLIGENCE_SCHEMA);
		expect(record.visualAnalysisVersion).toBe(2);
		expect(['spoken_narrative', 'balanced_vocal']).toContain(record.speechVsMusicHint);
		expect(record.themes).toContain('space_exploration');

		// Non-rhythmic speech-like LRA >= 11 with zero BPM confidence produces spoken_narrative
		const speechRecord = await analyzeMediaIntelligence({
			filePath: join(root, 'apollo-speech.mp4'),
			sha256: 'c'.repeat(64),
			durationSeconds: 60,
			artifactRoot,
			metadataText: 'Apollo 11 oral history',
			runText: async (args) => {
				const joined = args.join(' ');
				if (joined.includes('silencedetect')) return { stdout: '', stderr: audioStderr };
				if (joined.includes('blackdetect')) return { stdout: '', stderr: videoStderr };
				return { stdout: signalStdout, stderr: '' };
			},
			runBuffer: async () => Buffer.alloc(sampleRate * 4 * 4)
		});
		expect(speechRecord.speechVsMusicHint).toBe('spoken_narrative');

		const paths = resolveMediaAnalysisPaths(artifactRoot, sha256);
		expect(existsSync(paths.intelligenceJsonPath)).toBe(true);
		const diskCached = await readCachedMediaIntelligence(artifactRoot, sha256);
		expect(diskCached?.sha256).toBe(sha256);
		expect(readIntelligenceSidecarSync(artifactRoot, sha256)?.dominantPalette).toBe('cool_cyan');

		const dspVec = buildSonicDspVector(record, 85);
		expect(dspVec.length).toBe(SONIC_DSP_DIM);
		const norm = Math.sqrt(Array.from(dspVec).reduce((s, v) => s + v * v, 0));
		expect(norm).toBeCloseTo(1, 4);
	});

	it('normalizes 3x3 keyframe contact sheet to 1440x810 JPEG via sharp', async () => {
		const root = makeTempDir();
		const artifactRoot = join(root, 'artifacts');
		const sha256 = 'b'.repeat(64);
		const dummyImg = await sharp({
			create: { width: 960, height: 540, channels: 3, background: { r: 24, g: 48, b: 96 } }
		})
			.jpeg()
			.toBuffer();

		const sheetPath = await generateKeyframeContactSheet({
			filePath: join(root, 'video.mp4'),
			sha256,
			durationSeconds: 45,
			artifactRoot,
			runFfmpeg: async (args) => {
				const out = String(args[args.length - 1]);
				writeFileSync(out, dummyImg);
			}
		});

		expect(sheetPath).toBe(resolveMediaAnalysisPaths(artifactRoot, sha256).contactSheetPath);
		expect(existsSync(sheetPath!)).toBe(true);
		const meta = await sharp(sheetPath!).metadata();
		expect(meta.width).toBe(1440);
		expect(meta.height).toBe(810);
		expect(meta.format).toBe('jpeg');
	});

	it('synthesizes deterministic_v2 dossier, supports vision_llm_v3 hook, and fuses hybrid RRF ranks', async () => {
		const dossier = await synthesizeDirectorDossier({
			title: 'Orbital Telemetry 1969',
			creatorName: 'NASA Archive',
			durationSeconds: 180,
			intelligence: null,
			transcript: {
				text: 'Spacecraft orbit moon telemetry check confirmed.',
				language: 'en',
				wordCount: 6,
				model: 'whisper-small',
				segments: [{ startSec: 5, endSec: 12, text: 'Spacecraft orbit moon telemetry check confirmed.' }]
			}
		});
		expect(dossier.tier).toBe('deterministic_v2');
		expect(dossier.visualMotifs).toContain('cosmic_space');

		const upgraded = await synthesizeDirectorDossier(
			{
				title: 'Orbital Telemetry 1969',
				intelligence: null,
				transcript: null
			},
			{
				visionLlmHook: async (_in, draft) => ({
					oneLinePitch: `${draft.oneLinePitch} [vision-enriched]`
				})
			}
		);
		expect(upgraded.tier).toBe('vision_llm_v3');
		expect(upgraded.oneLinePitch).toContain('[vision-enriched]');

		const qEmb = await embedTextLocal('orbital moon telemetry', 'query');
		const d1Emb = await embedTextLocal('orbital moon telemetry apollo', 'passage');
		const d2Emb = await embedTextLocal('deep coral ocean reef', 'passage');
		expect(qEmb.vector.length).toBe(384);
		expect(cosineSimilarity(qEmb.vector, d1Emb.vector)).toBeGreaterThan(
			cosineSimilarity(qEmb.vector, d2Emb.vector)
		);

		const fused = await reciprocalRankFusion(
			[
				{
					id: 'seg-1',
					item: { title: 'Apollo' },
					passage: 'orbital moon telemetry apollo',
					lexicalRank: 1,
					textCosine: cosineSimilarity(qEmb.vector, d1Emb.vector),
					visualCosine: 0.72,
					dspCosine: 0.85
				},
				{
					id: 'seg-2',
					item: { title: 'Ocean' },
					passage: 'deep coral ocean reef',
					lexicalRank: null,
					textCosine: cosineSimilarity(qEmb.vector, d2Emb.vector),
					visualCosine: 0.1,
					dspCosine: 0.2
				}
			],
			{ query: 'orbital moon telemetry', rerank: true }
		);

		expect(fused[0]?.id).toBe('seg-1');
		expect(fused[0]?.scores.reranker).not.toBeNull();
	});
});
