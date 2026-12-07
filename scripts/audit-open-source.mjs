#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Open-source hygiene audit: fails CI if any proprietary license headers,
// personal workstation paths, or private lore/secrets leak into the repository.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const IGNORE_DIRS = new Set(['.git', 'node_modules', '.svelte-kit', 'build', 'desktop/package', 'desktop/Open-Creator-Studio', 'dist', 'test-results']);
const BINARY_EXTS = /\.(png|jpe?g|webp|gif|ico|ttf|otf|woff2?|mp4|m4a|wav|mp3|db|sqlite|dmg|so|dylib|bin|exe)$/iu;

const FORBIDDEN_PATTERNS = [
	{ name: 'proprietary_spdx', re: /LicenseRef-Nexartis-Proprietary/u },
	{ name: 'personal_home_path', re: /\/home\/tony\b/u },
	{ name: 'private_lore', re: /\b(dj-squircle-studio|djsquircle|solunaria|aethrmusik|deep-archive-universe)\b/iu },
	{ name: 'private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
	{ name: 'stripe_live_secret', re: /\bsk_live_[A-Za-z0-9]{16,}/u }
];

const violations = [];

function walk(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		const rel = relative(ROOT, full);
		if (IGNORE_DIRS.has(entry.name) || IGNORE_DIRS.has(rel)) continue;
		if (entry.isDirectory()) {
			walk(full);
			continue;
		}
		if (BINARY_EXTS.test(entry.name) || rel === 'pnpm-lock.yaml' || rel === 'scripts/audit-open-source.mjs') {
			continue;
		}
		const content = readFileSync(full, 'utf8');
		for (const rule of FORBIDDEN_PATTERNS) {
			if (rule.re.test(content)) {
				violations.push({ file: rel, rule: rule.name });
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

console.log('✓ Open-source audit passed (MIT clean, zero proprietary headers or personal paths).');
