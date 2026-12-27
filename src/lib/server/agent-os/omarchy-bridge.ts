// SPDX-License-Identifier: MIT
// Omarchy / Desktop OS Agent Bridge:
// - Probes installed local agent CLI harnesses (`agy`, `claude`, `codex`, `opencode`, `pi`)
// - Spawns scoped `agy acp` with a strict permission guard allowlisting ONLY `studio_*` MCP calls and read-only lookups
// - Provides a fast deterministic offline command router for station navigation, skins, transport, mode, and status.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import type { AutonomyMode, CoDriveMessage } from '@open-creator-studio/agent-os/types';
import { listAllStudioActions, } from '$lib/server/agent-os/studio-actions';
import { studioRegistries } from '$lib/server/plugins/registry';

type OsHarnessId = 'agy' | 'claude' | 'codex' | 'opencode' | 'pi';

export interface OsHarnessProbe {
	id: OsHarnessId;
	label: string;
	binary: string;
	available: boolean;
	path: string | null;
	version: string | null;
	supportsAcp: boolean;
}

const HARNESS_CATALOG: Array<{ id: OsHarnessId; label: string; binary: string; supportsAcp: boolean }> = [
	{ id: 'agy', label: 'Antigravity CLI (ACP)', binary: 'agy', supportsAcp: true },
	{ id: 'claude', label: 'Claude Code CLI', binary: 'claude', supportsAcp: false },
	{ id: 'codex', label: 'OpenAI Codex CLI', binary: 'codex', supportsAcp: false },
	{ id: 'opencode', label: 'OpenCode CLI', binary: 'opencode', supportsAcp: false },
	{ id: 'pi', label: 'Pi Coding Agent', binary: 'pi', supportsAcp: false }
];

export function probeOsAgentHarnesses(): OsHarnessProbe[] {
	const whichCmd = process.platform === 'win32' ? 'where' : 'which';
	return HARNESS_CATALOG.map((entry) => {
		try {
			const located = spawnSync(whichCmd, [entry.binary], {
				encoding: 'utf8',
				timeout: 1200
			});
			const binPath = located.status === 0 ? (located.stdout || '').trim().split(/\r?\n/)[0] || null : null;
			if (!binPath) {
				return {
					id: entry.id,
					label: entry.label,
					binary: entry.binary,
					available: false,
					path: null,
					version: null,
					supportsAcp: entry.supportsAcp
				};
			}
			const ver = spawnSync(binPath, ['--version'], {
				encoding: 'utf8',
				timeout: 1500
			});
			const versionLine =
				ver.status === 0
					? (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0]?.slice(0, 80) || null
					: null;
			return {
				id: entry.id,
				label: entry.label,
				binary: entry.binary,
				available: true,
				path: binPath,
				version: versionLine,
				supportsAcp: entry.supportsAcp
			};
		} catch {
			return {
				id: entry.id,
				label: entry.label,
				binary: entry.binary,
				available: false,
				path: null,
				version: null,
				supportsAcp: entry.supportsAcp
			};
		}
	});
}

const READONLY_ACP_TOOLS = new Set([
	'read_file',
	'list_dir',
	'find_by_name',
	'grep_search'
]);

function isReadOnlyStudioAcpTool(toolName: string): boolean {
	return listAllStudioActions().some((a) => !a.mutates && a.name === toolName);
}

const ACP_PATH_ARG_KEYS = [
	'path',
	'Path',
	'filePath',
	'file_path',
	'target_file',
	'AbsolutePath',
	'directory',
	'SearchPath',
	'worktreePath',
	'repoRoot',
	'folderPath'
] as const;

const DENIED_ACP_PATTERNS = [
	/^(run_command|bash|shell|exec|terminal|write_file|edit_file|delete_file|rm|sudo)/i
];

export interface AcpPermissionDecision {
	allowed: boolean;
	reason: string;
}

function validateAcpPathArgs(
	args: Record<string, unknown> | undefined,
	workspaceRoot: string,
	name: string
): AcpPermissionDecision | null {
	const lookup = READONLY_ACP_TOOLS.has(name);
	const invalid = { allowed: false, reason: 'denied_unverified_path' };
	if (args === undefined) return lookup ? invalid : null;
	if (args === null || typeof args !== 'object' || Array.isArray(args)) return invalid;
	const keys = ACP_PATH_ARG_KEYS.filter((key) => Object.hasOwn(args, key));
	if (lookup) {
		const validKeys = name === 'read_file'
			? ['path', 'Path', 'filePath', 'file_path', 'target_file', 'AbsolutePath']
			: ['path', 'Path', 'directory', 'SearchPath', 'AbsolutePath', 'folderPath'];
		if (keys.length !== 1 || !validKeys.includes(keys[0])) return invalid;
	}
	if (!keys.length) return null;
	const wsReal = realpathSync(workspaceRoot);

	for (const key of keys) {
		const rawVal = args[key];
		if (typeof rawVal !== 'string') return invalid;
		const trimmed = rawVal.trim();
		if (!trimmed || trimmed !== rawVal) return invalid;

		if (trimmed.includes('\0')) {
			return { allowed: false, reason: 'denied_sensitive_path:nul_byte' };
		}
		const norm = trimmed.replace(/\\/g, '/');
		if (norm.startsWith('~') || /(^|\/)\.\.(\/|$)/.test(norm)) {
			return { allowed: false, reason: 'denied_path_traversal' };
		}
		if (
			/(^|\/)\.(ssh|gnupg|aws)(\/|$)/i.test(norm) ||
			/(^|\/)\.env(\.|$)/i.test(norm) ||
			/(^|\/)(secrets\.json|agent-os-consent\.json)$/i.test(norm) ||
			/\.(key|pem|p12|pfx)$/i.test(norm)
		) {
			return { allowed: false, reason: 'denied_sensitive_path' };
		}

		const candidateAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(wsReal, trimmed);
		const candidateCheck = lookup || existsSync(candidateAbs) ? realpathSync(candidateAbs) : candidateAbs;
		if (lookup) {
			if (candidateCheck !== candidateAbs) return invalid;
			const stat = statSync(candidateCheck);
			if (name === 'read_file' ? !stat.isFile() : !stat.isDirectory()) return invalid;
		}
		if (candidateCheck !== wsReal && !candidateCheck.startsWith(wsReal + sep)) {
			return { allowed: false, reason: 'denied_non_workspace_path' };
		}
	}
	return null;
}

/**
 * Strict permission guard for scoped `agy acp` sessions:
 * Allowlists ONLY explicitly read-only / non-destructive `studio_*` MCP calls and workspace-confined read-only lookups;
 * blocks arbitrary shell/write tools, sensitive paths, path traversal, and high-risk/mutating studio tools.
 */
export function evaluateAcpPermission(
	toolName: string,
	args?: Record<string, unknown>,
	options?: { workspaceRoot?: string }
): AcpPermissionDecision {
	const name = toolName.trim();
	if (!name) return { allowed: false, reason: 'empty_tool_name' };

	for (const re of DENIED_ACP_PATTERNS) {
		if (re.test(name)) {
			return { allowed: false, reason: `denied_tool_class:${name}` };
		}
	}

	const workspaceRoot = options?.workspaceRoot ?? process.cwd();
	try {
		const pathRejection = validateAcpPathArgs(args, workspaceRoot, name);
		if (pathRejection) return pathRejection;
	} catch {
		return { allowed: false, reason: 'denied_unverified_path' };
	}

	if (READONLY_ACP_TOOLS.has(name)) {
		return { allowed: true, reason: 'readonly_allowlisted' };
	}

	const normalizedCandidate = name.replace(/^mcp__open-creator-studio__/i, '').toLowerCase();
	if (isReadOnlyStudioAcpTool(normalizedCandidate)) {
		return { allowed: true, reason: 'studio_mcp_readonly_allowlisted' };
	}
	if (listAllStudioActions().some((a) => a.name === normalizedCandidate)) {
		return { allowed: false, reason: `denied_high_risk_studio_tool:${normalizedCandidate}` };
	}

	return { allowed: false, reason: `not_in_studio_acp_allowlist:${name}` };
}

type PermissionOutcome = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };

// A permission kind and its opaque optionId are different fields. Never
// synthesize an ID or change a one-time policy decision into permanent access.
function acpOutcome(options: unknown, allowed: boolean): PermissionOutcome {
	const cancelled = { outcome: 'cancelled' } as const;
	if (!Array.isArray(options)) return cancelled;
	const ids = new Set<string>();
	let choice: string | undefined;
	for (const option of options) {
		const id = option?.optionId;
		if (typeof id !== 'string' || !id.trim() || ids.has(id)) return cancelled;
		ids.add(id);
		if (option.kind !== (allowed ? 'allow_once' : 'reject_once')) continue;
		if (choice !== undefined) return cancelled;
		choice = id;
	}
	return choice === undefined ? cancelled : { outcome: 'selected', optionId: choice };
}

function acpObject(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function acpText(value: unknown): string {
	const block = acpObject(value);
	return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

interface AcpTool {
	name: string;
	status: 'pending' | 'in_progress' | 'completed' | 'failed';
	summary: string;
}

function updateAcpTool(tools: Map<string, AcpTool>, update: Record<string, unknown>): void {
	const id = update.toolCallId;
	if (typeof id !== 'string' || !id.trim()) return;
	const tool = tools.get(id) ?? { name: 'Tool', status: 'pending', summary: '' };
	if (typeof update.title === 'string' && update.title.trim()) tool.name = update.title;
	const status = update.status;
	if (status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed') {
		tool.status = status;
	}
	// ACP tool updates replace the content list. Do not expose raw input or private thoughts.
	if (Array.isArray(update.content)) {
		tool.summary = update.content
			.map(acpObject)
			.map((part) => (part?.type === 'content' ? acpText(part.content) : ''))
			.filter(Boolean)
			.join('\n');
	}
	tools.set(id, tool);
}

export interface AcpPromptResult {
	ok: boolean;
	aborted?: boolean;
	reply?: string;
	error?: string;
	blockedTools?: string[];
	toolCalls?: CoDriveMessage['toolCalls'];
}

/**
 * Spawns a single-turn scoped `agy acp` process over stdio JSON-RPC if `os_agent_acp` consent is granted.
 * Immediately terminates the child process if `signal` aborts.
 */
export async function runScopedAgyAcpTurn(
	options: {
		prompt: string;
		consentGranted: boolean;
		cwd?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
	},
	extra?: { signal?: AbortSignal }
): Promise<AcpPromptResult> {
	if (!options.consentGranted) {
		return { ok: false, error: 'consent_required:os_agent_acp' };
	}
	const abortSignal = options.signal ?? extra?.signal;
	if (abortSignal?.aborted) {
		return { ok: false, aborted: true, error: 'acp_aborted', blockedTools: [] };
	}
	const agy = probeOsAgentHarnesses().find((h) => h.id === 'agy');
	if (!agy?.available || !agy.path) {
		return { ok: false, error: 'agy_binary_not_installed' };
	}

	const timeoutMs = Math.max(2000, Math.min(45_000, options.timeoutMs ?? 20_000));
	const blockedTools: string[] = [];
	const cwd = resolve(options.cwd ?? process.cwd());

	return new Promise((resolvePromise) => {
		const child = spawn(agy.path!, ['acp'], {
			cwd,
			stdio: ['pipe', 'pipe', 'ignore'],
			env: {
				...process.env,
				OPEN_CREATOR_ACP_SCOPED: '1'
			}
		});

		let stdoutBuf = '';
		let replyText = '';
		const tools = new Map<string, AcpTool>();
		// One process owns one turn. Advance only on the outstanding RPC's response.
		let pending: 1 | 2 | 'turn' = 1;
		let sessionId: string | undefined;
		let settled = false;
		const finish = (res: AcpPromptResult, forceKill = false) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (abortSignal) {
				abortSignal.removeEventListener('abort', onAbort);
			}
			try {
				child.kill('SIGTERM');
			} catch {
				// already exited
			}
			if (forceKill) {
				const killTimer = setTimeout(() => {
					try {
						child.kill('SIGKILL');
					} catch {
						// already exited
					}
				}, 500);
				killTimer.unref();
			}
			resolvePromise(res);
		};

		const onAbort = () => {
			finish({ ok: false, aborted: true, error: 'acp_aborted', blockedTools }, true);
		};
		if (abortSignal) {
			abortSignal.addEventListener('abort', onAbort, { once: true });
		}

		const fail = (error: string) => finish({ ok: false, error, blockedTools }, true);
		const timer = setTimeout(() => fail('acp_timeout'), timeoutMs);
		const sendJsonRpc = (payload: Record<string, unknown>) => {
			try {
				child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
			} catch {
				fail('acp_input_closed');
			}
		};

		const handleResponse = (msg: Record<string, unknown>) => {
			if (msg.id !== pending) return;
			if ('error' in msg) {
				// Preserve the RPC code for callers without forwarding arbitrary peer diagnostics.
				const code = acpObject(msg.error)?.code;
				return fail(Number.isSafeInteger(code) ? JSON.stringify({ code }) : 'acp_rpc_error');
			}
			const result = acpObject(msg.result);
			if (!result) return fail('acp_invalid_response');
			if (pending === 1) {
				if (result.protocolVersion !== 1) return fail('acp_incompatible_protocol');
				pending = 2;
				sendJsonRpc({ id: pending, method: 'session/new', params: { cwd, mcpServers: [] } });
				return;
			}
			if (pending === 2) {
				const id = result.sessionId;
				if (typeof id !== 'string' || !id.trim() || id !== id.trim()) return fail('acp_invalid_session');
				sessionId = id;
				pending = 'turn';
				sendJsonRpc({
					id: pending,
					method: 'session/prompt',
					params: { sessionId, prompt: [{ type: 'text', text: options.prompt }] }
				});
				return;
			}
			if (result.stopReason === 'cancelled') return onAbort();
			if (result.stopReason !== 'end_turn') return fail('acp_incomplete_turn');
			const toolCalls = [];
			for (const { name, status, summary } of tools.values()) {
				if (status !== 'completed' && status !== 'failed') return fail('acp_incomplete_tool');
				toolCalls.push({ name, ok: status === 'completed', summary });
			}
			const reply = replyText.trim() ? replyText : toolCalls.map((tool) => tool.summary).join('\n');
			if (!reply.trim()) return fail('acp_empty_reply');
			finish({ ok: true, reply, toolCalls, blockedTools });
		};

		const handleMessage = (msg: Record<string, unknown>) => {
			if (msg.jsonrpc !== '2.0') return;
			if (!('method' in msg)) return handleResponse(msg);
			if ('result' in msg || 'error' in msg) return fail('acp_invalid_response');
			const params = acpObject(msg.params);
			const active = pending === 'turn' && params?.sessionId === sessionId;
			if (msg.method === 'session/request_permission') {
				if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return;
				if (!active || !params) {
					sendJsonRpc({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
					return;
				}
				const call = acpObject(params.toolCall);
				const toolName = typeof call?.name === 'string' ? call.name : '';
				const raw = call?.rawInput !== undefined ? call.rawInput : call?.arguments;
				const wellFormed = Boolean(call && toolName && toolName === toolName.trim()) &&
					(raw === undefined || !!acpObject(raw)) &&
					!(call?.rawInput !== undefined && call?.arguments !== undefined) &&
					(params.toolName === undefined || params.toolName === toolName);
				const allowed = wellFormed && evaluateAcpPermission(toolName, acpObject(raw), { workspaceRoot: cwd }).allowed;
				const outcome = acpOutcome(params.options, allowed);
				if (!allowed || outcome.outcome !== 'selected') blockedTools.push(toolName || 'unknown');
				sendJsonRpc({ id: msg.id, result: { outcome } });
				return;
			}
			if (!active || 'id' in msg) return;
			if (msg.method === 'session/cancel') return onAbort();
			if (msg.method !== 'session/update') return;
			const update = acpObject(params?.update);
			if (update?.sessionUpdate === 'agent_message_chunk') {
				replyText += acpText(update.content);
			} else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
				updateAcpTool(tools, update);
			}
		};

		child.stdin.on('error', () => fail('acp_input_closed'));
		child.stdout.on('error', () => fail('acp_output_closed'));
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdoutBuf += chunk;
			const lines = stdoutBuf.split('\n');
			stdoutBuf = lines.pop() ?? '';
			for (const line of lines) {
				if (settled || abortSignal?.aborted) return;
				if (!line.trim()) continue;
				try {
					const msg = acpObject(JSON.parse(line));
					if (msg) handleMessage(msg);
				} catch {
					return fail('acp_invalid_frame');
				}
			}
		});
		child.on('error', () => fail('acp_process_error'));
		child.on('close', () => fail('acp_closed_before_reply'));

		sendJsonRpc({
			id: pending,
			method: 'initialize',
			params: { protocolVersion: 1, clientCapabilities: {} }
		});
	});
}

export type DeterministicRouteResult =
	| { matched: false }
	| {
			matched: true;
			intent:
				| 'navigate_station'
				| 'switch_skin'
				| 'transport'
				| 'set_mode'
				| 'take_wheel'
				| 'resume_wheel'
				| 'status';
			uiCommand?: string;
			args: Record<string, unknown>;
			reply: string;
	  };

/**
 * Fast offline deterministic local command router (<1ms, zero API cost).
 * Handles station navigation, studio skin switches, transport controls, autonomy mode, and status.
 */
export function routeLocalDeterministicCommand(rawInput: string): DeterministicRouteResult {
	const input = rawInput.trim();
	const lower = input.toLowerCase();

	if (/^(take the wheel|stop agent|pause agent|human control|hand off)$/i.test(lower)) {
		return {
			matched: true,
			intent: 'take_wheel',
			args: { reason: 'operator_chat_command' },
			reply: 'You have the wheel. Autonomous agent driving is paused until you resume.'
		};
	}

	if (/^(resume driving|resume agent|hand back|(?:vela|co-?drive)\s+resume)$/i.test(lower)) {
		return {
			matched: true,
			intent: 'resume_wheel',
			args: {},
			reply: `${STUDIO_AGENT_IDENTITY.displayName} resumed. Ready for your next cue.`
		};
	}

	const modeMatch = lower.match(/\b(observe|codrive|co-drive|autopilot)\s+mode\b|^mode\s+(observe|codrive|co-drive|autopilot)$/);
	if (modeMatch) {
		const rawMode = (modeMatch[1] || modeMatch[2] || '').replace('-', '') as AutonomyMode;
		return {
			matched: true,
			intent: 'set_mode',
			args: { mode: rawMode },
			reply: `Switched Co-Drive autonomy mode to ${rawMode}.`
		};
	}

	// Dynamic plugin stations & skill command phrases (e.g. "open cubicubes")
	const dynamicStations = studioRegistries.stations
		.list()
		.filter((s) => s.source === 'plugin');
	for (const st of dynamicStations) {
		const escapedId = st.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const escapedLabel = st.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const re = new RegExp(`\\b(open|go to|switch to|show)\\s+(the\\s+)?(${escapedId}|${escapedLabel})\\b`, 'i');
		if (re.test(lower)) {
			return {
				matched: true,
				intent: 'navigate_station',
				uiCommand: 'studio.navigateStation',
				args: { station: st.id },
				reply: `Navigated to ${st.label}.`
			};
		}
	}

	// Station navigation
	const stationPatterns: Array<{ station: 'lab' | 'editor' | 'audio' | 'splits' | 'publish'; re: RegExp; label: string }> = [
		{ station: 'lab', re: /\b(open|go to|switch to|show)\s+(the\s+)?(model\s*lab|lab|models)\b/i, label: 'Open Model Lab' },
		{ station: 'editor', re: /\b(open|go to|switch to|show)\s+(the\s+)?(timeline|editor|visuals|nle)\b/i, label: 'Timeline & Visuals' },
		{ station: 'audio', re: /\b(open|go to|switch to|show)\s+(the\s+)?(audio|loudness|mastering|mixer)\b/i, label: 'Audio & Loudness' },
		{ station: 'splits', re: /\b(open|go to|switch to|show)\s+(the\s+)?(splits|rights|split\s*sheet)\b/i, label: 'Splits & Rights' },
		{ station: 'publish', re: /\b(open|go to|switch to|show)\s+(the\s+)?(publish|ocme|cubi|cloud)\b/i, label: 'OCME & Cubi Cloud' }
	];
	for (const sp of stationPatterns) {
		if (sp.re.test(lower)) {
			return {
				matched: true,
				intent: 'navigate_station',
				uiCommand: 'studio.navigateStation',
				args: { station: sp.station },
				reply: `Navigated to ${sp.label}.`
			};
		}
	}

	// Studio skin switch
	const skinMatch = lower.match(
		/\b(?:skin|theme)\b.*\b(midnight-console|midnight|analog-tape|analog|warm-analog|cobalt-broadcast|cobalt|studio-obsidian)\b|\b(midnight-console|analog-tape|cobalt-broadcast)\b/
	);
	if (skinMatch) {
		const token = skinMatch[1] || skinMatch[2] || 'midnight-console';
		const normalized =
			token.includes('analog')
				? 'analog-tape'
				: token.includes('cobalt')
					? 'cobalt-broadcast'
					: 'midnight-console';
		return {
			matched: true,
			intent: 'switch_skin',
			uiCommand: 'studio.setSkin',
			args: { skinId: normalized },
			reply: `Switched studio skin to ${normalized}.`
		};
	}

	// Transport commands
	const seekMatch = lower.match(/^(?:seek|jump)\s+(?:to\s+)?(\d+(?:\.\d+)?)\s*s?$/);
	if (seekMatch) {
		const seconds = Number(seekMatch[1]);
		return {
			matched: true,
			intent: 'transport',
			uiCommand: 'studio.transport',
			args: { action: 'seek', seconds },
			reply: `Seeked timeline playhead to ${seconds.toFixed(1)}s.`
		};
	}
	if (/^(play|pause|stop|toggle play)$/i.test(lower)) {
		const action = lower === 'toggle play' ? 'toggle' : lower;
		return {
			matched: true,
			intent: 'transport',
			uiCommand: 'studio.transport',
			args: { action },
			reply: `Sent transport command: ${action}.`
		};
	}

	if (/^(status|studio status|help|commands)$/i.test(lower)) {
		return {
			matched: true,
			intent: 'status',
			args: {},
			reply: `${STUDIO_AGENT_IDENTITY.displayName} offline router ready. Try: "open timeline", "skin cobalt-broadcast", "play", "seek 12s", "observe mode", or "take the wheel".`
		};
	}

	return { matched: false };
}
