// SPDX-License-Identifier: MIT
import { fstatSync, readSync, statSync, type BigIntStats } from 'node:fs';

export function uploadSourceStamp(stat: BigIntStats) {
	if (!stat.isFile() || stat.size <= 0n) throw new Error('invalid_upload_source');
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function sameUploadSource(path: string, expected: string, fd?: number) {
	try {
		return uploadSourceStamp(statSync(path, { bigint: true })) === expected &&
			(fd == null || uploadSourceStamp(fstatSync(fd, { bigint: true })) === expected);
	} catch {
		return false;
	}
}

export function readUploadPart(fd: number, offset: number, length: number) {
	const buffer = Buffer.alloc(length);
	if (readSync(fd, buffer, 0, length, offset) !== length) throw new Error('upload_short_read');
	return buffer;
}
