// SPDX-License-Identifier: MIT
// Safe filesystem discovery for third-party Open Creator Studio plugins (`<mediaRoot>/plugins/*/plugin.json`).

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
	validatePluginManifest,
	type DiscoveredPlugin,
	type PluginDiscoveryError
} from './manifest.ts';

export interface PluginDiscoveryReport {
	pluginsDir: string;
	plugins: DiscoveredPlugin[];
	errors: PluginDiscoveryError[];
}

export function discoverPluginManifests(pluginsDir: string): PluginDiscoveryReport {
	const plugins: DiscoveredPlugin[] = [];
	const errors: PluginDiscoveryError[] = [];

	if (!existsSync(pluginsDir)) {
		return { pluginsDir, plugins, errors };
	}

	const rootReal = realpathSync(pluginsDir);
	for (const entry of readdirSync(rootReal, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pluginRoot = join(rootReal, entry.name);
		const manifestPath = join(pluginRoot, 'plugin.json');
		if (!existsSync(manifestPath)) continue;

		try {
			const lstat = lstatSync(manifestPath);
			if (lstat.isSymbolicLink()) {
				const real = realpathSync(manifestPath);
				if (!real.startsWith(rootReal + sep)) {
					errors.push({
						dirName: entry.name,
						manifestPath,
						error: 'symlink_escapes_plugins_root'
					});
					continue;
				}
			}

			const raw = readFileSync(manifestPath, 'utf8');
			if (raw.length > 256 * 1024) {
				errors.push({
					dirName: entry.name,
					manifestPath,
					error: 'manifest_exceeds_256kb'
				});
				continue;
			}

			const parsed = JSON.parse(raw);
			const validated = validatePluginManifest(parsed);
			if (!validated.ok) {
				errors.push({
					dirName: entry.name,
					manifestPath,
					error: validated.error
				});
				continue;
			}

			plugins.push({
				manifest: validated.manifest,
				rootDir: realpathSync(pluginRoot),
				manifestPath: realpathSync(manifestPath),
				enabled: true
			});
		} catch (err) {
			errors.push({
				dirName: entry.name,
				manifestPath,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	plugins.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
	return { pluginsDir: rootReal, plugins, errors };
}
