// SPDX-License-Identifier: MIT
// Client-safe Data Transfer Objects (DTOs) shared between Svelte components and SvelteKit server routes.
// Strictly zero `node:*` or `$lib/server/*` imports so browser bundles remain pure.

export type KeyringStoreKind =
	'env' | 'macos-keychain' | 'linux-secret-tool' | 'windows-dpapi' | 'local-file-0600' | 'none';

export type AgentProviderId =
	| 'local-offline'
	| 'nexartis-gateway'
	| 'ollama'
	| 'openrouter'
	| 'anthropic'
	| 'openai'
	| 'gemini'
	| 'fireworks'
	| 'xai'
	| 'groq'
	| 'mistral'
	| 'deepseek'
	| 'external-mcp';

export interface AgentBackendPublicStatus {
	provider: AgentProviderId;
	model: string;
	ollamaBaseUrl: string;
	providers: Array<{
		id: AgentProviderId;
		label: string;
		requiresKey: boolean;
		configured: boolean;
		store: KeyringStoreKind;
		defaultModel: string;
		presets: string[];
	}>;
	updatedAt: string;
}

export type ExternalConnectorId =
	| 'claude-desktop'
	| 'claude-code'
	| 'gemini-cli'
	| 'codex-cli'
	| 'cursor'
	| 'antigravity'
	| 'windsurf'
	| 'vscode'
	| 'opencode'
	| 'pi';

export interface ExternalConnectorStatus {
	id: ExternalConnectorId;
	name: string;
	format: 'json' | 'toml';
	rootKey: 'mcpServers' | 'servers' | 'mcp_servers' | 'mcp';
	configPath: string;
	detected: boolean;
	installed: boolean;
	endpointUrl: string;
	deepLinkUrl?: string;
}

export type OcmeRemixRevShareMode = 'pro_rata_audible' | 'fixed_pool_bps' | 'equal_split' | 'negotiated';

export type OcmeRemixPurpose =
	'any' | 'dj_set_derivative' | 'music_video_sync' | 'ocme_broadcast' | 'lossless_download';

export interface OcmeRemixLicenseRule {
	contentDid: string;
	policyVersion: string;
	governanceFramework: string;
	remixEnabled: boolean;
	allowDjSetDerivative: boolean;
	allowMusicVideoSync: boolean;
	allowOcmeBroadcast: boolean;
	allowLosslessDownload: boolean;
	allowAiTraining: boolean;
	revShareMode: OcmeRemixRevShareMode | string;
	minAudioPoolBps: number;
	minVisualPoolBps: number;
	territoryScope: string;
	attributionRequired: boolean;
	attributionTemplate: string | null;
	licenseRuleId: string;
	consentReceiptSha256: string;
}

export interface OcmeRemixCatalogItem {
	contentDid: string;
	fileHash: string;
	shortCode: string | null;
	title: string;
	description: string | null;
	genre: string | null;
	keywords: string[];
	mediaType: 'audio' | 'video' | string;
	durationSeconds: number | null;
	shareScale: number;
	c2paStatus: 'verified' | 'self_asserted' | 'none' | string;
	creator: {
		name: string;
		email: string;
		did: string | null;
	};
	sourceSite: {
		slug: string | null;
		title: string | null;
		origin: string;
		showcaseUrl: string | null;
	};
	audioMetadata: Record<string, unknown> | null;
	media: {
		fileName: string | null;
		mimeType: string | null;
		fileSize: number | null;
		sha256: string | null;
		streamUrl: string | null;
		downloadUrl: string | null;
		peaksUrl: string | null;
		posterUrl: string | null;
		hasArchivalMaster: boolean;
		trustedMediaAccessPath: string | null;
	};
	licenseRule: OcmeRemixLicenseRule;
}

export interface AttributionGrantRecord {
	id: string;
	projectId: string;
	assetId: string;
	contentDid: string;
	sourceSiteOrigin: string;
	sourceSiteTitle: string | null;
	creatorName: string;
	creatorEmail: string;
	creatorDid: string | null;
	licenseRuleId: string;
	policyVersion: string;
	consentReceiptSha256: string;
	revShareMode: string;
	minAudioPoolBps: number;
	minVisualPoolBps: number;
	allowDjSetDerivative: boolean;
	allowMusicVideoSync: boolean;
	allowOcmeBroadcast: boolean;
	allowAiTraining: boolean;
	attributionText: string | null;
	upstreamSplits: Array<Record<string, unknown>>;
	importedSha256: string;
	createdAt: string;
}

export interface PublishedReleaseRecord {
	id: string;
	projectId: string;
	renderReceiptId: string | null;
	contentDid: string;
	splitSheetDid: string | null;
	cubiSiteUrl: string;
	collectionSlug: string | null;
	title: string;
	mediaType: 'audio' | 'video' | string;
	remixEnabled: boolean;
	publishedShowrunnerSites: string[];
	provenanceManifestSha256: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface StudioJobDto {
	id: string;
	projectId: string | null;
	kind: string;
	queue: 'gpu' | 'ffmpeg' | 'default';
	status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
	progress: number;
	message: string | null;
	error: string | null;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
}

export interface CloudOverview {
	sandbox: boolean;
	vivix: {
		revision: number;
		enabled: boolean;
		fresh: boolean;
		checkedAt: number;
		expiresAt: number;
		availableMicros: number;
		microsPerCredit: number;
		exhausted: boolean;
	} | null;
	connections: Record<string, { configured: boolean }>;
	key: {
		pendingCleanup: boolean;
		enabled: boolean;
		configured: boolean;
		source: string;
		store: string;
		revision: number;
		legacy: boolean;
		hasEnv: boolean;
	};
	spentTodayUsd: number;
	reservedUsd: number;
	dailyCeilingUsd: number;
	policyRevision: number;
	models: Array<{
		id: string;
		label: string;
		provider: string;
		operation: string;
		durations: number[];
		aspects: string[];
		resolutions: string[];
		blocked?: string;
		usdPerSecondHint: number | null;
		ratesByResolution?: Record<string, number>;
	}>;
	jobs: Array<{
		id: string;
		provider: string;
		modelLabel: string;
		status: string;
		error: string | null;
		durationSeconds: number;
		estimatedUsd: number;
		assetId?: string;
	}>;
}
export interface CloudReview {
	estimatedW?: number;
	reviewId: string;
	model: string;
	project: string;
	file?: string;
	provider: string;
	source: string;
	estimatedUsd: number;
	remainingUsd: number;
}

export type VivixModelAccess = 'base' | 'tagged' | 'missing' | 'empty';
export type VivixReadError =
	| 'locked'
	| 'changed'
	| 'invalid_key'
	| 'denied'
	| 'rate_limited'
	| 'billing'
	| 'balance_unknown'
	| 'unavailable'
	| 'unexpected_response'
	| 'model_unavailable';
export interface VivixReadResult {
	checkedAt: number;
	expiresAt: number;
	model: VivixModelAccess | null;
	availableW: number | null;
	error: VivixReadError | null;
}

export interface VivixConnection {
	readsAllowed: boolean;
	enabled: boolean;
	saved: boolean;
	replacement: boolean;
	pendingCleanup: boolean;
	revision: number;
	checkingUntil: number;
	retryAt: number;
	result: VivixReadResult | null;
}
