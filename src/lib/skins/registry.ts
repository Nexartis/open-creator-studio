// SPDX-License-Identifier: MIT
// Hot-Reloadable Studio Skin Registry (`midnight-console`, `analog-tape`, `cobalt-broadcast`)
// and pure helpers for user-droppable custom GLSL shaders (`<mediaRoot>/shaders/*.glsl`).

import type { HotSkinId, StudioSkinDefinition } from './types';

export const HOT_STUDIO_SKINS: readonly StudioSkinDefinition[] = [
	{
		id: 'midnight-console',
		name: 'Midnight Console',
		tagline: 'Obsidian NLE surface ladder with calibrated steel-cobalt focus signals',
		legacyAlias: 'studio-obsidian',
		accentHex: '#468be8',
		surfacePreview: ['#050505', '#141414', '#468be8'],
		defaultShader: null,
		cssVars: {
			'--bg-page': '#0e0e0e',
			'--bg-body': '#050505',
			'--bg-titlebar': '#181818',
			'--bg-toolbar': '#141414',
			'--bg-sidebar': '#131313',
			'--bg-inspector': '#0b0b0b',
			'--bg-card': '#101010',
			'--bg-switcher': '#111111',
			'--bg-preview': '#030303',
			'--bg-timeline': '#171717',
			'--ink-bright': '#f1f3f5',
			'--ink-active': '#dfe3e8',
			'--ink-main': '#c2c8d0',
			'--ink-muted': '#a3aab4',
			'--ink-label': '#969da8',
			'--ink-dim': '#828995',
			'--border-window': '#2b2d31',
			'--border-panel': '#34373d',
			'--border-subtle': '#222428',
			'--border-track': '#444850',
			'--state-active': '#252830',
			'--state-hover': '#1b1d22',
			'--accent-primary': '#468be8',
			'--accent-primary-soft': 'rgba(70, 139, 232, 0.16)',
			'--accent-primary-border': 'rgba(70, 139, 232, 0.52)',
			'--accent-primary-ink': '#9ec5ff'
		}
	},
	{
		id: 'analog-tape',
		name: 'Analog Tape',
		tagline: 'Warm basalt mastering console with brushed amber-brass accents',
		legacyAlias: 'warm-analog',
		accentHex: '#d49a45',
		surfacePreview: ['#080706', '#181513', '#d49a45'],
		defaultShader: null,
		cssVars: {
			'--bg-page': '#110f0d',
			'--bg-body': '#080706',
			'--bg-titlebar': '#1b1815',
			'--bg-toolbar': '#161412',
			'--bg-sidebar': '#151210',
			'--bg-inspector': '#0e0c0a',
			'--bg-card': '#13110f',
			'--bg-switcher': '#141210',
			'--bg-preview': '#050404',
			'--bg-timeline': '#191614',
			'--ink-bright': '#f4efe6',
			'--ink-active': '#e5ded2',
			'--ink-main': '#cbc3b7',
			'--ink-muted': '#ada496',
			'--ink-label': '#9c9284',
			'--ink-dim': '#898073',
			'--border-window': '#312c27',
			'--border-panel': '#3c3630',
			'--border-subtle': '#26221e',
			'--border-track': '#4a433c',
			'--state-active': '#2a2520',
			'--state-hover': '#1f1b17',
			'--accent-primary': '#d49a45',
			'--accent-primary-soft': 'rgba(212, 154, 69, 0.16)',
			'--accent-primary-border': 'rgba(212, 154, 69, 0.5)',
			'--accent-primary-ink': '#f4cb87'
		}
	},
	{
		id: 'cobalt-broadcast',
		name: 'Cobalt Broadcast',
		tagline: 'Deep maritime broadcast suite with crisp telemetry cyan highlights',
		accentHex: '#22b8cf',
		surfacePreview: ['#050b14', '#0e1b2d', '#22b8cf'],
		defaultShader: null,
		cssVars: {
			'--bg-page': '#081220',
			'--bg-body': '#040912',
			'--bg-titlebar': '#0f1e33',
			'--bg-toolbar': '#0c1829',
			'--bg-sidebar': '#0b1626',
			'--bg-inspector': '#07101c',
			'--bg-card': '#0b1524',
			'--bg-switcher': '#0a1423',
			'--bg-preview': '#02060c',
			'--bg-timeline': '#0e1c30',
			'--ink-bright': '#eef6ff',
			'--ink-active': '#d8e7f8',
			'--ink-main': '#b7cde6',
			'--ink-muted': '#98b3d1',
			'--ink-label': '#85a2c4',
			'--ink-dim': '#7390b2',
			'--border-window': '#1d324d',
			'--border-panel': '#264163',
			'--border-subtle': '#16273d',
			'--border-track': '#325178',
			'--state-active': '#162c47',
			'--state-hover': '#102137',
			'--accent-primary': '#22b8cf',
			'--accent-primary-soft': 'rgba(34, 184, 207, 0.16)',
			'--accent-primary-border': 'rgba(34, 184, 207, 0.52)',
			'--accent-primary-ink': '#8ce9f6'
		}
	}
] as const;

const customSkins = new Map<string, StudioSkinDefinition>();

export function registerCustomSkin(skin: StudioSkinDefinition): void {
	if (!skin?.id) return;
	customSkins.set(skin.id.trim().toLowerCase(), skin);
}

export function listRegisteredSkins(): StudioSkinDefinition[] {
	const merged = new Map<string, StudioSkinDefinition>();
	for (const skin of HOT_STUDIO_SKINS) {
		merged.set(skin.id, skin);
	}
	for (const [id, skin] of customSkins.entries()) {
		merged.set(id, skin);
	}
	return Array.from(merged.values());
}

export function normalizeSkinId(raw: string | null | undefined): HotSkinId {
	if (!raw) return 'midnight-console';
	const cleaned = raw.trim().toLowerCase();
	if (cleaned === 'analog-tape' || cleaned === 'warm-analog') return 'analog-tape';
	if (cleaned === 'cobalt-broadcast') return 'cobalt-broadcast';
	if (cleaned === 'midnight-console' || cleaned === 'studio-obsidian') return 'midnight-console';
	if (customSkins.has(cleaned)) return cleaned;
	return 'midnight-console';
}

export function resolveSkinDefinition(id: string | null | undefined): StudioSkinDefinition {
	const normalized = normalizeSkinId(id);
	return (
		customSkins.get(normalized) ??
		HOT_STUDIO_SKINS.find((s) => s.id === normalized) ??
		HOT_STUDIO_SKINS[0]
	);
}

export function applySkinToDocument(id: string | null | undefined): StudioSkinDefinition {
	const def = resolveSkinDefinition(id);
	if (typeof document !== 'undefined') {
		const root = document.documentElement;
		root.setAttribute('data-skin', def.id);
		for (const [prop, val] of Object.entries(def.cssVars)) {
			root.style.setProperty(prop, val);
		}
	}
	return def;
}

export function parseGlslShaderMetadata(
	fileName: string,
	source: string
): { id: string; name: string; author?: string; description?: string } {
	const base = fileName.replace(/\.glsl$/i, '');
	const id = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
	const nameMatch = source.match(/^\s*\/\/\s*@name\s+(.+)$/im);
	const authorMatch = source.match(/^\s*\/\/\s*@author\s+(.+)$/im);
	const descMatch = source.match(/^\s*\/\/\s*@description\s+(.+)$/im);
	return {
		id,
		name: nameMatch?.[1]?.trim() || base.replace(/[-_]+/g, ' '),
		author: authorMatch?.[1]?.trim(),
		description: descMatch?.[1]?.trim()
	};
}
