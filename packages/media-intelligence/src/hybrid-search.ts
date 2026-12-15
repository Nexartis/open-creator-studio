// SPDX-License-Identifier: MIT
// Cosine similarity helpers + 4-way Reciprocal Rank Fusion (RRF, k = 60) + optional cross-encoder rerank.

import type { HybridSearchResult } from './contracts.ts';
import {
	type LocalModelRuntimeOptions,
	rerankPairsLocal
} from './neural-onnx.ts';

export const DEFAULT_RRF_K = 60;

export function cosineSimilarity(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i += 1) {
		const va = a[i];
		const vb = b[i];
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	if (denom <= 1e-12) return 0;
	const score = dot / denom;
	return Number.isFinite(score) ? score : 0;
}

export interface RrfCandidate<T = Record<string, unknown>> {
	id: string;
	item: T;
	passage?: string;
	lexicalRank?: number | null;
	textCosine?: number;
	textRank?: number | null;
	visualCosine?: number;
	visualRank?: number | null;
	dspCosine?: number;
	dspRank?: number | null;
}

export interface RrfWeights {
	lexical?: number;
	text?: number;
	visual?: number;
	dsp?: number;
}

export interface ReciprocalRankFusionOptions {
	k?: number;
	weights?: RrfWeights;
	query?: string;
	rerank?: boolean;
	rerankTopN?: number;
	modelOptions?: LocalModelRuntimeOptions;
}

/**
 * 4-way Reciprocal Rank Fusion (`k = 60`) over lexical FTS5 ranks, dense text cosine ranks,
 * CLIP visual cosine ranks, and 16-dim Sonic/Pacing DSP cosine ranks, with optional cross-encoder reranking.
 */
export async function reciprocalRankFusion<T = Record<string, unknown>>(
	candidates: readonly RrfCandidate<T>[],
	options: ReciprocalRankFusionOptions = {}
): Promise<HybridSearchResult<T>[]> {
	if (candidates.length === 0) return [];

	const k = Math.max(1, options.k ?? DEFAULT_RRF_K);
	const wLex = options.weights?.lexical ?? 1.15;
	const wText = options.weights?.text ?? 1.35;
	const wVis = options.weights?.visual ?? 0.9;
	const wDsp = options.weights?.dsp ?? 0.65;

	// Derive dense ranks automatically if caller provided cosine scores without precomputed ranks
	const deriveRanks = (getter: (c: RrfCandidate<T>) => number | undefined, minScore: number) => {
		const scored = candidates
			.map((c) => ({ id: c.id, score: getter(c) ?? 0 }))
			.filter((x) => x.score > minScore)
			.sort((a, b) => b.score - a.score);
		const map = new Map<string, number>();
		for (let idx = 0; idx < scored.length; idx += 1) {
			map.set(scored[idx].id, idx + 1);
		}
		return map;
	};

	const autoTextRanks = deriveRanks((c) => c.textCosine, 0.12);
	const autoVisRanks = deriveRanks((c) => c.visualCosine, 0.12);
	const autoDspRanks = deriveRanks((c) => c.dspCosine, 0.4);

	const fused = candidates.map((c) => {
		const lexRank = c.lexicalRank ?? null;
		const textRank = c.textRank !== undefined ? c.textRank : (autoTextRanks.get(c.id) ?? null);
		const visRank = c.visualRank !== undefined ? c.visualRank : (autoVisRanks.get(c.id) ?? null);
		const dspRank = c.dspRank !== undefined ? c.dspRank : (autoDspRanks.get(c.id) ?? null);

		const rrf =
			(lexRank ? wLex / (k + lexRank) : 0) +
			(textRank ? wText / (k + textRank) : 0) +
			(visRank ? wVis / (k + visRank) : 0) +
			(dspRank ? wDsp / (k + dspRank) : 0);

		const reasons: string[] = [];
		if (lexRank && lexRank <= 15) reasons.push(`Lexical FTS rank #${lexRank}`);
		if (textRank && textRank <= 15) {
			reasons.push(`Semantic cosine ${Math.round((c.textCosine ?? 0) * 100)}%`);
		}
		if (visRank && visRank <= 15) {
			reasons.push(`Visual similarity ${Math.round((c.visualCosine ?? 0) * 100)}%`);
		}
		if (dspRank && dspRank <= 15) {
			reasons.push(`Sonic DSP flow ${Math.round((c.dspCosine ?? 0) * 100)}%`);
		}

		return {
			candidate: c,
			rrf,
			lexRank,
			textCosine: c.textCosine ?? 0,
			visualCosine: c.visualCosine ?? 0,
			dspCosine: c.dspCosine ?? 0,
			reasons
		};
	});

	fused.sort((a, b) => b.rrf - a.rrf);

	const rerankTopN = Math.max(1, options.rerankTopN ?? 25);
	const pool = fused.slice(0, rerankTopN);
	let rerankScores: number[] | null = null;
	if (options.rerank && options.query?.trim() && pool.length > 0) {
		const passages = pool.map((entry) => entry.candidate.passage ?? entry.candidate.id);
		const rr = await rerankPairsLocal(options.query, passages, options.modelOptions);
		rerankScores = rr.scores;
	}

	const maxRrf = Math.max(0.0001, pool[0]?.rrf ?? 0.0001);
	const results: HybridSearchResult<T>[] = fused.map((entry, idx) => {
		const normRrf = entry.rrf / maxRrf;
		const rrScore = rerankScores && idx < pool.length ? (rerankScores[idx] ?? null) : null;
		const finalScore = rrScore !== null ? normRrf * 0.55 + rrScore * 0.45 : normRrf;
		const matchReasons = [...entry.reasons];
		if (rrScore !== null && rrScore >= 0.5) {
			matchReasons.unshift(`Cross-encoder relevance ${Math.round(rrScore * 100)}%`);
		}
		return {
			id: entry.candidate.id,
			item: entry.candidate.item,
			scores: {
				final: Number(finalScore.toFixed(4)),
				rrf: Number(entry.rrf.toFixed(5)),
				lexicalRank: entry.lexRank,
				textCosine: Number(entry.textCosine.toFixed(4)),
				visualCosine: Number(entry.visualCosine.toFixed(4)),
				dspCosine: Number(entry.dspCosine.toFixed(4)),
				reranker: rrScore !== null ? Number(rrScore.toFixed(4)) : null
			},
			matchReasons: matchReasons.slice(0, 4)
		};
	});

	results.sort((a, b) => b.scores.final - a.scores.final);
	return results;
}
