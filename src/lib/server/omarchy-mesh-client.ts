// SPDX-License-Identifier: MIT
// Node AF_UNIX NDJSON-RPC 2.0 client for `$XDG_RUNTIME_DIR/omarchy/mesh.sock`
// (standard non-sandboxed peer scope: mesh.poll, mesh.ack, mesh.send, agents.card, privacy.status).
// Gracefully degrades offline when the daemon socket is absent or unreachable.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import type { PrivacyLevel, TargetApp } from '@open-creator-studio/agent-os/collab-contracts';

const MAX_NDJSON_FRAME_BYTES = 256 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 2500;

export interface NdjsonRpcRequest {
	jsonrpc: '2.0';
	id: string;
	method: string;
	params?: Record<string, unknown>;
}

export interface NdjsonRpcResponse<T = unknown> {
	jsonrpc: '2.0';
	id: string | number | null;
	result?: T;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export type MeshRpcResult<T = unknown> =
	| { ok: true; result: T; offline: false }
	| { ok: false; offline: boolean; error: string; code?: number };

export interface MeshEnvelopeItem {
	message_id: string;
	kind: string;
	from_app?: string;
	from_agent?: string;
	received_at?: string;
	payload: unknown;
}

export interface MeshPollResult {
	messages: MeshEnvelopeItem[];
}

export interface MeshPrivacyStatus {
	privacy_tier: PrivacyLevel;
	redaction_active?: boolean;
	mesh_online?: boolean;
}

export interface MeshAgentCard {
	app_id: string;
	agent_id: string;
	label?: string;
	capabilities?: string[];
	online?: boolean;
}

export interface OmarchyMeshClientOptions {
	socketPath?: string;
	timeoutMs?: number;
	appId?: TargetApp;
}

export function resolveOmarchyMeshSocketPath(override?: string): string | null {
	const explicit = override?.trim() || process.env.OMARCHY_MESH_SOCK?.trim();
	if (explicit) return explicit;
	const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
	if (!runtimeDir) return null;
	return join(runtimeDir, 'omarchy', 'mesh.sock');
}

export function encodeNdjsonRpcRequest(
	method: string,
	params?: Record<string, unknown>,
	id?: string
): { id: string; line: string } {
	const reqId = id ?? `rpc_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
	const payload: NdjsonRpcRequest = {
		jsonrpc: '2.0',
		id: reqId,
		method,
		...(params !== undefined ? { params } : {})
	};
	return { id: reqId, line: `${JSON.stringify(payload)}\n` };
}

export function decodeNdjsonLines(
	buffer: string
): { frames: unknown[]; remainder: string; parseError?: string } {
	const frames: unknown[] = [];
	let start = 0;
	for (;;) {
		const nl = buffer.indexOf('\n', start);
		if (nl === -1) break;
		const line = buffer.slice(start, nl).trim();
		start = nl + 1;
		if (!line) continue;
		if (Buffer.byteLength(line, 'utf8') > MAX_NDJSON_FRAME_BYTES) {
			return { frames, remainder: '', parseError: 'ndjson_frame_too_large' };
		}
		try {
			frames.push(JSON.parse(line));
		} catch {
			return { frames, remainder: '', parseError: 'invalid_ndjson_frame' };
		}
	}
	return { frames, remainder: buffer.slice(start) };
}

export class OmarchyMeshClient {
	private readonly socketPathOverride?: string;
	private readonly timeoutMs: number;
	private readonly appId: TargetApp;

	constructor(options?: OmarchyMeshClientOptions) {
		this.socketPathOverride = options?.socketPath;
		this.timeoutMs = Math.max(200, Math.min(30_000, options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS));
		this.appId = options?.appId ?? 'open-creator-studio';
	}

	getSocketPath(): string | null {
		return resolveOmarchyMeshSocketPath(this.socketPathOverride);
	}

	async call<T = unknown>(
		method: string,
		params?: Record<string, unknown>
	): Promise<MeshRpcResult<T>> {
		const socketPath = this.getSocketPath();
		if (!socketPath || !existsSync(socketPath)) {
			return { ok: false, offline: true, error: 'mesh_socket_unavailable' };
		}

		const { id, line } = encodeNdjsonRpcRequest(method, params);

		return await new Promise<MeshRpcResult<T>>((resolvePromise) => {
			let settled = false;
			let acc = '';
			let totalBytes = 0;

			const finish = (result: MeshRpcResult<T>) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				try {
					socket.destroy();
				} catch {
					// ignore cleanup error
				}
				resolvePromise(result);
			};

			const socket = createConnection({ path: socketPath });
			const timer = setTimeout(() => {
				finish({ ok: false, offline: true, error: 'mesh_rpc_timeout' });
			}, this.timeoutMs);

			socket.on('connect', () => {
				socket.write(line, 'utf8');
			});

			socket.on('data', (chunk: Buffer | string) => {
				const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
				totalBytes += Buffer.byteLength(text, 'utf8');
				if (totalBytes > MAX_NDJSON_FRAME_BYTES * 2) {
					finish({ ok: false, offline: false, error: 'mesh_response_overflow' });
					return;
				}
				acc += text;
				const decoded = decodeNdjsonLines(acc);
				if (decoded.parseError) {
					finish({ ok: false, offline: false, error: decoded.parseError });
					return;
				}
				acc = decoded.remainder;
				for (const frame of decoded.frames) {
					if (!frame || typeof frame !== 'object' || Array.isArray(frame)) continue;
					const rpc = frame as NdjsonRpcResponse<T>;
					if (rpc.id !== id) continue;
					if (rpc.error) {
						finish({
							ok: false,
							offline: false,
							error: rpc.error.message || 'mesh_rpc_error',
							code: rpc.error.code
						});
						return;
					}
					finish({ ok: true, result: rpc.result as T, offline: false });
					return;
				}
			});

			socket.on('error', (err: NodeJS.ErrnoException) => {
				const offlineCodes = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTSOCK']);
				const offline = Boolean(err?.code && offlineCodes.has(err.code));
				finish({
					ok: false,
					offline,
					error: err?.code ? `mesh_socket_${err.code.toLowerCase()}` : 'mesh_socket_error'
				});
			});

			socket.on('end', () => {
				if (!settled) {
					finish({ ok: false, offline: true, error: 'mesh_socket_eof_before_response' });
				}
			});
		});
	}

	async poll(options?: {
		appId?: TargetApp;
		limit?: number;
		kinds?: string[];
	}): Promise<MeshRpcResult<MeshPollResult>> {
		return this.call<MeshPollResult>('mesh.poll', {
			app_id: options?.appId ?? this.appId,
			limit: Math.max(1, Math.min(100, options?.limit ?? 50)),
			...(options?.kinds ? { kinds: options.kinds } : {})
		});
	}

	async ack(params: {
		messageId?: string;
		handoffId?: string;
		status: 'accepted' | 'rejected' | 'dismissed';
	}): Promise<MeshRpcResult<{ acknowledged: boolean }>> {
		return this.call<{ acknowledged: boolean }>('mesh.ack', {
			app_id: this.appId,
			...(params.messageId ? { message_id: params.messageId } : {}),
			...(params.handoffId ? { handoff_id: params.handoffId } : {}),
			status: params.status
		});
	}

	async send(params: {
		targetApp: TargetApp;
		targetAgent?: string;
		kind: string;
		payload: unknown;
	}): Promise<MeshRpcResult<{ message_id?: string; queued?: boolean }>> {
		return this.call<{ message_id?: string; queued?: boolean }>('mesh.send', {
			source_app: this.appId,
			target_app: params.targetApp,
			...(params.targetAgent ? { target_agent: params.targetAgent } : {}),
			kind: params.kind,
			payload: params.payload
		});
	}

	async getAgentsCard(appId?: TargetApp): Promise<MeshRpcResult<{ agents: MeshAgentCard[] }>> {
		return this.call<{ agents: MeshAgentCard[] }>('agents.card', {
			app_id: appId ?? this.appId
		});
	}

	async getPrivacyStatus(): Promise<MeshRpcResult<MeshPrivacyStatus>> {
		return this.call<MeshPrivacyStatus>('privacy.status', {
			app_id: this.appId
		});
	}
}

let defaultMeshClient: OmarchyMeshClient | null = null;

export function getOmarchyMeshClient(): OmarchyMeshClient {
	if (!defaultMeshClient) {
		defaultMeshClient = new OmarchyMeshClient();
	}
	return defaultMeshClient;
}
