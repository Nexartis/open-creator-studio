// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { saveCubiSite } from '../../scripts/studio-site-config.mjs';

let profile: string;
let file: string;
const url = 'https://creator.example/workspace';
const key = 'OPEN_CREATOR_STUDIO_CUBI_URL';
beforeEach(() => {
	profile = mkdtempSync(join(tmpdir(), 'Studio settings '));
	file = join(profile, 'env');
});
afterEach(() => rmSync(profile, { recursive: true, force: true }));

it('updates only the pairing in a Windows UTF-8 profile through the packaged CLI', () => {
	const prefix = '\uFEFF# Studio\r\nTHEME="étoile"\r\n\r\n';
	writeFileSync(file, prefix + key + '=old\r\n' + key + '=duplicate\r\nKEEP="yes"');
	for (let i = 0; i < 2; i++) {
		execFileSync(process.execPath, ['scripts/studio-site-config.mjs', profile, url]);
		expect(readFileSync(file, 'utf8')).toBe(prefix + 'KEEP="yes"\r\n' + key + '="' + url + '"\r\n');
	}
	expect(readdirSync(profile)).toEqual(['env']);
});

it('runs from a directory alias and keeps BOM-less UTF-8 readable on Windows', () => {
	const source = join(profile, 'source');
	const alias = join(profile, 'alias');
	mkdirSync(source);
	copyFileSync('scripts/studio-site-config.mjs', join(source, 'studio-site-config.mjs'));
	symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
	const entry = join(alias, 'studio-site-config.mjs');
	const settings = 'LABEL="café"\r\n';
	writeFileSync(file, settings);
	execFileSync(process.execPath, [entry, profile, url]);
	expect(readFileSync(file, 'utf8')).toBe(settings + key + '="' + url + '"\r\n');
	const launcher = readFileSync('packaging/windows/open-creator-studio.ps1', 'utf8');
	expect(launcher).toContain('Get-Content -LiteralPath $EnvFile -Encoding UTF8');
});

it('creates one local pairing without exposing the profile to other users on POSIX', () => {
	saveCubiSite(profile, 'http://[::1]:5185');
	expect(readFileSync(file, 'utf8').trim()).toBe(key + '="http://[::1]:5185"');
	if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
});

it('preserves a profile it cannot decode', () => {
	const before = Buffer.from([0xff, 0xfe, 0x61, 0]);
	writeFileSync(file, before);
	expect(() => saveCubiSite(profile, url)).toThrow();
	expect(readFileSync(file)).toEqual(before);
});

it.each(['http://creator.example', 'https://creator.example/\nNEXT=value', 'https://creator.example/?q=a'])(
	'leaves existing settings intact on invalid input',
	(value) => {
		writeFileSync(file, 'KEEP="yes"\n');
		expect(() => saveCubiSite(profile, value)).toThrow();
		expect(readFileSync(file, 'utf8')).toBe('KEEP="yes"\n');
	}
);

it('leaves pairing optional in every copyable quick start', () => {
	for (const path of ['README.md', 'site/index.html', '.github/workflows/release.yml']) {
		expect(readFileSync(path, 'utf8'), path).not.toMatch(/-{1,2}cubi-?url\s+https:\/\/your-cubi-domain\.example/i);
	}
	const packaging = readFileSync('scripts/package-windows.mjs', 'utf8');
	expect(packaging).toContain("join(stageRoot, 'studio-site-config.mjs')");
	expect(packaging).toContain('& $Node (Join-Path $SrcDir "studio-site-config.mjs") $ConfigDir $CubiUrl');
	expect(packaging).not.toContain('Set-Content -Path (Join-Path $ConfigDir "env")');
});

it('does not discard settings separated by unsupported line endings', () => {
	const original = key + '=old\rKEEP=ok\r';
	writeFileSync(file, original);
	expect(() => saveCubiSite(profile, url)).toThrow(/line endings/);
	expect(readFileSync(file, 'utf8')).toBe(original);
});

it.runIf(process.platform !== 'win32')('round-trips BOM and CRLF profiles through each Bash launcher reader', () => {
	for (const script of ['scripts/desktop-installer.mjs', 'scripts/package-linux.mjs', 'packaging/arch/PKGBUILD', 'packaging/macos/build-dmg.sh']) {
		const source = readFileSync(script, 'utf8');
		const start = source.indexOf('  while IFS= read -r line');
		const end = source.indexOf('\nfi', start);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		// Decode the escapes in the shell fragments embedded in JavaScript templates.
		const block = source.slice(start, end);
		const reader = script.endsWith('.mjs') ? block.replace(/\\([\\$])/g, '$1') : block;
		for (const initial of ['\uFEFF' + key + '=old\r\n', '\uFEFFKEEP="café"\r\n']) {
			writeFileSync(file, initial);
			saveCubiSite(profile, url);
			const output = execFileSync('bash', ['--noprofile', '--norc', '-eu', '-c', reader + '\nprintf %s "$OPEN_CREATOR_STUDIO_CUBI_URL"'], {
				env: { ENV_FILE: file, HOME: profile, PATH: process.env.PATH },
				encoding: 'utf8'
			});
			expect(output, script).toBe(url);
		}
	}
});

it('keeps a full profile intact when adding the URL would exceed the desktop limit', () => {
	const original = '#' + 'a'.repeat(65533);
	writeFileSync(file, original);
	expect(() => saveCubiSite(profile, url)).toThrow(/64 KiB/);
	expect(readFileSync(file, 'utf8')).toBe(original);
});
