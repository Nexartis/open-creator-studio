// SPDX-License-Identifier: MIT
// Local-first multimodal ONNX runtime (`@huggingface/transformers` lazy optional import)
// with deterministic offline fallback embeddings and 16-dim Sonic/Pacing DSP vectors.

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MediaIntelligenceRecord } from './contracts.ts';
import { resolveOnnxModelDir } from './paths.ts';

export const NEURAL_TEXT_MODEL_ID = 'Xenova/multilingual-e5-small';
export const NEURAL_TEXT_DIM = 384;
export const VISUAL_CLIP_MODEL_ID = 'Xenova/clip-vit-base-patch32';
export const VISUAL_CLIP_DIM = 512;
export const RERANKER_MODEL_ID = 'Xenova/ms-marco-MiniLM-L-6-v2';
export const SONIC_DSP_MODEL_ID = 'dsp-sonic-pacing-v2';
export const SONIC_DSP_DIM = 16;

export interface LocalModelRuntimeOptions {
	modelDir?: string;
	allowDownload?: boolean;
}

export interface TextEmbeddingResult {
	modelId: string;
	dim: number;
	vector: Float32Array;
	neural: boolean;
}

export interface VisualEmbeddingResult {
	modelId: string;
	dim: number;
	vector: Float32Array;
}

export interface RerankResult {
	modelId: string;
	scores: number[];
	neural: boolean;
}

export interface SonicDspInput {
	bpm?: number | null;
	integratedLufs?: number | null;
	loudnessRangeLu?: number | null;
	energy?: number | null;
	energyBand?: string | null;
	cutsPerMinute?: number | null;
	averageLuminance?: number | null;
	averageSaturation?: number | null;
	averageMotionDelta?: number | null;
	speechVsMusicHint?: string | null;
	durationSeconds?: number | null;
	transcriptWordCount?: number;
	tailDecayDb?: number | null;
	visualTone?: string | null;
	colorSaturation?: string | null;
	dominantPalette?: string | null;
	visualPacing?: string | null;
}

export function l2Normalize(vec: Float32Array): Float32Array {
	let normSq = 0;
	for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
	const norm = Math.sqrt(normSq);
	if (norm > 1e-12) {
		const out = new Float32Array(vec.length);
		for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
		return out;
	}
	return new Float32Array(vec);
}

export function float32ToBuffer(vec: Float32Array): Buffer {
	return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bufferToFloat32(buf: Buffer | Uint8Array): Float32Array {
	const copy = Buffer.from(buf);
	return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

export function dotSimilarity(a: Float32Array, b: Float32Array): number {
	const len = Math.min(a.length, b.length);
	let dot = 0;
	for (let i = 0; i < len; i++) dot += a[i] * b[i];
	return Number.isFinite(dot) ? dot : 0;
}

/** Deterministic offline fallback embedding (384-dim) when ONNX weights or transformers are unavailable. */
export function fallbackHashEmbed(text: string, dim = NEURAL_TEXT_DIM): Float32Array {
	const vec = new Float32Array(dim);
	const clean = text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}@#_\s]+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!clean) return vec;
	const tokens = clean.split(' ').filter((t) => t.length >= 2);
	for (const tok of tokens) {
		const grams = [tok];
		if (tok.length >= 4) {
			for (let i = 0; i <= tok.length - 3; i++) {
				grams.push(tok.slice(i, i + 3));
			}
		}
		for (const g of grams) {
			let h = 2166136261;
			for (let i = 0; i < g.length; i++) {
				h ^= g.charCodeAt(i);
				h = Math.imul(h, 16777619);
			}
			const idx = (h >>> 0) % dim;
			vec[idx] += (h & 1) === 0 ? 1 : -1;
		}
	}
	return l2Normalize(vec);
}

/** Build a 16-dim L2-normalized Sonic & Visual Pacing feature vector (`dsp-sonic-pacing-v2`). */
export function buildSonicDspVector(
	record: SonicDspInput | MediaIntelligenceRecord,
	transcriptWordCount = 0
): Float32Array {
	const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
	const bpm = record.bpm !== null && record.bpm !== undefined ? clamp01((record.bpm - 60) / 120) : 0.45;
	const lufs =
		record.integratedLufs !== null && record.integratedLufs !== undefined
			? clamp01((record.integratedLufs + 32) / 26)
			: 0.5;
	const lra =
		record.loudnessRangeLu !== null && record.loudnessRangeLu !== undefined
			? clamp01(record.loudnessRangeLu / 20)
			: 0.35;
	const energy =
		record.energy !== null && record.energy !== undefined
			? clamp01(record.energy)
			: record.energyBand === 'high'
				? 0.88
				: record.energyBand === 'upbeat'
					? 0.68
					: record.energyBand === 'mid'
						? 0.48
						: 0.24;
	const cutsPerMin =
		record.cutsPerMinute !== null && record.cutsPerMinute !== undefined
			? clamp01(record.cutsPerMinute / 45)
			: 0.35;
	const luminance =
		record.averageLuminance !== null && record.averageLuminance !== undefined
			? clamp01(record.averageLuminance > 1 ? record.averageLuminance / 255 : record.averageLuminance)
			: 0.45;
	const saturation =
		record.averageSaturation !== null && record.averageSaturation !== undefined
			? clamp01(record.averageSaturation > 1 ? record.averageSaturation / 255 : record.averageSaturation)
			: 0.45;
	const motion =
		record.averageMotionDelta !== null && record.averageMotionDelta !== undefined
			? clamp01(record.averageMotionDelta / 45)
			: 0.35;
	const speechWeight =
		record.speechVsMusicHint === 'spoken_narrative'
			? 0.92
			: record.speechVsMusicHint === 'balanced_vocal'
				? 0.55
				: 0.2;
	const words = 'transcriptWordCount' in record ? (record.transcriptWordCount ?? transcriptWordCount) : transcriptWordCount;
	const effectiveAudioSec =
		record.durationSeconds && record.durationSeconds > 10 ? Math.min(record.durationSeconds, 1200) : 0;
	const lyricDensity =
		effectiveAudioSec > 0 ? clamp01(words / effectiveAudioSec / 3.5) : 0.25;
	const tailDecay =
		record.tailDecayDb !== null && record.tailDecayDb !== undefined
			? clamp01((record.tailDecayDb + 20) / 30)
			: 0.5;
	const isNoir = record.visualTone === 'noir_dark' ? 1 : record.visualTone === 'moody_twilight' ? 0.65 : 0.15;
	const isVivid =
		record.visualTone === 'vivid_bright' || record.colorSaturation === 'neon_vivid'
			? 1
			: record.colorSaturation === 'rich'
				? 0.7
				: 0.2;
	const isNeon =
		record.dominantPalette === 'neon_magenta' || record.dominantPalette === 'cool_cyan' ? 0.95 : 0.15;
	const isWarm =
		record.dominantPalette === 'warm_amber' || record.dominantPalette === 'golden_earth' ? 0.95 : 0.15;
	const isFastPacing =
		record.visualPacing === 'frenetic'
			? 1
			: record.visualPacing === 'kinetic'
				? 0.8
				: record.visualPacing === 'measured'
					? 0.5
					: 0.2;

	return l2Normalize(
		new Float32Array([
			bpm * 1.4,
			lufs * 0.9,
			lra * 0.7,
			energy * 1.5,
			cutsPerMin * 1.1,
			luminance * 1.0,
			saturation * 1.0,
			motion * 1.2,
			speechWeight * 0.8,
			lyricDensity * 0.7,
			tailDecay * 0.6,
			isNoir * 1.1,
			isVivid * 1.0,
			isNeon * 1.1,
			isWarm * 1.0,
			isFastPacing * 1.1
		])
	);
}

type FeatureExtractor = (
	input: string,
	options: { pooling: 'mean'; normalize: true }
) => Promise<{ data: Float32Array | number[] }>;

interface ClipRawImageCtor {
	read: (path: string) => Promise<unknown>;
	new (data: Uint8ClampedArray, width: number, height: number, channels: 3): unknown;
}

interface ClipBundle {
	processor: (img: unknown) => Promise<Record<string, unknown>>;
	tokenizer: (texts: string[], opts: Record<string, unknown>) => Record<string, unknown>;
	model: (inputs: Record<string, unknown>) => Promise<{
		image_embeds?: { data: Float32Array | number[] };
		text_embeds?: { data: Float32Array | number[] };
	}>;
	RawImage: ClipRawImageCtor;
	dummyImageInputs: Record<string, unknown>;
	dummyTextInputs: Record<string, unknown>;
}

interface RerankBundle {
	tokenizer: (queries: string[], opts: Record<string, unknown>) => Record<string, unknown>;
	model: (inputs: Record<string, unknown>) => Promise<{ logits: { data: Float32Array | number[] } }>;
}

let textPipePromise: Promise<FeatureExtractor> | null = null;
let clipBundlePromise: Promise<ClipBundle> | null = null;
let rerankBundlePromise: Promise<RerankBundle> | null = null;

function isTestOfflineMode(options?: LocalModelRuntimeOptions): boolean {
	if (options?.allowDownload === false) return true;
	if (process.env.VITEST === 'true' && process.env.OPEN_CREATOR_ENABLE_ONNX_IN_TESTS !== '1') {
		return true;
	}
	return false;
}

async function importTransformers() {
	// Optional dependency: lazily imported so offline/minimal installs never fail at startup.
	const moduleName = '@huggingface/transformers';
	return (await import(/* @vite-ignore */ moduleName)) as Record<string, unknown>;
}

async function configureTransformersEnv(options?: LocalModelRuntimeOptions) {
	const tf = await importTransformers();
	const modelDir = resolveOnnxModelDir(options?.modelDir);
	mkdirSync(modelDir, { recursive: true });
	const envObj = tf.env as Record<string, unknown> | undefined;
	if (envObj) {
		envObj.cacheDir = modelDir;
		envObj.localModelPath = modelDir;
		envObj.allowLocalModels = true;
		envObj.allowRemoteModels = options?.allowDownload !== false;
	}
	return { tf, modelDir };
}

async function getTextEmbedder(options?: LocalModelRuntimeOptions): Promise<FeatureExtractor> {
	if (!textPipePromise) {
		textPipePromise = (async () => {
			const { tf } = await configureTransformersEnv(options);
			const pipelineFn = tf.pipeline as (
				task: string,
				model: string,
				opts: Record<string, unknown>
			) => Promise<unknown>;
			const pipe = await pipelineFn('feature-extraction', NEURAL_TEXT_MODEL_ID, {
				dtype: 'q8',
				local_files_only: options?.allowDownload === false
			});
			return pipe as FeatureExtractor;
		})().catch((err) => {
			textPipePromise = null;
			throw err;
		});
	}
	return textPipePromise;
}

async function getClipBundle(options?: LocalModelRuntimeOptions): Promise<ClipBundle> {
	if (!clipBundlePromise) {
		clipBundlePromise = (async () => {
			const { tf } = await configureTransformersEnv(options);
			const localOnly = options?.allowDownload === false;
			const AutoProcessor = tf.AutoProcessor as {
				from_pretrained: (id: string, opts: Record<string, unknown>) => Promise<unknown>;
			};
			const AutoTokenizer = tf.AutoTokenizer as {
				from_pretrained: (id: string, opts: Record<string, unknown>) => Promise<unknown>;
			};
			const AutoModel = tf.AutoModel as {
				from_pretrained: (id: string, opts: Record<string, unknown>) => Promise<unknown>;
			};
			const [processor, tokenizer, model] = await Promise.all([
				AutoProcessor.from_pretrained(VISUAL_CLIP_MODEL_ID, { local_files_only: localOnly }),
				AutoTokenizer.from_pretrained(VISUAL_CLIP_MODEL_ID, { local_files_only: localOnly }),
				AutoModel.from_pretrained(VISUAL_CLIP_MODEL_ID, { dtype: 'q8', local_files_only: localOnly })
			]);
			const RawImgCtor = tf.RawImage as ClipRawImageCtor;
			const procFn = processor as ClipBundle['processor'];
			const tokFn = tokenizer as ClipBundle['tokenizer'];
			const dummyImg = new RawImgCtor(
				new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
				2,
				2,
				3
			);
			const dummyImageInputs = await procFn(dummyImg);
			const dummyTextInputs = tokFn(['video frame'], { padding: true, truncation: true });
			return {
				processor: procFn,
				tokenizer: tokFn,
				model: model as ClipBundle['model'],
				RawImage: RawImgCtor,
				dummyImageInputs,
				dummyTextInputs
			};
		})().catch((err) => {
			clipBundlePromise = null;
			throw err;
		});
	}
	return clipBundlePromise;
}

async function getRerankerBundle(options?: LocalModelRuntimeOptions): Promise<RerankBundle> {
	if (!rerankBundlePromise) {
		rerankBundlePromise = (async () => {
			const { tf } = await configureTransformersEnv(options);
			const localOnly = options?.allowDownload === false;
			const AutoTokenizer = tf.AutoTokenizer as {
				from_pretrained: (id: string, opts: Record<string, unknown>) => Promise<unknown>;
			};
			const AutoModelForSequenceClassification = tf.AutoModelForSequenceClassification as {
				from_pretrained: (id: string, opts: Record<string, unknown>) => Promise<unknown>;
			};
			const [tokenizer, model] = await Promise.all([
				AutoTokenizer.from_pretrained(RERANKER_MODEL_ID, { local_files_only: localOnly }),
				AutoModelForSequenceClassification.from_pretrained(RERANKER_MODEL_ID, {
					dtype: 'q8',
					local_files_only: localOnly
				})
			]);
			return {
				tokenizer: tokenizer as RerankBundle['tokenizer'],
				model: model as RerankBundle['model']
			};
		})().catch((err) => {
			rerankBundlePromise = null;
			throw err;
		});
	}
	return rerankBundlePromise;
}

/** Embed text using local ONNX `Xenova/multilingual-e5-small` (384-dim) with offline hash fallback. */
export async function embedTextLocal(
	text: string,
	kind: 'query' | 'passage' = 'passage',
	options?: LocalModelRuntimeOptions
): Promise<TextEmbeddingResult> {
	const trimmed = text.trim().slice(0, 2400);
	if (!trimmed) {
		return {
			modelId: NEURAL_TEXT_MODEL_ID,
			dim: NEURAL_TEXT_DIM,
			vector: new Float32Array(NEURAL_TEXT_DIM),
			neural: false
		};
	}
	if (isTestOfflineMode(options)) {
		return {
			modelId: 'hash_ngram_384_fallback',
			dim: NEURAL_TEXT_DIM,
			vector: fallbackHashEmbed(trimmed, NEURAL_TEXT_DIM),
			neural: false
		};
	}
	try {
		const pipe = await getTextEmbedder(options);
		const prefixed = `${kind}: ${trimmed}`;
		const out = await pipe(prefixed, { pooling: 'mean', normalize: true });
		const vec = l2Normalize(Float32Array.from(out.data));
		return {
			modelId: NEURAL_TEXT_MODEL_ID,
			dim: vec.length,
			vector: vec,
			neural: true
		};
	} catch {
		return {
			modelId: 'hash_ngram_384_fallback',
			dim: NEURAL_TEXT_DIM,
			vector: fallbackHashEmbed(trimmed, NEURAL_TEXT_DIM),
			neural: false
		};
	}
}

/** Embed a persisted keyframe contact sheet JPEG into 512-dim CLIP visual space. */
export async function embedImageLocal(
	imagePath: string,
	options?: LocalModelRuntimeOptions
): Promise<VisualEmbeddingResult | null> {
	if (!imagePath || !existsSync(imagePath) || isTestOfflineMode(options)) {
		return null;
	}
	try {
		const { processor, model, RawImage, dummyTextInputs } = await getClipBundle(options);
		const img = await RawImage.read(imagePath);
		const imgInputs = await processor(img);
		const res = await model({ ...imgInputs, ...dummyTextInputs });
		const rawVec = res.image_embeds?.data;
		if (!rawVec || rawVec.length === 0) return null;
		const vec = l2Normalize(Float32Array.from(rawVec));
		return {
			modelId: VISUAL_CLIP_MODEL_ID,
			dim: vec.length,
			vector: vec
		};
	} catch {
		return null;
	}
}

/** Embed a natural-language visual query into the same 512-dim CLIP visual space. */
export async function embedVisualQueryLocal(
	query: string,
	options?: LocalModelRuntimeOptions
): Promise<VisualEmbeddingResult | null> {
	const trimmed = query.trim().slice(0, 300);
	if (!trimmed || isTestOfflineMode(options)) return null;
	try {
		const { tokenizer, model, dummyImageInputs } = await getClipBundle(options);
		const txtInputs = tokenizer([trimmed], { padding: true, truncation: true });
		const res = await model({ ...dummyImageInputs, ...txtInputs });
		const rawVec = res.text_embeds?.data;
		if (!rawVec || rawVec.length === 0) return null;
		const vec = l2Normalize(Float32Array.from(rawVec));
		return {
			modelId: VISUAL_CLIP_MODEL_ID,
			dim: vec.length,
			vector: vec
		};
	} catch {
		return null;
	}
}

/** Score `(query, passage)` pairs using `Xenova/ms-marco-MiniLM-L-6-v2` with deterministic fallback. */
export async function rerankPairsLocal(
	query: string,
	passages: readonly string[],
	options?: LocalModelRuntimeOptions
): Promise<RerankResult> {
	if (passages.length === 0) {
		return { modelId: RERANKER_MODEL_ID, scores: [], neural: false };
	}
	if (isTestOfflineMode(options)) {
		const qVec = fallbackHashEmbed(query, NEURAL_TEXT_DIM);
		return {
			modelId: 'hash_rerank_fallback',
			scores: passages.map((p) => Math.max(0, dotSimilarity(qVec, fallbackHashEmbed(p, NEURAL_TEXT_DIM)))),
			neural: false
		};
	}
	try {
		const { tokenizer, model } = await getRerankerBundle(options);
		const queries = passages.map(() => query.slice(0, 256));
		const docs = passages.map((p) => p.slice(0, 900));
		const inputs = tokenizer(queries, {
			text_pair: docs,
			padding: true,
			truncation: true
		});
		const out = await model(inputs);
		const raw = Array.from(out.logits.data);
		const scores = raw.map((logit) => 1 / (1 + Math.exp(-logit)));
		return {
			modelId: RERANKER_MODEL_ID,
			scores,
			neural: true
		};
	} catch {
		const qVec = fallbackHashEmbed(query, NEURAL_TEXT_DIM);
		return {
			modelId: 'hash_rerank_fallback',
			scores: passages.map((p) => Math.max(0, dotSimilarity(qVec, fallbackHashEmbed(p, NEURAL_TEXT_DIM)))),
			neural: false
		};
	}
}

export function getLocalOnnxModelStatus(overrideDir?: string): {
	modelDir: string;
	textModelCached: boolean;
	visualModelCached: boolean;
	rerankerCached: boolean;
	models: {
		text: string;
		visual: string;
		reranker: string;
		sonic: string;
	};
} {
	const modelDir = resolveOnnxModelDir(overrideDir);
	const hasCached = (id: string) => {
		const parts = id.split('/');
		return existsSync(join(modelDir, ...parts));
	};
	return {
		modelDir,
		textModelCached: hasCached(NEURAL_TEXT_MODEL_ID),
		visualModelCached: hasCached(VISUAL_CLIP_MODEL_ID),
		rerankerCached: hasCached(RERANKER_MODEL_ID),
		models: {
			text: NEURAL_TEXT_MODEL_ID,
			visual: VISUAL_CLIP_MODEL_ID,
			reranker: RERANKER_MODEL_ID,
			sonic: SONIC_DSP_MODEL_ID
		}
	};
}
