// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { parseOcmeCreatorSearchResults as parse } from '$lib/server/creator-cubi-client';

const hit = { name: 'Studio sample', email: 'owner@example.test', did: 'did:example:owner' };

describe('OCME creator search response', () => {
	it('accepts the paginated split-sheet service response and returns only the public fields', () => {
		expect(parse({ results: [{ ...hit, extra: true }], total: 2, hasMore: true })).toEqual([hit]);
	});
	it('keeps a legacy result list, including multiple hits for callers to disambiguate', () => {
		expect(parse([hit, hit])).toEqual([hit, hit]);
	});
	it('preserves a real empty result in either format', () => {
		expect(parse([])).toEqual([]);
		expect(parse({ results: [], total: 0 })).toEqual([]);
	});
	it('trims fields and uses the Registry email fallback for an empty display name', () => {
		expect(parse([{ name: ' ', email: ' a@example.test ', did: ' did:example:a ' }])).toEqual([
			{ name: 'a@example.test', email: 'a@example.test', did: 'did:example:a' }
		]);
	});
	for (const [label, payload] of Object.entries({
		missing: undefined,
		null: null,
		unknown: { creators: [] },
		object: { results: {} },
		partial: { results: [hit, {}] },
		row: [null],
		did: [{ ...hit, did: ' ' }],
		email: [{ ...hit, email: 123 }],
		name: [{ ...hit, name: null }]
	})) {
		it(`rejects invalid data for ${label}`, () => {
			expect(parse(payload)).toBeNull();
		});
	}
});
