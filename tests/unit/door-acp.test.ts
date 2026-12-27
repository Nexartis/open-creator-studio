// SPDX-License-Identifier: MIT
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runScopedAgyAcpTurn } from '$lib/server/agent-os/omarchy-bridge';
import * as backend from '$lib/server/agent-os/agent-backend';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { POST } from '../../src/routes/api/local/agent-os/chat/+server';

describe.runIf(process.platform === 'linux')('scoped ACP turns', () => {
	afterEach(() => vi.unstubAllEnvs());

	function usePeer(mode: string) {
		const cwd = process.env.OPEN_CREATOR_DATA_DIR!;
		mkdirSync(cwd, { recursive: true });
		const fake = (name: string, body: string) =>
			writeFileSync(join(cwd, name), `#!${process.execPath}\n${body}`, { mode: 0o700 });
		fake('which', "if (process.argv[2] === 'agy') console.log(process.env.PATH + '/agy');");
		fake(
			'agy',
			`
			if (process.argv[2] === '--version') process.exit(0);
			const assert = require('node:assert/strict');
			const mode = ${JSON.stringify(mode)};
			const emit = row => console.log(JSON.stringify({jsonrpc:'2.0',...row}));
			const sessionId = 'session-K';
			const update = (update, session = sessionId) =>
				emit({method:'session/update',params:{sessionId:session,update}});
			const text = text => ({type:'text',text});
			const chunk = value => update({sessionUpdate:'agent_message_chunk',content:text(value)});
			const end = (stopReason='end_turn') => emit({id:'turn',result:{stopReason}});
			const permission = (id, options, name='studio_list_projects', rawInput={}, session=sessionId) =>
				emit({id,method:'session/request_permission',params:{sessionId:session,toolCall:{name,rawInput},options}});
			const allow = {optionId:'one-use.71',kind:'allow_once'};
			const reject = {optionId:'reject.4',kind:'reject_once'};
			const always = {optionId:'forever',kind:'allow_always'};
			const answers = [];
			let phase = 'initialize';
			require('node:readline').createInterface({input:process.stdin}).on('line',line => {
				const m = JSON.parse(line);
				assert.equal(m.jsonrpc,'2.0');
				if (m.method) assert.equal(m.method,phase);
				if (m.method === 'initialize') {
					assert.equal(m.id,1);
					assert.deepEqual(m.params,{protocolVersion:1,clientCapabilities:{}});
					phase='waiting';
					if (mode==='init-error') return emit({id:1,error:{code:-32602,message:'bad version'}});
					if (mode==='permissions') permission(8,[allow]);
					return setImmediate(()=>{
						phase='session/new';
						emit({id:1,result:{protocolVersion:mode==='version'?2:1,agentCapabilities:{},authMethods:[]}});
					});
				}
				if (m.method === 'session/new') {
					assert.equal(m.id,2);
					assert.deepEqual(m.params,{cwd:process.cwd(),mcpServers:[]});
					phase='waiting';
					return setImmediate(()=>{
						phase='session/prompt';
						emit({id:2,result:{sessionId:mode==='session'?' ':sessionId}});
					});
				}
				if (m.method === 'session/prompt') {
					assert.equal(m.id,'turn');
					assert.deepEqual(m.params,{sessionId,prompt:[text(mode==='chat'?'Inspect /synthetic/private-cut':'test')]});
					phase='responding';
					if (mode==='empty') return end();
					if (mode!=='permissions') {
						update({sessionUpdate:'agent_message_chunk',content:text('other')},'another-session');
						update({sessionUpdate:'agent_thought_chunk',content:text('private')});
						chunk('Preview ');
						if (mode==='cancel') return end('cancelled');
						if (mode==='close') return process.stdin.destroy();
						if (mode==='timeout') return;
						if (mode==='missing') return emit({id:'turn',result:{text:'success'}});
						if (mode==='incomplete') return end('max_tokens');
						if (mode==='error') return emit({id:'turn',error:{code:-32603,message:'unavailable'}});
						emit({id:2,result:{stopReason:'end_turn'}});
						update({sessionUpdate:'tool_call',toolCallId:'P',title:'Preview /synthetic/private-cut',status:'pending'});
						if (mode==='pending') return end();
						update({sessionUpdate:'tool_call_update',toolCallId:'P',status:'completed',
							content:[{type:'content',content:text('Synthetic preview')}]});
						chunk('requested.');
						return end();
					}
					permission(9,[allow],'studio_list_projects',{},'another-session');
					permission(10,[always,reject,allow]);
					permission(11,[allow,reject],'bash');
					permission(12,[always]);
					permission(13,[allow,{...reject,optionId:allow.optionId}]);
					permission(14,[allow,reject],'read_file',{path:'.env.development'});
					permission(15,[allow,{...allow,optionId:'other'}]);
					permission(16,[allow,reject],'studio_list_projects',null);
					permission(17,[allow,reject],'read_file',{});
					permission(18,[allow,reject],'read_file',{path:null});
					permission(19,[allow,reject],'read_file',{path:'nonexistent'});
					permission(20,[allow,reject],'read_file',{path:'agy'});
					permission(21,[allow,reject],'list_dir',{directory:'.'});
					permission(22,[allow,reject],'grep_search',{SearchPath:' '});
					permission(23,[allow,reject],'find_by_name',{path:123});
					for (const [index,toolCall] of [undefined, null, [], 'studio_list_projects', {}].entries()) {
						emit({id:24+index, method:'session/request_permission',
							params:{sessionId,toolCall,toolName:'studio_list_projects',options:[allow,reject]}});
					}
				}
				if (m.result) {
					answers.push([m.id,m.result.outcome]);
					if (answers.length===21) { chunk(JSON.stringify(answers)); end(); }
				}
			});
		`
		);
		vi.stubEnv('PATH', cwd);
		return cwd;
	}

	function turn(mode = 'permissions') {
		return runScopedAgyAcpTurn({ prompt: 'test', consentGranted: true, cwd: usePeer(mode), timeoutMs: 2000 });
	}

	it('uses the offered one-time option, preserves refusal and cancels ambiguous offers', async () => {
		const result = await turn();
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.reply!)).toEqual([
			[8, { outcome: 'cancelled' }],
			[9, { outcome: 'cancelled' }],
			[10, { outcome: 'selected', optionId: 'one-use.71' }],
			[11, { outcome: 'selected', optionId: 'reject.4' }],
			[12, { outcome: 'cancelled' }],
			[13, { outcome: 'cancelled' }],
			[14, { outcome: 'selected', optionId: 'reject.4' }],
			[15, { outcome: 'cancelled' }],
			...[16, 17, 18, 19].map((id) => [id, { outcome: 'selected', optionId: 'reject.4' }]),
			[20, { outcome: 'selected', optionId: 'one-use.71' }],
			[21, { outcome: 'selected', optionId: 'one-use.71' }],
			...[22, 23, 24, 25, 26, 27, 28].map((id) => [id, { outcome: 'selected', optionId: 'reject.4' }])
		]);
	});

	it('handles cancellation as terminal even with a normal JSON-RPC result', async () => {
		expect(await turn('cancel')).toMatchObject({ ok: false, aborted: true, error: 'acp_aborted' });
	});

	it.each([
		['init-error', '{"code":-32602}'],
		['version', 'acp_incompatible_protocol'],
		['session', 'acp_invalid_session'],
		['error', '{"code":-32603}'],
		['missing', 'acp_incomplete_turn'],
		['incomplete', 'acp_incomplete_turn'],
		['pending', 'acp_incomplete_tool'],
		['empty', 'acp_empty_reply'],
		['close', 'acp_closed_before_reply'],
		['timeout', 'acp_timeout']
	])('rejects %s without returning partial work as a reply', async (mode, error) => {
		const result = await turn(mode);
		expect(result).toMatchObject({ ok: false, error });
		expect(result.reply).toBeUndefined();
	});

	async function ask(message: string, useOsAcp = false) {
		const origin = 'http://127.0.0.1:5185';
		const request = new Request(origin + '/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin, host: '127.0.0.1:5185' },
			body: JSON.stringify({ message, useOsAcp })
		});
		const response = await POST({ request, url: new URL(request.url) } as Parameters<typeof POST>[0]);
		return response.json();
	}

	it('shows ACP text and tools locally and excludes both sides of the turn from later provider input', async () => {
		usePeer('chat');
		const { consent, hub } = resetAgentOsSingletons();
		consent.setConsent('os_agent_acp', true, 'test');
		const provider = vi.spyOn(backend, 'runAgenticCoDriveTurn').mockResolvedValue({
			ok: true,
			provider: 'local-offline',
			model: 'fixture',
			reply: 'Next reply',
			toolTraces: []
		});
		try {
			const prompt = 'Inspect /synthetic/private-cut';
			const response = await ask(prompt, true);
			expect(response).toMatchObject({
				ok: true,
				routed: 'os_acp',
				message: {
					localOnly: true,
					text: 'Preview requested.',
					toolCalls: [{ name: 'Preview /synthetic/private-cut', ok: true, summary: 'Synthetic preview' }]
				}
			});
			expect(hub.getSnapshot().messages).toMatchObject([
				{ role: 'operator', text: prompt, localOnly: true },
				{ role: 'agent', text: 'Preview requested.', localOnly: true }
			]);
			expect(provider).not.toHaveBeenCalled();
			expect((await ask('Next question')).ok).toBe(true);
			expect(provider).toHaveBeenCalledTimes(1);
			const [{ history, systemPrompt }] = provider.mock.calls[0];
			expect(history).toEqual([{ role: 'user', content: 'Next question' }]);
			expect(JSON.stringify(systemPrompt)).not.toMatch(/private-cut|Preview requested|Synthetic preview/);
		} finally {
			provider.mockRestore();
			resetAgentOsSingletons();
		}
	});
});
