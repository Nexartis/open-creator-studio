// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import { expect, it } from 'vitest';

const text = (file: string) => readFileSync(file, 'utf8');

it('keeps the app and MCP identifiers stable across the display rename', () => {
	expect(STUDIO_AGENT_IDENTITY).toMatchObject({
		appId: 'open-creator-studio',
		mcpServerName: 'open-creator-studio',
		id: 'vela',
		fullName: 'Vela — Human Creativity Studio'
	});
	expect(JSON.parse(text('package.json')).name).toBe(STUDIO_AGENT_IDENTITY.appId);
});

it('uses the current product name at public entry points', () => {
	for (const file of [
		'README.md', 'ROADMAP.md', 'AGENTS.md', 'ARCHITECTURE.md', 'CONTRIBUTING.md',
		'docs/GETTING_STARTED.md', 'docs/AI_AGENT_INSTALL_PROMPT.md', 'docs/MCP_AND_AGENTS.md',
		'docs/SPONSOR_BRIEFS.md', 'site/index.html'
	]) {
		expect(text(file), file).toContain('Human Creativity Studio');
	}
	for (const kind of ['plugin', 'preset', 'skin']) {
		const schema = JSON.parse(text(`schemas/${kind}.schema.json`));
		expect(schema.title).toMatch(/^Human Creativity Studio /);
	}
});

it('documents a matching package for each desktop target', () => {
	for (const archive of ['linux-arm64.tar.gz', 'linux-x64.tar.gz', 'macos-arm64.dmg', 'win32-x64.zip']) {
		const asset = `open-creator-studio-${archive}`;
		for (const file of ['README.md', 'docs/GETTING_STARTED.md', 'docs/AI_AGENT_INSTALL_PROMPT.md', 'site/index.html']) {
			expect(text(file), file).toContain(asset);
		}
	}
});
