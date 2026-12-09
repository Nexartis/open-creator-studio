// SPDX-License-Identifier: MIT
// Zod-validated Open Creator Studio plugin manifest and capability permission model.

import { z } from 'zod';

export const PLUGIN_CAPABILITIES = [
	'media:read',
	'media:write',
	'network:domain',
	'ui:station',
	'mcp:tool',
	'skill:register',
	'engine:register',
	'shader:register',
	'video_fx:register',
	'mastering:register',
	'exporter:register',
	'skin:register'
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
export type PluginSourceKind = 'bundled' | 'user';
export type PluginLifecycleStatus = 'active' | 'inactive' | 'error';

export const PluginManifestSchema = z.object({
	id: z
		.string()
		.min(2)
		.max(64)
		.regex(/^[a-z0-9][a-z0-9._-]*$/, 'Plugin ID must be lowercase alphanumeric with ._-'),
	name: z.string().min(2).max(120),
	version: z.string().regex(/^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/i, 'Must be valid semver'),
	apiVersion: z.literal('1.0').default('1.0'),
	license: z.string().min(2).max(64).default('MIT'),
	description: z.string().max(400).default(''),
	author: z.string().max(120).optional(),
	homepage: z.string().url().optional(),
	entry: z.string().max(160).optional(),
	packageName: z.string().max(120).optional(),
	defaultEnabled: z.boolean().default(false),
	capabilities: z.array(z.enum(PLUGIN_CAPABILITIES)).default([]),
	allowedDomains: z.array(z.string().min(1).max(255)).default([]),
	contributes: z
		.object({
			engines: z.array(z.string().min(1)).default([]),
			shaders: z.array(z.string().min(1)).default([]),
			skins: z.array(z.string().min(1)).default([]),
			exporters: z.array(z.string().min(1)).default([]),
			stations: z.array(z.string().min(1)).default([]),
			mcpTools: z.array(z.string().min(1)).default([]),
			skills: z.array(z.string().min(1)).default([])
		})
		.optional()
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export interface DiscoveredPlugin {
	manifest: PluginManifest;
	rootDir: string;
	manifestPath: string;
	enabled: boolean;
}

export interface PluginDiscoveryError {
	dirName: string;
	manifestPath: string;
	error: string;
}

export function validatePluginManifest(input: unknown): {
	ok: true;
	manifest: PluginManifest;
} | {
	ok: false;
	error: string;
} {
	const parsed = PluginManifestSchema.safeParse(input);
	if (!parsed.success) {
		return {
			ok: false,
			error: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')
		};
	}
	return { ok: true, manifest: parsed.data };
}
