// SPDX-License-Identifier: MIT
// Registry of built-in Vulkan / libplacebo GLSL shaders shipped with Open Creator Studio.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveShadersDir(): string {
	const runtimeRoot = process.env.OPEN_CREATOR_RUNTIME_ROOT?.trim();
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(runtimeRoot ? [join(runtimeRoot, 'shaders')] : []),
		moduleDir,
		resolve(moduleDir, '..', '..', '..', 'src', 'lib', 'server', 'shaders'),
		resolve(process.cwd(), 'src', 'lib', 'server', 'shaders')
	];
	for (const dir of candidates) {
		if (existsSync(join(dir, 'lunar-v5.glsl'))) return dir;
	}
	return moduleDir;
}

export interface ShaderPresetInfo {
	id:
		| 'lunar-v5'
		| 'boiler-cyber-v3'
		| 'noir-warmth-35mm'
		| 'vhs-16mm-skate'
		| 'gold-cel'
		| 'monochrome-spot';
	label: string;
	fileName: string;
	description: string;
}

export const SHADER_PRESETS: readonly ShaderPresetInfo[] = Object.freeze([
	{
		id: 'lunar-v5',
		label: 'Lunar Gold v5',
		fileName: 'lunar-v5.glsl',
		description: 'Editorial lunar-indigo and warm gold cinema grade with subtle S-curve and bloom'
	},
	{
		id: 'boiler-cyber-v3',
		label: 'Boiler Cyber v3',
		fileName: 'boiler-cyber-v3.glsl',
		description: 'High-contrast club neon-noir cyber grade for live DJ and electronic sets'
	},
	{
		id: 'noir-warmth-35mm',
		label: 'Noir Warmth 35mm',
		fileName: 'noir-warmth-35mm.glsl',
		description: '35mm anamorphic warmth with amber halation and organic film grain'
	},
	{
		id: 'vhs-16mm-skate',
		label: 'VHS / 16mm Skate',
		fileName: 'vhs-16mm-skate.glsl',
		description: 'Tactile 16mm documentary and analog VHS chroma texture'
	},
	{
		id: 'gold-cel',
		label: 'Astrolabe Gold Cel',
		fileName: 'gold-cel.glsl',
		description: 'Lapis shadow depth with warm gilded highlight rim bloom'
	},
	{
		id: 'monochrome-spot',
		label: 'Monochrome Spot',
		fileName: 'monochrome-spot.glsl',
		description: 'Crisp high-contrast silver-gelatin monochrome with selective highlight glow'
	}
]);

export function resolveShaderPresetPath(presetId: string): string | null {
	const entry = SHADER_PRESETS.find((p) => p.id === presetId);
	if (!entry) return null;
	const fullPath = join(resolveShadersDir(), entry.fileName);
	return existsSync(fullPath) ? fullPath : null;
}

export function listAvailableShaders(): Array<ShaderPresetInfo & { path: string; available: boolean }> {
	const dir = resolveShadersDir();
	return SHADER_PRESETS.map((preset) => {
		const fullPath = join(dir, preset.fileName);
		return {
			...preset,
			path: fullPath,
			available: existsSync(fullPath)
		};
	});
}
