// SPDX-License-Identifier: MIT
// Nexartis Gen AI v1. Only a complete server profile can select the bearer and its destination.
import { z } from 'zod';
import { assertSafeOutboundUrl, isPrivateOrMetadataHostname } from '../net-guard';

const protocol = 'gen-ai-sse/v1';
const profile = z.object({
	GEN_AI_GATEWAY_URL: z.url({ protocol: /^https$/ }),
	GEN_AI_GATEWAY_ID: z
		.string()
		.regex(/^[a-z0-9-]{1,64}$/)
		.refine((id) => id !== 'default'),
	GEN_AI_GATEWAY_MODEL: z.string().regex(/^@cf\/[\w./-]{1,160}$/),
	GEN_AI_TENANT_ID: z.string().trim().min(1).max(128),
	GEN_AI_API_TOKEN: z.string().regex(/^[!-~]{12,4096}$/)
});
function resolveProfile() {
	const parsed = profile.safeParse(process.env);
	if (!parsed.success) return;
	const data = parsed.data;
	const url = new URL(data.GEN_AI_GATEWAY_URL);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!['', '/api/gen-ai/v1'].includes(url.pathname.replace(/\/$/, '')) ||
		isPrivateOrMetadataHostname(url.hostname)
	)
		return;
	return { ...data, base: url.origin + '/api/gen-ai/v1' };
}

export function gatewayModel() {
	return resolveProfile()?.GEN_AI_GATEWAY_MODEL;
}

class GatewayError extends Error {}
function requireMatch(valid: unknown): asserts valid {
	if (!valid)
		throw new GatewayError('Incompatible Nexartis gateway response. Check the model, tenant and gateway ID.');
}
async function boundedText(res: Response, signal: AbortSignal) {
	const limit = 1024 * 1024;
	requireMatch(res.body);
	const reader = res.body.getReader();
	const stop = () => void reader.cancel().catch(() => {});
	signal.addEventListener('abort', stop, { once: true });
	try {
		requireMatch(!res.redirected && !(Number(res.headers.get('content-length')) > limit));
		let bytes = 0;
		const chunks: Buffer[] = [];
		for (;;) {
			signal.throwIfAborted();
			const event = await reader.read();
			signal.throwIfAborted();
			if (event.done) break;
			bytes += event.value.length;
			requireMatch(bytes <= limit);
			chunks.push(Buffer.from(event.value));
		}
		return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
	} finally {
		signal.removeEventListener('abort', stop);
		stop();
	}
}

const count = z.number().int().nonnegative().optional();
const completion = z.object({
	api_version: z.literal('gen-ai-invoke/v1'),
	stream_protocol: z.literal(protocol),
	outcome: z.literal('completed'),
	invoke_id: z.string().regex(/^[\w-]{1,256}$/),
	model: z.string(),
	gateway_id: z.string(),
	actor: z.object({ tenant_id: z.string() }),
	usage: z.object({ prompt_tokens: count, completion_tokens: count, total_tokens: count }).nullable()
});

// Buffer the reply until the terminal frame and end marker have both been validated.
function finishStream(text: string, expected: z.infer<typeof profile>) {
	const events = text.replace(/\r\n?/g, '\n').split('\n\n');
	requireMatch(events.pop() === '');
	let reply = '';
	let phase: 'stream' | 'terminal' | 'done' = 'stream';
	for (const event of events) {
		const lines = event.split('\n').filter((l) => l && !l.startsWith(':'));
		if (!lines.length) continue;
		requireMatch(lines.every((line) => line.startsWith('data:')));
		const data = lines.map((line) => line.substring(5).replace(/^ /, '')).join('\n');
		if (data === '[DONE]') {
			requireMatch(phase === 'terminal');
			phase = 'done';
			continue;
		}
		requireMatch(phase === 'stream');
		const packet = JSON.parse(data);
		requireMatch(packet && Object.keys(packet).length === 1);
		if (typeof packet.response === 'string') {
			reply += packet.response;
			requireMatch(reply.length <= 32000);
		} else {
			const meta = completion.parse(packet.meta);
			requireMatch(
				meta.actor.tenant_id === expected.GEN_AI_TENANT_ID &&
					meta.model === expected.GEN_AI_GATEWAY_MODEL &&
					meta.gateway_id === expected.GEN_AI_GATEWAY_ID
			);
			phase = 'terminal';
		}
	}
	requireMatch(phase === 'done' && reply.trim() && !reply.includes(expected.GEN_AI_API_TOKEN));
	return reply.trim();
}

export async function gatewayRequest(options: {
	message?: string;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
}) {
	const cfg = resolveProfile();
	if (!cfg)
		return { ok: false as const, error: 'Configure a complete server-side Nexartis gateway profile first.' };
	const signal = AbortSignal.any([
		AbortSignal.timeout(options.message === undefined ? 12000 : 90000),
		...(options.signal ? [options.signal] : [])
	]);
	const send = async (body?: string) => {
		const url = cfg.base + (body ? '/invoke' : '/capabilities');
		signal.throwIfAborted();
		await assertSafeOutboundUrl(url, { resolveDns: true });
		signal.throwIfAborted();
		const headers = new Headers({
			Authorization: 'Bearer ' + cfg.GEN_AI_API_TOKEN,
			Accept: body ? 'text/event-stream' : 'application/json'
		});
		if (body) {
			headers.set('Content-Type', 'application/json');
			headers.set('API-Version', 'gen-ai-invoke/v1');
			headers.set('X-Gen-AI-Stream-Protocol', protocol);
		}
		const res = await (options.fetchImpl ?? fetch)(url, {
			method: body ? 'POST' : 'GET',
			body,
			signal,
			headers,
			redirect: 'error',
			cache: 'no-store',
			credentials: 'omit'
		});
		if (!res.ok) {
			await res.body?.cancel();
			throw new GatewayError('Nexartis gateway returned HTTP ' + res.status + '.');
		}
		if (
			body &&
			(res.headers.get('X-Gen-AI-Stream-Protocol') !== protocol ||
				res.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream')
		) {
			await res.body?.cancel();
			throw new GatewayError('The gateway does not support the required stream protocol.');
		}
		return boundedText(res, signal);
	};
	try {
		const caps = JSON.parse(await send());
		requireMatch(
			caps?.api_version === 'gen-ai-capabilities/v1' &&
				caps.tenant_id === cfg.GEN_AI_TENANT_ID &&
				caps.strict_stream_model === cfg.GEN_AI_GATEWAY_MODEL &&
				Array.isArray(caps.stream_protocols) &&
				caps.stream_protocols.includes(protocol)
		);
		if (options.message === undefined)
			return { ok: true as const, reply: 'Gateway capabilities verified. Text advice only.' };
		const message = options.message.trim();
		requireMatch(message.length > 0 && message.length <= 16000 && !message.includes(cfg.GEN_AI_API_TOKEN));
		const messages = [
			{
				role: 'system',
				content:
					'Give concise video editing advice. You cannot operate tools or inspect the project. Never claim an edit, submission or render was performed.'
			},
			{ role: 'user', content: message }
		];
		const body = JSON.stringify({
			task: 'text-generation',
			stream: true,
			model: cfg.GEN_AI_GATEWAY_MODEL,
			input: { messages },
			options: { max_tokens: 2048, temperature: 0.2 }
		});
		return { ok: true as const, reply: finishStream(await send(body), cfg) };
	} catch (error) {
		return {
			ok: false as const,
			error:
				error instanceof GatewayError ? error.message : 'Nexartis gateway unavailable or response incomplete.'
		};
	}
}
