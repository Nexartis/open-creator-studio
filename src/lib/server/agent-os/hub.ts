// SPDX-License-Identifier: MIT
// Singleton server-side AgentOsSessionHub & AgentOsConsentStore for Open Creator Studio.

import { join } from 'node:path';
import { resolveStudioDataDir } from '$lib/server/studio-store';
import {
	AgentOsConsentStore,
	AgentOsSessionHub
} from '../../../../packages/agent-os/src/index.ts';

let singletonHub: AgentOsSessionHub | null = null;
let singletonConsent: AgentOsConsentStore | null = null;

export function getAgentOsHub(): AgentOsSessionHub {
	if (!singletonHub) {
		singletonHub = new AgentOsSessionHub({
			agentName: 'Open Creator Co-Drive',
			initialMode: 'codrive'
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

export function resetAgentOsSingletons(options?: { consentPath?: string | null }): {
	hub: AgentOsSessionHub;
	consent: AgentOsConsentStore;
} {
	singletonHub = new AgentOsSessionHub({
		agentName: 'Open Creator Co-Drive',
		initialMode: 'codrive'
	});
	singletonConsent = new AgentOsConsentStore(options?.consentPath ?? null);
	return { hub: singletonHub, consent: singletonConsent };
}
