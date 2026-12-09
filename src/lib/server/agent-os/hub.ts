// SPDX-License-Identifier: MIT
// Singleton server-side AgentOsSessionHub & AgentOsConsentStore for Open Creator Studio.

import { join } from 'node:path';
import { getStudioStore, resolveStudioDataDir } from '$lib/server/studio-store';
import {
	AgentOsConsentStore,
	AgentOsSessionHub,
	type AgentOsPersistenceAdapter,
	type PersistedHubState
} from '@open-creator-studio/agent-os';

const HUB_STATE_META_KEY = 'agent_os_hub_state_v2';

let singletonHub: AgentOsSessionHub | null = null;
let singletonConsent: AgentOsConsentStore | null = null;

export function createSqliteHubPersistence(): AgentOsPersistenceAdapter {
	return {
		load: () => {
			try {
				const raw = getStudioStore().getMeta(HUB_STATE_META_KEY);
				if (!raw) return null;
				return JSON.parse(raw) as PersistedHubState;
			} catch {
				return null;
			}
		},
		save: (state: PersistedHubState) => {
			try {
				getStudioStore().setMeta(HUB_STATE_META_KEY, JSON.stringify(state));
			} catch {
				// best effort
			}
		}
	};
}

export function getAgentOsHub(): AgentOsSessionHub {
	if (!singletonHub) {
		singletonHub = new AgentOsSessionHub({
			agentName: 'Open Creator Co-Drive',
			initialMode: 'codrive',
			persistence: createSqliteHubPersistence()
		});
	}
	return singletonHub;
}

export function getAgentOsConsentStore(): AgentOsConsentStore {
	if (!singletonConsent) {
		const consentPath = join(resolveStudioDataDir(), 'agent-os-consent.json');
		singletonConsent = new AgentOsConsentStore(consentPath);
	}
	return singletonConsent;
}

export function resetAgentOsSingletons(options?: {
	consentPath?: string | null;
	persistence?: AgentOsPersistenceAdapter | 'sqlite' | null;
}): {
	hub: AgentOsSessionHub;
	consent: AgentOsConsentStore;
} {
	const persistence =
		options?.persistence === 'sqlite'
			? createSqliteHubPersistence()
			: (options?.persistence ?? null);
	singletonHub = new AgentOsSessionHub({
		agentName: 'Open Creator Co-Drive',
		initialMode: 'codrive',
		persistence
	});
	singletonConsent = new AgentOsConsentStore(options?.consentPath ?? null);
	return { hub: singletonHub, consent: singletonConsent };
}
