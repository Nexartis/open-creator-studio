// SPDX-License-Identifier: MIT
// Single source of truth for the Open Creator Studio package version.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function loadStudioVersion(): string {
	const runtimeRoot = process.env.OPEN_CREATOR_RUNTIME_ROOT?.trim();
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(runtimeRoot ? [join(runtimeRoot, 'package.json')] : []),
		resolve(moduleDir, '..', '..', '..', 'package.json'),
		resolve(process.cwd(), 'package.json')
	];
	for (const p of candidates) {
		if (!existsSync(p)) continue;
		try {
			const pkg = JSON.parse(readFileSync(p, 'utf8')) as { version?: string; name?: string };
			if (typeof pkg.version === 'string' && pkg.version.trim()) {
				return pkg.version.trim();
			}
		} catch {
			// try next candidate
		}
	}
	return '0.1.0';
}

export const STUDIO_VERSION: string = loadStudioVersion();
