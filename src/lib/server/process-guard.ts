// SPDX-License-Identifier: MIT
// Memory & concurrency guardrails for local media/AI child processes (FFmpeg, sd-cli, sa3, acestep).
// Prevents any single runaway filtergraph or concurrent GPU job from exhausting host RAM/swap.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { totalmem } from 'node:os';

export interface MemoryCapOptions {
	/** Soft memory throttle threshold in MiB (systemd cgroup MemoryHigh). */
	memoryHighMb?: number;
	/** Hard memory ceiling in MiB (systemd cgroup MemoryMax). */
	memoryMaxMb?: number;
	/** Swap ceiling in MiB (default 0 so runaway children cannot thrash swap). */
	swapMaxMb?: number;
}

let cachedSystemdRunAvailable: boolean | null = null;

export function isSystemdUserScopeAvailable(): boolean {
	if (process.platform !== 'linux') return false;
	if (process.env.OPEN_CREATOR_DISABLE_CGROUP_CAP === '1') return false;
	if (cachedSystemdRunAvailable !== null) return cachedSystemdRunAvailable;

	try {
		const res = spawnSync(
			'systemd-run',
			['--user', '--scope', '--quiet', '-p', 'MemoryMax=128M', '--', 'true'],
			{ stdio: 'ignore', timeout: 2500 }
		);
		cachedSystemdRunAvailable = res.status === 0;
	} catch {
		cachedSystemdRunAvailable = false;
	}
	return cachedSystemdRunAvailable;
}

export function buildMemoryCappedSpawn(
	cmd: string,
	args: string[],
	options?: MemoryCapOptions
): { cmd: string; args: string[]; capped: boolean } {
	if (!options?.memoryMaxMb || !isSystemdUserScopeAvailable()) {
		return { cmd, args, capped: false };
	}

	const hostTotalMb = Math.floor(totalmem() / (1024 * 1024));
	const safeMaxMb = Math.max(256, Math.min(options.memoryMaxMb, Math.floor(hostTotalMb * 0.78)));
	const safeHighMb = Math.max(
		192,
		Math.min(options.memoryHighMb ?? Math.floor(safeMaxMb * 0.8), safeMaxMb - 64)
	);
	const swapMaxMb = Math.max(0, options.swapMaxMb ?? 0);

	return {
		cmd: 'systemd-run',
		args: [
			'--user',
			'--scope',
			'--quiet',
			'-p',
			`MemoryHigh=${safeHighMb}M`,
			'-p',
			`MemoryMax=${safeMaxMb}M`,
			'-p',
			`MemorySwapMax=${swapMaxMb}M`,
			'-p',
			'OOMPolicy=kill',
			'--',
			cmd,
			...args
		],
		capped: true
	};
}

export function appendBoundedTail(current: string, chunk: Buffer | string, maxBytes = 65_536): string {
	const next = current + String(chunk);
	if (next.length <= maxBytes) return next;
	return next.slice(-maxBytes);
}

export function streamSha256File(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('error', reject);
		stream.on('end', () => resolve(hash.digest('hex')));
	});
}

let gpuQueue: Promise<unknown> = Promise.resolve();

export function withGpuLock<T>(task: () => Promise<T>): Promise<T> {
	const run = gpuQueue.then(task, task);
	gpuQueue = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}

export function defaultFfmpegMemoryCap(): MemoryCapOptions {
	const hostMb = Math.floor(totalmem() / (1024 * 1024));
	const maxMb = Math.max(1024, Math.min(4096, Math.floor(hostMb * 0.35)));
	return {
		memoryHighMb: Math.floor(maxMb * 0.8),
		memoryMaxMb: maxMb,
		swapMaxMb: 0
	};
}

export function defaultGpuWorkerMemoryCap(): MemoryCapOptions {
	const hostMb = Math.floor(totalmem() / (1024 * 1024));
	const maxMb = Math.max(4096, Math.min(34_816, Math.floor(hostMb * 0.72)));
	return {
		memoryHighMb: Math.floor(maxMb * 0.88),
		memoryMaxMb: maxMb,
		swapMaxMb: 0
	};
}
