// SPDX-License-Identifier: MIT
// Zero-Dev-Env Local Workspace Sync Client for CubiCube (Sprint 2.3)
//
// Lets non-developer creators and Operator-directed local AI agents pull, validate, upload
// binary assets (content-addressed R2 CAS), push isolated previews, inspect structured
// diagnostics, and promote cryptographically verified (`artifactSha256`) previews to live
// production with ZERO local git, Node toolchain, pnpm, or wrangler installation required.

import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isTrustedCubiTokenOrigin, resolveCubiBearerToken } from '$lib/server/creator-cubi-client';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';
import { resolveMediaRoot } from '$lib/server/studio-store';

export type WorkspaceTrackMode = 'managed_core_cubi' | 'universal_app';

export const DEFAULT_CUBICUBE_CONTROL_PLANE = 'https://cubicube.com';
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_R2_ASSET_BYTES = 25 * 1024 * 1024; // 25 MiB (Cloudflare Workers Assets limit)
export const BINARY_TEXT_THRESHOLD_BYTES = 128 * 1024; // >128 KB binaries routed to R2 CAS

const IGNORED_DIRS = new Set(['.git', '.snapshots', '_context', 'node_modules', '.svelte-kit', '.wrangler']);
const IGNORED_FILES = new Set(['.cubi-sync.json', '.DS_Store', 'Thumbs.db']);

const ALWAYS_FORBIDDEN_PATH_RE =
	/(?:^|\/)(?:\.git|\.github|\.npmrc|\.dev\.vars(?:\.[^/]+)?|\.env(?:\.[^/]+)?|\.wrangler|node_modules|wrangler\.(?:json|jsonc|toml)|cube\.jsonc|cubicube\.jsonc?)(?:\/|$)/i;

const MANAGED_CORE_SERVER_RE =
	/(?:^src\/hooks(?:\.server)?\.[cm]?[tj]s$|^src\/service-worker\.[cm]?[tj]s$|^src\/params\/|^src\/lib\/(?:server|auth|db|logger|cubisync|core)\/|^src\/routes\/(?:api|auth|workspace|\.well-known|content|embed|media|review)\/|(?:^|\/)\+(?:page|layout)?\.server\.[cm]?[tj]s$|(?:^|\/)\+server\.[cm]?[tj]s$|^drizzle\/|^scripts\/|^vite\.config\.[cm]?[tj]s$|^svelte\.config\.[cm]?[tj]s$|^postcss\.config\.[cm]?[tj]s$|^tailwind\.config\.[cm]?[tj]s$|^tsconfig\.json$|^eslint\.config\.[cm]?[tj]s$|^static\/\.well-known\/|^static\/_worker\.js$|^static\/_routes\.json$|^static\/sw\.js$|^static\/onboarding\/)/i;

const UNSAFE_DEP_SPEC_RE = /^(?:file:|link:|portal:|patch:|git\+|github:|gitlab:|bitbucket:|https?:)/i;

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
	'.flac': 'audio/flac',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.pdf': 'application/pdf',
	'.glb': 'model/gltf-binary',
	'.wasm': 'application/wasm',
	'.zip': 'application/zip'
};

export interface WorkspaceSyncMeta {
	schema: 'cubi-local-sync/v1';
	controlPlaneUrl: string;
	domainId: string;
	domainName: string;
	mode: WorkspaceTrackMode;
	baseCommitSha: string | null;
	lastPulledAt: string;
	lastPreviewId?: string | null;
}

export interface LocalScannedTextFile {
	path: string;
	kind: 'text';
	content: string;
	sha256: string;
	bytes: number;
}

export interface LocalScannedBinaryAsset {
	path: string;
	kind: 'r2_asset';
	absPath: string;
	sha256: string;
	bytes: number;
	contentType: string;
}

export type LocalScannedFile = LocalScannedTextFile | LocalScannedBinaryAsset;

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

export function assertSafeWorkspaceSegmentId(raw: string, fieldName: 'domainId' | 'previewId'): string {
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
	return parsed.origin;
}

async function safeWorkspaceFetch(
	fetchFn: typeof globalThis.fetch,
	targetUrl: string,
	init: RequestInit,
	resolveDns: boolean
): Promise<Response> {
	const safe = await assertSafeOutboundUrl(targetUrl, {
		allowLoopbackHttp: isLocalCubiCubeHttpAllowed(),
		resolveDns
	});
	return fetchFn(safe.toString(), {
		...init,
		redirect: 'error'
	});
}

function resolveAllowedWorkspaceRoots(): Array<{ path: string; requireSubdir: boolean }> {
	const roots: Array<{ path: string; requireSubdir: boolean }> = [
		{ path: join(homedir(), 'Cubicubes'), requireSubdir: false },
		{ path: resolveMediaRoot(), requireSubdir: false }
	];
	const explicitRoot = process.env.OPEN_CREATOR_WORKSPACE_ROOT?.trim();
	if (explicitRoot) {
		roots.push({ path: resolve(explicitRoot), requireSubdir: false });
	}
	if (process.env.VITEST === 'true') {
		roots.push({ path: tmpdir(), requireSubdir: true });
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

	for (const entry of resolveAllowedWorkspaceRoots()) {
		const realRoot = resolveDirRealpath(entry.path);
		const rel = relative(realRoot, candidateReal);
		const inside = entry.requireSubdir
			? rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
			: rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
		if (inside) {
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
			'Authentication token required. Pass `agentToken` (`cubi_dev_...` or Sentinel JWT), set CUBICUBE_AGENT_TOKEN, or pair your CubiCube account in Open Creator Studio.'
		);
	}
	return token;
}

export function sanitizeSlug(input: string): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9.-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 64) || 'workspace'
	);
}

export function defaultWorkspaceDirForDomain(domainNameOrId: string, baseDir?: string): string {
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
	const rootResolved = resolve(rootDir);
	const target = resolve(rootResolved, ...segments);
	if (target !== rootResolved && !target.startsWith(rootResolved + sep)) {
		throw new Error(`Resolved path escapes workspace root: ${relPosix}`);
	}
	try {
		const st = lstatSync(target);
		if (st.isSymbolicLink()) {
			throw new Error(`Symlink rejected in workspace path: ${relPosix}`);
		}
	} catch (err) {
		if (err instanceof Error && err.message.startsWith('Symlink rejected')) throw err;
	}
	return target;
}

export function readLocalWorkspaceMeta(workspaceDir: string): WorkspaceSyncMeta | null {
	const safeDir = assertWorkspaceDirInJail(workspaceDir);
	const metaPath = join(safeDir, '.cubi-sync.json');
	if (!existsSync(metaPath)) return null;
	try {
		return JSON.parse(readFileSync(metaPath, 'utf8')) as WorkspaceSyncMeta;
	} catch {
		return null;
	}
}

function writeLocalWorkspaceMeta(workspaceDir: string, meta: WorkspaceSyncMeta): void {
	writeFileSync(join(resolve(workspaceDir), '.cubi-sync.json'), JSON.stringify(meta, null, 2), 'utf8');
}

function walkWorkspaceFiles(rootDir: string, currentDir = rootDir): string[] {
	if (!existsSync(currentDir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (IGNORED_DIRS.has(entry.name)) continue;
			out.push(...walkWorkspaceFiles(rootDir, join(currentDir, entry.name)));
		} else if (entry.isFile()) {
			if (IGNORED_FILES.has(entry.name) && currentDir === rootDir) continue;
			const rel = relative(rootDir, join(currentDir, entry.name)).split(sep).join('/');
			out.push(rel);
		}
	}
	out.sort();
	return out;
}

function snapshotExistingWorkspace(workspaceDir: string): string | null {
	const existing = walkWorkspaceFiles(workspaceDir);
	if (existing.length === 0) return null;
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const snapDir = join(workspaceDir, '.snapshots', stamp);
	for (const rel of existing) {
		const src = assertSafeChildPath(workspaceDir, rel);
		const dest = assertSafeChildPath(snapDir, rel);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, readFileSync(src));
	}
	return snapDir;
}

function isBinaryBuffer(buf: Buffer, ext: string): boolean {
	if (BINARY_EXT_MIME[ext]) return true;
	const sampleLen = Math.min(buf.length, 4096);
	for (let i = 0; i < sampleLen; i += 1) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function validatePackageJsonText(content: string, errors: string[]): void {
	let pkg: Record<string, unknown>;
	try {
		pkg = JSON.parse(content) as Record<string, unknown>;
	} catch {
		errors.push('package.json is not valid JSON');
		return;
	}
	for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
		const deps = pkg[field];
		if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
		for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
			if (typeof spec !== 'string' || UNSAFE_DEP_SPEC_RE.test(spec.trim())) {
				errors.push(`Disallowed dependency specifier for "${name}" in ${field}: "${String(spec)}"`);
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
	preferSource?: 'auto' | 'latest_manifest' | 'github_branch';
	fetchFn?: typeof globalThis.fetch;
}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const resolveDns = !options.fetchFn;
	const domainId = assertSafeWorkspaceSegmentId(options.domainId, 'domainId');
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
			body: JSON.stringify({
				...(options.mode ? { mode: options.mode } : {}),
				...(options.preferSource ? { preferSource: options.preferSource } : {})
			})
		},
		resolveDns
	);
	const payload = (await res.json().catch(() => ({}))) as {
		ok?: boolean;
		error?: string;
		domainId?: string;
		domainName?: string;
		mode?: WorkspaceTrackMode;
		source?: string;
		baseCommitSha?: string | null;
		editableFiles?: Array<{ path: string; content: string }>;
		r2Assets?: Array<{ path: string; sha256: string; bytes: number; contentType: string }>;
		contextFiles?: Array<{ path: string; content: string }>;
	};
	if (!res.ok || !payload.ok) {
		throw new Error(payload.error || `Workspace pull failed (${res.status})`);
	}

	const domainName = payload.domainName || options.domainId;
	const workspaceDir = assertWorkspaceDirInJail(
		options.workspaceDir ? options.workspaceDir : defaultWorkspaceDirForDomain(domainName)
	);
	mkdirSync(workspaceDir, { recursive: true });

	const snapshotDir = snapshotExistingWorkspace(workspaceDir);

	const editableFiles = payload.editableFiles ?? [];
	for (const file of editableFiles) {
		const dest = assertSafeChildPath(workspaceDir, file.path);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, file.content, 'utf8');
	}

	const contextFiles = payload.contextFiles ?? [];
	for (const ctx of contextFiles) {
		const dest = assertSafeChildPath(workspaceDir, ctx.path);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, ctx.content, 'utf8');
	}

	const mode: WorkspaceTrackMode = payload.mode === 'universal_app' ? 'universal_app' : 'managed_core_cubi';
	writeLocalWorkspaceMeta(workspaceDir, {
		schema: 'cubi-local-sync/v1',
		controlPlaneUrl: baseUrl,
		domainId: options.domainId,
		domainName,
		mode,
		baseCommitSha: payload.baseCommitSha ?? null,
		lastPulledAt: new Date().toISOString()
	});

	return {
		ok: true,
		workspaceDir,
		domainId: options.domainId,
		domainName,
		mode,
		source: payload.source ?? 'latest_manifest',
		baseCommitSha: payload.baseCommitSha ?? null,
		editableFileCount: editableFiles.length,
		r2AssetCount: (payload.r2Assets ?? []).length,
		contextFiles: contextFiles.map((c) => c.path),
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
	const mode: WorkspaceTrackMode = options.mode ?? meta?.mode ?? 'managed_core_cubi';
	const relPaths = walkWorkspaceFiles(workspaceDir);
	const errors: string[] = [];
	const files: LocalScannedFile[] = [];
	const lowerSeen = new Map<string, string>();
	let totalCodeBytes = 0;
	let totalAssetBytes = 0;

	if (relPaths.length === 0) {
		errors.push('Workspace contains no editable files.');
	}

	for (const rel of relPaths) {
		const lower = rel.toLowerCase();
		const prev = lowerSeen.get(lower);
		if (prev && prev !== rel) {
			errors.push(`Case-insensitive path collision between "${prev}" and "${rel}"`);
			continue;
		}
		lowerSeen.set(lower, rel);

		if (ALWAYS_FORBIDDEN_PATH_RE.test(rel)) {
			errors.push(`Path "${rel}" is platform-controlled and cannot be uploaded`);
			continue;
		}
		if (mode === 'managed_core_cubi' && MANAGED_CORE_SERVER_RE.test(rel)) {
			errors.push(
				`Path "${rel}" is protected server/platform code on managed_core_cubi (use universal_app for custom server Workers)`
			);
			continue;
		}

		const absPath = assertSafeChildPath(workspaceDir, rel);
		const stat = statSync(absPath);
		const ext = extname(rel).toLowerCase();
		const buf = readFileSync(absPath);
		const isBin = isBinaryBuffer(buf, ext);

		if (isBin) {
			if (stat.size > MAX_R2_ASSET_BYTES) {
				errors.push(
					`Binary asset "${rel}" (${stat.size} bytes) exceeds Cloudflare Workers Static Assets 25 MiB limit`
				);
				continue;
			}
			totalAssetBytes += stat.size;
			files.push({
				path: rel,
				kind: 'r2_asset',
				absPath,
				sha256: sha256Hex(buf),
				bytes: stat.size,
				contentType: BINARY_EXT_MIME[ext] || 'application/octet-stream'
			});
		} else {
			if (stat.size > MAX_TEXT_FILE_BYTES) {
				errors.push(`Text file "${rel}" exceeds 2 MiB limit`);
				continue;
			}
			const content = buf.toString('utf8').replace(/\r\n/g, '\n');
			if (rel === 'package.json') {
				validatePackageJsonText(content, errors);
			}
			const bytes = Buffer.byteLength(content, 'utf8');
			totalCodeBytes += bytes;
			files.push({
				path: rel,
				kind: 'text',
				content,
				sha256: sha256Hex(content),
				bytes
			});
		}
	}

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

/**
 * 3. Upload missing content-addressed binary assets to R2 CAS and submit an isolated preview build.
 */
export async function cubiCodePushPreview(options: {
	workspaceDir: string;
	domainId?: string;
	agentToken?: string;
	controlPlaneUrl?: string;
	mode?: WorkspaceTrackMode;
	fetchFn?: typeof globalThis.fetch;
}) {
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
	const token = resolveAgentToken(options.agentToken, baseUrl);

	const validated = cubiCodeValidate({ workspaceDir, mode: options.mode });
	if (!validated.ok) {
		return {
			ok: false,
			stage: 'local_validation',
			errors: validated.errors
		};
	}

	// Deduplicated R2 CAS upload for binary assets
	let uploadedAssets = 0;
	let skippedAssets = 0;
	const binaryAssets = validated.files.filter((f): f is LocalScannedBinaryAsset => f.kind === 'r2_asset');

	for (const asset of binaryAssets) {
		const assetUrl = `${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/assets/${asset.sha256}`;
		const headRes = await safeWorkspaceFetch(
			fetchFn,
			assetUrl,
			{
				method: 'HEAD',
				headers: { Authorization: `Bearer ${token}` }
			},
			resolveDns
		);
		if (headRes.ok) {
			skippedAssets += 1;
			continue;
		}
		const bytes = readFileSync(asset.absPath);
		const putRes = await safeWorkspaceFetch(
			fetchFn,
			assetUrl,
			{
				method: 'PUT',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': asset.contentType
				},
				body: bytes
			},
			resolveDns
		);
		if (!putRes.ok) {
			const errBody = await putRes.text().catch(() => '');
			throw new Error(`Failed uploading R2 asset "${asset.path}" (${putRes.status}): ${errBody}`);
		}
		uploadedAssets += 1;
	}

	const previewRes = await safeWorkspaceFetch(
		fetchFn,
		`${baseUrl}/api/v1/workspace/${encodeURIComponent(domainId)}/preview`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				mode: validated.mode,
				baseCommitSha: meta?.baseCommitSha ?? null,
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
	if (!previewRes.ok || !previewPayload.ok) {
		throw new Error(
			previewPayload.error ||
				previewPayload.errors?.join('; ') ||
				`Preview submission failed (${previewRes.status})`
		);
	}

	if (meta && previewPayload.previewId) {
		writeLocalWorkspaceMeta(workspaceDir, {
			...meta,
			lastPreviewId: previewPayload.previewId
		});
	}

	return {
		ok: true,
		previewId: previewPayload.previewId,
		deploymentId: previewPayload.deploymentId ?? null,
		queued: previewPayload.queued ?? true,
		deduplicated: Boolean(previewPayload.deduplicated),
		treeSha: previewPayload.treeSha,
		status: previewPayload.status ?? 'queued',
		previewUrl: previewPayload.previewUrl ?? null,
		uploadedAssets,
		skippedAssets,
		nextStep:
			'Poll cubi_code_preview_status until status is "ready" with a verified artifactSha256, then call cubi_code_promote_preview when directed by the Operator (or approve in cubicube.com).'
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
			headers: { Authorization: `Bearer ${token}` }
		},
		resolveDns
	);
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Workspace status check failed (${res.status})`));
	}

	return {
		...data,
		ok: true
	};
}

export interface WorkspaceRollbackResult {
	ok: boolean;
	rollbackReleaseId?: string;
	targetReleaseId?: string;
	targetArtifactSha256?: string;
	releaseKey?: string;
	deploymentId?: string | null;
	queued?: boolean;
	domainId?: string;
	domainName?: string;
	status?: string;
	[key: string]: unknown;
}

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
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Workspace release rollback failed (${res.status})`));
	}

	return {
		...data,
		ok: true
	};
}

export interface WorkspacePreviewTicketResult {
	ok: boolean;
	previewId?: string;
	ticketUrl?: string;
	expiresAt?: number;
	[key: string]: unknown;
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
			method: 'POST',
			headers: { Authorization: `Bearer ${token}` }
		},
		resolveDns
	);
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || !data.ok) {
		throw new Error(String(data.error || `Preview ticket mint failed (${res.status})`));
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
		throw new Error(`Preview ticket returned untrusted host: ${parsedTicket.hostname}`);
	}

	return {
		...data,
		ok: true,
		previewId: typeof data.previewId === 'string' ? data.previewId : previewId,
		ticketUrl: parsedTicket.toString(),
		...(typeof data.expiresAt === 'number' ? { expiresAt: data.expiresAt } : {})
	};
}
