// SPDX-License-Identifier: MIT
// Zero-Dev-Env Local Workspace Sync Client for CubiCube (Sprint 2.3)
//
// Lets non-developer creators and Operator-directed local AI agents pull, validate, upload
// binary assets (content-addressed R2 CAS), push isolated previews, inspect structured
// diagnostics, and promote cryptographically verified (`artifactSha256`) previews to live
// production with ZERO local git, Node toolchain, pnpm, or wrangler installation required.

import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isTrustedCubiTokenOrigin, resolveCubiBearerToken } from '$lib/server/creator-cubi-client';
import { assertSafeOutboundUrl, isLoopbackHostname } from '$lib/server/net-guard';
import { resolveMediaRoot } from '$lib/server/studio-store';
import { z } from 'zod';

export type WorkspaceTrackMode = 'managed_core_cubi' | 'universal_app';

export const DEFAULT_CUBICUBE_CONTROL_PLANE = 'https://cubicube.com';
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_R2_ASSET_BYTES = 25 * 1024 * 1024; // 25 MiB (Cloudflare Workers Assets limit)
const MAX_CODE_FILES = 2500;
const MAX_TOTAL_CODE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_ASSETS = 20_000;
const MAX_TOTAL_ASSET_BYTES = 200 * 1024 * 1024;

const IGNORED_DIRS = new Set(['.git', '.snapshots', '_context', 'node_modules', '.svelte-kit', '.wrangler']);
const IGNORED_FILES = new Set(['.cubi-sync.json', '.DS_Store', 'Thumbs.db']);

const ALWAYS_FORBIDDEN_PATH_RE =
	/(?:^|\/)(?:\.git|\.github|\.npmrc|\.yarn|\.yarnrc.*|\.pnpmfile\.[cm]?js|pnpm-workspace\.yaml|pnpm-lock\.ya?ml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|\.dev\.vars(?:\.[^/]+)?|\.env(?:\.[^/]+)?|\.wrangler|node_modules|wrangler\.(?:json|jsonc|toml)|cube\.jsonc|cubicube\.jsonc?|\.cubi-sync\.json|\.snapshots|_context|\.svelte-kit|\.ssh|\.aws|[^/]+\.(?:pem|key|p12|pfx))(?:\/|$)/i;

const MANAGED_CORE_SERVER_RE =
	/(?:^src\/hooks(?:\.server)?\.[cm]?[tj]s$|^src\/service-worker\.[cm]?[tj]s$|^src\/params\/|^src\/lib\/(?:server|auth|db|logger|cubisync|core)\/|^src\/routes\/(?:api|auth|workspace|\.well-known|content|embed|media|review)\/|(?:^|\/)\+(?:page|layout)?\.server\.[cm]?[tj]s$|(?:^|\/)\+server\.[cm]?[tj]s$|^drizzle\/|^scripts\/|^vite\.config\.[cm]?[tj]s$|^svelte\.config\.[cm]?[tj]s$|^postcss\.config\.[cm]?[tj]s$|^tailwind\.config\.[cm]?[tj]s$|^tsconfig\.json$|^eslint\.config\.[cm]?[tj]s$|^static\/\.well-known\/|^static\/_worker\.js(?:\/|$)|^static\/_routes\.json$|^static\/sw\.js$|^static\/onboarding\/)/i;

const UNSAFE_DEP_SPEC_RE =
	/^(?:file:|link:|portal:|patch:|git\+|git:|ssh:|github:|gitlab:|bitbucket:|https?:)/i;

const FORBIDDEN_LIFECYCLE_SCRIPTS = new Set([
	'preinstall',
	'install',
	'postinstall',
	'prepare',
	'prepublish',
	'prepublishOnly',
	'prepack',
	'postpack'
]);

const BINARY_EXT_MIME: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.gif': 'image/gif',
	'.ico': 'image/x-icon',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.pdf': 'application/pdf'
};

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z
	.string()
	.regex(/^[a-f0-9]{40}$/i)
	.transform((s) => s.toLowerCase());
const modeSchema = z.enum(['managed_core_cubi', 'universal_app']);
const sourceSchema = z.enum([
	'active_release',
	'promoted_preview',
	'latest_manifest',
	'github_branch',
	'starter_scaffold'
]);
const textFile = z.object({
	path: z.string().min(1).max(300),
	content: z.string().max(MAX_TEXT_FILE_BYTES),
	sha256: digest.optional(),
	bytes: z.number().int().nonnegative().optional()
});
const assetRefs = z
	.array(
		z.object({
			path: z.string().min(1).max(300),
			sha256: digest,
			bytes: z.number().int().positive().max(MAX_R2_ASSET_BYTES),
			contentType: z.string().min(1).max(120)
		})
	)
	.max(MAX_TOTAL_ASSETS);
const pullSchema = z.object({
	domainId: z.string().min(1),
	domainName: z.string().min(1),
	mode: modeSchema,
	source: sourceSchema,
	baseCommitSha: revision.nullable(),
	releaseId: z.string().min(1).nullish(),
	previewId: z.string().min(1).nullish(),
	treeSha: digest.optional(),
	editableFiles: z.array(textFile).max(MAX_CODE_FILES),
	r2Assets: assetRefs,
	contextFiles: z.array(textFile).max(32)
});
function hasSourcePins(
	meta: Pick<z.infer<typeof pullSchema>, 'mode' | 'baseCommitSha' | 'releaseId' | 'previewId'> & {
		source?: z.infer<typeof sourceSchema>;
	}
): boolean {
	switch (meta.source) {
		case 'promoted_preview':
			return meta.mode === 'universal_app' && meta.releaseId === null && !!meta.previewId;
		case 'active_release':
			return !!meta.releaseId && !!meta.previewId && (meta.mode === 'universal_app' || !!meta.baseCommitSha);
		case 'github_branch':
			return !!meta.baseCommitSha && !meta.releaseId;
		default:
			return true;
	}
}

const metaSchema = pullSchema
	.omit({ editableFiles: true, contextFiles: true })
	.extend({
		schema: z.literal('cubi-local-sync/v1'),
		controlPlaneUrl: z.string().url(),
		lastPulledAt: z.string().min(1),
		lastPreviewId: z.string().nullish(),
		// Existing v1 folders predate source tracking and remote-only asset references.
		source: sourceSchema.optional(),
		r2Assets: assetRefs.optional()
	})
	.refine((meta) => hasSourcePins(meta) && (!meta.source || !!meta.r2Assets));
export type WorkspaceSyncMeta = z.infer<typeof metaSchema>;

interface LocalScannedTextFile {
	path: string;
	kind: 'text';
	content: string;
	sha256: string;
	bytes: number;
}

export interface LocalScannedBinaryAsset {
	path: string;
	kind: 'r2_asset';
	/** Absent when the asset was pulled as a reference to a domain-scoped R2 object. */
	absPath?: string;
	sha256: string;
	bytes: number;
	contentType: string;
}

type LocalScannedFile = LocalScannedTextFile | LocalScannedBinaryAsset;

export interface WorkspaceValidateResult {
	ok: boolean;
	mode: WorkspaceTrackMode;
	workspaceDir: string;
	textFileCount: number;
	binaryAssetCount: number;
	totalCodeBytes: number;
	totalAssetBytes: number;
	errors: string[];
	files: LocalScannedFile[];
}

function sha256Hex(buf: Buffer | string): string {
	return createHash('sha256').update(buf).digest('hex');
}

const SAFE_WORKSPACE_SEGMENT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ALLOWED_PREVIEW_TICKET_SUFFIXES = ['creatorcubi.link', 'cubicube.com', 'cubicubes.ai', 'cubisync.link'];

function assertSafeWorkspaceSegmentId(raw: string, fieldName: 'domainId' | 'previewId'): string {
	const trimmed = typeof raw === 'string' ? raw.trim() : '';
	if (
		!trimmed ||
		trimmed === '.' ||
		trimmed === '..' ||
		trimmed.includes('..') ||
		!SAFE_WORKSPACE_SEGMENT_ID_RE.test(trimmed)
	) {
		throw new Error(
			`Invalid ${fieldName}: must match /^[a-zA-Z0-9._-]+$/ and must not contain "." or ".." traversal.`
		);
	}
	return trimmed;
}

function isAllowedPreviewTicketHost(parsedTicket: URL, baseUrl: string): boolean {
	if (parsedTicket.origin === baseUrl) return true;
	const host = parsedTicket.hostname.toLowerCase().replace(/\.+$/u, '');
	if (isLocalCubiCubeHttpAllowed() && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
		return true;
	}
	return ALLOWED_PREVIEW_TICKET_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function isLocalCubiCubeHttpAllowed(): boolean {
	return process.env.OPEN_CREATOR_ALLOW_LOCAL_CUBICUBE_HTTP === '1';
}

async function normalizeControlPlaneUrl(raw?: string, options?: { resolveDns?: boolean }): Promise<string> {
	let url = raw?.trim() || process.env.CUBICUBE_CONTROL_PLANE_URL?.trim() || DEFAULT_CUBICUBE_CONTROL_PLANE;
	while (url.endsWith('/')) url = url.slice(0, -1);
	const parsed = await assertSafeOutboundUrl(url, {
		allowLoopbackHttp: isLocalCubiCubeHttpAllowed(),
		resolveDns: options?.resolveDns ?? true
	});
	// Pairing a tenant for content publishing does not grant it access to source or sync credentials.
	if (
		parsed.origin !== DEFAULT_CUBICUBE_CONTROL_PLANE &&
		parsed.origin !== 'https://dev.cubicube.com' &&
		!(isLocalCubiCubeHttpAllowed() && isLoopbackHostname(parsed.hostname))
	) {
		throw new Error(`Refusing to send a workspace to untrusted origin: ${parsed.origin}`);
	}
	return parsed.origin;
}

async function safeWorkspaceFetch(
	fetchFn: typeof globalThis.fetch,
	targetUrl: string,
	init: RequestInit,
	resolveDns: boolean
): Promise<Response> {
	init.signal?.throwIfAborted();
	const safe = await assertSafeOutboundUrl(targetUrl, {
		allowLoopbackHttp: isLocalCubiCubeHttpAllowed(),
		resolveDns
	});
	init.signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(90_000);
	const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
	const response = await fetchFn(safe.toString(), {
		...init,
		signal,
		redirect: 'error'
	});
	signal.throwIfAborted();
	return response;
}

function resolveAllowedWorkspaceRoots(): string[] {
	const roots = [join(homedir(), 'Cubicubes'), resolveMediaRoot()];
	const explicitRoot = process.env.OPEN_CREATOR_WORKSPACE_ROOT?.trim();
	if (explicitRoot) {
		roots.push(resolve(explicitRoot));
	}
	if (process.env.VITEST === 'true') {
		roots.push(tmpdir());
	}
	return roots;
}

function resolveDirRealpath(dirPath: string): string {
	const abs = resolve(dirPath);
	if (existsSync(abs)) {
		try {
			return realpathSync(abs);
		} catch {
			return abs;
		}
	}
	let probe = abs;
	while (!existsSync(probe)) {
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	const realAnc = existsSync(probe) ? realpathSync(probe) : probe;
	return probe === abs ? realAnc : join(realAnc, relative(probe, abs));
}

/**
 * Jails `workspaceDir` via realpath containment strictly under `~/Cubicubes`, `resolveMediaRoot()`,
 * `OPEN_CREATOR_WORKSPACE_ROOT`, or (in Vitest unit tests only) a subdirectory of `os.tmpdir()`.
 * Blocks `/etc`, `~/.ssh`, `~/.aws`, symlink escapes, and dangling symlinks.
 */
export function assertWorkspaceDirInJail(rawDir: string): string {
	const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
	if (!trimmed || trimmed.includes('\0')) {
		throw new Error('workspace_dir_invalid');
	}
	const expanded =
		trimmed === '~'
			? homedir()
			: trimmed.startsWith('~/') || trimmed.startsWith('~\\')
				? join(homedir(), trimmed.slice(2))
				: trimmed;
	const abs = resolve(expanded);

	// Reject dangling symlinks along non-existent tail components
	let probe = abs;
	while (!existsSync(probe)) {
		try {
			const st = lstatSync(probe);
			if (st.isSymbolicLink()) {
				throw new Error(`workspace_dir_dangling_symlink:${probe}`);
			}
		} catch (err) {
			if (err instanceof Error && err.message.startsWith('workspace_dir_')) throw err;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	const realAnc = existsSync(probe) ? realpathSync(probe) : probe;
	const candidateReal = probe === abs ? realAnc : join(realAnc, relative(probe, abs));

	const roots = resolveAllowedWorkspaceRoots().map(resolveDirRealpath);
	if (roots.includes(candidateReal)) throw new Error('workspace_dir_requires_dedicated_subdirectory');
	for (const realRoot of roots) {
		const rel = relative(realRoot, candidateReal);
		if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
			if (rel.split(sep).some((part) => IGNORED_DIRS.has(part.toLowerCase()))) {
				throw new Error('workspace_dir_reserved_directory');
			}
			return candidateReal;
		}
	}

	throw new Error(`workspace_dir_outside_allowed_roots:${abs}`);
}

function resolveAgentToken(explicit?: string, controlPlaneUrl?: string): string {
	const explicitToken = explicit?.trim() || '';
	if (explicitToken) return explicitToken;

	if (controlPlaneUrl && !isTrustedCubiTokenOrigin(controlPlaneUrl)) {
		throw new Error(
			`Refusing to send stored or ambient CubiCube credentials to untrusted origin: ${controlPlaneUrl}`
		);
	}

	const envToken = process.env.CUBICUBE_AGENT_TOKEN?.trim() || '';
	const fallbackBearer =
		controlPlaneUrl && process.env.VITEST !== 'true'
			? resolveCubiBearerToken(controlPlaneUrl).token?.trim() || ''
			: '';
	const token = envToken || fallbackBearer;
	if (!token) {
		throw new Error(
			'Pair your CubiCube account in Human Creativity Studio or configure CUBICUBE_AGENT_TOKEN in the MCP host secret store.'
		);
	}
	return token;
}

function sanitizeSlug(input: string): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9.-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 64) || 'workspace'
	);
}

function defaultWorkspaceDirForDomain(domainNameOrId: string, baseDir?: string): string {
	const root = baseDir ? resolve(baseDir) : join(homedir(), 'Cubicubes');
	return join(root, sanitizeSlug(domainNameOrId));
}

function assertSafeChildPath(rootDir: string, relPosix: string): string {
	if (!relPosix || relPosix.includes('\0') || relPosix.includes('\\') || relPosix.startsWith('/')) {
		throw new Error(`Unsafe relative workspace path: ${relPosix}`);
	}
	const segments = relPosix.normalize('NFC').split('/');
	if (segments.some((s) => s === '' || s === '.' || s === '..')) {
		throw new Error(`Path traversal rejected: ${relPosix}`);
	}
	let target = resolve(rootDir);
	for (const segment of segments) {
		if (segment.includes(':') || /[ .]$/.test(segment)) throw new Error(`Unsafe workspace path: ${relPosix}`);
		target = join(target, segment);
		const st = lstatSync(target, { throwIfNoEntry: false });
		if (st?.isSymbolicLink()) throw new Error(`Symlink rejected in workspace path: ${relPosix}`);
		if (st?.isFile() && st.nlink > 1) throw new Error(`Hard link rejected in workspace path: ${relPosix}`);
	}
	return target;
}

export function readLocalWorkspaceMeta(workspaceDir: string): WorkspaceSyncMeta | null {
	const safeDir = assertWorkspaceDirInJail(workspaceDir);
	const metaPath = assertSafeChildPath(safeDir, '.cubi-sync.json');
	if (!existsSync(metaPath)) return null;
	try {
		if (!lstatSync(metaPath).isFile()) throw new Error();
		return metaSchema.parse(JSON.parse(readFileSync(metaPath, 'utf8')));
	} catch {
		throw new Error('Invalid .cubi-sync.json. Pull to a new directory and recover local changes manually.');
	}
}

function writeLocalWorkspaceMeta(workspaceDir: string, meta: WorkspaceSyncMeta): void {
	const path = assertSafeChildPath(workspaceDir, '.cubi-sync.json');
	const tmp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(tmp, JSON.stringify(meta, null, 2), { flag: 'wx', mode: 0o600 });
	renameSync(tmp, path);
}

function walkWorkspaceFiles(rootDir: string, currentDir = rootDir): string[] {
	if (!existsSync(currentDir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) throw new Error(`Symlink rejected in workspace: ${entry.name}`);
		if (entry.isDirectory()) {
			if (IGNORED_DIRS.has(entry.name)) continue;
			out.push(...walkWorkspaceFiles(rootDir, join(currentDir, entry.name)));
		} else if (entry.isFile()) {
			if (IGNORED_FILES.has(entry.name) && currentDir === rootDir) continue;
			if (entry.name.startsWith('.cubi-sync.json.')) continue;
			const rel = relative(rootDir, join(currentDir, entry.name)).split(sep).join('/');
			out.push(rel);
		}
	}
	out.sort();
	return out;
}

function assertWorkspaceBinding(
	meta: WorkspaceSyncMeta | null,
	domainId: string,
	origin: string,
	mode?: WorkspaceTrackMode
): void {
	if (!meta) return;
	if (meta.domainId !== domainId || meta.controlPlaneUrl !== origin || (mode && meta.mode !== mode)) {
		throw new Error(
			'Workspace target does not match the pulled domain, origin or mode. Pull to a new directory.'
		);
	}
}

/** Stage in the same parent so the old and new trees never merge. Keep snapshots out of every preview. */
function installWorkspace(
	workspaceDir: string,
	meta: WorkspaceSyncMeta,
	payload: z.infer<typeof pullSchema>
): string | null {
	const previous = readLocalWorkspaceMeta(workspaceDir);
	assertWorkspaceBinding(previous, meta.domainId, meta.controlPlaneUrl, meta.mode);
	if (
		previous &&
		meta.mode === 'managed_core_cubi' &&
		meta.source !== 'active_release' &&
		previous.baseCommitSha !== meta.baseCommitSha
	) {
		throw new Error('This source has a different managed base. Inspect it in a new directory.');
	}
	if (!previous && existsSync(workspaceDir) && readdirSync(workspaceDir).length) {
		throw new Error('This directory contains unrelated files. Choose an empty workspace directory.');
	}
	const oldSnapshots = assertSafeChildPath(workspaceDir, '.snapshots');
	const carrySnapshots = existsSync(oldSnapshots);
	if (carrySnapshots && !lstatSync(oldSnapshots).isDirectory())
		throw new Error('Invalid .snapshots directory.');
	mkdirSync(dirname(workspaceDir), { recursive: true, mode: 0o700 });
	const stage = mkdtempSync(join(dirname(workspaceDir), '.cubi-stage-'));
	const snapshots = join(stage, '.snapshots');
	const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
	const backup = join(snapshots, stamp);
	let movedSnapshots = false;
	let movedWorkspace = false;
	let removedEmptyDir = false;
	try {
		const seen = new Set<string>();
		let totalCode = 0;
		function reserve(path: string, context = false) {
			const dest = assertSafeChildPath(stage, path);
			const key = path.normalize('NFC').toLowerCase();
			if (seen.has(key)) throw new Error(`Duplicate workspace path: ${path}`);
			seen.add(key);
			if (context ? !path.startsWith('_context/') : isProtectedPath(path, meta.mode)) {
				throw new Error(`Invalid path in workspace response: ${path}`);
			}
			return dest;
		}
		function writeText(file: z.infer<typeof textFile>, context = false) {
			const dest = reserve(file.path, context);
			const bytes = Buffer.byteLength(file.content);
			if (!context) totalCode += bytes;
			if (
				bytes > MAX_TEXT_FILE_BYTES ||
				totalCode > MAX_TOTAL_CODE_BYTES ||
				(file.sha256 && sha256Hex(file.content) !== file.sha256) ||
				(file.bytes !== undefined && bytes !== file.bytes)
			) {
				throw new Error(`Workspace file failed integrity checks: ${file.path}`);
			}
			mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
			writeFileSync(dest, file.content, { flag: 'wx', mode: context ? 0o400 : 0o600 });
		}
		for (const file of payload.editableFiles) writeText(file);
		for (const file of payload.contextFiles) writeText(file, true);
		for (const asset of payload.r2Assets) reserve(asset.path);
		writeLocalWorkspaceMeta(stage, meta);
		const check = cubiCodeValidate({ workspaceDir: stage });
		if (!check.ok) throw new Error(check.errors.join('; '));

		// If either rename fails, restore the original directory and its snapshot history.
		if (previous) {
			if (carrySnapshots) {
				renameSync(oldSnapshots, snapshots);
				movedSnapshots = true;
			} else mkdirSync(snapshots, { mode: 0o700 });
			renameSync(workspaceDir, backup);
			movedWorkspace = true;
		} else if (existsSync(workspaceDir)) {
			// Windows cannot rename a directory over an existing empty one.
			rmdirSync(workspaceDir);
			removedEmptyDir = true;
		}
		renameSync(stage, workspaceDir);
		return previous ? join(workspaceDir, '.snapshots', stamp) : null;
	} catch (err) {
		// A failed restore intentionally leaves the recovery tree in place.
		if (movedWorkspace) renameSync(backup, workspaceDir);
		if (movedSnapshots) renameSync(snapshots, oldSnapshots);
		if (removedEmptyDir && !existsSync(workspaceDir)) mkdirSync(workspaceDir, { mode: 0o700 });
		rmSync(stage, { recursive: true, force: true });
		throw err;
	}
}

function isProtectedPath(path: string, mode: WorkspaceTrackMode): boolean {
	return (
		ALWAYS_FORBIDDEN_PATH_RE.test(path) ||
		(mode === 'managed_core_cubi' &&
			(MANAGED_CORE_SERVER_RE.test(path) || /(?:^|\/)package\.json$/i.test(path)))
	);
}

function validatePackageJsonText(content: string, errors: string[]): void {
	let pkg: Record<string, unknown>;
	try {
		pkg = JSON.parse(content) as Record<string, unknown>;
		if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error();
	} catch {
		errors.push('package.json is not valid JSON');
		return;
	}
	for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
		const deps = pkg[field];
		if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
		for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
			if (typeof spec !== 'string' || UNSAFE_DEP_SPEC_RE.test(spec.trim())) {
				errors.push(`Disallowed dependency specifier for "${name}" in ${field}`);
			}
		}
	}
	const scripts = pkg.scripts;
	if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) {
		for (const hook of Object.keys(scripts as Record<string, unknown>)) {
			if (FORBIDDEN_LIFECYCLE_SCRIPTS.has(hook)) {
				errors.push(`Forbidden lifecycle script "${hook}" in package.json`);
			}
		}
	}
}

/**
 * 1. Pull sanitized editable workspace files + read-only `_context/` into a local folder.
 */
export async function cubiCodePull(options: {
	domainId: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	workspaceDir?: string;
	mode?: WorkspaceTrackMode;
	preferSource?: 'active_release' | 'promoted_preview' | 'auto' | 'latest_manifest' | 'github_branch';
	fetchFn?: typeof globalThis.fetch;
}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const preferSource = options.preferSource ?? 'active_release';
	if (options.workspaceDir) {
		assertWorkspaceDirInJail(options.workspaceDir);
	}
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/pull`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ preferSource })
		},
		resolveDns
	);
	const raw = await res.json().catch(() => null);
	if (!res.ok || raw?.ok !== true) throw new Error(raw?.error || `Workspace pull failed (${res.status})`);
	const parsed = pullSchema.safeParse(raw);
	if (!parsed.success) throw new Error('Invalid workspace response. No local files were changed.');
	const payload = parsed.data;
	const { domainName, mode, source, baseCommitSha } = payload;
	if (payload.domainId !== domainId || (options.mode && mode !== options.mode)) {
		throw new Error('Workspace response does not match the requested domain or mode.');
	}
	const pinnedBranch = source === 'github_branch' && mode === 'managed_core_cubi';
	if (
		(preferSource !== 'auto' &&
			source !== preferSource &&
			!(preferSource === 'active_release' && pinnedBranch)) ||
		(source === 'promoted_preview' && preferSource !== 'promoted_preview') ||
		!hasSourcePins(payload)
	) {
		throw new Error('Requested workspace source is unavailable. No local files were changed.');
	}
	// Hash the server's canonical sequence. Sorting again with the device's locale
	// would produce different digests on different operating systems.
	const sourceTreeSha = sha256Hex(
		JSON.stringify({
			mode,
			text: payload.editableFiles.map((f) => [f.path, sha256Hex(f.content.replace(/\r\n/g, '\n'))]),
			assets: payload.r2Assets.map((a) => [a.path, a.sha256])
		})
	);
	const pinned =
		preferSource === 'active_release' || source === 'active_release' || source === 'promoted_preview';
	if ((pinned || payload.treeSha) && sourceTreeSha !== payload.treeSha) {
		throw new Error('Source tree integrity check failed. No local files were changed.');
	}
	const workspaceDir = assertWorkspaceDirInJail(
		options.workspaceDir || defaultWorkspaceDirForDomain(domainName)
	);
	const meta: WorkspaceSyncMeta = {
		schema: 'cubi-local-sync/v1',
		controlPlaneUrl: baseUrl,
		domainId,
		domainName,
		mode,
		source,
		baseCommitSha,
		...(source === 'active_release' || source === 'promoted_preview' || preferSource === 'active_release'
			? { releaseId: payload.releaseId ?? null }
			: {}),
		previewId: payload.previewId,
		treeSha: payload.treeSha,
		r2Assets: payload.r2Assets,
		lastPulledAt: new Date().toISOString()
	};
	const snapshotDir = installWorkspace(workspaceDir, meta, payload);
	return {
		ok: true,
		workspaceDir,
		domainId,
		domainName,
		mode,
		source,
		baseCommitSha,
		releaseId: meta.releaseId,
		previewId: meta.previewId,
		sourceTreeSha,
		verifiedTree: !!payload.treeSha,
		editableFileCount: payload.editableFiles.length,
		r2AssetCount: payload.r2Assets.length,
		contextFiles: payload.contextFiles.map((c) => c.path),
		snapshotDir
	};
}

/**
 * 2. Local pre-flight boundary, case-collision, package.json, and asset size validation.
 */
export function cubiCodeValidate(options: {
	workspaceDir: string;
	mode?: WorkspaceTrackMode;
}): WorkspaceValidateResult {
	const workspaceDir = assertWorkspaceDirInJail(options.workspaceDir);
	if (!existsSync(workspaceDir)) {
		return {
			ok: false,
			mode: options.mode ?? 'managed_core_cubi',
			workspaceDir,
			textFileCount: 0,
			binaryAssetCount: 0,
			totalCodeBytes: 0,
			totalAssetBytes: 0,
			errors: [`Workspace directory does not exist: ${workspaceDir}`],
			files: []
		};
	}

	const meta = readLocalWorkspaceMeta(workspaceDir);
	const mode: WorkspaceTrackMode = meta?.mode ?? options.mode ?? 'managed_core_cubi';
	const relPaths = walkWorkspaceFiles(workspaceDir);
	const errors: string[] = [];
	const files: LocalScannedFile[] = [];
	const lowerSeen = new Map<string, string>();
	let totalCodeBytes = 0;
	let totalAssetBytes = 0;
	let codeCount = 0;
	let assetCount = 0;

	if (options.mode && options.mode !== mode) {
		errors.push('Requested mode differs from the pulled workspace. Pull to a new directory.');
	}
	for (const rel of relPaths) {
		const lower = rel.normalize('NFC').toLowerCase();
		const prev = lowerSeen.get(lower);
		if (prev) {
			errors.push(`Case-insensitive path collision between "${prev}" and "${rel}"`);
			continue;
		}
		lowerSeen.set(lower, rel);
		if (rel.length > 300 || ALWAYS_FORBIDDEN_PATH_RE.test(rel)) {
			errors.push(`Path "${rel}" is too long or platform-controlled and cannot be uploaded`);
			continue;
		}
		if (mode === 'managed_core_cubi' && MANAGED_CORE_SERVER_RE.test(rel)) {
			errors.push(`Path "${rel}" is protected server/platform code on managed_core_cubi`);
			continue;
		}

		const absPath = assertSafeChildPath(workspaceDir, rel);
		const stat = lstatSync(absPath);
		const ext = extname(rel).toLowerCase();
		const contentType = BINARY_EXT_MIME[ext];
		if (!stat.isFile()) {
			errors.push(`File changed during validation: ${rel}`);
			continue;
		}
		if (contentType) {
			if (stat.size <= 0 || stat.size > MAX_R2_ASSET_BYTES) {
				errors.push(`Binary asset "${rel}" must be between 1 byte and 25 MiB`);
				continue;
			}
			totalAssetBytes += stat.size;
			if (++assetCount > MAX_TOTAL_ASSETS || totalAssetBytes > MAX_TOTAL_ASSET_BYTES) break;
			files.push({
				path: rel,
				kind: 'r2_asset',
				absPath,
				sha256: sha256Hex(readFileSync(absPath)),
				bytes: stat.size,
				contentType
			});
		} else {
			if (stat.size > MAX_TEXT_FILE_BYTES) {
				errors.push(`Text file "${rel}" exceeds 2 MiB limit`);
				continue;
			}
			const buf = readFileSync(absPath);
			if (buf.includes(0) || !isUtf8(buf) || /\.(?:wasm|zip|flac|glb)$/i.test(rel)) {
				errors.push(`Unsupported binary file "${rel}". Use an allowed media, font or PDF extension.`);
				continue;
			}
			const content = buf.toString('utf8').replace(/\r\n/g, '\n');
			if (lower === 'package.json' || lower.endsWith('/package.json')) {
				validatePackageJsonText(content, errors);
				if (mode === 'managed_core_cubi')
					errors.push(`Path "${rel}" is provided by the managed Core Cubi base.`);
			}
			const bytes = Buffer.byteLength(content, 'utf8');
			totalCodeBytes += bytes;
			if (++codeCount > MAX_CODE_FILES || totalCodeBytes > MAX_TOTAL_CODE_BYTES) break;
			files.push({ path: rel, kind: 'text', content, sha256: sha256Hex(content), bytes });
		}
	}

	// /pull returns domain-scoped references, not bytes. Keep them in the full tree unless
	// a local file replaces the same path. Never invent empty files or upload a placeholder.
	const remotePaths = new Set<string>();
	for (const asset of meta?.r2Assets ?? []) {
		const rel = asset.path.normalize('NFC');
		assertSafeChildPath(workspaceDir, rel);
		const key = rel.toLowerCase();
		const local = lowerSeen.get(key);
		if (remotePaths.has(key) || (local && local.normalize('NFC') !== rel)) {
			errors.push(`Asset path collision: ${rel}`);
			continue;
		}
		remotePaths.add(key);
		if (local) continue;
		if (isProtectedPath(rel, mode) || !BINARY_EXT_MIME[extname(key)]) {
			errors.push(`Invalid stored asset reference: ${rel}`);
			continue;
		}
		totalAssetBytes += asset.bytes;
		assetCount++;
		files.push({ ...asset, kind: 'r2_asset' });
	}

	if (codeCount > MAX_CODE_FILES || totalCodeBytes > MAX_TOTAL_CODE_BYTES) {
		errors.push('Workspace exceeds 2,500 code files or 50 MiB of text.');
	}
	if (assetCount > MAX_TOTAL_ASSETS || totalAssetBytes > MAX_TOTAL_ASSET_BYTES) {
		errors.push('Workspace exceeds 20,000 assets or 200 MiB of assets.');
	}
	if (!files.length) errors.push('Workspace contains no editable files.');

	return {
		ok: errors.length === 0,
		mode,
		workspaceDir,
		textFileCount: files.filter((f) => f.kind === 'text').length,
		binaryAssetCount: files.filter((f) => f.kind === 'r2_asset').length,
		totalCodeBytes,
		totalAssetBytes,
		errors,
		files
	};
}

// A fresh scaffold has no deployed source. Only allow the initial Creator home page,
// and require the owner listing and the live workspace to agree on the installed base.
// Keep the local scaffold unpinned. Pegasus enforces the template policy at build time.
function firstCreatorPageBase(
	meta: WorkspaceSyncMeta,
	state: WorkspaceStatusResult,
	files: LocalScannedFile[]
): string {
	const lineage = state.lineage;
	if (
		meta.baseCommitSha !== null ||
		meta.releaseId != null ||
		meta.previewId != null ||
		meta.lastPreviewId != null ||
		meta.r2Assets?.length !== 0 ||
		files.length !== 1 ||
		files[0].kind !== 'text' ||
		files[0].path !== 'src/routes/+page.svelte' ||
		!files[0].content.trim() ||
		state.domainName !== meta.domainName ||
		state.domainStatus !== 'active' ||
		state.activeRelease !== null ||
		state.rollbackTarget !== null ||
		state.latestPreview !== null ||
		state.latestPromotedPreviewId !== null ||
		!Array.isArray(state.recentReleases) ||
		state.recentReleases.length !== 0 ||
		!Array.isArray(state.recentPreviews) ||
		state.recentPreviews.length !== 0 ||
		lineage?.ready !== true ||
		lineage.templateRepoOwner !== 'Nexartis' ||
		lineage.templateRepoName !== 'core-cubi-creator-v2' ||
		lineage.coreCubiId !== 'cc-ocme-creator-v2' ||
		typeof lineage.cubicubeId !== 'string' ||
		!lineage.cubicubeId ||
		typeof lineage.baseCommitSha !== 'string' ||
		!/^[a-f0-9]{40}$/.test(lineage.baseCommitSha)
	) {
		throw new Error('A first-page preview requires a fresh Creator v2 site and one managed homepage.');
	}
	return lineage.baseCommitSha;
}

/**
 * 3. Upload missing content-addressed binary assets to R2 CAS and submit an isolated preview build.
 */
export async function cubiCodePushPreview(options: {
	signal?: AbortSignal;
	workspaceDir: string;
	domainId?: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	mode?: WorkspaceTrackMode;
	fetchFn?: typeof globalThis.fetch;
}) {
	options.signal?.throwIfAborted();
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const workspaceDir = assertWorkspaceDirInJail(options.workspaceDir);
	const meta = readLocalWorkspaceMeta(workspaceDir);
	const rawDomainId = options.domainId?.trim() || meta?.domainId;
	if (!rawDomainId) {
		throw new Error(
			'domainId is required (pass domainId or pull workspace first to create .cubi-sync.json).'
		);
	}
	const domainId = assertSafeWorkspaceSegmentId(rawDomainId, 'domainId');
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl || meta?.controlPlaneUrl, {
		resolveDns
	});
	assertWorkspaceBinding(meta, domainId, baseUrl, options.mode);
	options.signal?.throwIfAborted();
	if (
		meta?.source === 'latest_manifest' ||
		(meta?.source === 'github_branch' && meta.releaseId === undefined)
	) {
		throw new Error(
			'Inspection source may have changed or omitted files. Pull the active release before previewing.'
		);
	}
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const validated = cubiCodeValidate({ workspaceDir, mode: options.mode });
	if (!validated.ok) {
		return {
			ok: false,
			stage: 'local_validation',
			errors: validated.errors
		};
	}

	// Check before uploading assets. The server must repeat the checks at dispatch.
	options.signal?.throwIfAborted();
	const managed = validated.mode === 'managed_core_cubi';
	let previewBase = meta?.baseCommitSha;
	let expectedReleaseId = meta?.releaseId;
	const expectedPromotedPreviewId = meta?.source === 'promoted_preview' ? meta.previewId : undefined;
	if (managed || meta?.releaseId !== undefined) {
		const state = await cubiCodeStatus({
			signal: options.signal,
			domainId,
			controlPlaneUrl: baseUrl,
			agentToken: token,
			fetchFn: options.fetchFn
		});
		if (state.domainId !== domainId || state.mode !== validated.mode) {
			throw new Error('Workspace status does not match the selected domain or track.');
		}
		if (managed && meta?.source === 'starter_scaffold') {
			if (
				!options.domainId?.trim() ||
				!options.controlPlaneUrl?.trim() ||
				options.mode !== 'managed_core_cubi'
			) {
				throw new Error('Specify the control plane, domain and managed mode for a first-page preview.');
			}
			const base = firstCreatorPageBase(meta, state, validated.files);
			const response = await safeWorkspaceFetch(
				fetchFn,
				`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/evolvable`,
				{ method: 'GET', signal: options.signal, headers: { Authorization: `Bearer ${token}` } },
				resolveDns
			);
			const owner = response.ok ? await response.json().catch(() => null) : null;
			options.signal?.throwIfAborted();
			if (
				owner?.ok !== true ||
				owner.domainId !== domainId ||
				owner.cubicubeId !== state.lineage?.cubicubeId ||
				owner.coreCubiId !== state.lineage?.coreCubiId ||
				owner.deployedTemplate !== state.lineage?.templateRepoName ||
				owner.commitSha !== base ||
				typeof owner.deploymentId !== 'string' ||
				!owner.deploymentId ||
				owner.requiredCubesActive !== true ||
				owner.hasCreatorDid !== true ||
				!Array.isArray(owner.blockers) ||
				owner.blockers.length !== 0 ||
				owner.latestSubmission !== null ||
				owner.listing?.storeStatus !== 'unlisted' ||
				owner.listing.visibility !== 'private' ||
				owner.listing.isEvolvable !== false
			) {
				throw new Error('Cannot verify the initial Creator installation against the owner record.');
			}
			previewBase = base;
			expectedReleaseId = null;
		}
		if (expectedPromotedPreviewId && state.latestPromotedPreviewId !== expectedPromotedPreviewId) {
			throw new Error(
				'Promoted preview changed or could not be verified. Pull to a new directory and reconcile your edits.'
			);
		}
		if (
			expectedReleaseId !== undefined &&
			(state.activeRelease === null ? null : state.activeRelease?.id) !== expectedReleaseId
		) {
			throw new Error('Active release changed. Pull into a new directory and reconcile your edits.');
		}
		if (
			managed &&
			(!previewBase ||
				state.lineage?.ready !== true ||
				state.lineage.baseCommitSha !== previewBase ||
				(state.activeRelease?.gitCommitSha && state.activeRelease.gitCommitSha !== previewBase))
		) {
			throw new Error(
				'Managed Core Cubi revision is unknown or changed. Pull from the active release before previewing.'
			);
		}
	}

	// Deduplicated R2 CAS upload for binary assets
	let uploadedAssets = 0;
	let skippedAssets = 0;
	const binaryAssets = validated.files.filter((f): f is LocalScannedBinaryAsset => f.kind === 'r2_asset');

	for (const asset of binaryAssets) {
		options.signal?.throwIfAborted();
		if (!asset.absPath) {
			// Pegasus checks the existence, size and MIME of referenced assets on submission.
			skippedAssets++;
			continue;
		}
		const assetUrl = `${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/assets/${asset.sha256}`;
		const headRes = await safeWorkspaceFetch(
			fetchFn,
			assetUrl,
			{
				method: 'HEAD',
				signal: options.signal,
				headers: { Authorization: `Bearer ${token}` }
			},
			resolveDns
		);
		if (headRes.ok) {
			skippedAssets += 1;
			continue;
		}
		if (headRes.status !== 404)
			throw new Error(`Asset lookup failed for "${asset.path}" (${headRes.status}).`);
		const path = assertSafeChildPath(workspaceDir, asset.path);
		if (lstatSync(path).size !== asset.bytes) throw new Error(`Asset changed during upload: ${asset.path}`);
		const bytes = readFileSync(path);
		if (sha256Hex(bytes) !== asset.sha256) throw new Error(`Asset changed during upload: ${asset.path}`);
		const putRes = await safeWorkspaceFetch(
			fetchFn,
			assetUrl,
			{
				method: 'PUT',
				signal: options.signal,
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': asset.contentType
				},
				body: bytes
			},
			resolveDns
		);
		if (!putRes.ok) {
			throw new Error(`Failed uploading R2 asset "${asset.path}" (${putRes.status})`);
		}
		uploadedAssets += 1;
	}

	options.signal?.throwIfAborted();
	const previewRes = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/preview`,
		{
			method: 'POST',
			signal: options.signal,
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				mode: validated.mode,
				baseCommitSha: previewBase ?? null,
				expectedBaseCommitSha: managed ? previewBase : undefined,
				expectedReleaseId,
				expectedPromotedPreviewId,
				files: validated.files.map((f) =>
					f.kind === 'text'
						? { path: f.path, kind: 'text', content: f.content, sha256: f.sha256, bytes: f.bytes }
						: {
								path: f.path,
								kind: 'r2_asset',
								sha256: f.sha256,
								bytes: f.bytes,
								contentType: f.contentType
							}
				)
			})
		},
		resolveDns
	);
	const previewPayload = (await previewRes.json().catch(() => ({}))) as {
		ok?: boolean;
		domainId?: string;
		mode?: WorkspaceTrackMode;
		baseCommitSha?: string | null;
		previewId?: string;
		deploymentId?: string | null;
		queued?: boolean;
		deduplicated?: boolean;
		treeSha?: string;
		status?: string;
		previewUrl?: string | null;
		error?: string;
		errors?: string[];
	};
	options.signal?.throwIfAborted();
	if (!previewRes.ok || !previewPayload.ok) {
		throw new Error(
			previewPayload.error ||
				previewPayload.errors?.join('; ') ||
				`Preview submission failed (${previewRes.status})`
		);
	}

	if (!previewPayload.previewId || (previewPayload.queued !== true && previewPayload.deduplicated !== true)) {
		throw new Error('No verified preview dispatch. Check cubi_code_status before retrying.');
	}
	if (
		previewPayload.domainId !== domainId ||
		previewPayload.mode !== validated.mode ||
		((managed || expectedReleaseId !== undefined) && previewPayload.baseCommitSha !== previewBase)
	) {
		throw new Error(
			'Preview response target or base does not match. Inspect cubi_code_status before continuing.'
		);
	}

	if (meta) {
		// A new pull may have completed while an asset or preview request was in flight.
		const current = readLocalWorkspaceMeta(workspaceDir);
		if (current && JSON.stringify(current) === JSON.stringify(meta)) {
			writeLocalWorkspaceMeta(workspaceDir, { ...meta, lastPreviewId: previewPayload.previewId });
		}
	}

	return {
		ok: true,
		previewId: previewPayload.previewId,
		domainId,
		mode: validated.mode,
		baseCommitSha: previewPayload.baseCommitSha ?? null,
		deploymentId: previewPayload.deploymentId ?? null,
		queued: previewPayload.queued === true,
		deduplicated: Boolean(previewPayload.deduplicated),
		treeSha: previewPayload.treeSha,
		status: previewPayload.status ?? 'queued',
		previewUrl: previewPayload.previewUrl ?? null,
		uploadedAssets,
		skippedAssets,
		nextStep:
			'Poll cubi_code_preview_status. Verify the tree, base and artifactSha256, then request operator review before promotion.'
	};
}

export interface WorkspacePreviewStatusResult {
	ok: boolean;
	previewId?: string;
	domainId?: string;
	status?: string;
	mode?: WorkspaceTrackMode;
	treeSha?: string;
	artifactSha256?: string | null;
	previewUrl?: string | null;
	diagnostics?: unknown;
	failureSignature?: string | null;
	consecutiveFailures?: number;
	expiresAt?: number;
	promoteGuidance: string;
	[key: string]: unknown;
}

/**
 * 4. Poll preview status, live URL, artifactSha256, and structured build diagnostics.
 */
export async function cubiCodePreviewStatus(options: {
	domainId: string;
	previewId: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	fetchFn?: typeof globalThis.fetch;
}): Promise<WorkspacePreviewStatusResult> {
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const previewId = assertSafeWorkspaceSegmentId(options.previewId, 'previewId');
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/previews/${encodeURIComponent(previewId)}`,
		{
			method: 'GET',
			headers: { Authorization: `Bearer ${token}` }
		},
		resolveDns
	);
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Preview status check failed (${res.status})`));
	}

	return {
		...data,
		ok: true,
		promoteGuidance:
			'When status is "ready" and directed by the Operator, call cubi_code_promote_preview with the exact artifactSha256 (or click "Approve & promote to live" on cubicube.com).'
	};
}

export interface WorkspacePromoteResult {
	ok: boolean;
	previewId?: string;
	deploymentId?: string | null;
	queued?: boolean;
	domainId?: string;
	domainName?: string;
	artifactSha256?: string;
	authMode?: string;
	status?: string;
	promotedAt?: number;
	[key: string]: unknown;
}

/**
 * 5. Promote a verified preview build (`artifactSha256`) to live production when directed by the Operator.
 * Accepts either the Operator's paired Sentinel Bearer JWT or a `prod:promote`-scoped `cubi_dev_...` token.
 */
export async function cubiCodePromotePreview(options: {
	domainId: string;
	previewId: string;
	artifactSha256: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	fetchFn?: typeof globalThis.fetch;
}): Promise<WorkspacePromoteResult> {
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const previewId = assertSafeWorkspaceSegmentId(options.previewId, 'previewId');
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const digest = options.artifactSha256.trim().toLowerCase();
	if (!/^[a-f0-9]{64}$/.test(digest)) {
		throw new Error('Exact 64-character verified artifactSha256 is required to promote a preview.');
	}

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/previews/${encodeURIComponent(previewId)}/promote`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ artifactSha256: digest })
		},
		resolveDns
	);
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Preview promotion failed (${res.status})`));
	}

	return {
		...data,
		ok: true
	};
}

export interface WorkspaceStatusResult {
	ok: boolean;
	domainId?: string;
	domainName?: string;
	domainStatus?: string;
	workerUrl?: string | null;
	mode?: WorkspaceTrackMode;
	lineage?: Record<string, unknown> | null;
	activeRelease?: Record<string, unknown> | null;
	latestPromotedPreviewId?: string | null;
	rollbackTarget?: Record<string, unknown> | null;
	recentReleases?: Array<Record<string, unknown>>;
	latestPreview?: Record<string, unknown> | null;
	recentPreviews?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

/**
 * 6. Fetch authoritative workspace status, Core Cubi provisioning lineage,
 * active/rollbackable durable releases, and recent preview builds.
 */
export async function cubiCodeStatus(options: {
	signal?: AbortSignal;
	domainId: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	fetchFn?: typeof globalThis.fetch;
}): Promise<WorkspaceStatusResult> {
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/status`,
		{
			method: 'GET',
			signal: options.signal,
			headers: { Authorization: `Bearer ${token}` }
		},
		resolveDns
	);
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	options.signal?.throwIfAborted();
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Workspace status check failed (${res.status})`));
	}

	return {
		...data,
		ok: true
	};
}

const rollbackAcknowledgment = z.object({
	ok: z.literal(true),
	success: z.literal(true).optional(),
	queued: z.literal(true),
	status: z.literal('rolling_back'),
	domainId: z.string().min(1),
	domainName: z.string().min(1),
	rollbackReleaseId: z.string().regex(/^rel_[a-zA-Z0-9_-]+$/),
	targetReleaseId: z.string().min(1).max(120).regex(SAFE_WORKSPACE_SEGMENT_ID_RE),
	targetArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
	releaseKey: z.string().min(1),
	deploymentId: z.string().regex(/^dep_ws_[a-zA-Z0-9_-]+$/),
	error: z.null().optional()
});
export type WorkspaceRollbackResult = z.infer<typeof rollbackAcknowledgment>;

/**
 * 7. Roll back production to a verified prior durable R2 release bundle (`targetArtifactSha256`)
 * when explicitly confirmed by the Operator (`alwaysConfirm: true`).
 */
export async function cubiCodeRollback(options: {
	domainId: string;
	targetArtifactSha256: string;
	targetReleaseId?: string;
	reason?: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	fetchFn?: typeof globalThis.fetch;
}): Promise<WorkspaceRollbackResult> {
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const digest = options.targetArtifactSha256.trim().toLowerCase();
	if (!/^[a-f0-9]{64}$/.test(digest)) {
		throw new Error('Exact 64-character verified targetArtifactSha256 is required to roll back a release.');
	}

	const payload: Record<string, string> = { targetArtifactSha256: digest };
	if (options.targetReleaseId?.trim()) payload.targetReleaseId = options.targetReleaseId.trim();
	if (options.reason?.trim()) payload.reason = options.reason.trim();

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/rollback`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify(payload)
		},
		resolveDns
	);
	// A 202 only confirms dispatch. Verify the exact approved target before
	// reporting a queued rollback. An uncertain response must not trigger a retry.
	const receipt = rollbackAcknowledgment.safeParse(await res.json().catch(() => null));
	if (
		res.status !== 202 ||
		!receipt.success ||
		receipt.data.domainId !== domainId ||
		receipt.data.targetArtifactSha256 !== digest ||
		(receipt.data.releaseKey !== `workspaces/releases/${domainId}/${digest}.tar.gz` &&
			receipt.data.releaseKey !== `workspaces/bundles/${domainId}/${digest}.tar.gz`) ||
		receipt.data.rollbackReleaseId === receipt.data.targetReleaseId ||
		(payload.targetReleaseId && receipt.data.targetReleaseId !== payload.targetReleaseId)
	) {
		throw new Error('Rollback was not confirmed. Check cubi_code_status before retrying.');
	}
	return receipt.data;
}

export interface WorkspacePreviewTicketResult {
	ok: boolean;
	previewId?: string;
	ticketUrl?: string;
	expiresAt?: number;
	[key: string]: unknown;
}

// Only expose known guidance to Studio and MCP. Upstream text can include private URLs.
function previewTicketFailureHint(status: number, code: unknown): string {
	switch (code) {
		case 'INSUFFICIENT_SCOPE':
			return 'Opening a preview requires diagnostics:read for this domain.';
		case 'DOMAIN_ACCESS_DENIED':
		case 'DOMAIN_FORBIDDEN':
			return 'Check that the connected account is the domain owner.';
		case 'ACCOUNT_NOT_ACTIVE':
			return 'Check the connected CubiCube account status.';
		case 'REQUIRED_AGREEMENTS_PENDING':
			return 'Check required agreements in the connected CubiCube account.';
		case 'PREVIEW_NOT_READY':
			return 'Preview URL is not ready yet. Check the latest preview status.';
		case 'PREVIEW_NOT_FOUND':
		case 'PREVIEW_EXPIRED':
			return 'The preview is missing or expired. Check the latest preview for this domain.';
		case 'PREVIEW_SIGNING_UNCONFIGURED':
			return 'Ask the CubiCube operator to check preview signing for this environment.';
		default:
			if (status === 401) return 'Check the CubiCube connection for this environment.';
			if (status === 403)
				return 'Access denied. Check account access and the latest preview in Workspace Sync.';
			return 'Check the latest preview in Workspace Sync.';
	}
}

/**
 * 8. Mint a short-lived signed preview ticket URL (`?__preview_ticket=...`) for inspecting
 * a private isolated preview build in a browser or automated verification flow.
 * Accepts either a `diagnostics:read`-scoped `cubi_dev_...` token or the Operator's Sentinel Bearer JWT.
 */
export async function cubiCodePreviewTicket(options: {
	domainId: string;
	previewId: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	fetchFn?: typeof globalThis.fetch;
}): Promise<WorkspacePreviewTicketResult> {
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
	const previewId = assertSafeWorkspaceSegmentId(options.previewId, 'previewId');

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const baseUrl = await normalizeControlPlaneUrl(options.controlPlaneUrl, { resolveDns });
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const res = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/previews/${encodeURIComponent(previewId)}/ticket`,
		{
			// Match CubiCube's server-side viewer. An untyped POST is treated as a form submission.
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify({})
		},
		resolveDns
	);
	const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	if (!res.ok || data?.ok !== true) {
		throw new Error(
			`Preview ticket mint failed (${res.status}). ${previewTicketFailureHint(res.status, data?.code)}`
		);
	}

	if (data.previewId !== previewId) {
		throw new Error('Preview ticket response does not match the requested preview.');
	}

	const ticketUrl = typeof data.ticketUrl === 'string' ? data.ticketUrl.trim() : '';
	if (!ticketUrl) {
		throw new Error('Preview ticket response missing ticketUrl.');
	}
	const parsedTicket = await assertSafeOutboundUrl(ticketUrl, {
		allowLoopbackHttp: isLocalCubiCubeHttpAllowed(),
		resolveDns: false
	});
	if (
		!parsedTicket.searchParams.has('__preview_ticket') ||
		!parsedTicket.searchParams.get('__preview_ticket')?.trim()
	) {
		throw new Error('Preview ticket URL missing __preview_ticket query parameter.');
	}
	if (!isAllowedPreviewTicketHost(parsedTicket, baseUrl)) {
		throw new Error('Preview ticket returned an untrusted host.');
	}

	return {
		...data,
		ok: true,
		previewId,
		ticketUrl: parsedTicket.toString(),
		...(typeof data.expiresAt === 'number' ? { expiresAt: data.expiresAt } : {})
	};
}
