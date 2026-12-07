// SPDX-License-Identifier: MIT
// Append-only daily spend-ceiling ledger (absorbed from ClipSmith, refactored
// with injectable dataDir and ceilingUsd).

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SpendRow {
	ts: string;
	modelId: string;
	usd: number;
	note?: string;
}

export class SpendError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly httpStatus = 402
	) {
		super(message);
		this.name = 'SpendError';
	}
}

export interface SpendLedger {
	recordSpend(row: { modelId: string; usd: number; note?: string; ts?: string }): SpendRow;
	listSpend(): SpendRow[];
	spentToday(now?: Date): number;
	ceiling(): number;
	assertUnderCeiling(nextUsd: number, now?: Date): void;
}

function utcDay(ts: string): string | undefined {
	const ms = Date.parse(ts);
	if (!Number.isFinite(ms)) return undefined;
	return new Date(ms).toISOString().slice(0, 10);
}

export function createSpendLedger(
	dataDir: string,
	opts?: { ceilingUsd?: number }
): SpendLedger {
	const ledgerPath = join(dataDir, 'spend.jsonl');

	function listSpend(): SpendRow[] {
		let raw: string;
		try {
			raw = readFileSync(ledgerPath, 'utf8');
		} catch {
			return [];
		}
		const rows: SpendRow[] = [];
		for (const line of raw.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (
					parsed &&
					typeof parsed === 'object' &&
					typeof (parsed as SpendRow).ts === 'string' &&
					typeof (parsed as SpendRow).modelId === 'string' &&
					typeof (parsed as SpendRow).usd === 'number' &&
					Number.isFinite((parsed as SpendRow).usd)
				) {
					rows.push(parsed as SpendRow);
				}
			} catch {
				// malformed line: skip
			}
		}
		return rows;
	}

	function spentToday(now: Date = new Date()): number {
		const today = now.toISOString().slice(0, 10);
		let total = 0;
		for (const row of listSpend()) {
			if (utcDay(row.ts) === today) total += row.usd;
		}
		return Number(total.toFixed(4));
	}

	function ceiling(): number {
		if (typeof opts?.ceilingUsd === 'number' && Number.isFinite(opts.ceilingUsd) && opts.ceilingUsd > 0) {
			return opts.ceilingUsd;
		}
		const raw = Number(process.env.MAX_DAILY_SPEND_USD);
		return Number.isFinite(raw) && raw > 0 ? raw : 25;
	}

	return {
		recordSpend(row): SpendRow {
			const entry: SpendRow = {
				ts: row.ts ?? new Date().toISOString(),
				modelId: row.modelId,
				usd: row.usd,
				...(row.note !== undefined ? { note: row.note } : {})
			};
			mkdirSync(dataDir, { recursive: true });
			appendFileSync(ledgerPath, JSON.stringify(entry) + '\n', 'utf8');
			return entry;
		},
		listSpend,
		spentToday,
		ceiling,
		assertUnderCeiling(nextUsd: number, now: Date = new Date()): void {
			const current = spentToday(now);
			const max = ceiling();
			if (current + nextUsd > max) {
				throw new SpendError(
					'spend_ceiling_exceeded',
					`Daily spend ceiling exceeded: ${(current + nextUsd).toFixed(2)} > ${max.toFixed(2)} USD`,
					402
				);
			}
		}
	};
}
