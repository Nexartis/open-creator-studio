// SPDX-License-Identifier: MIT
// Typed JSON fetch helpers normalizing HTTP and parse errors cleanly across studio UI components.

export type ApiResponse<T = Record<string, unknown>> = T & {
	ok?: boolean;
	error?: string;
};

export async function apiJson<T = Record<string, unknown>>(
	url: string,
	init?: RequestInit
): Promise<ApiResponse<T>> {
	try {
		const res = await fetch(url, init);
		const text = await res.text();
		let parsed: Record<string, unknown> = {};
		if (text) {
			try {
				parsed = JSON.parse(text) as Record<string, unknown>;
			} catch {
				return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 160)}` } as ApiResponse<T>;
			}
		}
		if (!res.ok && parsed.ok === undefined) {
			return { ...parsed, ok: false, error: String(parsed.error ?? `HTTP ${res.status}`) } as ApiResponse<T>;
		}
		return parsed as ApiResponse<T>;
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err)
		} as ApiResponse<T>;
	}
}

export function postJson<T = Record<string, unknown>>(
	url: string,
	body: Record<string, unknown>
): Promise<ApiResponse<T>> {
	return apiJson<T>(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

export function postCubiAction<T = Record<string, unknown>>(
	action: string,
	payload: Record<string, unknown> = {}
): Promise<ApiResponse<T>> {
	return postJson<T>('/api/publish/cubi', { action, ...payload });
}
