#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Open-source hygiene audit: fails CI if any proprietary license headers,
// personal workstation paths, secrets, or missing MIT SPDX headers leak into the repository.

import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([
	'.git',
	'node_modules',
	'.svelte-kit',
	'build',
	'desktop/package',
	'desktop/Open-Creator-Studio',
	'dist',
	'test-results',
	'drizzle'
]);
const BINARY_EXTS = /\.(png|jpe?g|webp|gif|ico|ttf|otf|woff2?|mp4|m4a|wav|mp3|db|sqlite|dmg|so|dylib|bin|exe|zip|gz)$/iu;

const SPDX_REQUIRED_PREFIXES = ['src/', 'packages/', 'mcp/', 'scripts/', 'tests/', 'e2e/', 'desktop/'];
const SPDX_REQUIRED_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.svelte', '.glsl', '.sh', '.py', '.ps1']);

const FORBIDDEN_PATTERNS = [
	{ name: 'proprietary_spdx', re: /LicenseRef-Nexartis-Proprietary/u },
	{
		name: 'personal_home_path',
		re: new RegExp(`/${['h', 'o', 'm', 'e'].join('')}/${['t', 'o', 'n', 'y'].join('')}\\b`, 'u')
	},
	{ name: 'personal_macos_path', re: /\/Users\/[A-Za-z0-9._-]+\//u },
	{
		name: 'private_repo_ref',
		re: /\b(dj-squircle-studio|djsquircle|solunaria|deep-archive-universe|aimvc-omarchy)\b/iu
	},
	{ name: 'private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
	{ name: 'stripe_secret', re: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}/u },
	{ name: 'anthropic_secret', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/u },
	{ name: 'openai_secret', re: /\bsk-proj-[A-Za-z0-9_-]{20,}/u },
	{ name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/u },
	{ name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/u }
];

const violations = [];

function walk(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		const rel = relative(ROOT, full).replace(/\\/gu, '/');
		// The gitignored workspace index can contain snippets from unrelated repositories.
		if (entry.isDirectory() && rel === '.codesearch.db') continue;
		if (IGNORE_DIRS.has(entry.name) || IGNORE_DIRS.has(rel)) continue;
		if (entry.isDirectory()) {
			walk(full);
			continue;
		}
		if (
			BINARY_EXTS.test(entry.name) ||
			rel === 'pnpm-lock.yaml' ||
			rel === 'scripts/audit-open-source.mjs'
		) {
			continue;
		}
		const content = readFileSync(full, 'utf8');
		for (const rule of FORBIDDEN_PATTERNS) {
			if (rule.re.test(content)) {
				violations.push({ file: rel, rule: rule.name });
			}
		}

		const ext = extname(entry.name).toLowerCase();
		if (SPDX_REQUIRED_EXTS.has(ext) && SPDX_REQUIRED_PREFIXES.some((p) => rel.startsWith(p))) {
			const headerWindow = content.split(/\r?\n/u).slice(0, 5).join('\n');
			if (!headerWindow.includes('SPDX-License-Identifier: MIT')) {
				violations.push({ file: rel, rule: 'missing_mit_spdx_header' });
			}
		}
	}
}

walk(ROOT);

if (violations.length > 0) {
	console.error('❌ Open-source audit failed:');
	for (const v of violations) {
		console.error(`  - [${v.rule}] ${v.file}`);
	}
	process.exit(1);
}

console.log('✓ Open-source audit passed (MIT SPDX verified, zero secrets or personal paths).');
