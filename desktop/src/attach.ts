// SPDX-License-Identifier: MIT
export interface StudioAttachResult {
	ok: boolean;
	origin: string;
	isDev: boolean;
	error?: string;
}

export const STUDIO_SERVICE_ID = 'open-creator-studio';

export async function probeHttpOrigin(origin: string, timeoutMs = 2000): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const url = new URL(origin);
		if (
			url.protocol !== 'http:' ||
			!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
			url.username ||
			url.password ||
			url.pathname !== '/' ||
			url.search ||
			url.hash
		) {
			return false;
		}
		const res = await fetch(`${url.origin}/api/health`, {
			method: 'GET',
			signal: controller.signal,
			redirect: 'manual'
		});
		if (
			!res.ok ||
			res.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' ||
			!res.body
		) {
			return false;
		}
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let bytes = 0;
		let text = '';
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 16 * 1024) return false;
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		const body = JSON.parse(text);
		return body?.ok === true && body?.service === STUDIO_SERVICE_ID;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

export async function resolveStudioOrigin(): Promise<StudioAttachResult> {
	const envOrigin = Deno.env.get('OPEN_CREATOR_ORIGIN');
	if (envOrigin) {
		const ok = await probeHttpOrigin(envOrigin);
		return {
			ok,
			origin: envOrigin,
			isDev: true,
			...(ok ? {} : { error: 'studio_server_unreachable' })
		};
	}

	const candidates = [
		'http://127.0.0.1:5185',
		'http://127.0.0.1:5195',
		'http://127.0.0.1:4185',
		'http://localhost:5185'
	];

	for (const origin of candidates) {
		if (await probeHttpOrigin(origin)) {
			return {
				ok: true,
				origin,
				isDev: new URL(origin).port === '5185'
			};
		}
	}

	return {
		ok: false,
		origin: candidates[0],
		isDev: true,
		error: 'studio_server_unreachable'
	};
}
