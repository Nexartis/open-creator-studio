// SPDX-License-Identifier: MIT
// Zero-dependency structured JSONL logger with secret redaction and rotating local file sink.

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStudioDataDir } from './studio-store';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_RANK: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
	silent: 100
};

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const SECRET_PATTERNS: RegExp[] = [
	/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
	/\b(sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g
];

export function redactLogText(text: string): string {
	let out = text;
	for (const re of SECRET_PATTERNS) {
		out = out.replace(re, '[REDACTED]');
	}
	return out;
}

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
	if (!meta) return undefined;
	const clean: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(meta)) {
		if (/token|secret|password|authorization|cookie|apikey|api_key/i.test(k)) {
			clean[k] = '[REDACTED]';
		} else if (typeof v === 'string') {
			clean[k] = redactLogText(v.slice(0, 2000));
		} else if (v instanceof Error) {
			clean[k] = { name: v.name, message: redactLogText(v.message) };
		} else {
			clean[k] = v;
		}
	}
	return clean;
}

function resolveConfiguredLevel(): LogLevel {
	const raw = process.env.OPEN_CREATOR_LOG_LEVEL?.trim().toLowerCase() as LogLevel | undefined;
	if (raw && raw in LEVEL_RANK) return raw;
	if (process.env.VITEST === 'true') return 'silent';
	return 'info';
}

function appendJsonlLine(line: string): void {
	if (process.env.VITEST === 'true' && process.env.OPEN_CREATOR_LOG_FILE !== '1') return;
	try {
		const logsDir = join(resolveStudioDataDir(), 'logs');
		mkdirSync(logsDir, { recursive: true });
		const logPath = join(logsDir, 'studio.jsonl');
		if (existsSync(logPath) && statSync(logPath).size >= MAX_LOG_BYTES) {
			renameSync(logPath, join(logsDir, 'studio.prev.jsonl'));
		}
		appendFileSync(logPath, `${line}\n`, 'utf8');
	} catch {
		// Never fail application requests on log sink IO error
	}
}

export interface StudioLogger {
	debug(event: string, meta?: Record<string, unknown>): void;
	info(event: string, meta?: Record<string, unknown>): void;
	warn(event: string, meta?: Record<string, unknown>): void;
	error(event: string, meta?: Record<string, unknown>): void;
	child(context: Record<string, unknown>): StudioLogger;
}

export function createLogger(baseContext: Record<string, unknown> = {}): StudioLogger {
	const emit = (level: Exclude<LogLevel, 'silent'>, event: string, meta?: Record<string, unknown>) => {
		const minLevel = resolveConfiguredLevel();
		if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;
		const entry = {
			ts: new Date().toISOString(),
			level,
			event,
			...sanitizeMeta(baseContext),
			...(meta ? sanitizeMeta(meta) : {})
		};
		const line = JSON.stringify(entry);
		appendJsonlLine(line);
		if (level === 'error' || level === 'warn') {
			process.stderr.write(`${line}\n`);
		}
	};

	return {
		debug: (event, meta) => emit('debug', event, meta),
		info: (event, meta) => emit('info', event, meta),
		warn: (event, meta) => emit('warn', event, meta),
		error: (event, meta) => emit('error', event, meta),
		child: (ctx) => createLogger({ ...baseContext, ...ctx })
	};
}

export const studioLog = createLogger({ service: 'open-creator-studio' });
