// SPDX-License-Identifier: MIT
// Source and packaged installers use the same profile update.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Match the desktop profile reader so an edit cannot make its own profile unreadable.
const maxProfileBytes = 64 * 1024;

function checkSite(value) {
	const parsed = typeof value === 'string' ? URL.parse(value) : null;
	const local = parsed?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
	if (!parsed || (!local && parsed.protocol !== 'https:') || parsed.username || parsed.password ||
		!/^https?:\/\//u.test(value) || /[\s"'`\\$;?#]/u.test(value)) {
		throw new Error('Use an HTTPS Creator site or loopback HTTP URL without credentials, query or fragment.');
	}
}

export function saveCubiSite(configDir, value) {
	checkSite(value);
	mkdirSync(configDir, { recursive: true, mode: 0o700 });
	if (!lstatSync(configDir).isDirectory()) throw new Error('Expected a Studio settings directory.');
	if (process.platform !== 'win32') chmodSync(configDir, 0o700);
	const file = join(configDir, 'env');
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (info && (!info.isFile() || (process.getuid && info.uid !== process.getuid()))) {
		throw new Error('Expected an owned, regular Studio settings file.');
	}
	if (info && info.size > maxProfileBytes) throw new Error('Studio profile exceeds 64 KiB.');
	const bytes = info ? readFileSync(file) : Buffer.alloc(0);
	// Refuse an incompatible encoding instead of silently rewriting other settings.
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	if (/\r(?!\n)/u.test(text)) throw new Error('Unsupported Studio settings line endings.');
	if (text.includes('\0')) throw new Error('Expected UTF-8 Studio settings.');
	const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\uFEFF' : '';
	const newline = text.match(/\r?\n/u)?.[0] ?? (process.platform === 'win32' ? '\r\n' : '\n');
	const retained = text.split(/(?<=\n)/u).filter((line) => !/^\s*OPEN_CREATOR_STUDIO_CUBI_URL\s*=/iu.test(line)).join('');
	const separator = retained && !retained.endsWith('\n') ? newline : '';
	const next = bom + retained + separator + 'OPEN_CREATOR_STUDIO_CUBI_URL="' + value + '"' + newline;
	if (Buffer.byteLength(next) > maxProfileBytes) throw new Error('Studio profile would exceed 64 KiB.');
	const temp = join(configDir, '.studio-site-' + randomUUID() + '.tmp');
	try {
		writeFileSync(temp, next, { mode: 0o600, flag: 'wx' });
		renameSync(temp, file);
	} catch (error) {
		if (error.code !== 'EEXIST') rmSync(temp, { force: true });
		throw error;
	}
}

// An installer may launch the script through a junction or symlinked checkout.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
	const [, , directory, site] = process.argv;
	if (!directory || !site) throw new Error('Expected a settings directory and a Creator site.');
	saveCubiSite(directory, site);
}
