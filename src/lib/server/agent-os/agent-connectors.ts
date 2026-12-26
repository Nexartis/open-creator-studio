// SPDX-License-Identifier: MIT
// 1-Click External MCP Auto-Installer & Atomic `.bak` Config Merger for:
// Claude Desktop, Claude Code, Gemini CLI, Codex CLI, Cursor, Antigravity, Windsurf, VS Code, OpenCode, and Pi.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ExternalConnectorId, ExternalConnectorStatus } from '$lib/studio/dto';

export type { ExternalConnectorId, ExternalConnectorStatus };

export interface ConnectorMutationResult {
	ok: boolean;
	id: ExternalConnectorId;
	configPath: string;
	backupPath: string | null;
	installed: boolean;
	error?: string;
}

const SERVER_KEY = 'open-creator-studio';

interface ConnectorSpec {
	id: ExternalConnectorId;
	name: string;
	format: 'json' | 'toml';
	rootKey: 'mcpServers' | 'servers' | 'mcp_servers' | 'mcp';
	resolvePath: (home: string, platform: NodeJS.Platform) => string;
}

const CONNECTOR_SPECS: readonly ConnectorSpec[] = [
	{
		id: 'claude-desktop',
		name: 'Claude Desktop',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home, platform) =>
			platform === 'darwin'
				? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
				: join(home, '.config', 'Claude', 'claude_desktop_config.json')
	},
	{
		id: 'claude-code',
		name: 'Claude Code',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => join(home, '.claude.json')
	},
	{
		id: 'gemini-cli',
		name: 'Gemini CLI',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => join(home, '.gemini', 'settings.json')
	},
	{
		id: 'codex-cli',
		name: 'Codex CLI',
		format: 'toml',
		rootKey: 'mcp_servers',
		resolvePath: (home) => join(home, '.codex', 'config.toml')
	},
	{
		id: 'cursor',
		name: 'Cursor',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => join(home, '.cursor', 'mcp.json')
	},
	{
		id: 'antigravity',
		name: 'Antigravity',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => {
			const v2ConfigPath = join(home, '.gemini', 'config', 'mcp_config.json');
			if (existsSync(v2ConfigPath) || existsSync(join(home, '.gemini', 'config'))) {
				return v2ConfigPath;
			}
			return join(home, '.gemini', 'antigravity', 'mcp_config.json');
		}
	},
	{
		id: 'windsurf',
		name: 'Windsurf',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => join(home, '.codeium', 'windsurf', 'mcp_config.json')
	},
	{
		id: 'vscode',
		name: 'VS Code',
		format: 'json',
		rootKey: 'servers',
		resolvePath: (home, platform) =>
			platform === 'darwin'
				? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
				: join(home, '.config', 'Code', 'User', 'mcp.json')
	},
	{
		id: 'opencode',
		name: 'OpenCode',
		format: 'json',
		rootKey: 'mcp',
		resolvePath: (home) => join(home, '.config', 'opencode', 'opencode.json')
	},
	{
		id: 'pi',
		name: 'Pi',
		format: 'json',
		rootKey: 'mcpServers',
		resolvePath: (home) => join(home, '.pi', 'agent', 'mcp.json')
	}
];

const VALID_MCP_ENDPOINT_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/api\/mcp$/;

export function assertValidStudioMcpEndpoint(endpointUrl: string): string {
	if (typeof endpointUrl !== 'string') {
		throw new Error('invalid_mcp_endpoint_url');
	}
	const trimmed = endpointUrl.trim();
	// Reject any quotes, backslashes, newlines, or ASCII control chars explicitly
	if (/["'\\\r\n\0-\x1f\x7f]/.test(trimmed)) {
		throw new Error('invalid_mcp_endpoint_characters');
	}
	const match = VALID_MCP_ENDPOINT_RE.exec(trimmed);
	if (!match) {
		throw new Error(`invalid_mcp_endpoint_url:${trimmed}`);
	}
	if (match[2] !== undefined) {
		const port = Number(match[2]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`invalid_mcp_endpoint_port:${match[2]}`);
		}
	}
	return trimmed;
}

export function resolveStudioMcpEndpoint(customOrigin?: string): string {
	const base = (customOrigin || process.env.OPEN_CREATOR_STUDIO_URL || 'http://127.0.0.1:5185')
		.trim()
		.replace(/\/+$/, '');
	return assertValidStudioMcpEndpoint(`${base}/api/mcp`);
}

function isInstalledInJson(content: string, rootKey: 'mcpServers' | 'servers' | 'mcp'): boolean {
	try {
		const parsed = JSON.parse(content) as Record<string, unknown>;
		const bucket = parsed[rootKey];
		return Boolean(bucket && typeof bucket === 'object' && SERVER_KEY in (bucket as Record<string, unknown>));
	} catch {
		return false;
	}
}

function isInstalledInToml(content: string): boolean {
	return /\[mcp_servers\.(?:"open-creator-studio"|open-creator-studio)\]/m.test(content);
}

export function buildCursorDeepLink(endpointUrl: string): string {
	const safeUrl = assertValidStudioMcpEndpoint(endpointUrl);
	const payload = Buffer.from(JSON.stringify({ type: 'http', url: safeUrl }), 'utf8').toString('base64');
	return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(SERVER_KEY)}&config=${encodeURIComponent(payload)}`;
}

export function buildConnectorEntry(
	id: ExternalConnectorId,
	endpointUrl: string,
	options?: { transport?: 'http' | 'stdio'; stdioScriptPath?: string }
): Record<string, unknown> {
	const transport = options?.transport === 'stdio' ? 'stdio' : 'http';
	if (transport === 'stdio') {
		const scriptPath = resolve(options?.stdioScriptPath ?? join(process.cwd(), 'scripts', 'run-mcp.mjs'));
		if (/[\r\n\0-\x1f\x7f]/.test(scriptPath)) {
			throw new Error('invalid_stdio_script_path');
		}
		if (id === 'opencode') {
			return {
				type: 'local',
				command: ['node', scriptPath],
				enabled: true
			};
		}
		return {
			command: 'node',
			args: [scriptPath]
		};
	}

	const safeUrl = assertValidStudioMcpEndpoint(endpointUrl);
	switch (id) {
		case 'opencode':
			return { type: 'remote', url: safeUrl, enabled: true };
		case 'pi':
			return { url: safeUrl };
		case 'gemini-cli':
			return { httpUrl: safeUrl };
		case 'antigravity':
		case 'windsurf':
			return { serverUrl: safeUrl };
		case 'vscode':
		case 'cursor':
		case 'claude-code':
			return { type: 'http', url: safeUrl };
		case 'claude-desktop':
			return {
				command: 'npx',
				args: ['-y', 'mcp-remote', safeUrl],
				url: safeUrl
			};
		default:
			return { type: 'streamable-http', url: safeUrl };
	}
}

export function listExternalConnectors(options?: {
	homeDir?: string;
	platform?: NodeJS.Platform;
	endpointUrl?: string;
}): ExternalConnectorStatus[] {
	const home = options?.homeDir ?? homedir();
	const platform = options?.platform ?? process.platform;
	const endpointUrl = options?.endpointUrl ?? resolveStudioMcpEndpoint();

	return CONNECTOR_SPECS.map((spec) => {
		const configPath = spec.resolvePath(home, platform);
		const fileExists = existsSync(configPath);
		const dirExists = existsSync(dirname(configPath));
		let installed = false;
		if (fileExists) {
			try {
				const text = readFileSync(configPath, 'utf8');
				installed =
					spec.format === 'toml'
						? isInstalledInToml(text)
						: isInstalledInJson(text, spec.rootKey === 'mcp_servers' ? 'mcpServers' : spec.rootKey);
			} catch {
				installed = false;
			}
		}
		return {
			id: spec.id,
			name: spec.name,
			format: spec.format,
			rootKey: spec.rootKey,
			configPath,
			detected: fileExists || dirExists,
			installed,
			endpointUrl,
			...(spec.id === 'cursor' ? { deepLinkUrl: buildCursorDeepLink(endpointUrl) } : {})
		};
	});
}

function atomicWriteWithBackup(targetPath: string, nextContent: string): string | null {
	mkdirSync(dirname(targetPath), { recursive: true });
	let backupPath: string | null = null;
	if (existsSync(targetPath)) {
		backupPath = `${targetPath}.bak`;
		copyFileSync(targetPath, backupPath);
	}
	const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmpPath, nextContent, 'utf8');
	renameSync(tmpPath, targetPath);
	return backupPath;
}

function stripCodexServerSection(toml: string): string {
	const lines = toml.split(/\r?\n/);
	const out: string[] = [];
	let skipping = false;
	for (const line of lines) {
		if (/^\s*\[mcp_servers\.(?:"open-creator-studio"|open-creator-studio)\]\s*$/.test(line)) {
			skipping = true;
			continue;
		}
		if (skipping && /^\s*\[/.test(line)) {
			skipping = false;
		}
		if (!skipping) out.push(line);
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function installExternalConnector(
	id: ExternalConnectorId,
	options?: {
		homeDir?: string;
		platform?: NodeJS.Platform;
		endpointUrl?: string;
		transport?: 'http' | 'stdio';
		stdioScriptPath?: string;
	}
): ConnectorMutationResult {
	const spec = CONNECTOR_SPECS.find((s) => s.id === id);
	if (!spec) {
		return {
			ok: false,
			id,
			configPath: '',
			backupPath: null,
			installed: false,
			error: `unknown_connector:${id}`
		};
	}

	const home = options?.homeDir ?? homedir();
	const platform = options?.platform ?? process.platform;
	const configPath = spec.resolvePath(home, platform);

	try {
		const endpointUrl = assertValidStudioMcpEndpoint(options?.endpointUrl ?? resolveStudioMcpEndpoint());
		if (spec.format === 'toml') {
			const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
			const cleaned = stripCodexServerSection(existing);
			const block = `[mcp_servers."${SERVER_KEY}"]\nurl = "${endpointUrl}"\n`;
			const next = cleaned ? `${cleaned}\n\n${block}` : block;
			const backupPath = atomicWriteWithBackup(configPath, next);
			return { ok: true, id, configPath, backupPath, installed: true };
		}

		let parsed: Record<string, unknown> = {};
		if (existsSync(configPath)) {
			const raw = readFileSync(configPath, 'utf8').trim();
			if (raw) {
				const candidate = JSON.parse(raw);
				if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
					throw new Error('config_root_must_be_json_object');
				}
				parsed = candidate as Record<string, unknown>;
			}
		}

		const bucketKey = spec.rootKey === 'mcp_servers' ? 'mcpServers' : spec.rootKey;
		const existingBucket =
			parsed[bucketKey] && typeof parsed[bucketKey] === 'object' && !Array.isArray(parsed[bucketKey])
				? { ...(parsed[bucketKey] as Record<string, unknown>) }
				: {};

		existingBucket[SERVER_KEY] = buildConnectorEntry(spec.id, endpointUrl, {
			transport: options?.transport,
			stdioScriptPath: options?.stdioScriptPath
		});

		parsed[bucketKey] = existingBucket;
		const backupPath = atomicWriteWithBackup(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
		return { ok: true, id, configPath, backupPath, installed: true };
	} catch (err) {
		return {
			ok: false,
			id,
			configPath,
			backupPath: null,
			installed: false,
			error: err instanceof Error ? err.message : 'connector_install_failed'
		};
	}
}

export function uninstallExternalConnector(
	id: ExternalConnectorId,
	options?: {
		homeDir?: string;
		platform?: NodeJS.Platform;
	}
): ConnectorMutationResult {
	const spec = CONNECTOR_SPECS.find((s) => s.id === id);
	if (!spec) {
		return {
			ok: false,
			id,
			configPath: '',
			backupPath: null,
			installed: false,
			error: `unknown_connector:${id}`
		};
	}

	const home = options?.homeDir ?? homedir();
	const platform = options?.platform ?? process.platform;
	const configPath = spec.resolvePath(home, platform);
	if (!existsSync(configPath)) {
		return { ok: true, id, configPath, backupPath: null, installed: false };
	}

	try {
		if (spec.format === 'toml') {
			const existing = readFileSync(configPath, 'utf8');
			const cleaned = stripCodexServerSection(existing);
			const backupPath = atomicWriteWithBackup(configPath, cleaned ? `${cleaned}\n` : '');
			return { ok: true, id, configPath, backupPath, installed: false };
		}

		const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
		const bucketKey = spec.rootKey === 'mcp_servers' ? 'mcpServers' : spec.rootKey;
		if (parsed[bucketKey] && typeof parsed[bucketKey] === 'object') {
			const nextBucket = { ...(parsed[bucketKey] as Record<string, unknown>) };
			delete nextBucket[SERVER_KEY];
			parsed[bucketKey] = nextBucket;
		}
		const backupPath = atomicWriteWithBackup(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
		return { ok: true, id, configPath, backupPath, installed: false };
	} catch (err) {
		return {
			ok: false,
			id,
			configPath,
			backupPath: null,
			installed: false,
			error: err instanceof Error ? err.message : 'connector_uninstall_failed'
		};
	}
}
