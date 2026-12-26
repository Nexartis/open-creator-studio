// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
import { BRIEF_BYTE_LIMIT, readLocalBrief } from '$lib/studio/local-project-brief';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';

const opener = {
	schema: 'ch01.production-brief/v1',
	channel: 'CH01',
	cut: 'open',
	name: 'Example',
	seconds: 6,
	product: 'series',
	brief: 'Private rehearsal text',
	disclosure: 'Private disclosure text',
	purpose: 'local rehearsal',
	approval: 'required',
	upload: false
};

const blob = (changes = {}) => new Blob([JSON.stringify({ ...opener, ...changes })]);

describe('local sponsor brief', () => {
	it.each([
		['wish', 'wish', 6],
		['open', 'series', 6],
		['close', 'series', 15]
	])('reduces %s to a template key only', async (cut, product, seconds) => {
		expect(await readLocalBrief(blob({ cut, product, seconds }))).toBe(cut);
	});

	it.each([
		{ cut: 'wish' },
		{ cut: 'close' },
		{ cut: 'other' },
		{ channel: 'CH02' },
		{ schema: 'ch01.production-brief/v2' },
		{ product: 'wish' },
		{ seconds: '6' },
		{ seconds: 15 },
		{ name: ' ' },
		{ approval: 'already granted' },
		{ upload: true },
		{ purpose: 'order' },
		{ recipient: 'anyone' },
		{ disclosure: undefined },
		{ master: {} },
		{ brief: 'a'.repeat(2049) }
	])('refuses unsupported data %j', async (change) => {
		expect(await readLocalBrief(blob(change))).toBeNull();
	});

	it('handles malformed bytes and read failures and bounds the read before decoding', async () => {
		for (const input of [new Blob(), new Blob(['{']), new Blob([Uint8Array.of(255)]), new Blob(['null'])]) {
			expect(await readLocalBrief(input)).toBeNull();
		}
		class Unreadable extends Blob {
			reads = 0;
			override async arrayBuffer(): Promise<ArrayBuffer> {
				this.reads++;
				throw new Error('Device disconnected');
			}
		}
		const file = new Unreadable(['x']);
		expect(await readLocalBrief(file)).toBeNull();
		expect(file.reads).toBe(1);
		const oversize = new Unreadable([new Uint8Array(BRIEF_BYTE_LIMIT + 1)]);
		expect(await readLocalBrief(oversize)).toBeNull();
		expect(oversize.reads).toBe(0);
	});

	it('keeps native and web labels aligned while preserving technical identities', () => {
		expect(STUDIO_DISPLAY_NAME).toBe('Human Creativity Studio');
		expect(readFileSync('src/app.html', 'utf8')).toContain(`<title>${STUDIO_DISPLAY_NAME}</title>`);
		expect(readFileSync('desktop/main.ts', 'utf8')).toContain(`title: '${STUDIO_DISPLAY_NAME}'`);
		expect(STUDIO_AGENT_IDENTITY).toMatchObject({
			id: 'vela',
			appId: 'open-creator-studio',
			mcpServerName: 'open-creator-studio',
			legacyAgentIds: ['co-drive', 'studio-codrive']
		});
	});
});
