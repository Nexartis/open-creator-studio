// SPDX-License-Identifier: MIT
// Open, runtime-extensible registries for Open Creator Studio plugins and built-in capabilities.

export interface RegistryEntry {
	id: string;
}

export class ExtensionRegistry<T extends RegistryEntry> {
	private readonly items = new Map<string, T>();

	constructor(initial: readonly T[] = []) {
		for (const item of initial) {
			this.items.set(item.id, item);
		}
	}

	register(item: T): T {
		if (!item?.id || typeof item.id !== 'string') {
			throw new Error('registry_entry_id_required');
		}
		this.items.set(item.id, item);
		return item;
	}

	unregister(id: string): boolean {
		return this.items.delete(id);
	}

	get(id: string): T | undefined {
		return this.items.get(id);
	}

	has(id: string): boolean {
		return this.items.has(id);
	}

	list(): T[] {
		return Array.from(this.items.values());
	}

	size(): number {
		return this.items.size;
	}
}

export interface EnginePlugin extends RegistryEntry {
	id: string;
	name: string;
	category: 'video' | 'image' | 'audio' | 'voice' | 'llm' | 'enhance';
	license: string;
	backend: string;
	notes: string;
	installHint: string;
	source: 'builtin' | 'plugin';
	probe?: () => Promise<{ ready: boolean; binaryReady: boolean; modelsReady: boolean; notes?: string }>;
}

export interface ShaderPlugin extends RegistryEntry {
	id: string;
	label: string;
	fileName: string;
	filePath: string;
	description: string;
	source: 'builtin' | 'custom' | 'plugin';
	author?: string;
	available: boolean;
}

export interface VideoFxBuildContext {
	width: number;
	height: number;
	fps: number;
	bpm: number;
	durationSeconds: number;
}

export interface VideoFxPlugin extends RegistryEntry {
	id: string;
	label: string;
	description: string;
	source: 'builtin' | 'plugin';
	buildFilters: (ctx: VideoFxBuildContext) => string[];
}

export interface MasteringProfilePlugin extends RegistryEntry {
	id: string;
	label: string;
	shortLabel: string;
	targetLufs: number;
	toleranceLu: number;
	maxTruePeakDbtp: number;
	targetLraLu: number;
	hint: string;
	aliases?: string[];
	source: 'builtin' | 'plugin';
}

export interface ExportTargetPlugin extends RegistryEntry {
	id: string;
	label: string;
	description: string;
	kind: 'usb' | 'cloud' | 'file' | 'broadcast' | 'custom';
	source: 'builtin' | 'plugin';
	supportsDryRun: boolean;
	supportsRollback: boolean;
}

export interface SkinPlugin extends RegistryEntry {
	id: string;
	name: string;
	tagline: string;
	legacyAlias?: string;
	accentHex: string;
	surfacePreview: [string, string, string];
	defaultShader: string | null;
	cssVars: Record<string, string>;
	source: 'builtin' | 'custom' | 'plugin';
}

export interface StationPlugin extends RegistryEntry {
	id: string;
	label: string;
	shortLabel: string;
	key: string;
	hint: string;
	order: number;
	source: 'builtin' | 'plugin';
	pluginId?: string;
	componentKey?: string;
	badge?: string;
}

export interface CopilotSkillCommand {
	phrase: string;
	description: string;
	stationId?: string;
}

export interface CopilotSkillPlugin extends RegistryEntry {
	id: string;
	pluginId: string;
	name: string;
	description: string;
	stationIds?: string[];
	keywords?: string[];
	instructions: string;
	commands?: CopilotSkillCommand[];
	source: 'builtin' | 'plugin';
}

export interface StudioRegistries {
	engines: ExtensionRegistry<EnginePlugin>;
	shaders: ExtensionRegistry<ShaderPlugin>;
	videoFx: ExtensionRegistry<VideoFxPlugin>;
	masteringProfiles: ExtensionRegistry<MasteringProfilePlugin>;
	exportTargets: ExtensionRegistry<ExportTargetPlugin>;
	skins: ExtensionRegistry<SkinPlugin>;
	stations: ExtensionRegistry<StationPlugin>;
	skills: ExtensionRegistry<CopilotSkillPlugin>;
}

export function createStudioRegistries(): StudioRegistries {
	return {
		engines: new ExtensionRegistry<EnginePlugin>(),
		shaders: new ExtensionRegistry<ShaderPlugin>(),
		videoFx: new ExtensionRegistry<VideoFxPlugin>(),
		masteringProfiles: new ExtensionRegistry<MasteringProfilePlugin>(),
		exportTargets: new ExtensionRegistry<ExportTargetPlugin>(),
		skins: new ExtensionRegistry<SkinPlugin>(),
		stations: new ExtensionRegistry<StationPlugin>(),
		skills: new ExtensionRegistry<CopilotSkillPlugin>()
	};
}
