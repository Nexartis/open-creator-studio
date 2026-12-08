// SPDX-License-Identifier: MIT
// AgentOsConsentStore: explicit opt-in capability gates for OS agent ACP bridge,
// external MCP auto-registration, live telemetry spotlight, and safe local writes.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	ALL_CONSENT_CAPABILITIES,
	type ConsentCapability,
	type ConsentEntry,
	type ConsentState
} from './types.ts';

function defaultState(): ConsentState {
	const now = new Date().toISOString();
	const state = {} as ConsentState;
	for (const cap of ALL_CONSENT_CAPABILITIES) {
		state[cap] = {
			capability: cap,
			granted: false,
			updatedAt: now,
			grantedBy: 'default'
		};
	}
	return state;
}

export class AgentOsConsentStore {
	private readonly filePath: string | null;
	private state: ConsentState;

	constructor(filePath?: string | null) {
		this.filePath = filePath ?? null;
		this.state = defaultState();
		this.load();
	}

	private load(): void {
		if (!this.filePath || !existsSync(this.filePath)) return;
		try {
			const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<
				Record<ConsentCapability, Partial<ConsentEntry>>
			>;
			for (const cap of ALL_CONSENT_CAPABILITIES) {
				const entry = raw[cap];
				if (entry && typeof entry.granted === 'boolean') {
					this.state[cap] = {
						capability: cap,
						granted: entry.granted,
						updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
						grantedBy: typeof entry.grantedBy === 'string' ? entry.grantedBy : 'persisted'
					};
				}
			}
		} catch {
			// Fall back to safe deny-by-default state if file is unreadable/corrupt
			this.state = defaultState();
		}
	}

	private persist(): void {
		if (!this.filePath) return;
		mkdirSync(dirname(this.filePath), { recursive: true });
		writeFileSync(this.filePath, JSON.stringify(this.state, null, 2) + '\n', {
			encoding: 'utf8',
			mode: 0o600
		});
		try {
			chmodSync(this.filePath, 0o600);
		} catch {
			// ignore on platforms without POSIX chmod
		}
	}

	getState(): ConsentState {
		const copy = {} as ConsentState;
		for (const cap of ALL_CONSENT_CAPABILITIES) {
			copy[cap] = { ...this.state[cap] };
		}
		return copy;
	}

	isGranted(capability: ConsentCapability): boolean {
		return Boolean(this.state[capability]?.granted);
	}

	setConsent(capability: ConsentCapability, granted: boolean, grantedBy = 'operator'): ConsentEntry {
		const entry: ConsentEntry = {
			capability,
			granted,
			updatedAt: new Date().toISOString(),
			grantedBy
		};
		this.state[capability] = entry;
		this.persist();
		return { ...entry };
	}

	revokeAll(revokedBy = 'operator'): ConsentState {
		const now = new Date().toISOString();
		for (const cap of ALL_CONSENT_CAPABILITIES) {
			this.state[cap] = {
				capability: cap,
				granted: false,
				updatedAt: now,
				grantedBy: revokedBy
			};
		}
		this.persist();
		return this.getState();
	}
}
