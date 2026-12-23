// SPDX-License-Identifier: MIT
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { mediaBudgetEntries as entries } from './db/schema';
import { getStudioStore, resolveStudioDataDir } from './studio-store';

const capKey = 'cloud_clip_daily_ceiling_usd_v1';
const versionKey = 'media_cap_revision';
const importedKey = 'media_legacy_ledger_v1';
export const micros = 1_000_000;

export function budget() {
	const store = getStudioStore();
	const path = join(resolveStudioDataDir(), 'cloud-clips', 'spend.jsonl');
	const file = statSync(path, { throwIfNoEntry: false });
	const stamp = file ? file.size + '-' + file.mtimeMs : 'absent';
	const marker = store.getMeta(importedKey);
	// Retain the original ledger read-only. A second, older writer must not bypass the cap.
	if (marker && marker !== stamp) throw Error('legacy_ledger_changed');
	if (!marker)
		store.runTransaction(() => {
			if (store.getMeta(importedKey)) return;
			if (file) {
				const lines = readFileSync(path, 'utf8').split('\n');
				for (const [i, line] of lines.entries()) {
					if (!line.trim()) continue;
					const row = JSON.parse(line);
					const cost = Math.round(row.usd * micros);
					if (
						typeof row.usd !== 'number' ||
						!Number.isSafeInteger(cost) ||
						cost < 0 ||
						typeof row.ts !== 'string' ||
						!Number.isFinite(Date.parse(row.ts))
					)
						throw Error('invalid_ledger');
					store.drizzleDb
						.insert(entries)
						.values({
							id: 'legacy-' + i,
							provider: 'fal',
							day: new Date(row.ts).toISOString().slice(0, 10),
							estimateMicros: cost,
							state: 'estimated'
						})
						.run();
				}
			}
			store.setMeta(importedKey, stamp);
		});
	const day = new Date().toISOString().slice(0, 10);
	const totals = store.drizzleDb
		.select({
			state: entries.state,
			amount: sql<number>`sum(coalesce(${entries.confirmedMicros},${entries.estimateMicros}))`
		})
		.from(entries)
		.where(eq(entries.day, day))
		.groupBy(entries.state)
		.all();
	const amount = (state: string) => totals.find((r) => r.state === state)?.amount ?? 0;
	const spent = amount('estimated') + amount('confirmed');
	const reserved = amount('reserved');
	const limit = Number(store.getMeta(capKey) ?? (process.env.MAX_DAILY_SPEND_USD?.trim() || 25));
	if (!(limit > 0 && Number.isSafeInteger(Math.round(limit * micros)))) throw Error('invalid_limit');
	return {
		day,
		spentTodayUsd: spent / micros,
		reservedUsd: reserved / micros,
		dailyCeilingUsd: limit,
		remainingMicros: Math.round(limit * micros) - spent - reserved,
		policyRevision: Number(store.getMeta(versionKey) ?? 0)
	};
}

export function setDailyCeilingUsd(value: number, revision: number) {
	const store = getStudioStore();
	if (!Number.isFinite(value) || value < 0.01 || value > 10000 || Number(value.toFixed(2)) !== value)
		return { ok: false, error: 'Enter $0.01 to $10,000 with at most two decimals.' };
	return store.runTransaction(() => {
		if (Number(store.getMeta(versionKey) ?? 0) !== revision)
			return { ok: false, error: 'Limit changed. Refresh and try again.' };
		store.setMeta(capKey, String(value));
		store.setMeta(versionKey, String(revision + 1));
		return { ok: true, ceilingUsd: value };
	});
}
