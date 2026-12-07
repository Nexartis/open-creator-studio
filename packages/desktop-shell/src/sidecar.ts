// SPDX-License-Identifier: MIT
// Supervised local sidecar contract for StudioRuntime and optional
// audio MIR / mastering worker sidecars.

export interface SidecarHealthSnapshot {
	id: string;
	pid?: number;
	origin?: string;
	healthy: boolean;
	revision?: string;
	checkedAt: string;
	error?: string;
}

export interface SidecarProcessContract {
	readonly id: string;
	start(): Promise<SidecarHealthSnapshot>;
	health(): Promise<SidecarHealthSnapshot>;
	stop(): Promise<void>;
}
