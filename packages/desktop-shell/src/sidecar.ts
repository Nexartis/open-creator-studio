// SPDX-License-Identifier: MIT
// Supervised local sidecar contract shared by StudioRuntime (App 1) and the
// Python MIR + Ardour mastering worker sidecar (App 2).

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
