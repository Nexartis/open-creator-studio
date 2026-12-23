// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/toolbox/+server';
import { CREATIVE_STUDIO_ACTIONS } from '$lib/server/actions/creative-actions';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { generateSystemSpeech, selectSpeechVoices, systemSpeechSchema } from '$lib/server/system-speech';

function speechRequest(args: Record<string, unknown>) {
	return POST({
		request: new Request('http://127.0.0.1/api/toolbox', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'generate_system_speech', ...args })
		})
	} as Parameters<typeof POST>[0]);
}

describe('local system speech', () => {
	it('rejects injected output and script arguments at the HTTP boundary', async () => {
		const request = { projectId: 'test', sceneId: 'scene', lines: ['Narration'] };
		expect((await speechRequest({ ...request, outputPath: '/tmp/other.wav' })).status).toBe(400);
		expect((await speechRequest({ ...request, lines: ['[[rate 60]]'] })).status).toBe(400);
	});
	it('uses ordinary local-generation consent and accepts plain lines only', () => {
		const action = CREATIVE_STUDIO_ACTIONS.find((a) => a.name === 'studio_generate_system_speech');
		expect(action).toMatchObject({
			mutates: true,
			authorityTier: 'codrive_safe',
			requiredConsent: 'safe_local_writes'
		});
		const cue = { projectId: 'project', sceneId: 'scene', lines: ['First line.', 'Second line.'] };
		expect(systemSpeechSchema.parse(cue).rate).toBe(170);
		for (const patch of [
			{ lines: [] },
			{ lines: Array(13).fill('One') },
			{ lines: ['a'.repeat(201)] },
			{ lines: ['  '] },
			{ lines: ['[[slnc 5000]]'] },
			{ lines: ['a\nb'] },
			{ lines: ['bad\0text'] },
			{ rate: 300 },
			{ voice: '-f' },
			{ filename: '/tmp/script.txt' }
		]) {
			expect(systemSpeechSchema.safeParse({ ...cue, ...patch }).success).toBe(false);
		}
	});
	it('selects two distinct installed speakers and supports single-voice systems', () => {
		expect(
			selectSpeechVoices('Moira en_IE # Hello\nSamantha    en_US # Hello\nDaniel en_GB # Hello')
		).toEqual(['Samantha', 'Daniel']);
		expect(selectSpeechVoices('Trino es_ES # Hola\nFred en_US # Hello\nFred en_US # Hello')).toEqual([
			'Fred'
		]);
		expect(selectSpeechVoices('-o en_GB # option\n')).toEqual([]);
	});
	it.runIf(process.platform === 'darwin' && process.env.OCS_TEST_SYSTEM_SPEECH === '1')(
		'writes verified local speech with no intermediate files',
		async () => {
			const root = mkdtempSync(join(tmpdir(), 'ocs-system-speech-'));
			resetStudioStoreSingleton();
			vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', join(root, 'media'));
			vi.stubEnv('OPEN_CREATOR_DATA_DIR', join(root, 'data'));
			try {
				const store = getStudioStore();
				const project = store.createProject({ title: 'Dialogue', category: 'short-film' });
				const args = {
					projectId: project.id,
					sceneId: project.scenes[0].id,
					lines: ['Where are we headed?', 'Towards the sunrise.']
				};
				await expect(generateSystemSpeech({ ...args, sceneId: 'other' })).rejects.toThrow('scene_not_found');
				const response = await speechRequest(args);
				expect(response.status).toBe(200);
				const { asset } = await response.json();
				expect(asset.meta.lineCount).toBe(2);
				expect(new Set(asset.meta.voices).size).toBe(asset.meta.voices.length);
				expect(asset.kind).toBe('voice');
				expect(asset.durationSeconds).toBeGreaterThan(0.5);
				expect(store.getLocalAsset(asset.id)?.sha256).toEqual(asset.sha256);
				expect(readdirSync(dirname(asset.outputPath))).toHaveLength(1);
				const wav = execFileSync('ffmpeg', ['-v', 'error', '-i', asset.outputPath, '-f', 's16le', '-'], {
					maxBuffer: 4000000
				});
				expect(wav.some((byte) => byte !== 0)).toBe(true);
				const solo = await generateSystemSpeech({ ...args, lines: ['Just one line.'] });
				expect(solo.durationSeconds).toBeGreaterThan(0.2);
				expect(solo.meta.voices).toHaveLength(1);
				await expect(generateSystemSpeech(args, AbortSignal.abort())).rejects.toThrow();
				expect(readdirSync(dirname(asset.outputPath))).toHaveLength(2);
			} finally {
				resetStudioStoreSingleton();
				vi.unstubAllEnvs();
				rmSync(root, { recursive: true, force: true });
			}
		},
		60000
	);
});
