// SPDX-License-Identifier: MIT
// Executable Declarative Engine Plugin Runner (`engines.d/*.json`) (Sprint A4).
//
// Turns declarative `ocs.engine.v1` and `squircle.engine.v1` manifests from static metadata
// into safe, sandboxed, GPU-locked executable providers (oneshot-cli, python-script, or
// loopback HTTP) without requiring core TypeScript changes to add new AI models.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	loadDeclarativeEngineManifests,
	resolveModelsRoots,
	resolveToolboxRoots,
	type LoadedDeclarativeEngine
} from '$lib/server/model-registry';
import { assertSafeLocalServiceUrl } from '$lib/server/net-guard';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	defaultGpuWorkerMemoryCap,
	withGpuLock
} from '$lib/server/process-guard';
import { resolveMediaRoot } from '$lib/server/studio-store';

export interface RunEnginePluginOptions {
	engineId: string;
	params?: Record<string, string | number | boolean>;
	extraArgs?: string[];
	timeoutMs?: number;
}

export interface RunEnginePluginResult {
	ok: boolean;
	engineId: string;
	transportType: string;
	elapsedSeconds: number;
	stdout?: string;
	response?: unknown;
}

function resolveArgTemplate(
	raw: string,
	vars: Record<string, string>
): string {
	let out = raw;
	for (const [k, v] of Object.entries(vars)) {
		out = out.replaceAll(`\${${k}}`, v);
	}
	return out;
}

export function findReadyEnginePlugin(engineId: string): LoadedDeclarativeEngine | undefined {
	return loadDeclarativeEngineManifests().find((e) => e.manifest.id === engineId);
}

/**
 * Executes a registered declarative engine plugin (`engines.d/*.json`) safely without a shell,
 * honoring GPU serialization (`exclusiveGpu`) and cgroup memory caps.
 */
export async function runDeclarativeEnginePlugin(
	options: RunEnginePluginOptions
): Promise<RunEnginePluginResult> {
	const entry = findReadyEnginePlugin(options.engineId);
	if (!entry) {
		throw new Error(`engine_plugin_not_found:${options.engineId}`);
	}
	if (!entry.ready) {
		throw new Error(
			`engine_plugin_not_ready:${options.engineId} (missing models: ${entry.missingModels.join(', ') || 'program'})`
		);
	}

	const { manifest } = entry;
	const params = options.params ?? {};

	// Validate required parameters declared by manifest
	for (const p of manifest.parameters) {
		if (p.required && (params[p.id] === undefined || String(params[p.id]).trim() === '')) {
			throw new Error(`engine_plugin_missing_param:${manifest.id}:${p.id}`);
		}
	}

	const toolboxRoot = resolveToolboxRoots()[0] ?? '';
	const modelsRoot = resolveModelsRoots()[0] ?? '';
	const vars: Record<string, string> = {
		toolboxRoot,
		modelsRoot,
		mediaRoot: resolveMediaRoot(),
		...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))
	};

	const t0 = performance.now();

	if (manifest.transport.type === 'http-loopback') {
		if (!manifest.transport.url) {
			throw new Error(`engine_plugin_missing_url:${manifest.id}`);
		}
		const safeUrl = assertSafeLocalServiceUrl(
			resolveArgTemplate(manifest.transport.url, vars),
			`engine:${manifest.id}`
		);
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 60_000);
		try {
			const res = await fetch(safeUrl.toString(), {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(params),
				signal: ctrl.signal
			});
			const body = await res.json().catch(() => ({ status: res.status }));
			if (!res.ok) {
				throw new Error(`engine_plugin_http_${res.status}:${manifest.id}`);
			}
			return {
				ok: true,
				engineId: manifest.id,
				transportType: 'http-loopback',
				elapsedSeconds: Number(((performance.now() - t0) / 1000).toFixed(2)),
				response: body
			};
		} finally {
			clearTimeout(timer);
		}
	}

	if (!entry.resolvedProgram || !existsSync(entry.resolvedProgram)) {
		throw new Error(`engine_plugin_program_missing:${manifest.id}`);
	}

	const resolvedArgs = [
		...manifest.transport.args.map((a) => resolveArgTemplate(a, vars)),
		...(options.extraArgs ?? [])
	];

	const progDir = dirname(entry.resolvedProgram);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH
			? `${progDir}:${process.env.LD_LIBRARY_PATH}`
			: progDir
	};

	const useGpu = manifest.resources?.exclusiveGpu !== false && manifest.resources?.accelerator !== 'cpu';
	const memoryCap = useGpu ? defaultGpuWorkerMemoryCap() : defaultFfmpegMemoryCap();

	const execOnce = () =>
		new Promise<string>((resolvePromise, rejectPromise) => {
			const guarded = buildMemoryCappedSpawn(entry.resolvedProgram!, resolvedArgs, memoryCap);
			const child = spawn(guarded.cmd, guarded.args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
			let stdout = '';
			let stderr = '';
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					child.kill('SIGTERM');
					rejectPromise(new Error(`engine_plugin_timeout:${manifest.id}`));
				}
			}, options.timeoutMs ?? 300_000);

			child.stdout?.on('data', (c) => (stdout = appendBoundedTail(stdout, c)));
			child.stderr?.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
			child.on('error', (err) => {
				clearTimeout(timer);
				if (!settled) {
					settled = true;
					rejectPromise(err);
				}
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				if (settled) return;
				settled = true;
				if (code !== 0) {
					rejectPromise(new Error(`engine_plugin_exit_${code}:${manifest.id}: ${(stderr || stdout).slice(-400)}`));
				} else {
					resolvePromise(stdout);
				}
			});
		});

	const stdout = useGpu ? await withGpuLock(execOnce) : await execOnce();

	return {
		ok: true,
		engineId: manifest.id,
		transportType: manifest.transport.type,
		elapsedSeconds: Number(((performance.now() - t0) / 1000).toFixed(2)),
		stdout
	};
}
