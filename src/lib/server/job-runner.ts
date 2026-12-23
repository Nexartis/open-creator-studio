// SPDX-License-Identifier: MIT
// SQLite-backed Async Job Runner with bounded concurrency semaphores (GPU=1, FFmpeg=2),
// AbortController cancellation, cross-process runtime_locks leases, and crash recovery.

import { randomUUID } from 'node:crypto';
import { and, ne, desc, eq, lt, or, sql } from 'drizzle-orm';
import { getStudioStore, type StudioStore } from './studio-store';
import * as schema from './db/schema';
import { studioLog } from './logger';

export type JobLane = 'gpu' | 'ffmpeg' | 'default';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface StudioJobRecord {
	id: string;
	projectId: string | null;
	kind: string;
	status: JobStatus;
	progress: number;
	payload: Record<string, unknown>;
	result: unknown;
	error: string | null;
	createdAt: string;
	updatedAt: string;
}

const LANE_LIMITS: Record<JobLane, number> = {
	gpu: 1,
	ffmpeg: 2,
	default: 4
};
const MAX_QUEUE_DEPTH = 16;

interface QueuedTask {
	jobId: string;
	lane: JobLane;
	controller: AbortController;
	run: (ctx: { signal: AbortSignal; setProgress: (pct: number) => void }) => Promise<unknown>;
	resolve: (val: StudioJobRecord) => void;
}

class AsyncJobRunner {
	private readonly activeCount: Record<JobLane, number> = { gpu: 0, ffmpeg: 0, default: 0 };
	private readonly queues: Record<JobLane, QueuedTask[]> = { gpu: [], ffmpeg: [], default: [] };
	private readonly controllers = new Map<string, AbortController>();

	private mapRow(r: typeof schema.studioJobs.$inferSelect): StudioJobRecord {
		const parse = (raw: string | null) => {
			if (!raw) return null;
			try {
				return JSON.parse(raw);
			} catch {
				return null;
			}
		};
		return {
			id: r.id,
			projectId: r.projectId ?? null,
			kind: r.kind,
			status: r.status as JobStatus,
			progress: Number(r.progress ?? 0),
			payload: (parse(r.payloadJson) as Record<string, unknown>) ?? {},
			result: parse(r.resultJson),
			error: r.error ?? null,
			createdAt: r.createdAt,
			updatedAt: r.updatedAt
		};
	}

	listJobs(projectId?: string, limit = 50, store: StudioStore = getStudioStore()): StudioJobRecord[] {
		const rows = projectId
			? store.drizzleDb
					.select()
					.from(schema.studioJobs)
					.where(eq(schema.studioJobs.projectId, projectId))
					.orderBy(
						sql`case when ${schema.studioJobs.kind}='cloud_generation' and ${schema.studioJobs.status} in ('queued','running') then 0 else 1 end`,
						desc(schema.studioJobs.createdAt)
					)
					.limit(limit)
					.all()
			: store.drizzleDb
					.select()
					.from(schema.studioJobs)
					.orderBy(
						sql`case when ${schema.studioJobs.kind}='cloud_generation' and ${schema.studioJobs.status} in ('queued','running') then 0 else 1 end`,
						desc(schema.studioJobs.createdAt)
					)
					.limit(limit)
					.all();
		return rows.map((r) => this.mapRow(r));
	}

	getJob(jobId: string, store: StudioStore = getStudioStore()): StudioJobRecord | null {
		const row = store.drizzleDb
			.select()
			.from(schema.studioJobs)
			.where(eq(schema.studioJobs.id, jobId))
			.get();
		return row ? this.mapRow(row) : null;
	}

	reconcileInterruptedJobs(store: StudioStore = getStudioStore()): number {
		const now = new Date().toISOString();
		const res = store.drizzleDb
			.update(schema.studioJobs)
			.set({ status: 'failed', error: 'interrupted_by_restart', updatedAt: now })
			.where(
				and(
					ne(schema.studioJobs.kind, 'cloud_generation'),
					or(eq(schema.studioJobs.status, 'running'), eq(schema.studioJobs.status, 'queued'))
				)
			)
			.run();
		return res.changes;
	}

	enqueue(options: {
		kind: string;
		lane?: JobLane;
		projectId?: string | null;
		payload?: Record<string, unknown>;
		store?: StudioStore;
		run: (ctx: { signal: AbortSignal; setProgress: (pct: number) => void }) => Promise<unknown>;
	}): { job: StudioJobRecord; done: Promise<StudioJobRecord> } {
		const lane = options.lane ?? 'default';
		if (this.queues[lane].length >= MAX_QUEUE_DEPTH) {
			throw Object.assign(new Error(`job_queue_full:${lane}`), {
				code: 'job_queue_full',
				httpStatus: 429
			});
		}

		const store = options.store ?? getStudioStore();
		const jobId = `job_${randomUUID().slice(0, 12)}`;
		const now = new Date().toISOString();
		const initial: StudioJobRecord = {
			id: jobId,
			projectId: options.projectId ?? null,
			kind: options.kind,
			status: 'queued',
			progress: 0,
			payload: options.payload ?? {},
			result: null,
			error: null,
			createdAt: now,
			updatedAt: now
		};

		store.drizzleDb
			.insert(schema.studioJobs)
			.values({
				id: initial.id,
				projectId: initial.projectId,
				kind: initial.kind,
				status: initial.status,
				progress: 0,
				payloadJson: JSON.stringify(initial.payload),
				resultJson: null,
				error: null,
				createdAt: now,
				updatedAt: now
			})
			.run();

		const controller = new AbortController();
		this.controllers.set(jobId, controller);

		const done = new Promise<StudioJobRecord>((resolve) => {
			this.queues[lane].push({
				jobId,
				lane,
				controller,
				run: options.run,
				resolve
			});
			this.pump(lane, store);
		});

		return { job: initial, done };
	}

	cancel(jobId: string, store: StudioStore = getStudioStore()): boolean {
		const ctrl = this.controllers.get(jobId);
		if (ctrl) {
			ctrl.abort();
		}
		const now = new Date().toISOString();
		const res = store.drizzleDb
			.update(schema.studioJobs)
			.set({ status: 'cancelled', error: 'cancelled_by_operator', updatedAt: now })
			.where(and(ne(schema.studioJobs.kind, 'cloud_generation'), eq(schema.studioJobs.id, jobId)))
			.run();
		return Boolean(ctrl) || res.changes > 0;
	}

	private pump(lane: JobLane, store: StudioStore): void {
		while (this.activeCount[lane] < LANE_LIMITS[lane] && this.queues[lane].length > 0) {
			const task = this.queues[lane].shift()!;
			this.activeCount[lane] += 1;
			void this.executeTask(task, store).finally(() => {
				this.activeCount[lane] -= 1;
				this.controllers.delete(task.jobId);
				this.pump(lane, store);
			});
		}
	}

	private async executeTask(task: QueuedTask, store: StudioStore): Promise<void> {
		if (task.controller.signal.aborted) {
			const cancelled = this.getJob(task.jobId, store);
			if (cancelled) task.resolve(cancelled);
			return;
		}
		store.drizzleDb
			.update(schema.studioJobs)
			.set({ status: 'running', updatedAt: new Date().toISOString() })
			.where(eq(schema.studioJobs.id, task.jobId))
			.run();

		const setProgress = (pct: number) => {
			const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
			store.drizzleDb
				.update(schema.studioJobs)
				.set({ progress: clamped, updatedAt: new Date().toISOString() })
				.where(eq(schema.studioJobs.id, task.jobId))
				.run();
		};

		try {
			const result = await task.run({ signal: task.controller.signal, setProgress });
			const finalStatus: JobStatus = task.controller.signal.aborted ? 'cancelled' : 'completed';
			store.drizzleDb
				.update(schema.studioJobs)
				.set({
					status: finalStatus,
					progress: finalStatus === 'completed' ? 100 : 0,
					resultJson: result !== undefined ? JSON.stringify(result) : null,
					updatedAt: new Date().toISOString()
				})
				.where(eq(schema.studioJobs.id, task.jobId))
				.run();
		} catch (err) {
			const aborted = task.controller.signal.aborted;
			const message = err instanceof Error ? err.message : String(err);
			studioLog.warn('studio_job_failed', { jobId: task.jobId, aborted, error: message });
			store.drizzleDb
				.update(schema.studioJobs)
				.set({
					status: aborted ? 'cancelled' : 'failed',
					error: aborted ? 'cancelled_by_operator' : message,
					updatedAt: new Date().toISOString()
				})
				.where(eq(schema.studioJobs.id, task.jobId))
				.run();
		}

		const finalJob = this.getJob(task.jobId, store);
		if (finalJob) task.resolve(finalJob);
	}
}

export const studioJobRunner = new AsyncJobRunner();

/**
 * Cross-process SQLite lease lock backed by `runtime_locks` table (prevents Web UI + Stdio MCP
 * from double-scheduling GPU workers across OS processes).
 */
export function acquireRuntimeLock(
	name: string,
	ttlMs = 120_000,
	store: StudioStore = getStudioStore()
): { acquired: boolean; ownerId: string } {
	const ownerId = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const now = Date.now();
	const expiresAt = now + Math.max(5_000, ttlMs);
	const nowIso = new Date(now).toISOString();

	const acquired = store.runTransaction(() => {
		store.drizzleDb
			.delete(schema.runtimeLocks)
			.where(lt(schema.runtimeLocks.expiresAt, now))
			.run();
		const res = store.drizzleDb
			.insert(schema.runtimeLocks)
			.values({ name, ownerId, expiresAt, updatedAt: nowIso })
			.onConflictDoNothing()
			.run();
		return res.changes === 1;
	});
	return { acquired, ownerId };
}

export function releaseRuntimeLock(
	name: string,
	ownerId: string,
	store: StudioStore = getStudioStore()
): void {
	store.runTransaction(() => {
		const row = store.drizzleDb
			.select()
			.from(schema.runtimeLocks)
			.where(eq(schema.runtimeLocks.name, name))
			.get();
		if (row && row.ownerId === ownerId) {
			store.drizzleDb.delete(schema.runtimeLocks).where(eq(schema.runtimeLocks.name, name)).run();
		}
	});
}
