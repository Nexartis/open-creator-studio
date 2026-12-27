// SPDX-License-Identifier: MIT
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runScopedAgyAcpTurn } from '$lib/server/agent-os/omarchy-bridge';

describe.runIf(process.platform === 'linux')('scoped ACP permission frames', () => {
	afterEach(() => vi.unstubAllEnvs());

	function turn(cancel = false) {
		const cwd = process.env.OPEN_CREATOR_DATA_DIR!;
		mkdirSync(cwd, { recursive: true });
		const fake = (name: string, body: string) =>
			writeFileSync(join(cwd, name), `#!${process.execPath}\n${body}`, { mode: 0o700 });
		fake('which', "if (process.argv[2] === 'agy') console.log(process.env.PATH + '/agy');");
		fake(
			'agy',
			`
			if (process.argv[2] === '--version') process.exit(0);
			const permission = (id, options, name='studio_list_projects', rawInput={}) =>
				console.log(JSON.stringify({id, method:'session/request_permission', params:{toolCall:{name,rawInput},options}}));
			const allow = {optionId:'one-use.71',kind:'allow_once'};
			const reject = {optionId:'reject.4',kind:'reject_once'};
			const always = {optionId:'forever',kind:'allow_always'};
			const answers = [];
			require('node:readline').createInterface({input:process.stdin}).on('line',line => {
				const m = JSON.parse(line);
				if (m.method === 'session/prompt') {
					if (${cancel}) {
						console.log(JSON.stringify({id:2,result:{stopReason:'cancelled'}}));
						return;
					}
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
						console.log(JSON.stringify({id:24+index, method:'session/request_permission',
							params:{toolCall,toolName:'studio_list_projects',options:[allow,reject]}}));
					}
				}
				if (m.result) {
					answers.push([m.id,m.result.outcome]);
					if (answers.length===19) console.log(JSON.stringify({id:2,result:{text:JSON.stringify(answers)}}));
				}
			});
		`
		);
		vi.stubEnv('PATH', cwd);
		return runScopedAgyAcpTurn({ prompt: 'test', consentGranted: true, cwd, timeoutMs: 5000 });
	}

	it('uses the offered one-time option, preserves refusal and cancels ambiguous offers', async () => {
		const result = await turn();
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.reply!)).toEqual([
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
		expect(await turn(true)).toMatchObject({ ok: false, aborted: true, error: 'acp_aborted' });
	});
});
