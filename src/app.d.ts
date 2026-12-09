// SPDX-License-Identifier: MIT
import type { StudioLogger } from '$lib/server/logger';
import type { StudioStore } from '$lib/server/studio-store';

declare global {
	namespace App {
		interface Error {
			code?: string;
			requestId?: string;
		}
		interface Locals {
			requestId: string;
			startedAt: number;
			store: StudioStore;
			log: StudioLogger;
		}
	}
}

export {};
