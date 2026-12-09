// SPDX-License-Identifier: MIT
// Types for Hot-Reloadable Studio Skins and User-Droppable GLSL Shaders.

export type BuiltInSkinId = 'midnight-console' | 'analog-tape' | 'cobalt-broadcast';
export type HotSkinId = BuiltInSkinId | (string & {});

export interface StudioSkinDefinition {
	id: HotSkinId;
	name: string;
	tagline: string;
	legacyAlias?: string;
	accentHex: string;
	surfacePreview: [string, string, string];
	defaultShader: string | null;
	cssVars: Record<string, string>;
}

export interface CustomShaderDescriptor {
	id: string;
	name: string;
	fileName: string;
	filePath: string;
	author?: string;
	description?: string;
	sizeBytes: number;
	updatedAt: string;
}
