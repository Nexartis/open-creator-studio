// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(['scripts/package-linux.mjs', 'scripts/desktop-installer.mjs', 'packaging/arch/PKGBUILD'])(
	'keeps the installed identity discoverable under the previous name in %s',
	(file) => {
		const source = readFileSync(file, 'utf8');
		const desktop = source.slice(source.indexOf('[Desktop Entry]'));
		expect(desktop).toMatch(/^Name=Human Creativity Studio$/m);
		expect(desktop).toContain('Keywords=Open Creator Studio;');
		expect(desktop).toContain('StartupWMClass=Open-Creator-Studio');
		expect(desktop).toMatch(/^Exec=.* %u$/m);
		expect(source).toContain('open-creator-studio');
	}
);

it('keeps the macOS upgrade path and bundle identity when changing the display name', () => {
	const script = readFileSync('packaging/macos/build-dmg.sh', 'utf8');
	expect(script).toContain('APP_DISPLAY_NAME="Human Creativity Studio"');
	expect(script).toContain(`CFBundleDisplayName -string "\${APP_DISPLAY_NAME}"`);
	expect(script).toContain('APP_BUNDLE_NAME="Open Creator Studio"');
	expect(script).toContain(`APP_BUNDLE="\${DIST_DIR}/\${APP_BUNDLE_NAME}.app"`);
	expect(script).toContain(`CFBundleName -string "\${APP_BUNDLE_NAME}"`);
	expect(script).toContain(`BUNDLE_ID="\${BUNDLE_ID:-org.opencreatorstudio.app}"`);
	expect(script).toContain(`CFBundleIdentifier -string "\${BUNDLE_ID}"`);
});

it('updates Windows shortcut descriptions while keeping existing shortcuts and profiles', () => {
	const script = readFileSync('scripts/package-windows.mjs', 'utf8');
	expect(script).toContain('$StartShortcut.Description = "Human Creativity Studio"');
	expect(script).toContain('$DesktopLink.Description = "Human Creativity Studio"');
	// Both shortcut targets must keep the filenames used by uninstall.
	expect(script.match(/Open Creator Studio\.lnk/g)).toHaveLength(4);
	expect(script).toContain('Programs\\\\Open Creator Studio"');
	const launcher = readFileSync('packaging/windows/open-creator-studio.ps1', 'utf8');
	expect(launcher).toContain('Starting Human Creativity Studio');
	expect(launcher).toContain('"Open Creator Studio\\data"');
	expect(launcher).toContain('"Open Creator Studio\\env"');
});
