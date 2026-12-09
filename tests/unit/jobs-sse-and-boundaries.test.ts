// SPDX-License-Identifier: MIT
// Unit tests for Phase 4: Async Job Runner, Cross-Process Runtime Locks,
// Agent OS SSE Last-Event-ID replay, and Monorepo / Client-Server Boundary Invariants.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentOsSessionHub } from '@open-creator-studio/agent-os/session-hub';
import { acquireRuntimeLock, releaseRuntimeLock, studioJobRunner } from '$lib/server/job-runner';
import { runSubprocess } from '$lib/server/process-runner';
import { createIsolatedStudioStore } from '$lib/server/studio-store';
import * as schema from '$lib/server/db/schema';

function withTempStore<T>(fn: (store: ReturnType<typeof createIsolatedStudioStore>) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'ocs-p4-jobs-'));
	const store = createIsolatedStudioStore(join(dir, 'studio.db'));
	const cleanup = () => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	};
	try {
		const res = fn(store);
		if (res && typeof (res as unknown as Promise<unknown>).then === 'function') {
			return (res as unknown as Promise<unknown>).finally(cleanup) as T;
		}
		cleanup();
		return res;
	} catch (err) {
		cleanup();
		throw err;
	}
}

function walkFiles(dir: string, exts: Set<string>): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === 'node_modules' || entry === '.svelte-kit' || entry === 'build') continue;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			results.push(...walkFiles(full, exts));
		} else {
			for (const ext of exts) {
				if (entry.endsWith(ext)) {
					results.push(full);
					break;
				}
			}
		}
	}
	return results;
}

describe('Phase 4: Async Job Runner & Cross-Process Locks', () => {
	it('runs queued jobs, tracks progress, and persists completed results to SQLite', async () => {
		await withTempStore(async (store) => {
			const { job, done } = studioJobRunner.enqueue({
				kind: 'unit_test_job',
				lane: 'default',
				payload: { sample: true },
				store,
				run: async ({ setProgress }) => {
					setProgress(40);
					await new Promise((r) => setTimeout(r, 10));
					setProgress(85);
					return { ok: true, value: 42 };
				}
			});

			expect(job.id).toMatch(/^job_/);
			const finished = await done;
			expect(finished.status).toBe('completed');
			expect(finished.progress).toBe(100);
			expect(finished.result).toEqual({ ok: true, value: 42 });

			const listed = studioJobRunner.listJobs(undefined, 10, store);
			expect(listed.some((j) => j.id === job.id && j.status === 'completed')).toBe(true);
		});
	});

	it('cancels running jobs cleanly via AbortSignal', async () => {
		await withTempStore(async (store) => {
			const { job, done } = studioJobRunner.enqueue({
				kind: 'cancellable_job',
				lane: 'default',
				store,
				run: async ({ signal }) => {
					await new Promise<void>((resolve, reject) => {
						const timer = setTimeout(resolve, 10_000);
						signal.addEventListener('abort', () => {
							clearTimeout(timer);
							reject(new Error('aborted'));
						});
					});
					return { ok: true };
				}
			});

			await new Promise((r) => setTimeout(r, 15));
			const cancelled = studioJobRunner.cancel(job.id, store);
			expect(cancelled).toBe(true);

			const finalJob = await done;
			expect(finalJob.status).toBe('cancelled');
		});
	});

	it('reconciles interrupted queued/running jobs on startup', () => {
		withTempStore((store) => {
			const now = new Date().toISOString();
			store.drizzleDb
				.insert(schema.studioJobs)
				.values({
					id: 'job_orphan_1',
					projectId: null,
					kind: 'orphan_render',
					status: 'running',
					progress: 50,
					payloadJson: '{}',
					resultJson: null,
					error: null,
					createdAt: now,
					updatedAt: now
				})
				.run();

			const reconciled = studioJobRunner.reconcileInterruptedJobs(store);
			expect(reconciled).toBe(1);
			const row = studioJobRunner.getJob('job_orphan_1', store);
			expect(row?.status).toBe('failed');
			expect(row?.error).toBe('interrupted_by_restart');
		});
	});

	it('enforces mutual exclusion with cross-process runtime_locks leases', () => {
		withTempStore((store) => {
			const first = acquireRuntimeLock('gpu_worker_test', 30_000, store);
			expect(first.acquired).toBe(true);

			const second = acquireRuntimeLock('gpu_worker_test', 30_000, store);
			expect(second.acquired).toBe(false);

			// Wrong owner cannot release lock
			releaseRuntimeLock('gpu_worker_test', 'wrong-owner', store);
			const stillHeld = acquireRuntimeLock('gpu_worker_test', 30_000, store);
			expect(stillHeld.acquired).toBe(false);

			// Correct owner releases cleanly
			releaseRuntimeLock('gpu_worker_test', first.ownerId, store);
			const reacquired = acquireRuntimeLock('gpu_worker_test', 30_000, store);
			expect(reacquired.acquired).toBe(true);
		});
	});

	it('executes non-blocking subprocesses with runSubprocess', async () => {
		const res = await runSubprocess(process.execPath, ['-e', 'console.log("ok_subproc")'], {
			timeoutMs: 10_000
		});
		expect(res.code).toBe(0);
		expect(res.stdout.trim()).toBe('ok_subproc');
	});
});

describe('Phase 4: Agent OS SSE Ring-Buffer & Replay', () => {
	it('assigns monotonic event seq IDs and replays missed events for Last-Event-ID', () => {
		const hub = new AgentOsSessionHub();
		const seq0 = hub.getLatestSeq();
		hub.emitToolEvent('TOOL_CALL_START', { actionName: 'studio_health' });
		hub.emitToolEvent('TOOL_CALL_RESULT', { actionName: 'studio_health', ok: true });
		const seqNow = hub.getLatestSeq();

		expect(seqNow).toBeGreaterThan(seq0);
		const missed = hub.getEventsSince(seq0);
		expect(missed.length).toBe(2);
		expect(missed[0].seq).toBe(seq0 + 1);
		expect(missed[1].seq).toBe(seq0 + 2);
	});
});

describe('Phase 4: Monorepo & Client/Server Boundary Invariants', () => {
	const repoRoot = resolve(process.cwd());

	it('has zero relative ../../packages/ imports in src/ or tests/', () => {
		const files = [
			...walkFiles(join(repoRoot, 'src'), new Set(['.ts', '.svelte'])),
			...walkFiles(join(repoRoot, 'tests'), new Set(['.ts']))
		];
		const violations: string[] = [];
		for (const file of files) {
			if (file.endsWith('jobs-sse-and-boundaries.test.ts')) continue;
			const text = readFileSync(file, 'utf8');
			if (/from\s+['"][^'"]*\.\.\/packages\//.test(text)) {
				violations.push(file);
			}
		}
		expect(violations).toEqual([]);
	});

	it('has zero $lib/server/* imports inside browser UI modules', () => {
		const clientDirs = [
			join(repoRoot, 'src/lib/components'),
			join(repoRoot, 'src/lib/studio'),
			join(repoRoot, 'src/lib/skins')
		];
		const violations: string[] = [];
		for (const dir of clientDirs) {
			for (const file of walkFiles(dir, new Set(['.ts', '.svelte']))) {
				const text = readFileSync(file, 'utf8');
				if (/from\s+['"]\$lib\/server\//.test(text)) {
					violations.push(file);
				}
			}
		}
		expect(violations).toEqual([]);
	});
});
