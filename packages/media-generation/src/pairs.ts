// SPDX-License-Identifier: MIT
// Pairs: first/last-frame continuity reference pairs (absorbed from ClipSmith,
// refactored to accept an injectable dataDir for configurable Media Roots).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ContinuityPair {
	id: string;
	shot: string;
	startRef: string;
	endRef: string;
	notes?: string;
	createdAt: string;
}

export interface ContinuityPairInput {
	shot: string;
	startRef: string;
	endRef: string;
	notes?: string;
}

export interface PairStore {
	save(input: ContinuityPairInput): ContinuityPair;
	list(): ContinuityPair[];
	get(id: string): ContinuityPair | undefined;
	delete(id: string): boolean;
}

export function createPairStore(dataDir: string): PairStore {
	const pairsDir = join(dataDir, 'pairs');
	const pairsPath = join(pairsDir, 'index.json');

	function readAll(): ContinuityPair[] {
		let raw: string;
		try {
			raw = readFileSync(pairsPath, 'utf8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw err;
		}
		if (!raw.trim()) return [];
		return JSON.parse(raw) as ContinuityPair[];
	}

	function writeAll(pairs: ContinuityPair[]): void {
		mkdirSync(pairsDir, { recursive: true });
		const tmp = join(pairsDir, `.index.${process.pid}.${randomUUID()}.tmp`);
		writeFileSync(tmp, `${JSON.stringify(pairs, null, 2)}\n`, 'utf8');
		renameSync(tmp, pairsPath);
	}

	return {
		save(input: ContinuityPairInput): ContinuityPair {
			const pair: ContinuityPair = {
				id: randomUUID(),
				shot: input.shot,
				startRef: input.startRef,
				endRef: input.endRef,
				...(input.notes ? { notes: input.notes } : {}),
				createdAt: new Date().toISOString()
			};
			const pairs = readAll();
			pairs.push(pair);
			writeAll(pairs);
			return pair;
		},
		list(): ContinuityPair[] {
			return readAll();
		},
		get(id: string): ContinuityPair | undefined {
			return readAll().find((p) => p.id === id);
		},
		delete(id: string): boolean {
			const pairs = readAll();
			const next = pairs.filter((p) => p.id !== id);
			if (next.length === pairs.length) return false;
			writeAll(next);
			return true;
		}
	};
}
