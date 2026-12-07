// SPDX-License-Identifier: MIT
// Typed platform-boundary ports shared by App 1 (AIMVS Media Studio) and
// App 2 (DJ Set & Video Production Studio).

export interface HlsReadinessAttestation {
	packageId: string;
	ready: boolean;
	manifestUrl?: string;
	segmentCount?: number;
	verifiedAt: string;
	reason?: string;
}

export interface ShowrunnerContentPort {
	listAssignments(): Promise<Array<{ id: string; title: string; status: string }>>;
	verifyHlsReadiness(packageId: string): Promise<HlsReadinessAttestation>;
}

export interface OcmeDidBindingPort {
	resolveContentDid(contentId: string): Promise<{
		did: string;
		sha256: string;
		creatorName?: string;
		verified: boolean;
	}>;
}

export interface SignalValidationPort {
	validateDossier(input: {
		artist: string;
		title: string;
		handle?: string;
	}): Promise<{ ok: boolean; normalizedTitle?: string; warnings: string[] }>;
}

export interface BroadcastScheduleReadPort {
	getCurrentSchedule(): Promise<{
		channelId: string;
		liveWheelId?: string;
		updatedAt: string;
	}>;
}
