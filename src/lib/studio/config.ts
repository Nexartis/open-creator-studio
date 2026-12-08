// SPDX-License-Identifier: MIT
// Centralized runtime configuration defaults for Open Creator Studio.
// Safe to import in browser (Vite/SvelteKit), Node SSR, Vitest, and standalone `tsx` MCP server.

const FALLBACK_CUBI_SITE_URL = 'https://creatorcubi.link';

function readConfiguredCubiSiteUrl(): string | undefined {
	if (typeof process !== 'undefined' && process?.env) {
		const serverOverride =
			process.env.OPEN_CREATOR_STUDIO_CUBI_URL?.trim() ||
			process.env.PUBLIC_CUBI_SITE_URL?.trim();
		if (serverOverride) return serverOverride;
	}
	const metaEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
	const clientOverride = metaEnv?.PUBLIC_CUBI_SITE_URL?.trim();
	if (clientOverride) return clientOverride;
	return undefined;
}

export function resolveDefaultCubiSiteUrl(): string {
	return readConfiguredCubiSiteUrl() || FALLBACK_CUBI_SITE_URL;
}

export const DEFAULT_CUBI_SITE_URL: string = resolveDefaultCubiSiteUrl();
