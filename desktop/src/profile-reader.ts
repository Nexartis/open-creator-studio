// SPDX-License-Identifier: MIT
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

type Profile = { values: Record<string, string>; ownerOnly: boolean };
const maxBytes = 64 * 1024;

// Bind file type, ownership and mode to the same descriptor as the bytes used for the profile.
export function readDesktopProfile(path: string): Profile {
	const absent: Profile = { values: {}, ownerOnly: false };
	try {
		const entry = lstatSync(path);
		if (!entry.isFile() || entry.size > maxBytes) return absent;
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || entry.dev !== file.dev || entry.ino !== file.ino ||
				file.size !== entry.size || file.ctimeMs !== entry.ctimeMs) return absent;
			const unix = Deno.build.os !== 'windows';
			if (unix && (file.uid !== Deno.uid() || (file.mode & 0o077) !== 0)) return absent;
			const bytes = new Uint8Array(file.size);
			let offset = 0;
			while (offset < bytes.length) {
				const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
				if (!n) return absent;
				offset += n;
			}
			const after = fstatSync(fd);
			if (after.size !== file.size || after.ctimeMs !== file.ctimeMs || after.mtimeMs !== file.mtimeMs ||
				after.uid !== file.uid || after.mode !== file.mode) return absent;
			const values: Record<string, string> = Object.create(null);
			for (const rawLine of new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n')) {
				const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(rawLine.trim());
				if (!match) continue;
				let val = match[2];
				if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
					val = val.slice(1, -1);
				}
				values[match[1]] = val;
			}
			return { values, ownerOnly: unix };
		} finally {
			closeSync(fd);
		}
	} catch {
		return absent;
	}
}
