// SPDX-License-Identifier: MIT
// External Add-On & Plugin Package Manager for Open Creator Studio.
// Manages default-installed external workspace packages (e.g. `@open-creator-studio/addon-cubicube-manager`)
// and user-installed packages under `<dataDir>/plugins/<id>/`, with persisted SQLite activation state,
// capability enforcement, dynamic station/MCP/skill mounting, and plugin HTTP sub-routing.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { CUBICUBE_MANAGER_PLUGIN } from '@open-creator-studio/addon-cubicube-manager';
import {
	assertAllowedPluginDomain,
	assertSafeOutboundUrl,
	type CopilotSkillPlugin,
	discoverPluginManifests,
	isAllowedPluginDomain,
	isPrivateOrMetadataHostname,
	type PluginActionSpec,
	type PluginHostContext,
	type PluginHttpHandler,
	type PluginHttpRequest,
	type PluginHttpResponse,
	type PluginLifecycleStatus,
	type PluginManifest,
	type PluginSourceKind,
	type StationPlugin,
	type StudioPluginModule,
	validatePluginManifest
} from '@open-creator-studio/plugin-sdk';
import type { ScopedToolDescriptor } from '$lib/server/agent-os/agent-backend';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	getStudioAction,
	registerStudioAction,
	unregisterStudioAction
} from '$lib/server/agent-os/studio-actions';
import {
	listConfiguredTrustedCubiOrigins,
	listTrustedPairedCubiOrigins,
	resolveCubiBearerToken,
	resolveCubiRefreshToken,
	saveCubiBearerToken,
	saveCubiRefreshToken
} from '$lib/server/creator-cubi-client';
import { studioRegistries } from '$lib/server/plugins/registry';
import { getStudioStore, resolveMediaRoot, resolveStudioDataDir } from '$lib/server/studio-store';

const PLUGINS_STATE_META_KEY = 'studio_plugins_state_v1';

interface PersistedPluginEntry {
	enabled: boolean;
	config?: Record<string, unknown>;
	installedAt?: string;
}

type PersistedPluginsState = Record<string, PersistedPluginEntry>;

interface ActivePluginHandle {
	pluginId: string;
	module?: StudioPluginModule;
	host?: PluginHostContext;
	stations: string[];
	skills: string[];
	actions: string[];
	httpHandler: PluginHttpHandler | null;
}

export interface ManagedPluginView {
	id: string;
	name: string;
	version: string;
	apiVersion: '1.0';
	license: string;
	description: string;
	author?: string;
	homepage?: string;
	packageName?: string;
	defaultEnabled: boolean;
	source: PluginSourceKind;
	rootDir?: string;
	capabilities: PluginManifest['capabilities'];
	allowedDomains: string[];
	contributes: NonNullable<PluginManifest['contributes']>;
	enabled: boolean;
	status: PluginLifecycleStatus;
	error?: string;
	config: Record<string, unknown>;
	activeStations: string[];
	activeMcpTools: string[];
	activeSkills: string[];
}

const BUNDLED_PLUGIN_MODULES: readonly StudioPluginModule[] = [CUBICUBE_MANAGER_PLUGIN];

const activeHandles = new Map<string, ActivePluginHandle>();
const activationErrors = new Map<string, string>();
let bootstrapped = false;

export function resolveUserPluginsDir(): string {
	return join(resolveStudioDataDir(), 'plugins');
}

function readPersistedState(): PersistedPluginsState {
	try {
		const raw = getStudioStore().getMeta(PLUGINS_STATE_META_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? (parsed as PersistedPluginsState) : {};
	} catch {
		return {};
	}
}

function writePersistedState(state: PersistedPluginsState): void {
	try {
		getStudioStore().setMeta(PLUGINS_STATE_META_KEY, JSON.stringify(state));
	} catch {
		// Best-effort in ephemeral test environments
	}
}

function findBundledModule(pluginId: string): StudioPluginModule | undefined {
	return BUNDLED_PLUGIN_MODULES.find((m) => m.manifest.id === pluginId);
}

function discoverUserPlugins(): Array<{ manifest: PluginManifest; rootDir: string }> {
	const found = new Map<string, { manifest: PluginManifest; rootDir: string }>();
	for (const dir of [resolveUserPluginsDir(), join(resolveMediaRoot(), 'plugins')]) {
		const report = discoverPluginManifests(dir);
		for (const item of report.plugins) {
			if (!found.has(item.manifest.id) && !findBundledModule(item.manifest.id)) {
				found.set(item.manifest.id, { manifest: item.manifest, rootDir: item.rootDir });
			}
		}
	}
	return Array.from(found.values());
}

function normalizeContributes(manifest: PluginManifest): NonNullable<PluginManifest['contributes']> {
	return {
		engines: manifest.contributes?.engines ?? [],
		shaders: manifest.contributes?.shaders ?? [],
		skins: manifest.contributes?.skins ?? [],
		exporters: manifest.contributes?.exporters ?? [],
		stations: manifest.contributes?.stations ?? [],
		mcpTools: manifest.contributes?.mcpTools ?? [],
		skills: manifest.contributes?.skills ?? []
	};
}

// Only exact production-style HTTPS origins recorded by Studio pairing are
// eligible for site reads. A malformed entry must not affect other pairings.
function isPairedSiteOrigin(raw: string): boolean {
	try {
		const url = new URL(raw);
		return (
			raw === url.origin &&
			url.protocol === 'https:' &&
			!url.port &&
			!url.hostname.includes('--preview.') &&
			!isPrivateOrMetadataHostname(url.hostname) &&
			/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname)
		);
	} catch {
		return false;
	}
}

function buildHostContext(manifest: PluginManifest, handle: ActivePluginHandle): PluginHostContext {
	const caps = new Set(manifest.capabilities);
	const pluginId = manifest.id;
	const allowedDomains = [...manifest.allowedDomains];
	const canReadCubiSites = pluginId === CUBICUBE_MANAGER_PLUGIN.manifest.id && caps.has('network:domain');
	const configuredCubiSiteOrigins = canReadCubiSites
		? listConfiguredTrustedCubiOrigins().filter((origin) => {
				if (!origin.startsWith('https://')) return false;
				return !new URL(origin).hostname.includes('--preview.');
			})
		: [];
	// The operator can pair a site while this plugin is already active.
	const siteOrigins = () => {
		if (!canReadCubiSites) return [];
		const paired = listTrustedPairedCubiOrigins().filter(isPairedSiteOrigin);
		return [...new Set([...configuredCubiSiteOrigins, ...paired])];
	};
	const matchesConfiguredCubiSite = (targetUrl: string) => {
		try {
			const target = new URL(targetUrl);
			return !target.username && !target.password && siteOrigins().includes(target.origin);
		} catch {
			return false;
		}
	};

	const assertAllowedDomain = async (
		targetUrl: string,
		options?: { allowLoopback?: boolean; resolveDns?: boolean; allowConfiguredCubiSite?: boolean }
	): Promise<URL> => {
		if (!caps.has('network:domain')) {
			throw new Error(`plugin_capability_denied:${pluginId}:network:domain`);
		}
		const allowLoopback = options?.allowLoopback ?? true;
		const siteRead = options?.allowConfiguredCubiSite && matchesConfiguredCubiSite(targetUrl);
		if (!siteRead) {
			assertAllowedPluginDomain(targetUrl, allowedDomains, {
				allowLoopback,
				pluginId
			});
		}
		return assertSafeOutboundUrl(targetUrl, {
			allowLoopbackHttp: allowLoopback,
			allowOfflineDnsFailure: siteRead ? false : undefined,
			resolveDns: options?.resolveDns ?? process.env.VITEST !== 'true'
		});
	};

	return {
		pluginId,
		allowedDomains,
		get configuredCubiSiteOrigins() {
			return siteOrigins();
		},
		assertAllowedDomain,
		fetchSafe: async (targetUrl, init, options) => {
			const safeUrl = await assertAllowedDomain(targetUrl, options);
			return fetch(safeUrl.toString(), {
				...init,
				redirect: 'error'
			});
		},
		getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => {
			const state = readPersistedState();
			return (state[pluginId]?.config ?? {}) as T;
		},
		setConfig: (next) => {
			const state = readPersistedState();
			state[pluginId] = {
				enabled: state[pluginId]?.enabled ?? true,
				installedAt: state[pluginId]?.installedAt,
				config: next
			};
			writePersistedState(state);
		},
		getMeta: (key) => {
			try {
				return getStudioStore().getMeta(`plugin:${pluginId}:${key}`);
			} catch {
				return null;
			}
		},
		setMeta: (key, value) => {
			try {
				getStudioStore().setMeta(`plugin:${pluginId}:${key}`, value);
			} catch {
				// Best-effort
			}
		},
		saveCubiAuth: (next) => {
			try {
				if (next.token?.trim()) {
					saveCubiBearerToken(next.token, next.siteUrl);
				}
				if (next.refreshToken?.trim()) {
					saveCubiRefreshToken(next.refreshToken, next.siteUrl);
				}
			} catch {
				// Best-effort token persistence
			}
		},
		getCubiAuth: (siteUrl) => {
			const customSite =
				siteUrl?.trim() && !isAllowedPluginDomain(siteUrl, allowedDomains, { allowLoopback: true })
					? siteUrl
					: null;
			if (!caps.has('network:domain') || (customSite && !matchesConfiguredCubiSite(customSite))) {
				return {
					token: null,
					hasRefreshToken: false,
					source: 'none'
				};
			}
			const resolved = resolveCubiBearerToken(siteUrl);
			// A paired-only site may read through MCP, but cannot refresh the
			// operator's account or persist a replacement session on a failed read.
			if (customSite && !configuredCubiSiteOrigins.includes(new URL(customSite).origin)) {
				return {
					token: resolved.token,
					email: resolved.status.email,
					hasRefreshToken: false,
					source: resolved.status.source
				};
			}
			const refreshToken = resolveCubiRefreshToken(siteUrl);
			return {
				token: resolved.token,
				refreshToken,
				email: resolved.status.email,
				hasRefreshToken: Boolean(refreshToken || resolved.status.hasRefreshToken),
				source: resolved.status.source,
				onTokenRotated: (next) => {
					try {
						if (next.token?.trim()) {
							saveCubiBearerToken(next.token, siteUrl);
						}
						if (next.refreshToken?.trim()) {
							saveCubiRefreshToken(next.refreshToken, siteUrl);
						}
					} catch {
						// Best-effort token persistence
					}
				}
			};
		},
		getActiveCubiSiteUrl: () => {
			try {
				return getStudioStore().getLatestProjectCubiUrl();
			} catch {
				return '';
			}
		},
		registerStation: (station) => {
			if (!caps.has('ui:station')) {
				throw new Error(`plugin_capability_denied:${pluginId}:ui:station`);
			}
			const full: StationPlugin = {
				...station,
				pluginId,
				source: 'plugin'
			};
			studioRegistries.stations.register(full);
			if (!handle.stations.includes(full.id)) {
				handle.stations.push(full.id);
			}
		},
		registerSkill: (skill) => {
			if (!caps.has('skill:register')) {
				throw new Error(`plugin_capability_denied:${pluginId}:skill:register`);
			}
			const full: CopilotSkillPlugin = {
				...skill,
				pluginId,
				source: 'plugin'
			};
			studioRegistries.skills.register(full);
			if (!handle.skills.includes(full.id)) {
				handle.skills.push(full.id);
			}
		},
		registerAction: (spec: PluginActionSpec) => {
			if (!caps.has('mcp:tool')) {
				throw new Error(`plugin_capability_denied:${pluginId}:mcp:tool`);
			}
			const declaredTools = manifest.contributes?.mcpTools ?? [];
			if (declaredTools.length > 0 && !declaredTools.includes(spec.name)) {
				throw new Error(`plugin_undeclared_mcp_tool:${pluginId}:${spec.name}`);
			}
			if (getStudioAction(spec.name)) {
				throw new Error(`plugin_action_collision:${pluginId}:${spec.name}`);
			}
			const allowedCategories = new Set<ScopedToolDescriptor['category']>([
				'navigation',
				'project',
				'timeline',
				'render',
				'media',
				'splits',
				'publish',
				'self-dev',
				'connectors',
				'cubicubes',
				'plugin'
			]);
			const normalizedCategory = allowedCategories.has(spec.category as ScopedToolDescriptor['category'])
				? (spec.category as ScopedToolDescriptor['category'])
				: 'plugin';

			const sanitizePluginTimeoutMs = (value: unknown): number | undefined => {
				if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
					return undefined;
				}
				return Math.max(1_000, Math.min(600_000, Math.round(value)));
			};
			const defaultTimeoutMs = sanitizePluginTimeoutMs(spec.defaultTimeoutMs);
			const rawMaxTimeoutMs = sanitizePluginTimeoutMs(spec.maxTimeoutMs);
			const maxTimeoutMs =
				rawMaxTimeoutMs !== undefined && defaultTimeoutMs !== undefined
					? Math.max(rawMaxTimeoutMs, defaultTimeoutMs)
					: rawMaxTimeoutMs;

			registerStudioAction({
				name: spec.name,
				description: spec.description,
				category: normalizedCategory,
				mutates: spec.mutates,
				authorityTier: spec.authorityTier,
				riskLevel: spec.riskLevel,
				alwaysConfirm: spec.alwaysConfirm,
				requiredConsent: spec.requiredConsent,
				spotlightTarget: spec.spotlightTarget,
				defaultTimeoutMs,
				maxTimeoutMs,
				schema: spec.schema,
				run: (args, { agentId, signal }) =>
					spec.run(args, {
						agentId: agentId
							? createHash('sha256')
									.update(JSON.stringify([pluginId, agentId]))
									.digest('hex')
							: undefined,
						...(signal ? { signal } : {})
					})
			});
			if (!handle.actions.includes(spec.name)) {
				handle.actions.push(spec.name);
			}
		},
		registerHttpHandler: (handler) => {
			const rawCaps = manifest.capabilities as readonly string[];
			const rawContributes = manifest.contributes as
				| (NonNullable<PluginManifest['contributes']> & { routes?: string[] })
				| undefined;
			const hasHttpCapability =
				rawCaps.includes('http-routes') ||
				rawCaps.includes('http:route') ||
				(Array.isArray(rawContributes?.routes) && rawContributes.routes.length > 0) ||
				(caps.has('ui:station') && Boolean(findBundledModule(pluginId)));
			if (!hasHttpCapability) {
				throw new Error(`plugin_capability_denied:${pluginId}:http-routes`);
			}
			handle.httpHandler = handler;
		}
	};
}

function cleanupHandle(handle: ActivePluginHandle): void {
	for (const stationId of handle.stations) {
		studioRegistries.stations.unregister(stationId);
	}
	for (const skillId of handle.skills) {
		studioRegistries.skills.unregister(skillId);
	}
	for (const actionName of handle.actions) {
		unregisterStudioAction(actionName);
	}
	handle.stations = [];
	handle.skills = [];
	handle.actions = [];
	handle.httpHandler = null;
}

function emitPluginsChanged(pluginId: string, enabled: boolean): void {
	try {
		getAgentOsHub().emitUiCommand('studio.pluginsChanged', { pluginId, enabled });
	} catch {
		// Hub optional in isolated tests
	}
}

export async function activatePlugin(
	pluginId: string,
	options?: { persist?: boolean; silent?: boolean }
): Promise<{ ok: boolean; plugin?: ManagedPluginView; error?: string }> {
	const bundled = findBundledModule(pluginId);
	const userMatch = bundled ? null : discoverUserPlugins().find((u) => u.manifest.id === pluginId);
	if (!bundled && !userMatch) {
		return { ok: false, error: `plugin_not_found:${pluginId}` };
	}

	const manifest = bundled ? bundled.manifest : userMatch!.manifest;
	if (activeHandles.has(pluginId)) {
		if (options?.persist !== false) {
			const state = readPersistedState();
			state[pluginId] = { ...(state[pluginId] ?? {}), enabled: true };
			writePersistedState(state);
		}
		return { ok: true, plugin: getManagedPluginView(pluginId) };
	}

	const handle: ActivePluginHandle = {
		pluginId,
		module: bundled,
		stations: [],
		skills: [],
		actions: [],
		httpHandler: null
	};
	const host = buildHostContext(manifest, handle);
	handle.host = host;

	try {
		if (bundled) {
			await bundled.activate(host);
		} else if (userMatch) {
			// Declarative manifest-only user add-ons can contribute stations/skills safely without arbitrary code execution
			const contributes = normalizeContributes(manifest);
			if (manifest.capabilities.includes('ui:station')) {
				contributes.stations.forEach((stationId, idx) => {
					host.registerStation({
						id: stationId,
						label: manifest.name,
						shortLabel: manifest.name.slice(0, 16),
						key: String(Math.min(9, 6 + idx)),
						hint: manifest.description || `External add-on: ${manifest.name}`,
						order: 10 + idx,
						componentKey: `external:${pluginId}`,
						badge: 'External'
					});
				});
			}
			if (manifest.capabilities.includes('skill:register')) {
				for (const skillId of contributes.skills) {
					host.registerSkill({
						id: skillId,
						name: `${manifest.name} Skill`,
						description: manifest.description || `External add-on skill (${skillId})`,
						stationIds: contributes.stations,
						keywords: [manifest.id, skillId, ...contributes.stations],
						instructions: `External add-on "${manifest.name}" (${manifest.id}@${manifest.version}) is active. ${manifest.description}`
					});
				}
			}
		}

		activeHandles.set(pluginId, handle);
		activationErrors.delete(pluginId);

		if (options?.persist !== false) {
			const state = readPersistedState();
			state[pluginId] = { ...(state[pluginId] ?? {}), enabled: true };
			writePersistedState(state);
		}
		if (!options?.silent) {
			emitPluginsChanged(pluginId, true);
		}
		return { ok: true, plugin: getManagedPluginView(pluginId) };
	} catch (err) {
		cleanupHandle(handle);
		const msg = err instanceof Error ? err.message : String(err);
		activationErrors.set(pluginId, msg);
		return { ok: false, error: msg };
	}
}

export async function deactivatePlugin(
	pluginId: string,
	options?: { persist?: boolean; silent?: boolean }
): Promise<{ ok: boolean; plugin?: ManagedPluginView; error?: string }> {
	const bundled = findBundledModule(pluginId);
	const userMatch = bundled ? null : discoverUserPlugins().find((u) => u.manifest.id === pluginId);
	if (!bundled && !userMatch) {
		return { ok: false, error: `plugin_not_found:${pluginId}` };
	}

	const handle = activeHandles.get(pluginId);
	if (handle) {
		try {
			if (handle.module?.deactivate && handle.host) {
				await handle.module.deactivate(handle.host);
			}
		} catch {
			// Always complete cleanup even if plugin deactivate hook throws
		}
		cleanupHandle(handle);
		activeHandles.delete(pluginId);
	}

	if (options?.persist !== false) {
		const state = readPersistedState();
		state[pluginId] = { ...(state[pluginId] ?? {}), enabled: false };
		writePersistedState(state);
	}
	if (!options?.silent) {
		emitPluginsChanged(pluginId, false);
	}
	return { ok: true, plugin: getManagedPluginView(pluginId) };
}

export async function ensurePluginsBootstrapped(): Promise<void> {
	if (bootstrapped) return;
	bootstrapped = true;

	const persisted = readPersistedState();

	for (const mod of BUNDLED_PLUGIN_MODULES) {
		const id = mod.manifest.id;
		const saved = persisted[id];
		const shouldEnable = saved ? saved.enabled : Boolean(mod.manifest.defaultEnabled);
		if (shouldEnable) {
			await activatePlugin(id, { persist: false, silent: true });
		}
	}

	for (const userPkg of discoverUserPlugins()) {
		const id = userPkg.manifest.id;
		const saved = persisted[id];
		const shouldEnable = saved ? saved.enabled : Boolean(userPkg.manifest.defaultEnabled);
		if (shouldEnable) {
			await activatePlugin(id, { persist: false, silent: true });
		}
	}
}

export function resetPluginManagerForTests(): void {
	for (const handle of activeHandles.values()) {
		cleanupHandle(handle);
	}
	activeHandles.clear();
	activationErrors.clear();
	bootstrapped = false;
}

export function createPluginHostContextForTests(manifest: PluginManifest): {
	host: PluginHostContext;
	cleanup: () => void;
} {
	const handle: ActivePluginHandle = {
		pluginId: manifest.id,
		stations: [],
		skills: [],
		actions: [],
		httpHandler: null
	};
	const host = buildHostContext(manifest, handle);
	handle.host = host;
	return {
		host,
		cleanup: () => cleanupHandle(handle)
	};
}

export function getManagedPluginView(pluginId: string): ManagedPluginView | undefined {
	return listInstalledPlugins().find((p) => p.id === pluginId);
}

export function listInstalledPlugins(): ManagedPluginView[] {
	const persisted = readPersistedState();
	const out: ManagedPluginView[] = [];

	for (const mod of BUNDLED_PLUGIN_MODULES) {
		const m = mod.manifest;
		const handle = activeHandles.get(m.id);
		const err = activationErrors.get(m.id);
		out.push({
			id: m.id,
			name: m.name,
			version: m.version,
			apiVersion: m.apiVersion,
			license: m.license,
			description: m.description,
			author: m.author,
			homepage: m.homepage,
			packageName: m.packageName,
			defaultEnabled: Boolean(m.defaultEnabled),
			source: 'bundled',
			capabilities: [...m.capabilities],
			allowedDomains: [...m.allowedDomains],
			contributes: normalizeContributes(m),
			enabled: Boolean(handle),
			status: err ? 'error' : handle ? 'active' : 'inactive',
			...(err ? { error: err } : {}),
			config: persisted[m.id]?.config ?? {},
			activeStations: handle ? [...handle.stations] : [],
			activeMcpTools: handle ? [...handle.actions] : [],
			activeSkills: handle ? [...handle.skills] : []
		});
	}

	for (const userPkg of discoverUserPlugins()) {
		const m = userPkg.manifest;
		const handle = activeHandles.get(m.id);
		const err = activationErrors.get(m.id);
		out.push({
			id: m.id,
			name: m.name,
			version: m.version,
			apiVersion: m.apiVersion,
			license: m.license,
			description: m.description,
			author: m.author,
			homepage: m.homepage,
			packageName: m.packageName,
			defaultEnabled: Boolean(m.defaultEnabled),
			source: 'user',
			rootDir: userPkg.rootDir,
			capabilities: [...m.capabilities],
			allowedDomains: [...m.allowedDomains],
			contributes: normalizeContributes(m),
			enabled: Boolean(handle),
			status: err ? 'error' : handle ? 'active' : 'inactive',
			...(err ? { error: err } : {}),
			config: persisted[m.id]?.config ?? {},
			activeStations: handle ? [...handle.stations] : [],
			activeMcpTools: handle ? [...handle.actions] : [],
			activeSkills: handle ? [...handle.skills] : []
		});
	}

	return out;
}

export function listActiveCopilotSkills(): CopilotSkillPlugin[] {
	return studioRegistries.skills.list();
}

export async function installLocalPluginPackage(
	sourcePath: string
): Promise<{ ok: boolean; plugin?: ManagedPluginView; error?: string }> {
	const trimmed = sourcePath.trim();
	if (!trimmed) {
		return { ok: false, error: 'source_path_required' };
	}
	const resolvedSource = resolve(trimmed);
	if (!existsSync(resolvedSource)) {
		return { ok: false, error: `plugin_source_not_found:${resolvedSource}` };
	}
	const realSource = realpathSync(resolvedSource);
	const st = lstatSync(realSource);
	if (!st.isDirectory()) {
		return { ok: false, error: 'plugin_source_must_be_directory' };
	}

	const manifestPath = join(realSource, 'plugin.json');
	if (!existsSync(manifestPath)) {
		return { ok: false, error: 'missing_plugin_json_manifest' };
	}
	const realManifest = realpathSync(manifestPath);
	if (!realManifest.startsWith(`${realSource}${sep}`)) {
		return { ok: false, error: 'manifest_symlink_escape_refused' };
	}

	let parsedJson: unknown;
	try {
		const raw = readFileSync(realManifest, 'utf8');
		if (raw.length > 256 * 1024) {
			return { ok: false, error: 'manifest_exceeds_256kb' };
		}
		parsedJson = JSON.parse(raw);
	} catch (err) {
		return { ok: false, error: `invalid_manifest_json:${err instanceof Error ? err.message : String(err)}` };
	}

	const validation = validatePluginManifest(parsedJson);
	if (!validation.ok) {
		return { ok: false, error: `invalid_plugin_manifest:${validation.error}` };
	}
	const manifest = validation.manifest;
	if (findBundledModule(manifest.id)) {
		return { ok: false, error: `cannot_overwrite_bundled_plugin:${manifest.id}` };
	}

	const userPluginsDir = resolveUserPluginsDir();
	mkdirSync(userPluginsDir, { recursive: true });
	const realPluginsRoot = realpathSync(userPluginsDir);
	const destDir = resolve(realPluginsRoot, manifest.id);
	if (!destDir.startsWith(`${realPluginsRoot}${sep}`)) {
		return { ok: false, error: 'invalid_plugin_destination' };
	}

	rmSync(destDir, { recursive: true, force: true });
	cpSync(realSource, destDir, { recursive: true, dereference: false });

	const state = readPersistedState();
	state[manifest.id] = {
		enabled: true,
		installedAt: new Date().toISOString(),
		config: state[manifest.id]?.config ?? {}
	};
	writePersistedState(state);

	return activatePlugin(manifest.id, { persist: true });
}

export async function uninstallPluginPackage(pluginId: string): Promise<{ ok: boolean; error?: string }> {
	if (findBundledModule(pluginId)) {
		return {
			ok: false,
			error: 'Default-installed bundled add-ons cannot be uninstalled; deactivate them instead.'
		};
	}

	await deactivatePlugin(pluginId, { persist: false, silent: true });

	const userPluginsDir = resolveUserPluginsDir();
	if (existsSync(userPluginsDir)) {
		const realRoot = realpathSync(userPluginsDir);
		const targetDir = resolve(realRoot, pluginId);
		if (targetDir.startsWith(`${realRoot}${sep}`) && existsSync(targetDir)) {
			rmSync(targetDir, { recursive: true, force: true });
		}
	}

	const state = readPersistedState();
	delete state[pluginId];
	writePersistedState(state);
	emitPluginsChanged(pluginId, false);
	return { ok: true };
}

export function updatePluginConfig(
	pluginId: string,
	config: Record<string, unknown>
): { ok: boolean; plugin?: ManagedPluginView; error?: string } {
	const existing = getManagedPluginView(pluginId);
	if (!existing) return { ok: false, error: `plugin_not_found:${pluginId}` };
	const state = readPersistedState();
	state[pluginId] = {
		...(state[pluginId] ?? { enabled: existing.enabled }),
		config
	};
	writePersistedState(state);
	return { ok: true, plugin: getManagedPluginView(pluginId) };
}

export async function dispatchPluginHttpRequest(
	pluginId: string,
	req: PluginHttpRequest
): Promise<PluginHttpResponse> {
	await ensurePluginsBootstrapped();
	const handle = activeHandles.get(pluginId);
	if (!handle) {
		return {
			status: 404,
			body: { ok: false, error: `plugin_inactive_or_missing:${pluginId}` }
		};
	}
	if (!handle.httpHandler) {
		return {
			status: 404,
			body: { ok: false, error: `plugin_has_no_http_handler:${pluginId}` }
		};
	}
	return handle.httpHandler(req);
}
