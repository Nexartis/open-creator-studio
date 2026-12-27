// SPDX-License-Identifier: MIT
// Omarchy / Desktop OS Agent Bridge:
// - Probes installed local agent CLI harnesses (`agy`, `claude`, `codex`, `opencode`, `pi`)
// - Spawns scoped `agy acp` with a strict permission guard allowlisting ONLY `studio_*` MCP calls and read-only lookups
// - Provides a fast deterministic offline command router for station navigation, skins, transport, mode, and status.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import type { AutonomyMode } from '@open-creator-studio/agent-os/types';
import { listAllStudioActions, } from '$lib/server/agent-os/studio-actions';
import { studioRegistries } from '$lib/server/plugins/registry';
import { STUDIO_VERSION } from '$lib/server/version';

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

export interface AcpPromptResult {
	ok: boolean;
	aborted?: boolean;
	reply?: string;
	error?: string;
	blockedTools?: string[];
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

	return new Promise((resolvePromise) => {
		const child = spawn(agy.path!, ['acp'], {
			cwd: options.cwd ?? process.cwd(),
			stdio: ['pipe', 'pipe', 'pipe'],
			env: {
				...process.env,
				OPEN_CREATOR_ACP_SCOPED: '1'
			}
		});

		let stdoutBuf = '';
		let replyText = '';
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

		const timer = setTimeout(() => {
			finish(
				replyText
					? { ok: true, reply: replyText.trim(), blockedTools }
					: { ok: false, error: 'acp_timeout', blockedTools },
				true
			);
		}, timeoutMs);

		const sendJsonRpc = (payload: Record<string, unknown>) => {
			try {
				child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
			} catch {
				// ignore broken pipe
			}
		};

		// A harness may close stdin while cancellation is in flight.
		child.stdin.on('error', () => finish({ ok: false, error: 'acp_input_closed', blockedTools }, true));
		child.stdout.on('data', (chunk) => {
			stdoutBuf += String(chunk);
			const lines = stdoutBuf.split('\n');
			stdoutBuf = lines.pop() ?? '';
			for (const line of lines) {
				if (settled || abortSignal?.aborted) return;
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					const msg = JSON.parse(trimmed) as Record<string, unknown>;
					// Intercept ACP permission requests and enforce strict studio_* allowlist
					if (msg.method === 'session/request_permission' && msg.id !== undefined) {
						const params = (msg.params ?? {}) as Record<string, unknown>;
						const call = params.toolCall !== null && typeof params.toolCall === 'object' && !Array.isArray(params.toolCall)
							? params.toolCall as Record<string, unknown> : undefined;
						const toolName = typeof call?.name === 'string' ? call.name : '';
						const raw = call?.rawInput !== undefined ? call.rawInput : call?.arguments;
						const wellFormed = Boolean(call && toolName && toolName === toolName.trim()) &&
							(raw === undefined || (raw !== null && typeof raw === 'object' && !Array.isArray(raw))) &&
							!(call?.rawInput !== undefined && call?.arguments !== undefined) &&
							(params.toolName === undefined || params.toolName === toolName);
						const allowed = wellFormed && evaluateAcpPermission(toolName, raw as Record<string, unknown> | undefined, {
							workspaceRoot: options.cwd ?? process.cwd()
						}).allowed;
						const outcome = acpOutcome(params.options, allowed);
						if (!allowed || outcome.outcome !== 'selected') blockedTools.push(toolName || 'unknown');
						sendJsonRpc({ id: msg.id, result: { outcome } });
					} else if (msg.method === 'session/cancel') {
						onAbort();
					} else if (msg.method === 'session/update') {
						const params = (msg.params ?? {}) as Record<string, unknown>;
						const text = String(params.text ?? params.delta ?? '');
						if (text) replyText += text;
					} else if (msg.id === 2 && msg.result) {
						const res = msg.result as Record<string, unknown>;
						if (res.stopReason === 'cancelled') {
							onAbort();
							return;
						}
						const text = String(res.text ?? replyText ?? '').trim();
						finish({ ok: true, reply: text || 'ACP turn completed.', blockedTools });
					} else if (msg.id === 2 && msg.error) {
						finish({ ok: false, error: JSON.stringify(msg.error), blockedTools });
					}
				} catch {
					// ignore non-JSON log lines
				}
			}
		});

		child.on('error', (err) => finish({ ok: false, error: err.message, blockedTools }));
		child.on('close', () => {
			if (!settled) {
				finish(
					replyText
						? { ok: true, reply: replyText.trim(), blockedTools }
						: { ok: false, error: 'acp_closed_before_reply', blockedTools }
				);
			}
		});

		sendJsonRpc({
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: 1,
				clientInfo: {
				name: STUDIO_AGENT_IDENTITY.appId,
				agentId: STUDIO_AGENT_IDENTITY.id,
				version: STUDIO_VERSION
			}
			}
		});
		sendJsonRpc({
			id: 2,
			method: 'session/prompt',
			params: {
				prompt: [{ type: 'text', text: options.prompt }]
			}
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
