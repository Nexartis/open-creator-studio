// SPDX-License-Identifier: MIT
// Crash-safe atomic file writer (temp file in same directory + optional mode + rename).

import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AtomicWriteOptions {
	encoding?: BufferEncoding;
	mode?: number;
}

export function writeFileAtomic(
	targetPath: string,
	data: string | Uint8Array,
	options?: AtomicWriteOptions
): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
	try {
		if (typeof data === 'string') {
			writeFileSync(tmpPath, data, {
				encoding: options?.encoding ?? 'utf8',
				...(options?.mode !== undefined ? { mode: options.mode } : {})
			});
		} else {
			writeFileSync(tmpPath, data, {
				...(options?.mode !== undefined ? { mode: options.mode } : {})
			});
		}
		if (options?.mode !== undefined && process.platform !== 'win32') {
			chmodSync(tmpPath, options.mode);
		}
		renameSync(tmpPath, targetPath);
	} catch (err) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// ignore cleanup failure
		}
		throw err;
	}
}
