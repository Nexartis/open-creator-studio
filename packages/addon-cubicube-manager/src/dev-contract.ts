// SPDX-License-Identifier: MIT
import { z } from 'zod';

export const devRevision = z.object({
	generation: z.number().int().nonnegative(),
	activity: z.number().int().nonnegative(),
	releaseId: z.string().min(1).nullable(),
	candidateId: z.string().min(1).nullable()
});

export const devMutation = z.discriminatedUnion('action', [
	devRevision.extend({
		action: z.literal('build'),
		requestId: z.uuid(),
		confirmed: z.never().optional(),
		text: z.never().optional()
	}),
	devRevision.extend({
		action: z.enum(['preview', 'replace', 'review', 'finish', 'feedback', 'approve', 'publish', 'access']),
		confirmed: z.boolean().optional(),
		text: z.string().trim().min(1).max(2000).optional()
	})
]);

export const devState = devRevision.extend({
	appId: z.string().min(1),
	host: z.string().nullable(),
	reviewer: z.string().nullable(),
	canReplace: z.boolean(),
	canPublish: z.boolean(),
	canBuild: z.boolean().default(false),
	blockers: z.array(z.string()),
	services: z.array(z.object({ name: z.string(), status: z.string() })),
	feedback: z.array(z.object({ releaseId: z.string(), text: z.string() }))
});

export type DevMutation = z.infer<typeof devMutation>;
export type DevState = z.infer<typeof devState>;

export function verifiedDevOrigin(host: string | null): URL | null {
	if (!host) return null;
	try {
		const origin = new URL(host.includes('://') ? host : `https://${host}`);
		if (
			origin.protocol !== 'https:' || origin.port || origin.username || origin.password ||
			origin.pathname !== '/' || origin.search || origin.hash
		) return null;
		return origin;
	} catch {
		return null;
	}
}

const controlOrigins = new Set([
	'https://cubicube.com',
	'https://www.cubicube.com',
	'https://dev.cubicube.com'
]);

export function verifiedDevSetupUrl(
	controlOrigin: string,
	domainId: string,
	liveOrigin: string
): string | null {
	try {
		const control = new URL(controlOrigin);
		const live = new URL(liveOrigin);
		if (!controlOrigins.has(control.origin) || control.pathname !== '/' || control.username ||
			control.password || control.search || control.hash || control.hostname === live.hostname ||
			!/^[A-Za-z0-9._-]+$/.test(domainId) || domainId === '.' || domainId.includes('..')) return null;
		return new URL(`/workspace/${encodeURIComponent(domainId)}/dev/setup`, control).href;
	} catch {
		return null;
	}
}

export function verifiedDevAccessUrl(value: unknown, host: string | null): string | null {
	if (typeof value !== 'string') return null;
	const origin = verifiedDevOrigin(host);
	if (!origin) return null;
	try {
		const url = new URL(value);
		if (
			url.origin !== origin.origin || url.username || url.password ||
			url.pathname !== '/.well-known/cubicube-dev/session' || url.search ||
			!/^#[A-Za-z0-9_-]{20,256}$/.test(url.hash)
		) return null;
		return url.href;
	} catch {
		return null;
	}
}
