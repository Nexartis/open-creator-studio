// SPDX-License-Identifier: MIT
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { checkTools } from '@open-creator-studio/addon-cubicube-manager/handoff';
import { assertWorkspaceDirInJail, readLocalWorkspaceMeta } from './cubicube-workspace-client';

export const preflightInput = z
	.strictObject({
		workspaceDir: z.string().trim().min(1).max(2048),
		target: z.enum(['managed_pages', 'core', 'cube', 'universal_app']),
		cubeSlug: z
			.string()
			.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
			.max(100)
			.optional()
	})
	.refine(
		(v) => (v.target === 'cube' ? !!v.cubeSlug : !v.cubeSlug),
		'Supply cubeSlug only for a Cube package.'
	);
type Input = z.infer<typeof preflightInput>;

// Only inspect a fixed set of names below an approved root. Never follow a
// project link, load package code or pass a workspace path to a subprocess.
function regular(root: string, ...parts: string[]) {
	let path = root;
	for (const [i, part] of parts.entries()) {
		path = join(path, part);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info || info.isSymbolicLink() || (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()))
			return false;
	}
	return true;
}
function manifest(root: string) {
	if (!regular(root, 'package.json')) return null;
	const fd = openSync(
		join(root, 'package.json'),
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
	);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > 262144 || !st.size) return null;
		const buf = Buffer.alloc(st.size);
		if (readSync(fd, buf, 0, st.size, 0) !== st.size) return null;
		return z
			.object({
				packageManager: z.string().optional(),
				engines: z.object({ node: z.string().optional() }).optional(),
				scripts: z.record(z.string(), z.string()).default({}),
				devDependencies: z.record(z.string(), z.string()).default({}),
				dependencies: z.record(z.string(), z.string()).default({})
			})
			.parse(JSON.parse(buf.toString('utf8')));
	} finally {
		closeSync(fd);
	}
}
export async function preflight(input: Input) {
	const { workspaceDir, target, cubeSlug } = preflightInput.parse(input);
	try {
		const root = assertWorkspaceDirInJail(workspaceDir);
		const missing: string[] = [],
			review: string[] = [];
		const meta = readLocalWorkspaceMeta(root);
		if (target === 'managed_pages') {
			if (meta?.mode !== 'managed_core_cubi' || !meta.treeSha || !meta.baseCommitSha)
				missing.push('Verified managed workspace and source tree');
			if (!regular(root, '_context', 'CUBI_AGENT_GUIDE.md')) missing.push('Workspace guide');
			if (meta?.source === 'github_branch' && meta.releaseId === null)
				review.push(
					'Compare the pinned commit with the completed deployment before editing. No active release was supplied.'
				);
			else if (meta?.source !== 'active_release') missing.push('Verified managed active-release pull');
			return {
				target,
				ok: missing.length === 0 && review.length === 0,
				missing,
				review,
				next: 'Compare deployment and approved commit, then run cubi_code_validate. Pegasus provides the build tools.'
			};
		}
		if (meta && !(meta.mode === 'universal_app' && target === 'universal_app')) {
			return {
				target,
				ok: false,
				missing: ['Separate source checkout'],
				review: ['Managed page workspaces cannot be used as platform or universal app source.']
			};
		}
		const info = manifest(root);
		if (!info) return { target, ok: false, missing: ['Readable package.json'], review };
		const tools = await checkTools(target);
		const manager = info.packageManager?.match(/^pnpm@(\d+\.\d+\.\d+)(?:\+sha\d+\.[0-9a-f]+)?$/)?.[1];
		missing.push(
			...tools.missing.filter((s) => manager || target !== 'universal_app' || !s.startsWith('pnpm'))
		);
		if (manager && tools.pnpm !== manager)
			review.push(`Confirm the pinned pnpm ${manager} via Corepack before installing.`);
		if (!manager) {
			if (target === 'universal_app') review.push('Check the app package manager and lockfile.');
			else missing.push('Pinned pnpm version');
		}
		if ((manager || target !== 'universal_app') && !regular(root, 'pnpm-lock.yaml'))
			missing.push('pnpm-lock.yaml');
		// Conservatively match the current starter engines. Unknown ranges stay
		// subject to review and never become an automatic install or build.
		const engines = ['>=20.19.0', '>=22.17.0', '>=22.5.0', '^20.19.0 || ^22.12.0 || >=24.0.0'];
		if (!engines.includes(info.engines?.node ?? '')) review.push('Verify this package’s Node engine range.');
		if (target === 'core' && !regular(root, 'cube.jsonc')) missing.push('Core Cubi manifest');
		if (target === 'cube' && !regular(root, 'cubes', cubeSlug!, 'cube.jsonc')) missing.push('Cube manifest');
		const scripts =
			target === 'core'
				? ['dev', 'check', 'test', 'build']
				: target === 'cube'
					? ['validate', 'test', 'build']
					: ['build'];
		for (const script of scripts) if (!info.scripts[script]?.trim()) missing.push(`Script ${script}`);
		const deps = { ...info.dependencies, ...info.devDependencies };
		for (const [pkg, bin] of [
			['typescript', 'tsc'],
			['wrangler', 'wrangler'],
			['vite', 'vite'],
			['svelte-check', 'svelte-check'],
			['vitest', 'vitest']
		]) {
			const required =
				target === 'core'
					? pkg !== 'vitest'
					: target === 'cube'
						? ['typescript', 'wrangler'].includes(pkg)
						: false;
			if (!required && !Object.hasOwn(deps, pkg)) continue;
			if (!Object.hasOwn(deps, pkg)) missing.push(`Dependency ${pkg}`);
			if (!regular(root, 'node_modules', '.bin', bin + (process.platform === 'win32' ? '.cmd' : '')))
				missing.push(`Local ${bin}`);
		}
		return {
			target,
			ok: missing.length === 0 && review.length === 0,
			missing,
			review,
			baseline: tools,
			scope: 'Local checks only. Inspect scripts and bindings before use. No project commands ran.'
		};
	} catch {
		return { target, ok: false, missing: ['Accessible workspace and valid manifest required'], review: [] };
	}
}
