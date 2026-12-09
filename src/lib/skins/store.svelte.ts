// SPDX-License-Identifier: MIT
// Reactive Svelte 5 Hot-Reloadable Skin & Custom Shader Store.

import {
	HOT_STUDIO_SKINS,
	applySkinToDocument,
	listRegisteredSkins,
	normalizeSkinId,
	registerCustomSkin,
	resolveSkinDefinition
} from './registry';
import type { CustomShaderDescriptor, HotSkinId, StudioSkinDefinition } from './types';

const STORAGE_KEY = 'ocs.hot-skin.v1';

export class StudioSkinStore {
	activeSkinId = $state<HotSkinId>('midnight-console');
	activeShaderId = $state<string | null>(null);
	customShaders = $state<CustomShaderDescriptor[]>([]);
	skins = $state<readonly StudioSkinDefinition[]>([...HOT_STUDIO_SKINS]);

	activeSkin = $derived<StudioSkinDefinition>(resolveSkinDefinition(this.activeSkinId));

	registerSkins(extraSkins: readonly StudioSkinDefinition[]): void {
		for (const skin of extraSkins) {
			registerCustomSkin(skin);
		}
		this.skins = listRegisteredSkins();
	}

	constructor(initialSkin?: string) {
		let selected: HotSkinId = normalizeSkinId(initialSkin);
		if (!initialSkin && typeof localStorage !== 'undefined') {
			try {
				const saved = localStorage.getItem(STORAGE_KEY);
				if (saved) selected = normalizeSkinId(saved);
			} catch {
				// ignore storage errors
			}
		}
		this.activeSkinId = selected;
		applySkinToDocument(selected);
	}

	setSkin(id: string): StudioSkinDefinition {
		const normalized = normalizeSkinId(id);
		this.activeSkinId = normalized;
		const def = applySkinToDocument(normalized);
		if (typeof localStorage !== 'undefined') {
			try {
				localStorage.setItem(STORAGE_KEY, normalized);
			} catch {
				// ignore storage errors
			}
		}
		return def;
	}

	setCustomShaders(shaders: CustomShaderDescriptor[]): void {
		this.customShaders = [...shaders];
		if (this.activeShaderId && !shaders.some((s) => s.id === this.activeShaderId)) {
			this.activeShaderId = null;
		}
	}

	selectShader(shaderId: string | null): void {
		this.activeShaderId = shaderId;
	}
}

let singletonSkinStore: StudioSkinStore | null = null;

export function getStudioSkinStore(): StudioSkinStore {
	if (!singletonSkinStore) {
		singletonSkinStore = new StudioSkinStore();
	}
	return singletonSkinStore;
}
