// SPDX-License-Identifier: MIT
// Cast: reusable character/prop identity reference sets (absorbed from ClipSmith,
// refactored to accept an injectable dataDir for configurable Media Roots).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CastMember {
	id: string;
	name: string;
	refs: string[];
	notes?: string;
	createdAt: string;
}

export interface CastInput {
	name: string;
	refs: string[];
	notes?: string;
}

export interface CastStore {
	save(input: CastInput): CastMember;
	list(): CastMember[];
	get(id: string): CastMember | undefined;
	delete(id: string): boolean;
}

export function createCastStore(dataDir: string): CastStore {
	const castDir = join(dataDir, 'cast');
	const castPath = join(castDir, 'index.json');

	function readAll(): CastMember[] {
		let raw: string;
		try {
			raw = readFileSync(castPath, 'utf8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw err;
		}
		if (!raw.trim()) return [];
		return JSON.parse(raw) as CastMember[];
	}

	function writeAll(members: CastMember[]): void {
		mkdirSync(castDir, { recursive: true });
		const tmp = join(castDir, `.index.${process.pid}.${randomUUID()}.tmp`);
		writeFileSync(tmp, `${JSON.stringify(members, null, 2)}\n`, 'utf8');
		renameSync(tmp, castPath);
	}

	return {
		save(input: CastInput): CastMember {
			const member: CastMember = {
				id: randomUUID(),
				name: input.name,
				refs: [...input.refs],
				...(input.notes ? { notes: input.notes } : {}),
				createdAt: new Date().toISOString()
			};
			const members = readAll();
			members.push(member);
			writeAll(members);
			return member;
		},
		list(): CastMember[] {
			return readAll();
		},
		get(id: string): CastMember | undefined {
			return readAll().find((m) => m.id === id);
		},
		delete(id: string): boolean {
			const members = readAll();
			const next = members.filter((m) => m.id !== id);
			if (next.length === members.length) return false;
			writeAll(next);
			return true;
		}
	};
}
