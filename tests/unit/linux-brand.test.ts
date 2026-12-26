// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(['scripts/package-linux.mjs', 'scripts/desktop-installer.mjs', 'packaging/arch/PKGBUILD'])(
	'keeps the installed identity discoverable under the previous name in %s',
	(file) => {
		const source = readFileSync(file, 'utf8');
		const desktop = source.slice(source.indexOf('[Desktop Entry]'));
		expect(desktop).toContain('Name=Human Creativity Studio\n');
		expect(desktop).toContain('Keywords=Open Creator Studio;');
		expect(desktop).toContain('StartupWMClass=Open-Creator-Studio');
		expect(desktop).toMatch(/^Exec=.* %u$/m);
		expect(source).toContain('open-creator-studio');
	}
);
