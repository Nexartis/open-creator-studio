#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency Extension Scaffolder for Open Creator Studio.
// Usage:
//   pnpm run new:engine -- my-engine
//   pnpm run new:shader -- my-shader
//   pnpm run new:skin -- my-skin
//   pnpm run new:exporter -- my-exporter

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const [kind, rawName, ...rest] = process.argv.slice(2);
const targetFlagIdx = rest.indexOf('--out');
const explicitOut = targetFlagIdx >= 0 ? rest[targetFlagIdx + 1] : null;

const VALID_KINDS = new Set(['engine', 'shader', 'skin', 'exporter']);
if (!kind || !VALID_KINDS.has(kind)) {
	console.error('Usage: node scripts/scaffold.mjs <engine|shader|skin|exporter> <slug> [--out <dir>]');
	process.exit(1);
}

const slug = (rawName || `my-${kind}`)
	.trim()
	.toLowerCase()
	.replace(/[^a-z0-9-]+/gu, '-')
	.replace(/^-+|-+$/gu, '');

if (!slug || slug.length < 2) {
	console.error('Error: slug must contain at least 2 alphanumeric characters.');
	process.exit(1);
}

const title = slug
	.split('-')
	.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
	.join(' ');

const mediaRoot = process.env.OPEN_CREATOR_MEDIA_ROOT?.trim()
	? resolve(process.env.OPEN_CREATOR_MEDIA_ROOT.trim())
	: join(homedir(), 'Media', 'open-creator-studio');

const baseDir = explicitOut ? resolve(explicitOut) : mediaRoot;

if (kind === 'shader') {
	const dir = join(baseDir, 'shaders');
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${slug}.glsl`);
	if (existsSync(file)) {
		console.error(`Error: ${file} already exists.`);
		process.exit(1);
	}
	writeFileSync(
		file,
		`// SPDX-License-Identifier: MIT
// @name ${title}
// @author Open Creator Studio Community
// @description Custom libplacebo GLSL shader (${slug})

//!HOOK MAIN
//!BIND HOOKED
//!DESC ${title}

vec4 hook() {
    vec4 color = HOOKED_texOff(0);
    vec3 graded = pow(clamp(color.rgb, 0.0, 1.0), vec3(0.96, 0.98, 1.02));
    return vec4(graded, color.a);
}
`,
		'utf8'
	);
	console.log(`✓ Created custom GLSL shader at ${file}`);
	console.log('  Inspect via GET /api/shaders or select in Timeline Workbench.');
	process.exit(0);
}

if (kind === 'skin') {
	const dir = join(baseDir, 'skins');
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${slug}.json`);
	if (existsSync(file)) {
		console.error(`Error: ${file} already exists.`);
		process.exit(1);
	}
	writeFileSync(
		file,
		`${JSON.stringify(
			{
				$schema: 'https://raw.githubusercontent.com/Nexartis/open-creator-studio/main/schemas/skin.schema.json',
				id: slug,
				name: title,
				tagline: `Custom Human Creativity Studio skin (${title})`,
				accentHex: '#38bdf8',
				surfacePreview: ['#070b12', '#101826', '#38bdf8'],
				defaultShader: null,
				cssVars: {
					'--bg-page': '#0a101a',
					'--bg-body': '#060a10',
					'--bg-titlebar': '#111b2a',
					'--bg-toolbar': '#0e1724',
					'--bg-sidebar': '#0c1420',
					'--bg-inspector': '#080e17',
					'--bg-card': '#0d1622',
					'--bg-switcher': '#0c1420',
					'--bg-preview': '#03060a',
					'--bg-timeline': '#101928',
					'--ink-bright': '#f1f5f9',
					'--ink-active': '#e2e8f0',
					'--ink-main': '#cbd5e1',
					'--ink-muted': '#94a3b8',
					'--ink-label': '#94a3b8',
					'--ink-dim': '#64748b',
					'--border-window': '#1e293b',
					'--border-panel': '#334155',
					'--border-subtle': '#172030',
					'--border-track': '#475569',
					'--state-active': '#17253a',
					'--state-hover': '#121d2e',
					'--accent-primary': '#38bdf8',
					'--accent-primary-soft': 'rgba(56, 189, 248, 0.16)',
					'--accent-primary-border': 'rgba(56, 189, 248, 0.52)',
					'--accent-primary-ink': '#7dd3fc'
				}
			},
			null,
			'\t'
		)}\n`,
		'utf8'
	);
	console.log(`✓ Created custom studio skin at ${file}`);
	console.log('  Inspect via GET /api/skins.');
	process.exit(0);
}

// engine or exporter plugin bundle
const pluginDir = join(baseDir, 'plugins', slug);
mkdirSync(pluginDir, { recursive: true });
const manifestFile = join(pluginDir, 'plugin.json');
if (existsSync(manifestFile)) {
	console.error(`Error: ${manifestFile} already exists.`);
	process.exit(1);
}

const isExporter = kind === 'exporter';
const manifest = {
	$schema: 'https://raw.githubusercontent.com/Nexartis/open-creator-studio/main/schemas/plugin.schema.json',
	id: `community.${slug}`,
	name: title,
	version: '0.1.0',
	apiVersion: '1.0',
	license: 'MIT',
	description: isExporter
		? `Custom export target plugin (${title})`
		: `Custom local media engine plugin (${title})`,
	author: 'Human Creativity Studio Community',
	entry: './index.mjs',
	capabilities: isExporter
		? ['media:read', 'exporter:register', 'mcp:tool']
		: ['media:read', 'media:write', 'engine:register', 'mcp:tool'],
	allowedDomains: [],
	contributes: {
		engines: isExporter ? [] : [slug],
		shaders: [],
		skins: [],
		exporters: isExporter ? [slug] : [],
		stations: [],
		mcpTools: [`studio_${slug.replace(/-/gu, '_')}`]
	}
};

writeFileSync(manifestFile, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf8');
writeFileSync(
	join(pluginDir, 'index.mjs'),
	`// SPDX-License-Identifier: MIT
// Starter ${kind} plugin for Open Creator Studio (@open-creator-studio/plugin-sdk v1.0).

export function register(registries) {
	${
		isExporter
			? `registries.exportTargets.register({
		id: '${slug}',
		label: '${title}',
		description: 'Custom export target plugin.',
		kind: 'custom',
		source: 'plugin',
		supportsDryRun: true,
		supportsRollback: false
	});`
			: `registries.engines.register({
		id: '${slug}',
		name: '${title}',
		category: 'video',
		license: 'MIT',
		backend: 'Local CLI / HTTP',
		notes: 'Custom local creative engine.',
		installHint: 'Configure binary path in environment.',
		source: 'plugin'
	});`
	}
}
`,
	'utf8'
);

console.log(`✓ Scaffolded ${kind} plugin at ${pluginDir}`);
console.log('  Inspect via GET /api/plugins.');
