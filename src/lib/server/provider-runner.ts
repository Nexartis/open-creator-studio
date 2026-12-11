// SPDX-License-Identifier: MIT
// Executable Declarative Engine Plugin Runner (`engines.d/*.json`) (Sprint A4).
//
// Turns declarative `ocs.engine.v1` and `squircle.engine.v1` manifests from static metadata
// into safe, sandboxed, GPU-locked executable providers (oneshot-cli, python-script, or
// loopback HTTP) without requiring core TypeScript changes to add new AI models.

import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	resolveMediaRoots,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import {
	isAllowedEngineProgram,
	loadDeclarativeEngineManifests,
	resolveModelsRoots,
	resolveToolboxRoots,
	type DeclarativeEngineManifest,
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
	signal?: AbortSignal;
}

export interface RunEnginePluginResult {
	ok: boolean;
	engineId: string;
	transportType: string;
	elapsedSeconds: number;
	stdout?: string;
	response?: unknown;
}

const RESERVED_ENGINE_VARS = new Set(['toolboxRoot', 'modelsRoot', 'mediaRoot']);
const NUMERIC_PARAM_KINDS = new Set(['number', 'integer', 'int', 'float', 'slider']);
const BOOLEAN_PARAM_KINDS = new Set(['boolean', 'bool', 'toggle']);
const FILE_PARAM_KINDS = new Set([
	'file',
	'path',
	'directory',
	'dir',
	'input_file',
	'output_file',
	'audio',
	'video',
	'image'
]);
const EXTRA_ARG_FORBIDDEN_RE = /[\0\r\n;&|$`<>]/u;
const MAX_EXTRA_ARGS = 32;
const MAX_EXTRA_ARG_LEN = 512;
const MAX_PARAM_TEXT_LEN = 16_384;

function assertEnginePathWithinMediaRoots(
	targetPath: string,
	roots: ReadonlyArray<MediaRootEntry>
): string {
	if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
		throw new MediaRootError('media_root_path_invalid', 'Engine path parameter is invalid.', 400);
	}
	const abs = resolve(targetPath);

	let probe = abs;
	while (!existsSync(probe)) {
		try {
			const st = lstatSync(probe);
			if (st.isSymbolicLink()) {
				throw new MediaRootError(
					'media_root_escape_refused',
					`Dangling symlink refused in engine path parameter: ${probe}`,
					403
				);
			}
		} catch (err) {
			if (err instanceof MediaRootError) throw err;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	const checkedAncestor = assertPathWithinMediaRoots(probe, roots);
	if (probe === abs) {
		return checkedAncestor.realPath;
	}
	const rel = relative(probe, abs);
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Engine path parameter escapes configured media roots: ${abs}`,
			403
		);
	}
	const safeTarget = join(checkedAncestor.realPath, rel);
	const verifyRel = relative(checkedAncestor.realPath, safeTarget);
	if (verifyRel.startsWith('..') || isAbsolute(verifyRel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Engine path parameter escapes configured media roots: ${safeTarget}`,
			403
		);
	}
	return safeTarget;
}

function validateAndSanitizeParams(
	manifest: DeclarativeEngineManifest,
	rawParams: Record<string, string | number | boolean>,
	mediaRoots: ReadonlyArray<MediaRootEntry>
): {
	stringVars: Record<string, string>;
	typedParams: Record<string, string | number | boolean>;
} {
	// 1. Explicitly reject reserved root variable overrides from caller params
	for (const key of Object.keys(rawParams)) {
		if (RESERVED_ENGINE_VARS.has(key)) {
			throw new Error(`engine_plugin_reserved_param:${manifest.id}:${key}`);
		}
	}

	const declaredIds = new Set(manifest.parameters.map((p) => p.id));
	if (declaredIds.size > 0) {
		for (const key of Object.keys(rawParams)) {
			if (!declaredIds.has(key)) {
				throw new Error(`engine_plugin_unknown_param:${manifest.id}:${key}`);
			}
		}
	}

	const stringVars: Record<string, string> = {};
	const typedParams: Record<string, string | number | boolean> = {};

	for (const p of manifest.parameters) {
		let val: unknown = rawParams[p.id];
		const isEmpty = val === undefined || (typeof val === 'string' && val.trim() === '');
		if (isEmpty) {
			if (p.required) {
				throw new Error(`engine_plugin_missing_param:${manifest.id}:${p.id}`);
			}
			if (p.defaultValue === undefined) {
				continue;
			}
			val = p.defaultValue;
		}

		const kind = p.kind.trim().toLowerCase();
		if (NUMERIC_PARAM_KINDS.has(kind)) {
			const num = typeof val === 'number' ? val : Number(val);
			if (!Number.isFinite(num)) {
				throw new Error(`engine_plugin_invalid_param:${manifest.id}:${p.id}:not_a_number`);
			}
			if ((kind === 'integer' || kind === 'int') && !Number.isInteger(num)) {
				throw new Error(`engine_plugin_invalid_param:${manifest.id}:${p.id}:not_an_integer`);
			}
			if (p.minValue !== undefined && num < p.minValue) {
				throw new Error(`engine_plugin_param_out_of_range:${manifest.id}:${p.id}:below_min`);
			}
			if (p.maxValue !== undefined && num > p.maxValue) {
				throw new Error(`engine_plugin_param_out_of_range:${manifest.id}:${p.id}:above_max`);
			}
			typedParams[p.id] = num;
			stringVars[p.id] = String(num);
			continue;
		}

		if (BOOLEAN_PARAM_KINDS.has(kind)) {
			let boolVal: boolean;
			if (typeof val === 'boolean') {
				boolVal = val;
			} else if (val === 'true' || val === 'false') {
				boolVal = val === 'true';
			} else {
				throw new Error(`engine_plugin_invalid_param:${manifest.id}:${p.id}:not_a_boolean`);
			}
			typedParams[p.id] = boolVal;
			stringVars[p.id] = String(boolVal);
			continue;
		}

		const strVal = String(val);
		if (strVal.includes('\0')) {
			throw new Error(`engine_plugin_invalid_param:${manifest.id}:${p.id}:nul_byte`);
		}
		if (FILE_PARAM_KINDS.has(kind)) {
			const safePath = assertEnginePathWithinMediaRoots(strVal, mediaRoots);
			typedParams[p.id] = safePath;
			stringVars[p.id] = safePath;
			continue;
		}

		if (strVal.length > MAX_PARAM_TEXT_LEN) {
			throw new Error(`engine_plugin_invalid_param:${manifest.id}:${p.id}:too_long`);
		}
		typedParams[p.id] = typeof val === 'number' || typeof val === 'boolean' ? val : strVal;
		stringVars[p.id] = strVal;
	}

	// If manifest declared zero parameter schemas, pass through validated primitive params
	if (manifest.parameters.length === 0) {
		for (const [key, val] of Object.entries(rawParams)) {
			const strVal = String(val);
			if (strVal.includes('\0') || strVal.length > MAX_PARAM_TEXT_LEN) {
				throw new Error(`engine_plugin_invalid_param:${manifest.id}:${key}`);
			}
			typedParams[key] = val;
			stringVars[key] = strVal;
		}
	}

	return { stringVars, typedParams };
}

function validateExtraArgs(
	manifest: DeclarativeEngineManifest,
	extraArgs: string[] | undefined,
	mediaRoots: ReadonlyArray<MediaRootEntry>
): string[] {
	if (!extraArgs || extraArgs.length === 0) return [];
	const allowExtra =
		manifest.allowExtraArgs === true || manifest.transport.allowExtraArgs === true;
	if (!allowExtra) {
		throw new Error(`engine_plugin_extra_args_not_allowed:${manifest.id}`);
	}
	if (extraArgs.length > MAX_EXTRA_ARGS) {
		throw new Error(`engine_plugin_extra_args_limit_exceeded:${manifest.id}`);
	}

	const sanitized: string[] = [];
	for (const rawArg of extraArgs) {
		if (typeof rawArg !== 'string' || rawArg.length > MAX_EXTRA_ARG_LEN) {
			throw new Error(`engine_plugin_invalid_extra_arg:${manifest.id}`);
		}
		if (EXTRA_ARG_FORBIDDEN_RE.test(rawArg)) {
			throw new Error(`engine_plugin_unsafe_extra_arg:${manifest.id}`);
		}

		// Confine any path-like value (direct or after `--flag=value`) strictly inside media roots
		const eqIdx = rawArg.startsWith('-') ? rawArg.indexOf('=') : -1;
		const candidateValue = eqIdx > 0 ? rawArg.slice(eqIdx + 1) : rawArg;
		if (
			candidateValue.startsWith('/') ||
			candidateValue.startsWith('~') ||
			/(^|[\\/])\.\.([\\/]|$)/u.test(candidateValue)
		) {
			if (candidateValue.startsWith('~')) {
				throw new Error(`engine_plugin_unsafe_extra_arg:${manifest.id}`);
			}
			const safePath = assertEnginePathWithinMediaRoots(candidateValue, mediaRoots);
			sanitized.push(eqIdx > 0 ? `${rawArg.slice(0, eqIdx + 1)}${safePath}` : safePath);
		} else {
			sanitized.push(rawArg);
		}
	}
	return sanitized;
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
 * honoring parameter schema validation, media-root confinement, reserved variable protection,
 * GPU serialization (`exclusiveGpu`), cgroup memory caps, and AbortSignal cancellation.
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
	if (options.signal?.aborted) {
		throw new Error(`engine_plugin_aborted:${entry.manifest.id}`);
	}

	const { manifest } = entry;
	const mediaRoot = resolveMediaRoot();
	const mediaRoots = resolveMediaRoots(process.env, mediaRoot);
	const { stringVars, typedParams } = validateAndSanitizeParams(
		manifest,
		options.params ?? {},
		mediaRoots
	);
	const safeExtraArgs = validateExtraArgs(manifest, options.extraArgs, mediaRoots);

	const toolboxRoots = resolveToolboxRoots();
	const toolboxRoot = toolboxRoots[0] ?? '';
	const modelsRoot = resolveModelsRoots()[0] ?? '';
	// Reserved root variables ALWAYS placed AFTER sanitized user params so they can never be overridden.
	const vars: Record<string, string> = {
		...stringVars,
		toolboxRoot,
		modelsRoot,
		mediaRoot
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
		const onCallerAbort = () => ctrl.abort();
		options.signal?.addEventListener('abort', onCallerAbort, { once: true });
		const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 60_000);
		try {
			const res = await fetch(safeUrl.toString(), {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(typedParams),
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
		} catch (err) {
			if (options.signal?.aborted) {
				throw new Error(`engine_plugin_aborted:${manifest.id}`);
			}
			throw err;
		} finally {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onCallerAbort);
		}
	}

	if (!entry.resolvedProgram || !existsSync(entry.resolvedProgram)) {
		throw new Error(`engine_plugin_program_missing:${manifest.id}`);
	}
	const programCheck = isAllowedEngineProgram(entry.resolvedProgram, toolboxRoots);
	if (!programCheck.allowed || !programCheck.realPath) {
		throw new Error(
			`engine_plugin_program_refused:${manifest.id}:${programCheck.reason ?? 'disallowed'}`
		);
	}
	const verifiedProgram = programCheck.realPath;

	const resolvedArgs = [
		...manifest.transport.args.map((a) => resolveArgTemplate(a, vars)),
		...safeExtraArgs
	];

	const progDir = dirname(verifiedProgram);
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
			if (options.signal?.aborted) {
				rejectPromise(new Error(`engine_plugin_aborted:${manifest.id}`));
				return;
			}

			const guarded = buildMemoryCappedSpawn(verifiedProgram, resolvedArgs, memoryCap);
			const child = spawn(guarded.cmd, guarded.args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
			let stdout = '';
			let stderr = '';
			let settled = false;

			const killChildCleanly = () => {
				try {
					child.kill('SIGTERM');
				} catch {
					// already exited
				}
				const forceTimer = setTimeout(() => {
					try {
						child.kill('SIGKILL');
					} catch {
						// already exited
					}
				}, 500);
				forceTimer.unref();
			};

			const cleanupListeners = () => {
				clearTimeout(timer);
				if (options.signal) {
					options.signal.removeEventListener('abort', onAbort);
				}
			};

			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanupListeners();
				killChildCleanly();
				rejectPromise(new Error(`engine_plugin_aborted:${manifest.id}`));
			};

			if (options.signal) {
				options.signal.addEventListener('abort', onAbort, { once: true });
			}

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					cleanupListeners();
					killChildCleanly();
					rejectPromise(new Error(`engine_plugin_timeout:${manifest.id}`));
				}
			}, options.timeoutMs ?? 300_000);

			child.stdout?.on('data', (c) => (stdout = appendBoundedTail(stdout, c)));
			child.stderr?.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
			child.on('error', (err) => {
				cleanupListeners();
				if (!settled) {
					settled = true;
					rejectPromise(err);
				}
			});
			child.on('close', (code) => {
				cleanupListeners();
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
