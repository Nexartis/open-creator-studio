// SPDX-License-Identifier: MIT
// Client-safe TypeScript contracts for the CubiCube Full-Stack Manager Add-On.

export type { DevMutation, DevState } from './dev-contract.ts';
export { verifiedDevAccessUrl, verifiedDevOrigin, verifiedDevSetupUrl } from './dev-contract.ts';

export type CubiCubeStackRole =
	| 'creator-v2'
	| 'showrunner-v2'
	| 'broadcaster-v2'
	| 'edge-omnicommerce'
	| 'fullstack-sveltekit'
	| 'unknown';

export const CREATOR_ARCHETYPE_IDS = [
	'universal',
	'music-dj',
	'filmmaker',
	'action-sports',
	'writer-podcaster',
	'visual-artist',
	'agent-persona'
] as const;

export type CreatorArchetypeId = (typeof CREATOR_ARCHETYPE_IDS)[number];

export const CREATOR_MODULE_FLAG_KEYS = [
	'storefront',
	'clipVault',
	'sponsorKit',
	'gearLocker',
	'eventCalendar',
	'telemetryHud',
	'reviewRooms',
	'remixCatalog',
	'podcastFeed',
	'audioPlayerBar'
] as const;

export type CreatorModuleFlagKey = (typeof CREATOR_MODULE_FLAG_KEYS)[number];

export interface CubiCubeStackReadiness {
	status: 'healthy' | 'degraded' | 'offline' | 'unknown';
	version?: string | null;
	gitSha?: string | null;
	environment?: string | null;
	d1LatencyMs?: number | null;
	dbOk?: boolean | null;
	r2Bound?: boolean | null;
	commerceMode?: string | null;
	sentinelConfigured?: boolean | null;
	siteOwnerConfigured?: boolean | null;
	stockLockDoOk?: boolean | null;
	aiBound?: boolean | null;
	deploymentMode?: string | null;
	stripeReady?: boolean | null;
}

export interface UntrustedCustomDomainSummary {
	domainId: string | null;
	domainName: string;
	origin: string;
	coreCubiId: string | null;
	templateName: string | null;
}

export interface CubiCubeProposalSummary {
	proposalId: string;
	actionName: string;
	status: string;
	summary?: string;
	approvalUrl?: string;
	createdAt?: string;
}

export interface CubiCubeDeploymentSummary {
	deploymentId: string;
	retryCount?: number;
	domainName?: string;
	domainId?: string;
	status: string;
	aiMode?: string | null;
	workerUrl?: string | null;
	githubRunUrl?: string | null;
	errorMessage?: string | null;
	startedAt?: string | null;
	completedAt?: string | null;
	createdAt?: string | null;
	phases?: Array<{ phase_name?: string; name?: string; phase?: string; status?: string; detail?: string }>;
}

export function deploymentFailureMessage(status: string, domainFailed: boolean): string | null {
	switch (status) {
		case 'failed':
			return 'Pegasus deployment failed.';
		case 'queue_failed':
			return 'Pegasus could not queue the deployment.';
		case 'partial_success':
			return 'Pegasus reported partial success. Check the deployment before continuing.';
		case 'completed':
			return domainFailed ? 'CubiCube reports a domain setup failure.' : null;
		default:
			return null;
	}
}

export interface CubiCubeTemplateSummary {
	id: string;
	slug: string;
	displayName: string;
	description: string;
	category: string;
	tags: string[];
	repoUrl?: string;
	branchName?: string;
	version?: string;
	isFeatured?: boolean;
	isBeta?: boolean;
}

export interface HydratedCubiCubeRecord {
	id: string;
	origin: string;
	domainName: string;
	title: string;
	description?: string;
	stackRole: CubiCubeStackRole;
	templateName?: string | null;
	mcpServerName?: string | null;
	mcpEndpoint?: string | null;
	mcpProtocolVersion?: string | null;
	proposalApprovalTemplate?: string | null;
	siteDid?: string | null;
	source: 'control-plane' | 'manual' | 'active-project';
	domainId?: string | null;
	coreCubiId?: string | null;
	repoUrl?: string | null;
	branchName?: string | null;
	deploymentCount?: number;
	readiness: CubiCubeStackReadiness;
	archetypeId?: string | null;
	moduleFlags?: Partial<Record<CreatorModuleFlagKey, boolean>>;
	collectionsCount?: number;
	releasesCount?: number;
	channelsCount?: number;
	playlistsCount?: number;
	catalogCount?: number;
	ordersCount?: number;
	pendingIntakeCount?: number;
	deploymentMode?: string | null;
	mcpTools: Array<{ name: string; description?: string }>;
	pendingProposals: CubiCubeProposalSummary[];
	lastDeployment?: CubiCubeDeploymentSummary | null;
	hydratedAt: string;
	hydrationError?: string | null;
}

export interface CubiCubeDnsRecord {
	id: number;
	host: string;
	fqdn?: string;
	type: string;
	answer: string;
	ttl: number;
	priority?: number | null;
	managed: boolean;
}

export interface CubiCubeFleetState {
	controlPlaneUrl: string;
	connectedControlPlane: boolean;
	controlPlaneEmail?: string | null;
	lastFleetHydrationAt: string | null;
	lastControlPlaneError?: string | null;
	cubicubes: HydratedCubiCubeRecord[];
	untrustedCustomDomains?: UntrustedCustomDomainSummary[];
	activeDeployments: CubiCubeDeploymentSummary[];
	templates: CubiCubeTemplateSummary[];
}
