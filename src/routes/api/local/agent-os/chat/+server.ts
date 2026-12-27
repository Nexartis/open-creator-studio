// SPDX-License-Identifier: MIT
// Co-Drive Chat & Action Turn endpoint (OAEI 2.0):
// 1. Supports control actions: `abort_turn`, `clear_history`, `answer_choice`
// 2. Supports direct tool execution with approval prompt IDs + grounded receipt messages
// 3. Routes instant deterministic local commands (<1ms, $0)
// 4. Runs single-flight multi-step native tool-calling loops with cache-prefix-stable prompts,
//    compacted tool results, normalized chat history, and AbortController cancellation.

import { checkedSelection, selectedAudio, type EditorContext } from '$lib/server/agent-os/editor';
import { editorCommand } from '$lib/server/agent-os/editor-commands';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	routeLocalDeterministicCommand,
	runScopedAgyAcpTurn
} from '$lib/server/agent-os/omarchy-bridge';
import {
	runAgenticCoDriveTurn,
	scrubSecrets,
	selectScopedToolsForTurn
} from '$lib/server/agent-os/agent-backend';
import {
	buildCoDriveSystemPrompt,
	collectStudioLiveContext,
	normalizeChatHistory
} from '$lib/server/agent-os/context-builder';
import { executeStudioAction, listAllStudioActions } from '$lib/server/agent-os/studio-actions';
import { ensurePluginsBootstrapped, listActiveCopilotSkills } from '$lib/server/plugins/manager';
import { guardOperatorControlRequest } from '$lib/server/loopback-guard';
import type { AutonomyMode } from '@open-creator-studio/agent-os/types';

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/chat' });
	if (blocked) return blocked;
	const { request } = event;
	await ensurePluginsBootstrapped();
	const hub = getAgentOsHub();
	const consent = getAgentOsConsentStore();

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	// 0. Control actions (abort active turn, clear thread, answer interactive choice card)
	if (body.action === 'abort_turn') {
		const res = hub.abortTurn(typeof body.reason === 'string' ? body.reason : 'operator_stop_button');
		return json({ ok: true, ...res, snapshot: hub.getSnapshot() });
	}

	if (body.action === 'clear_history') {
		const snapshot = hub.clearHistory();
		return json({ ok: true, cleared: true, snapshot });
	}

	if (body.action === 'answer_choice') {
		const choiceId = typeof body.choiceId === 'string' ? body.choiceId.trim() : '';
		const optionId = typeof body.optionId === 'string' ? body.optionId.trim() : '';
		if (!choiceId || !optionId) {
			return json({ ok: false, error: 'choice_id_and_option_id_required' }, { status: 400 });
		}
		const answered = hub.answerChoice(choiceId, optionId);
		if (!answered) {
			return json({ ok: false, error: 'choice_or_option_not_found' }, { status: 404 });
		}
		const chosen = answered.options.find((o) => o.id === optionId);
		if (chosen) {
			hub.addMessage({
				role: 'operator',
				text: `Selected option: ${chosen.label}`
			});
		}
		return json({ ok: true, choice: answered, snapshot: hub.getSnapshot() });
	}

	// Direct action invocation (e.g., after operator approves a pending prompt card)
	if (typeof body.actionName === 'string' && body.actionName.trim()) {
		const actionName = body.actionName.trim();
		const res = await executeStudioAction(
			actionName,
			(body.args as Record<string, unknown>) ?? {},
			{
				hub,
				consent,
				approvalPromptId: typeof body.approvalPromptId === 'string' ? body.approvalPromptId : undefined,
				approvalSource: 'ui'
			}
		);
		if (res.receipt) {
			hub.addMessage({
				role: 'agent',
				text:
					actionName === 'cubi_code_rollback' || actionName === 'cubicube_get_deployment_status'
						? res.receipt.summary
						: res.ok
							? `Executed \`${actionName}\` cleanly.`
							: `\`${actionName}\` did not complete: ${res.error ?? res.blockedBy ?? 'failed'}.`,
				receiptId: res.receipt.id,
				toolCalls: [
					{
						name: actionName,
						ok: res.ok,
						summary: res.receipt.summary
					}
				]
			});
		}
		return json({ ...res, snapshot: hub.getSnapshot() }, { status: 200 });
	}

	const message = typeof body.message === 'string' ? body.message.trim() : '';
	if (!message) {
		return json({ ok: false, error: 'empty_message' }, { status: 400 });
	}

	const scrubbedMessage = scrubSecrets(message);
	// A note can contain quoted commands. It cannot change modes, drive UI or call tools.
	const reviewOnly =
		body.reviewOnly === true ||
		scrubbedMessage.startsWith('Suggest edits for this note without making changes.');
	const useOsAcp = !reviewOnly && body.useOsAcp === true;
	let editor: EditorContext | undefined;
	const addTurnMessage = (entry: Parameters<typeof hub.addMessage>[0]) =>
		hub.addMessage({
			...entry,
			...(editor ? { projectId: editor.projectId } : {}),
			...(reviewOnly ? { reviewOnly: true } : {}),
			...(useOsAcp ? { localOnly: true } : {})
		});
	if (body.editorContext !== undefined) {
		try {
			editor = checkedSelection(body.editorContext) ?? undefined;
		} catch {
			editor = undefined;
		}
		if (!editor) return json({ ok: false, error: 'editor_context_stale' }, { status: 409 });
		const mute = /^(un)?mute selected audio[.!]?$/i.exec(scrubbedMessage);
		if (!reviewOnly && mute) {
			addTurnMessage({ role: 'operator', text: scrubbedMessage });
			const clip = selectedAudio(editor);
			const muted = !mute[1];
			const action = muted ? 'Mute' : 'Unmute';
			const proposal =
				clip && clip.muted !== muted
					? await executeStudioAction(
							'studio_apply_timeline_edits',
							{
								projectId: editor.projectId,
								expectedRevision: editor.revision,
								edits: [{ clipId: clip.id, muted }]
							},
							{ hub, consent, approvalSource: 'ui', agentId: 'studio-codrive' }
						)
					: null;
			const pendingApproval = proposal?.approvalPrompt;
			let text = 'Attach an audio clip before asking me to change its mute state.';
			if (clip) {
				text = pendingApproval
					? action + ' “' + clip.label + '”? Review the pending change in Co-Drive.'
					: clip.muted === muted
						? 'The selected clip already has that mute state.'
						: proposal?.blockedBy === 'consent_required'
							? 'Enable safe local writes in Co-Drive before requesting edits.'
							: proposal?.blockedBy === 'observe_mode'
								? 'Switch out of Observe mode before requesting edits.'
								: 'The edit was blocked. Check Co-Drive controls.';
			}
			const reply = addTurnMessage({
				role: 'agent',
				text: scrubSecrets(text),
				receiptId: proposal?.receipt?.id
			});
			return json({
				ok: true,
				routed: pendingApproval ? 'editor_approval' : 'local_deterministic',
				message: reply,
				pendingApproval,
				snapshot: hub.getSnapshot()
			});
		}
		const command = reviewOnly ? null : editorCommand(scrubbedMessage, editor);
		if (command) {
			addTurnMessage({ role: 'operator', text: scrubbedMessage });
			const result = await executeStudioAction(command.name, command.args, {
				hub,
				consent,
				approvalSource: 'ui',
				agentId: 'studio-codrive'
			});
			const reply = addTurnMessage({
				role: 'agent',
				text: result.ok
					? scrubSecrets(command.format(result.data))
					: 'Could not complete this request. Check your selected range and try again.',
				receiptId: result.receipt?.id
			});
			return json({
				ok: result.ok,
				routed: 'local_deterministic',
				message: reply,
				receipt: result.receipt,
				snapshot: hub.getSnapshot()
			});
		}
	}

	// 1. Deterministic local router first (instant <1ms, never blocked by turn mutex)
	const local = routeLocalDeterministicCommand(scrubbedMessage);
	if (
		!reviewOnly &&
		local.matched &&
		(local.intent !== 'set_mode' ||
			!editor ||
			/^(?:(?:observe|co-?drive|autopilot) mode|mode (?:observe|co-?drive|autopilot))$/i.test(
				scrubbedMessage
			))
	) {
		addTurnMessage({ role: 'operator', text: scrubbedMessage });
		const t0 = performance.now();
		if (local.intent === 'take_wheel') {
			hub.takeTheWheel(String(local.args.reason ?? 'operator_command'));
		} else if (local.intent === 'resume_wheel') {
			hub.resumeAgentDriving();
		} else if (local.intent === 'set_mode') {
			hub.setMode(local.args.mode as AutonomyMode);
		} else if (local.uiCommand) {
			if (hub.isWheelHeldByOperator()) {
				const msg = addTurnMessage({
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
		const replyMsg = addTurnMessage({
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

	// Single-flight Co-Drive turn mutex (HTTP 409 if an agent turn is already running)
	const maxSteps =
		typeof body.maxToolSteps === 'number' && Number.isFinite(body.maxToolSteps)
			? Math.max(1, Math.min(10, Math.round(body.maxToolSteps)))
			: 5;
	const turnStart = hub.beginTurn({
		agentId: 'studio-codrive',
		maxSteps,
		detail: 'Preparing Co-Drive turn...'
	});
	if (!turnStart.ok) {
		return json(
			{
				ok: false,
				error: 'agent_turn_busy',
				activeTurn: turnStart.activeTurn,
				snapshot: hub.getSnapshot()
			},
			{ status: 409 }
		);
	}

	const { turn, signal } = turnStart;
	addTurnMessage({ role: 'operator', text: scrubbedMessage });

	try {
		// 2. Scoped OS Agent (`agy acp`) if explicitly requested
		if (useOsAcp) {
			hub.updateTurn(turn.turnId, { phase: 'thinking', detail: 'Consulting scoped OS agent (ACP)...' });
			hub.updatePresence({ status: 'thinking', message: 'Consulting scoped OS agent (ACP)...' });
			const acpRes = await runScopedAgyAcpTurn(
				{
					prompt: scrubbedMessage,
					consentGranted: consent.isGranted('os_agent_acp'),
					signal
				},
				{ signal }
			);
			hub.updatePresence({ status: 'idle', message: 'Co-Drive ready' });
			if (acpRes.aborted || signal.aborted) {
				const replyMsg = addTurnMessage({
					role: 'system',
					text: 'Co-Drive turn stopped by operator.'
				});
				hub.finishTurn(turn.turnId);
				return json({
					ok: false,
					aborted: true,
					routed: 'os_acp',
					message: replyMsg,
					snapshot: hub.getSnapshot()
				});
			}
			if (!acpRes.ok || !acpRes.reply?.trim()) {
				const error = acpRes.error ?? 'acp_empty_reply';
				const replyMsg = addTurnMessage({
					role: 'system',
					text: `OS ACP bridge unavailable (${error}).`
				});
				hub.finishTurn(turn.turnId);
				return json({ ok: false, error, message: replyMsg, snapshot: hub.getSnapshot() });
			}
			const replyMsg = addTurnMessage({
				role: 'agent',
				text: scrubSecrets(acpRes.reply),
				toolCalls: acpRes.toolCalls?.map(({ name, ok, summary }) => ({
					name: scrubSecrets(name),
					ok,
					summary: scrubSecrets(summary)
				}))
			});
			hub.finishTurn(turn.turnId);
			return json({ ok: true, routed: 'os_acp', message: replyMsg, snapshot: hub.getSnapshot() });
		}

		// 3. Configured BYOK / Ollama / Offline / External-MCP backend with native multi-step tool loop
		const station =
			typeof body.station === 'string' ? body.station : hub.getSnapshot().telemetry.station;
		const resolveScoped = () =>
			reviewOnly
				? []
				: selectScopedToolsForTurn(scrubbedMessage, listAllStudioActions(), {
						mode: hub.getMode(),
						station: editor ? 'editor' : hub.getSnapshot().telemetry.station || station
					});

		const scopedTools = resolveScoped();
		const lowerMsg = scrubbedMessage.toLowerCase();
		const activeSkills = listActiveCopilotSkills().filter((skill) => {
			const stationMatch = !skill.stationIds?.length || skill.stationIds.includes(station);
			const kwMatch = (skill.keywords ?? []).some((kw) => lowerMsg.includes(kw.toLowerCase()));
			return stationMatch || kwMatch;
		});

		const builtPrompt = buildCoDriveSystemPrompt({
			mode: hub.getMode(),
			scopedTools,
			activeSkills,
			studioContext: collectStudioLiveContext(hub, editor)
		});

		const history = normalizeChatHistory(
			hub
				.getSnapshot()
				.messages.filter((entry) => entry.projectId === editor?.projectId && !entry.reviewOnly),
			14
		);
		hub.updatePresence({ status: 'thinking', message: 'Thinking...' });

		const llm = await runAgenticCoDriveTurn({
			prompt: scrubbedMessage,
			editorRange: editor,
			systemPrompt: builtPrompt,
			history,
			tools: scopedTools.map((t) => ({
				name: t.name,
				description: t.description,
				jsonSchema: t.jsonSchema
			})),
			refreshTools: () =>
				resolveScoped().map((t) => ({
					name: t.name,
					description: t.description,
					jsonSchema: t.jsonSchema
				})),
			executeTool: async (toolName, toolArgs) => {
				const definition = resolveScoped().find((d) => d.name === toolName);
				if (!definition) return { ok: false, actionName: toolName, error: 'tool_outside_active_scope' };
				if (editor && Object.hasOwn(definition.jsonSchema.properties ?? {}, 'projectId')) {
					if (toolArgs.projectId !== undefined && toolArgs.projectId !== editor.projectId)
						return { ok: false, actionName: toolName, error: 'select_the_target_project_first' };
					toolArgs = { ...toolArgs, projectId: editor.projectId };
				}
				const step = hub.recordTurnStepStart(turn.turnId, toolName);
				const t0 = performance.now();
				const res = await executeStudioAction(toolName, toolArgs, {
					hub,
					consent,
					approvalSource: 'ui',
					agentId: 'studio-codrive',
					signal
				});
				const dur = performance.now() - t0;
				if (step) {
					const status = res.ok
						? 'ok'
						: res.blockedBy === 'approval_required'
							? 'blocked'
							: 'failed';
					hub.recordTurnStepEnd(
						turn.turnId,
						step.id,
						status,
						res.receipt?.summary ?? res.error ?? res.blockedBy,
						dur
					);
				}
				if (res.blockedBy === 'approval_required') {
					hub.updateTurn(turn.turnId, {
						phase: 'awaiting_approval',
						detail: `Waiting for operator confirmation on ${toolName}`
					});
				}
				return {
					ok: res.ok,
					actionName: res.actionName,
					data: res.data,
					error: res.error,
					blockedBy: res.blockedBy,
					approvalPrompt: res.approvalPrompt,
					receiptId: res.receipt?.id,
					summary: res.receipt?.summary
				};
			},
			maxToolSteps: maxSteps,
			signal,
			onPhase: (phase, detail) => {
				hub.updateTurn(turn.turnId, { phase, detail });
				hub.updatePresence({
					status: phase === 'calling_tool' ? 'acting' : 'thinking',
					message: detail
				});
			}
		});

		hub.updatePresence({ status: 'idle', message: 'Co-Drive ready' });

		if (llm.aborted) {
			const replyMsg = addTurnMessage({
				role: 'system',
				text: 'Co-Drive turn stopped by operator.'
			});
			hub.finishTurn(turn.turnId);
			return json({
				ok: false,
				aborted: true,
				routed: llm.provider,
				message: replyMsg,
				snapshot: hub.getSnapshot()
			});
		}

		const replyText = llm.ok
			? llm.reply
			: `Provider ${llm.provider} failed (${llm.error ?? 'unknown_error'}). You can still use offline commands like "open timeline" or "skin analog-tape".`;

		const lastReceiptId = [...llm.toolTraces].reverse().find((t) => t.receiptId)?.receiptId;
		const replyMsg = addTurnMessage({
			role: 'agent',
			text: replyText,
			...(lastReceiptId ? { receiptId: lastReceiptId } : {}),
			...(llm.toolTraces.length > 0
				? {
						toolCalls: llm.toolTraces.map((t) => ({
							name: t.name,
							ok: t.ok,
							summary: t.summary
						}))
					}
				: {})
		});

		hub.finishTurn(turn.turnId);
		return json({
			ok: llm.ok,
			routed: llm.provider,
			model: llm.model,
			scopedTools: scopedTools.map((t) => t.name),
			toolTraces: llm.toolTraces,
			...(llm.pendingApproval ? { pendingApproval: llm.pendingApproval } : {}),
			message: replyMsg,
			error: llm.error,
			snapshot: hub.getSnapshot()
		});
	} finally {
		hub.finishTurn(turn.turnId);
	}
};
