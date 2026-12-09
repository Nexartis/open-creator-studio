// SPDX-License-Identifier: MIT
// Safe Isolated `git worktree` Self-Extensibility Plane (`studio_dev_*`):
// - Protected branch refusal (`main`, `master`, `dev`, `develop`, `prod`, `production`)
// - Strict path containment blocking `..`, `.git`, `.env*`, `*.key`, `*.pem`, symlinks escaping root
// - 2-stage atomic pre-validation on `studioDevApplyPatch` + MIT SPDX hygiene gate
// - Deterministic working-tree SHA-256 verification receipt (`audit:oss` + `check` + `test:unit`).

import { spawnSync } from 'node:child_process';
import { runSubprocess } from '$lib/server/process-runner';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getStudioStore, resolveStudioDataDir } from '$lib/server/studio-store';

export const PROTECTED_BRANCHES = new Set([
	'main',
	'master',
	'dev',
	'develop',
	'prod',
	'production',
	'release'
]);

const SPDX_REQUIRED_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.svelte', '.css', '.sh']);

const FORBIDDEN_OSS_CONTENT = [
	{ name: 'non_mit_spdx', re: /SPDX-License-Identifier:[ \t]+(?!MIT(?:\s|$|\*|--))[^\r\n]+/u },
	{ name: 'proprietary_license_ref', re: /LicenseRef-[A-Za-z0-9._-]*Proprietary/iu },
	{ name: 'private_key_block', re: new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----', 'u') }
];

function runGit(cwd: string, args: string[], timeoutMs = 15_000): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		timeout: timeoutMs
	});
	return {
		ok: res.status === 0,
		stdout: (res.stdout || '').trim(),
		stderr: (res.stderr || '').trim()
	};
}

export function isProtectedBranch(branch: string): boolean {
	const cleaned = branch.trim().replace(/^refs\/heads\//, '').toLowerCase();
	if (!cleaned || cleaned === 'head') return true;
	return PROTECTED_BRANCHES.has(cleaned);
}

/**
 * Strict repo path containment:
 * Blocks `..`, absolute paths, NUL bytes, `.git/**`, `.env*`, `*.key`, `*.pem`, `*.p12`, and escaping symlinks.
 */
export function assertSafeRepoPath(rootDir: string, relPath: string): string {
	if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
		throw new Error(`unsafe_repo_path:${relPath}`);
	}
	const normalizedParts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
	if (normalizedParts.length === 0) {
		throw new Error('empty_repo_path');
	}
	for (const part of normalizedParts) {
		if (part === '.' || part === '..') {
			throw new Error(`path_traversal_blocked:${relPath}`);
		}
		if (part === '.git') {
			throw new Error(`git_dir_blocked:${relPath}`);
		}
		if (/^\.env($|\.)/i.test(part)) {
			throw new Error(`dotenv_blocked:${relPath}`);
		}
		if (/\.(key|pem|p12|pfx)$/i.test(part)) {
			throw new Error(`secret_key_file_blocked:${relPath}`);
		}
	}

	const rootReal = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
	const resolvedTarget = resolve(rootReal, ...normalizedParts);
	if (resolvedTarget !== rootReal && !resolvedTarget.startsWith(rootReal + sep)) {
		throw new Error(`path_escapes_root:${relPath}`);
	}

	// Walk target + ancestors using lstatSync so dangling symlinks cannot escape the worktree root
	let cursor = resolvedTarget;
	while (cursor !== rootReal && cursor !== dirname(cursor)) {
		let stat: ReturnType<typeof lstatSync> | null = null;
		try {
			stat = lstatSync(cursor);
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'ENOENT') {
				throw err;
			}
		}
		if (stat && stat.isSymbolicLink()) {
			let realTarget: string;
			try {
				realTarget = realpathSync(cursor);
			} catch {
				throw new Error(`dangling_symlink_blocked:${relPath}`);
			}
			if (realTarget !== rootReal && !realTarget.startsWith(rootReal + sep)) {
				throw new Error(`symlink_escapes_root:${relPath}`);
			}
		}
		cursor = dirname(cursor);
	}

	return resolvedTarget;
}

const VALID_BASE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/~^-]{0,64}$/;

export function assertValidBaseRef(rawBaseRef: string): string {
	const baseRef = rawBaseRef.trim();
	if (
		!baseRef ||
		baseRef.startsWith('-') ||
		baseRef.includes('..') ||
		!VALID_BASE_REF_RE.test(baseRef)
	) {
		throw new Error(`invalid_base_ref:${rawBaseRef}`);
	}
	return baseRef;
}

export function resolvePrimaryRepoRoot(): string {
	const configured = process.env.OPEN_CREATOR_REPO_ROOT?.trim() || process.cwd();
	const abs = resolve(configured);
	return existsSync(abs) ? realpathSync(abs) : abs;
}

export function resolveSelfDevWorktreeBaseDir(): string {
	const base = resolve(join(resolveStudioDataDir(), 'self-dev-worktrees'));
	return existsSync(base) ? realpathSync(base) : base;
}

/**
 * Strictly confines any `repoRoot` or `worktreePath` parameter to EITHER:
 * 1. The canonical primary repository root, OR
 * 2. A realpath-contained subdirectory strictly under `join(resolveStudioDataDir(), 'self-dev-worktrees')`.
 */
export function assertAllowedSelfDevRoot(
	candidatePath?: string,
	options?: { allowPrimaryRepo?: boolean }
): string {
	const primaryRoot = resolvePrimaryRepoRoot();
	const worktreeBase = resolveSelfDevWorktreeBaseDir();
	if (!candidatePath || !candidatePath.trim()) {
		if (options?.allowPrimaryRepo === false) {
			throw new Error('self_dev_worktree_path_required');
		}
		return primaryRoot;
	}
	const raw = candidatePath.trim();
	if (raw.includes('\0')) {
		throw new Error(`self_dev_path_outside_allowed_roots:${raw}`);
	}
	const resolvedCandidate = resolve(raw);
	let canonical: string;
	try {
		canonical = realpathSync(resolvedCandidate);
	} catch {
		throw new Error(`self_dev_path_outside_allowed_roots:${raw}`);
	}
	if (options?.allowPrimaryRepo !== false && canonical === primaryRoot) {
		return canonical;
	}
	if (canonical.startsWith(worktreeBase + sep)) {
		return canonical;
	}
	throw new Error(`self_dev_path_outside_allowed_roots:${raw}`);
}

export function assertMitSpdxAndHygiene(relPath: string, content: string): void {
	const ext = extname(relPath).toLowerCase();
	if (SPDX_REQUIRED_EXTS.has(ext)) {
		const headerWindow = content.split(/\r?\n/).slice(0, 4).join('\n');
		if (!headerWindow.includes('SPDX-License-Identifier: MIT')) {
			throw new Error(`missing_mit_spdx_header:${relPath}`);
		}
	}
	for (const rule of FORBIDDEN_OSS_CONTENT) {
		if (rule.re.test(content)) {
			throw new Error(`oss_hygiene_violation:${rule.name}:${relPath}`);
		}
	}
}

export function getCurrentBranch(cwd: string): string {
	const res = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
	return res.ok ? res.stdout : 'HEAD';
}

export function computeWorktreeTreeSha256(worktreePath: string): string {
	const rootReal = realpathSync(worktreePath);
	const hash = createHash('sha256');
	const ignoreDirs = new Set(['.git', 'node_modules', '.svelte-kit', 'build', 'dist', 'test-results']);
	const files: string[] = [];

	const walk = (dir: string) => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (ignoreDirs.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				files.push(relative(rootReal, full).replace(/\\/g, '/'));
			}
		}
	};
	walk(rootReal);
	files.sort();

	for (const rel of files) {
		hash.update(`F:${rel}\0`);
		hash.update(readFileSync(join(rootReal, rel)));
		hash.update('\0');
	}
	return hash.digest('hex');
}

export interface SelfDevVerificationReceipt {
	worktreePath: string;
	branch: string;
	treeSha256: string;
	ok: boolean;
	checks: Array<{
		name: string;
		command: string;
		ok: boolean;
		durationMs: number;
		outputTail: string;
	}>;
	verifiedAt: string;
}

const SELF_DEV_RECEIPT_META_KEY = 'self_dev_last_verification_v1';
let lastVerificationReceipt: SelfDevVerificationReceipt | null = null;
let loadedVerificationReceiptFromDb = false;

function readPersistedVerificationReceipt(): SelfDevVerificationReceipt | null {
	if (lastVerificationReceipt) return lastVerificationReceipt;
	if (loadedVerificationReceiptFromDb) return null;
	loadedVerificationReceiptFromDb = true;
	try {
		const raw = getStudioStore().getMeta(SELF_DEV_RECEIPT_META_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as SelfDevVerificationReceipt;
		if (parsed && typeof parsed.treeSha256 === 'string' && typeof parsed.worktreePath === 'string') {
			lastVerificationReceipt = parsed;
			return parsed;
		}
	} catch {
		// best effort
	}
	return null;
}

function saveVerificationReceipt(receipt: SelfDevVerificationReceipt | null): void {
	lastVerificationReceipt = receipt;
	loadedVerificationReceiptFromDb = true;
	try {
		getStudioStore().setMeta(SELF_DEV_RECEIPT_META_KEY, receipt ? JSON.stringify(receipt) : '');
	} catch {
		// best effort
	}
}

export function clearLastVerificationReceiptForTest(): void {
	saveVerificationReceipt(null);
}

export function studioDevStatus(repoRoot?: string) {
	const root = assertAllowedSelfDevRoot(repoRoot, { allowPrimaryRepo: true });
	const branch = getCurrentBranch(root);
	const wt = runGit(root, ['worktree', 'list', '--porcelain']);
	const worktrees: Array<{ path: string; branch: string | null }> = [];
	if (wt.ok && wt.stdout) {
		let current: { path: string; branch: string | null } | null = null;
		for (const line of wt.stdout.split(/\r?\n/)) {
			if (line.startsWith('worktree ')) {
				if (current) worktrees.push(current);
				current = { path: line.slice(9).trim(), branch: null };
			} else if (line.startsWith('branch ') && current) {
				current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
			}
		}
		if (current) worktrees.push(current);
	}
	const status = runGit(root, ['status', '--short']);
	return {
		repoRoot: root,
		branch,
		protectedBranch: isProtectedBranch(branch),
		dirtyFiles: status.ok && status.stdout ? status.stdout.split(/\r?\n/).filter(Boolean) : [],
		worktrees,
		lastVerification: readPersistedVerificationReceipt()
	};
}

export function studioDevSearchCode(options: {
	query: string;
	pathPrefix?: string;
	maxResults?: number;
	worktreePath?: string;
}): Array<{ file: string; line: number; text: string }> {
	const root = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: true });
	const query = options.query.trim();
	if (!query) return [];
	const maxResults = Math.max(1, Math.min(200, options.maxResults ?? 40));
	const searchRoot = options.pathPrefix ? assertSafeRepoPath(root, options.pathPrefix) : root;
	const ignoreDirs = new Set(['.git', 'node_modules', '.svelte-kit', 'build', 'dist', 'test-results']);
	const results: Array<{ file: string; line: number; text: string }> = [];
	const needle = query.toLowerCase();

	const walk = (dir: string) => {
		if (results.length >= maxResults) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (results.length >= maxResults) return;
			if (ignoreDirs.has(entry.name) || /^\.env($|\.)/i.test(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && !/\.(png|jpe?g|mp4|wav|m4a|db|sqlite|woff2?|ttf|bin)$/i.test(entry.name)) {
				let content: string;
				try {
					content = readFileSync(full, 'utf8');
				} catch {
					continue;
				}
				const lines = content.split(/\r?\n/);
				const rel = relative(root, full).replace(/\\/g, '/');
				for (let i = 0; i < lines.length; i++) {
					if (lines[i].toLowerCase().includes(needle)) {
						results.push({ file: rel, line: i + 1, text: lines[i].slice(0, 240) });
						if (results.length >= maxResults) return;
					}
				}
			}
		}
	};

	walk(searchRoot);
	return results;
}

export function studioDevReadFile(options: {
	filePath: string;
	startLine?: number;
	endLine?: number;
	worktreePath?: string;
}): { filePath: string; totalLines: number; startLine: number; endLine: number; content: string } {
	const root = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: true });
	const abs = assertSafeRepoPath(root, options.filePath);
	if (!existsSync(abs)) {
		throw new Error(`file_not_found:${options.filePath}`);
	}
	const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
	const start = Math.max(1, options.startLine ?? 1);
	const end = Math.min(lines.length, options.endLine ?? Math.min(lines.length, start + 249));
	return {
		filePath: options.filePath,
		totalLines: lines.length,
		startLine: start,
		endLine: end,
		content: lines.slice(start - 1, end).join('\n')
	};
}

export function studioDevDiff(options?: { worktreePath?: string }) {
	const root = assertAllowedSelfDevRoot(options?.worktreePath, { allowPrimaryRepo: true });
	const branch = getCurrentBranch(root);
	const diff = runGit(root, ['diff', '--unified=3']);
	const status = runGit(root, ['status', '--short']);
	return {
		worktreePath: root,
		branch,
		protectedBranch: isProtectedBranch(branch),
		statusShort: status.stdout,
		diff: diff.stdout.slice(0, 64_000)
	};
}

export function studioDevCheckoutWorkspace(options: {
	branchName: string;
	baseRef?: string;
	repoRoot?: string;
	worktreeBaseDir?: string;
}): { ok: boolean; branch: string; worktreePath: string; created: boolean } {
	const repoRoot = assertAllowedSelfDevRoot(options.repoRoot, { allowPrimaryRepo: true });
	const branchName = options.branchName.trim();
	if (!/^[a-z0-9][a-z0-9._/-]{1,64}$/i.test(branchName) || branchName.includes('..')) {
		throw new Error(`invalid_branch_name:${branchName}`);
	}
	if (isProtectedBranch(branchName)) {
		throw new Error(`protected_branch_refused:${branchName}`);
	}

	const baseRef = assertValidBaseRef(options.baseRef ?? 'HEAD');
	const slug = branchName.replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
	const canonicalAllowedBase = resolve(join(resolveStudioDataDir(), 'self-dev-worktrees'));
	mkdirSync(canonicalAllowedBase, { recursive: true });
	const canonicalAllowedBaseReal = realpathSync(canonicalAllowedBase);

	let baseDirReal = canonicalAllowedBaseReal;
	if (options.worktreeBaseDir?.trim()) {
		const requestedBase = resolve(options.worktreeBaseDir.trim());
		mkdirSync(requestedBase, { recursive: true });
		const requestedReal = realpathSync(requestedBase);
		if (
			requestedReal !== canonicalAllowedBaseReal &&
			!requestedReal.startsWith(canonicalAllowedBaseReal + sep)
		) {
			throw new Error(`self_dev_path_outside_allowed_roots:${options.worktreeBaseDir}`);
		}
		baseDirReal = requestedReal;
	}

	const worktreePath = resolve(join(baseDirReal, slug));
	if (!worktreePath.startsWith(baseDirReal + sep)) {
		throw new Error(`self_dev_path_outside_allowed_roots:${slug}`);
	}

	if (existsSync(worktreePath)) {
		const realExisting = realpathSync(worktreePath);
		if (!realExisting.startsWith(canonicalAllowedBaseReal + sep)) {
			throw new Error(`self_dev_path_outside_allowed_roots:${worktreePath}`);
		}
		const existingBranch = getCurrentBranch(realExisting);
		if (isProtectedBranch(existingBranch)) {
			throw new Error(`protected_branch_refused:${existingBranch}`);
		}
		return { ok: true, branch: existingBranch, worktreePath: realExisting, created: false };
	}

	const branchExists = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]).ok;
	const addArgs = branchExists
		? ['worktree', 'add', worktreePath, branchName]
		: ['worktree', 'add', '-b', branchName, worktreePath, baseRef];
	const added = runGit(repoRoot, addArgs, 30_000);
	if (!added.ok) {
		throw new Error(`worktree_checkout_failed:${added.stderr || added.stdout}`);
	}
	return { ok: true, branch: branchName, worktreePath: realpathSync(worktreePath), created: true };
}

export type PatchOperation =
	| { kind: 'write'; filePath: string; content: string }
	| { kind: 'replace'; filePath: string; target: string; replacement: string }
	| { kind: 'delete'; filePath: string };

/**
 * 2-stage atomic pre-validation patch engine:
 * Stage 1 validates branch protection, strict path containment, exact target matches, and MIT SPDX hygiene in memory.
 * Stage 2 writes all staged mutations with rollback on unexpected IO error.
 */
export function studioDevApplyPatch(options: {
	worktreePath: string;
	operations: PatchOperation[];
}): { ok: true; branch: string; filesChanged: string[]; treeSha256: string } {
	const worktreePath = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: false });
	const branch = getCurrentBranch(worktreePath);
	if (isProtectedBranch(branch)) {
		throw new Error(`protected_branch_refused:${branch}`);
	}
	if (!Array.isArray(options.operations) || options.operations.length === 0) {
		throw new Error('patch_operations_empty');
	}

	// Stage 1: Full in-memory pre-validation
	const staged = new Map<string, { abs: string; rel: string; prev: string | null; next: string | null }>();

	for (const op of options.operations) {
		const abs = assertSafeRepoPath(worktreePath, op.filePath);
		const prior = staged.get(abs);
		const currentExists = prior ? prior.next !== null : existsSync(abs);
		const currentContent = prior
			? prior.next
			: currentExists
				? readFileSync(abs, 'utf8')
				: null;

		if (op.kind === 'write') {
			assertMitSpdxAndHygiene(op.filePath, op.content);
			staged.set(abs, {
				abs,
				rel: op.filePath,
				prev: prior ? prior.prev : currentContent,
				next: op.content
			});
		} else if (op.kind === 'replace') {
			if (currentContent === null) {
				throw new Error(`replace_target_file_missing:${op.filePath}`);
			}
			if (!op.target || !currentContent.includes(op.target)) {
				throw new Error(`replace_target_not_found:${op.filePath}`);
			}
			const updated = currentContent.replace(op.target, () => op.replacement);
			assertMitSpdxAndHygiene(op.filePath, updated);
			staged.set(abs, {
				abs,
				rel: op.filePath,
				prev: prior ? prior.prev : currentContent,
				next: updated
			});
		} else if (op.kind === 'delete') {
			if (!currentExists) {
				throw new Error(`delete_target_missing:${op.filePath}`);
			}
			staged.set(abs, {
				abs,
				rel: op.filePath,
				prev: prior ? prior.prev : currentContent,
				next: null
			});
		}
	}

	// Stage 2: Apply with rollback on IO failure
	const applied: Array<{ abs: string; prev: string | null }> = [];
	try {
		for (const item of staged.values()) {
			if (item.next === null) {
				rmSync(item.abs, { force: true });
			} else {
				mkdirSync(dirname(item.abs), { recursive: true });
				writeFileSync(item.abs, item.next, 'utf8');
			}
			applied.push({ abs: item.abs, prev: item.prev });
		}
	} catch (err) {
		for (const rollback of applied.reverse()) {
			try {
				if (rollback.prev === null) {
					rmSync(rollback.abs, { force: true });
				} else {
					writeFileSync(rollback.abs, rollback.prev, 'utf8');
				}
			} catch {
				// best-effort rollback
			}
		}
		throw err;
	}

	return {
		ok: true,
		branch,
		filesChanged: Array.from(staged.values()).map((s) => s.rel),
		treeSha256: computeWorktreeTreeSha256(worktreePath)
	};
}

export function studioDevVerify(options: {
	worktreePath: string;
	checks?: Array<{ name: string; cmd: string; args: string[] }>;
}): SelfDevVerificationReceipt {
	const worktreePath = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: true });
	const branch = getCurrentBranch(worktreePath);
	const treeSha256 = computeWorktreeTreeSha256(worktreePath);

	const plan = options.checks ?? [
		{ name: 'audit:oss', cmd: 'pnpm', args: ['run', 'audit:oss'] },
		{ name: 'check', cmd: 'pnpm', args: ['run', 'check'] },
		{ name: 'test:unit', cmd: 'pnpm', args: ['run', 'test:unit'] }
	];

	const results: SelfDevVerificationReceipt['checks'] = [];
	let allOk = true;

	for (const step of plan) {
		const t0 = performance.now();
		const res = spawnSync(step.cmd, step.args, {
			cwd: worktreePath,
			encoding: 'utf8',
			timeout: 180_000
		});
		const durationMs = Math.round(performance.now() - t0);
		const ok = res.status === 0;
		if (!ok) allOk = false;
		const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
		results.push({
			name: step.name,
			command: `${step.cmd} ${step.args.join(' ')}`,
			ok,
			durationMs,
			outputTail: combined.slice(-1500)
		});
		if (!ok) break;
	}

	const receipt: SelfDevVerificationReceipt = {
		worktreePath,
		branch,
		treeSha256,
		ok: allOk,
		checks: results,
		verifiedAt: new Date().toISOString()
	};
	saveVerificationReceipt(receipt);
	return receipt;
}

/**
 * Non-blocking async verification runner using `runSubprocess` so long verification suites
 * never stall the SvelteKit / SSE event loop while producing the same deterministic receipt.
 */
export async function studioDevVerifyAsync(options: {
	worktreePath: string;
	checks?: Array<{ name: string; cmd: string; args: string[] }>;
	signal?: AbortSignal;
}): Promise<SelfDevVerificationReceipt> {
	const worktreePath = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: true });
	const branch = getCurrentBranch(worktreePath);
	const treeSha256 = computeWorktreeTreeSha256(worktreePath);

	const plan = options.checks ?? [
		{ name: 'audit:oss', cmd: 'pnpm', args: ['run', 'audit:oss'] },
		{ name: 'check', cmd: 'pnpm', args: ['run', 'check'] },
		{ name: 'test:unit', cmd: 'pnpm', args: ['run', 'test:unit'] }
	];

	const results: SelfDevVerificationReceipt['checks'] = [];
	let allOk = true;

	for (const step of plan) {
		const t0 = performance.now();
		const res = await runSubprocess(step.cmd, step.args, {
			cwd: worktreePath,
			timeoutMs: 180_000,
			signal: options.signal
		});
		const durationMs = Math.round(performance.now() - t0);
		const ok = res.code === 0;
		if (!ok) allOk = false;
		const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
		results.push({
			name: step.name,
			command: `${step.cmd} ${step.args.join(' ')}`,
			ok,
			durationMs,
			outputTail: combined.slice(-1500)
		});
		if (!ok) break;
	}

	const receipt: SelfDevVerificationReceipt = {
		worktreePath,
		branch,
		treeSha256,
		ok: allOk,
		checks: results,
		verifiedAt: new Date().toISOString()
	};
	saveVerificationReceipt(receipt);
	return receipt;
}

export function studioDevCommit(options: {
	worktreePath: string;
	message: string;
	expectedTreeSha256?: string;
}): { ok: true; branch: string; commitSha: string; treeSha256: string } {
	const worktreePath = assertAllowedSelfDevRoot(options.worktreePath, { allowPrimaryRepo: false });
	const branch = getCurrentBranch(worktreePath);
	if (isProtectedBranch(branch)) {
		throw new Error(`protected_branch_refused:${branch}`);
	}
	const message = options.message.trim();
	if (message.length < 4) {
		throw new Error('commit_message_too_short');
	}

	const actualTreeSha256 = computeWorktreeTreeSha256(worktreePath);
	const receipt = readPersistedVerificationReceipt();
	if (!receipt || !receipt.ok) {
		throw new Error('verification_receipt_required:run_studio_dev_verify_first');
	}
	const verifiedRoot = existsSync(receipt.worktreePath)
		? realpathSync(receipt.worktreePath)
		: resolve(receipt.worktreePath);
	if (verifiedRoot !== worktreePath) {
		throw new Error('verification_receipt_worktree_mismatch');
	}
	if (receipt.treeSha256 !== actualTreeSha256) {
		throw new Error(
			`verification_receipt_stale:verified_${receipt.treeSha256}_got_${actualTreeSha256}`
		);
	}
	if (options.expectedTreeSha256 && options.expectedTreeSha256 !== actualTreeSha256) {
		throw new Error(`verification_receipt_stale:expected_${options.expectedTreeSha256}_got_${actualTreeSha256}`);
	}

	const add = runGit(worktreePath, ['add', '-A']);
	if (!add.ok) throw new Error(`git_add_failed:${add.stderr}`);

	const commit = runGit(worktreePath, ['commit', '-m', message]);
	if (!commit.ok) throw new Error(`git_commit_failed:${commit.stderr || commit.stdout}`);

	const rev = runGit(worktreePath, ['rev-parse', 'HEAD']);
	return {
		ok: true,
		branch,
		commitSha: rev.stdout,
		treeSha256: actualTreeSha256
	};
}
