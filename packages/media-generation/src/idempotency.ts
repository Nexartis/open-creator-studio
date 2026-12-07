// SPDX-License-Identifier: MIT
// Atomic TTL idempotency store for expensive render/upload submissions
// (absorbed from ClipSmith, refactored with injectable dataDir).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_TTL_MS = 86_400_000;

export interface IdemEntry {
	key: string;
	createdAt: number;
	result?: unknown;
}

export interface IdempotencyStore {
	peek(key: string, ttlMs?: number): IdemEntry | undefined;
	begin(key: string): { hit: boolean; result?: unknown };
	complete(key: string, result: unknown): void;
	clear(key: string): void;
}

type IdemMap = Record<string, IdemEntry>;

export function createIdempotencyStore(
	dataDir: string,
	opts?: { ttlMs?: number }
): IdempotencyStore {
	const mapPath = join(dataDir, 'idempotency.json');
	const defaultTtl = opts?.ttlMs ?? DEFAULT_TTL_MS;

	function readMap(): IdemMap {
		let raw: string;
		try {
			raw = readFileSync(mapPath, 'utf8');
		} catch {
			return {};
		}
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				return parsed as IdemMap;
			}
		} catch {
			// malformed map: treat as empty
		}
		return {};
	}

	function save(map: IdemMap): void {
		mkdirSync(dataDir, { recursive: true });
		const tmp = join(dataDir, `.idempotency.${process.pid}.${randomUUID()}.tmp`);
		writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8');
		renameSync(tmp, mapPath);
	}

	function peek(key: string, ttlMs = defaultTtl): IdemEntry | undefined {
		const entry = readMap()[key];
		if (!entry) return undefined;
		if (Date.now() - entry.createdAt > ttlMs) return undefined;
		return entry;
	}

	return {
		peek,
		begin(key: string): { hit: boolean; result?: unknown } {
			const entry = peek(key);
			if (entry) return { hit: true, result: entry.result };
			const map = readMap();
			map[key] = { key, createdAt: Date.now() };
			save(map);
			return { hit: false };
		},
		complete(key: string, result: unknown): void {
			const map = readMap();
			const entry = map[key];
			map[key] = entry ? { ...entry, result } : { key, createdAt: Date.now(), result };
			save(map);
		},
		clear(key: string): void {
			const map = readMap();
			if (!(key in map)) return;
			delete map[key];
			save(map);
		}
	};
}
