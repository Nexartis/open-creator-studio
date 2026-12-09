// SPDX-License-Identifier: MIT
// Shared async subprocess runner with memory capping, AbortSignal cancellation,
// bounded stdout/stderr tails, and SIGTERM -> 5s grace -> SIGKILL escalation.

import { spawn } from 'node:child_process';
import { appendBoundedTail, buildMemoryCappedSpawn, type MemoryCapOptions } from './process-guard';

export interface RunSubprocessOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	signal?: AbortSignal;
	memoryCap?: MemoryCapOptions;
	killGraceMs?: number;
}

export interface RunSubprocessResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	elapsedMs: number;
}

export function runSubprocess(
	cmd: string,
	args: string[],
	options: RunSubprocessOptions = {}
): Promise<RunSubprocessResult> {
	const guarded = options.memoryCap ? buildMemoryCappedSpawn(cmd, args, options.memoryCap) : { cmd, args };
	const killGraceMs = options.killGraceMs ?? 5_000;

	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(new Error(`subprocess_aborted:${cmd}`));
			return;
		}
		const t0 = performance.now();
		const child = spawn(guarded.cmd, guarded.args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let stdout = '';
		let stderr = '';
		let settled = false;

		const terminate = () => {
			try {
				child.kill('SIGTERM');
			} catch {
				// already exited
			}
			setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					// already exited
				}
			}, killGraceMs).unref();
		};

		const onAbort = () => {
			if (!settled) {
				settled = true;
				if (timer) clearTimeout(timer);
				terminate();
				rejectPromise(new Error(`subprocess_aborted:${cmd}`));
			}
		};

		options.signal?.addEventListener('abort', onAbort, { once: true });

		const timer = options.timeoutMs
			? setTimeout(() => {
					if (!settled) {
						settled = true;
						options.signal?.removeEventListener('abort', onAbort);
						terminate();
						rejectPromise(new Error(`subprocess_timeout:${cmd}`));
					}
				}, options.timeoutMs)
			: null;

		child.stdout.on('data', (c) => (stdout = appendBoundedTail(stdout, c)));
		child.stderr.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
		child.on('error', (err) => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code, signal) => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			if (settled) return;
			settled = true;
			resolvePromise({
				code,
				signal,
				stdout,
				stderr,
				elapsedMs: Math.round(performance.now() - t0)
			});
		});
	});
}
