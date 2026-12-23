// SPDX-License-Identifier: MIT
import { assertSafeOutboundUrl } from './net-guard';

export class InvalidReadResponse extends Error {}

// Only static provider endpoints can receive an authorization header. Check access after DNS.
type ReadUrl =
	| 'https://api.vivix.ai/v1/models'
	| 'https://api.vivix.ai/v1/balance'
	| 'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai%2Fkling-video%2Fv3%2Fpro%2Fimage-to-video';
export async function providerRead(url: ReadUrl, authorize: () => string) {
	const signal = AbortSignal.timeout(12000);
	await Promise.race([
		assertSafeOutboundUrl(url, { resolveDns: true }),
		new Promise<never>((_, reject) =>
			signal.addEventListener('abort', () => reject(Error('read_timeout')), { once: true })
		)
	]);
	const auth = authorize();
	signal.throwIfAborted();
	const response = await fetch(url, {
		method: 'GET',
		redirect: 'error',
		credentials: 'omit',
		cache: 'no-store',
		signal,
		headers: { Authorization: auth, Accept: 'application/json' }
	});
	const max = 256 * 1024;
	if (
		response.redirected ||
		(response.status >= 300 && response.status < 400) ||
		Number(response.headers.get('content-length')) > max
	) {
		await response.body?.cancel();
		throw new InvalidReadResponse();
	}
	const reader = response.body?.getReader();
	const chunks: Buffer[] = [];
	let length = 0;
	if (reader)
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				length += chunk.value.byteLength;
				if (length > max) throw new InvalidReadResponse();
				chunks.push(Buffer.from(chunk.value));
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
	return new Response(length ? new Uint8Array(Buffer.concat(chunks)) : null, {
		status: response.status,
		headers: response.headers
	});
}
