// SPDX-License-Identifier: MIT
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFrame } from '$lib/server/cloud-media-files';
import { resolveMediaRoot } from '$lib/server/studio-store';

const hooks = vi.hoisted(() => ({
	beforeOpen: undefined as undefined | (() => void),
	beforeRead: undefined as undefined | (() => void)
}));

vi.mock('node:fs', async (importOriginal) => {
	const fs = await importOriginal<typeof import('node:fs')>();
	return {
		...fs,
		openSync: (...args: Parameters<typeof fs.openSync>) => {
			hooks.beforeOpen?.();
			return fs.openSync(...args);
		},
		readSync: (fd: number, bytes: Buffer, offset: number, size: number, position: number) => {
			hooks.beforeRead?.();
			return fs.readSync(fd, bytes, offset, size, position);
		}
	};
});

let root: string;
let frame: string;
const png = Buffer.from('89504e470d0a1a0a', 'hex');

beforeEach(() => {
	const media = resolveMediaRoot();
	mkdirSync(media, { recursive: true });
	root = mkdtempSync(join(media, 'frames-'));
	frame = join(root, 'image.png');
	writeFileSync(frame, png);
});

afterEach(() => {
	hooks.beforeOpen = hooks.beforeRead = undefined;
	rmSync(root, { recursive: true, force: true });
});

it('accepts stable image bytes and rejects replacement between validation and open', () => {
	expect(readFrame(frame).uri).toBe('data:image/png;base64,' + png.toString('base64'));
	hooks.beforeOpen = () => {
		hooks.beforeOpen = undefined;
		renameSync(frame, join(root, 'old.png'));
		writeFileSync(frame, png);
	};
	expect(() => readFrame(frame)).toThrow('invalid_frame');
});

it('rejects growth during a bounded descriptor read and releases the file handle', () => {
	hooks.beforeRead = () => {
		hooks.beforeRead = undefined;
		appendFileSync(frame, 'changed');
	};
	expect(() => readFrame(frame)).toThrow('invalid_frame');
	renameSync(frame, join(root, 'changed.png'));
});
