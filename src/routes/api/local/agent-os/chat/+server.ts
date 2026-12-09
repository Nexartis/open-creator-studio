// SPDX-License-Identifier: MIT
// Co-Drive Chat & Action Turn endpoint:
// 1. Routes instant deterministic local commands (<1ms, $0)
// 2. Supports direct tool execution with approval prompt IDs
// 3. Falls back to scoped `agy acp` (if requested & consented) or configured BYOK/Ollama backend.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	routeLocalDeterministicCommand,
	runScopedAgyAcpTurn
} from '$lib/server/agent-os/omarchy-bridge';
import {
	callConfiguredProvider,
	scrubSecrets,
	selectScopedToolsForTurn
} from '$lib/server/agent-os/agent-backend';
import { executeStudioAction, listAllStudioActions } from '$lib/server/agent-os/studio-actions';
import { ensurePluginsBootstrapped, listActiveCopilotSkills } from '$lib/server/plugins/manager';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import type { AutonomyMode } from '@open-creator-studio/agent-os/types';

export const POST: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/chat' });
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();
	const hub = getAgentOsHub();
	const consent = getAgentOsConsentStore();

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	// Direct action invocation (e.g., after operator approves a pending prompt card)
	if (typeof body.actionName === 'string' && body.actionName.trim()) {
		const res = await executeStudioAction(
			body.actionName.trim(),
			(body.args as Record<string, unknown>) ?? {},
			{
				hub,
				consent,
				approvalPromptId: typeof body.approvalPromptId === 'string' ? body.approvalPromptId : undefined
			}
		);
		return json({ ...res, snapshot: hub.getSnapshot() }, { status: res.ok ? 200 : 200 });
	}

	const message = typeof body.message === 'string' ? body.message.trim() : '';
	if (!message) {
		return json({ ok: false, error: 'empty_message' }, { status: 400 });
	}

	const scrubbedMessage = scrubSecrets(message);
	hub.addMessage({ role: 'operator', text: scrubbedMessage });

	// 1. Deterministic local router first
	const local = routeLocalDeterministicCommand(scrubbedMessage);
	if (local.matched) {
		const t0 = performance.now();
		if (local.intent === 'take_wheel') {
			hub.takeTheWheel(String(local.args.reason ?? 'operator_command'));
		} else if (local.intent === 'resume_wheel') {
			hub.resumeAgentDriving();
		} else if (local.intent === 'set_mode') {
			hub.setMode(local.args.mode as AutonomyMode);
		} else if (local.uiCommand) {
			if (hub.isWheelHeldByOperator()) {
				const msg = hub.addMessage({
					role: 'agent',
					text: 'You currently hold the wheel. Click Resume Co-Drive to let me drive UI commands.'
				});
				return json({ ok: true, routed: 'human_wheel_guard', message: msg, snapshot: hub.getSnapshot() });
			}
			hub.emitUiCommand(local.uiCommand, local.args);
		}

		const receipt = hub.recordReceipt({
			actionName: `local.${local.intent}`,
			ok: true,
			summary: local.reply,
			input: { message: scrubbedMessage },
			output: local.args,
			durationMs: performance.now() - t0
		});
		const replyMsg = hub.addMessage({
			role: 'agent',
			text: local.reply,
			receiptId: receipt.id
		});
		return json({
			ok: true,
			routed: 'local_deterministic',
			message: replyMsg,
			receipt,
			snapshot: hub.getSnapshot()
		});
	}

	// 2. Scoped OS Agent (`agy acp`) if explicitly requested
	if (body.useOsAcp === true) {
		hub.updatePresence({ status: 'thinking', message: 'Consulting scoped OS agent (ACP)...' });
		const acpRes = await runScopedAgyAcpTurn({
			prompt: scrubbedMessage,
			consentGranted: consent.isGranted('os_agent_acp')
		});
		hub.updatePresence({ status: 'idle', message: 'Co-Drive ready' });
		if (!acpRes.ok) {
			const replyMsg = hub.addMessage({
				role: 'system',
				text: `OS ACP bridge unavailable (${acpRes.error}).`
			});
			return json({ ok: false, error: acpRes.error, message: replyMsg, snapshot: hub.getSnapshot() });
		}
		const replyMsg = hub.addMessage({
			role: 'agent',
			text: scrubSecrets(acpRes.reply || 'ACP completed.')
		});
		return json({ ok: true, routed: 'os_acp', message: replyMsg, snapshot: hub.getSnapshot() });
	}

	// 3. Configured BYOK / Ollama / Offline backend with per-turn scoped tools & active add-on skills
	const station = typeof body.station === 'string' ? body.station : hub.getSnapshot().telemetry.station;
	const allActions = listAllStudioActions();
	const scopedTools = selectScopedToolsForTurn(scrubbedMessage, allActions, {
		mode: hub.getMode(),
		station
	});
	const lowerMsg = scrubbedMessage.toLowerCase();
	const activeSkills = listActiveCopilotSkills().filter((skill) => {
		const stationMatch = !skill.stationIds?.length || skill.stationIds.includes(station);
		const kwMatch = (skill.keywords ?? []).some((kw) => lowerMsg.includes(kw.toLowerCase()));
		return stationMatch || kwMatch;
	});
	const skillInstructions =
		activeSkills.length > 0
			? `\nActive add-on skills:\n${activeSkills.map((s) => `[${s.id}] ${s.instructions}`).join('\n')}`
			: '';
	const systemPrompt = [
		'You are Open Creator Studio Co-Drive, a concise MIT open-source media studio assistant.',
		`Current autonomy mode: ${hub.getMode()}. Active station: ${station}.`,
		`Scoped available studio tools (${scopedTools.length}): ${scopedTools.map((t) => t.name).join(', ')}.`,
		'Never claim an edit or render succeeded unless a tool receipt confirms it.'
	].join(' ') + skillInstructions;

	hub.updatePresence({ status: 'thinking', message: 'Thinking...' });
	const llm = await callConfiguredProvider({ prompt: scrubbedMessage, systemPrompt });
	hub.updatePresence({ status: 'idle', message: 'Co-Drive ready' });

	const replyText = llm.ok
		? llm.reply
		: `Provider ${llm.provider} failed (${llm.error ?? 'unknown_error'}). You can still use offline commands like "open timeline" or "skin analog-tape".`;
	const replyMsg = hub.addMessage({ role: 'agent', text: replyText });
	return json({
		ok: llm.ok,
		routed: llm.provider,
		scopedTools: scopedTools.map((t) => t.name),
		message: replyMsg,
		error: llm.error,
		snapshot: hub.getSnapshot()
	});
};
