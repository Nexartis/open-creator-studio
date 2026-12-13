// SPDX-License-Identifier: MIT
// Pure MIT RFC 8949 Deterministic Canonical CBOR Encoder & C2PA 2.4 Dual-Binding Claim Builder.
// Supports `c2pa.hash.bmff.v2` (hard cryptographic binding) + `c2pa.soft-binding` (durable URI/fingerprint)
// and reports honest `'self_asserted'` status unless externally verified against a trusted X.509/COSE chain.

import { createHash } from 'node:crypto';

const textEncoder = new TextEncoder();

function concatBytes(chunks: Uint8Array[]): Uint8Array {
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

function encodeMajorAndLength(majorType: number, value: number | bigint): Uint8Array {
	const prefix = (majorType & 0x07) << 5;
	const v = typeof value === 'bigint' ? value : BigInt(value);
	if (v < 0n) {
		throw new RangeError('cbor_negative_length');
	}
	if (v < 24n) {
		return Uint8Array.of(prefix | Number(v));
	}
	if (v <= 0xffn) {
		return Uint8Array.of(prefix | 24, Number(v));
	}
	if (v <= 0xffffn) {
		const n = Number(v);
		return Uint8Array.of(prefix | 25, (n >> 8) & 0xff, n & 0xff);
	}
	if (v <= 0xffffffffn) {
		const n = Number(v);
		return Uint8Array.of(prefix | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
	}
	if (v <= 0xffffffffffffffffn) {
		const buf = new Uint8Array(9);
		buf[0] = prefix | 27;
		const view = new DataView(buf.buffer);
		view.setBigUint64(1, v, false);
		return buf;
	}
	throw new RangeError('cbor_integer_overflow');
}

function compareBytesLex(a: Uint8Array, b: Uint8Array): number {
	const min = Math.min(a.length, b.length);
	for (let i = 0; i < min; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return a.length - b.length;
}

/**
 * RFC 8949 Section 4.2 Deterministic (Canonical) CBOR encoder.
 * - Shortest integer representation
 * - Canonical bytewise lexicographic sorting of map keys (RFC 8949 §4.2.1)
 * - Definite-length arrays, maps, byte strings, and UTF-8 text strings
 */
export function encodeCanonicalCbor(value: unknown): Uint8Array {
	if (value === null || value === undefined) {
		return Uint8Array.of(0xf6); // null
	}
	if (typeof value === 'boolean') {
		return Uint8Array.of(value ? 0xf5 : 0xf4);
	}
	if (typeof value === 'bigint') {
		if (value >= 0n) {
			return encodeMajorAndLength(0, value);
		}
		return encodeMajorAndLength(1, -1n - value);
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			// Canonical IEEE 754 float16 for NaN / ±Infinity per RFC 8949 §4.2.1
			if (Number.isNaN(value)) return Uint8Array.of(0xf9, 0x7e, 0x00);
			return value > 0 ? Uint8Array.of(0xf9, 0x7c, 0x00) : Uint8Array.of(0xf9, 0xfc, 0x00);
		}
		if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
			if (value >= 0) return encodeMajorAndLength(0, value);
			return encodeMajorAndLength(1, -1 - value);
		}
		// Prefer float32 if lossless, else float64 (deterministic shortest IEEE 754)
		const f32 = Math.fround(value);
		if (Object.is(f32, value)) {
			const buf = new Uint8Array(5);
			buf[0] = 0xfa;
			new DataView(buf.buffer).setFloat32(1, f32, false);
			return buf;
		}
		const buf = new Uint8Array(9);
		buf[0] = 0xfb;
		new DataView(buf.buffer).setFloat64(1, value, false);
		return buf;
	}
	if (typeof value === 'string') {
		const bytes = textEncoder.encode(value);
		return concatBytes([encodeMajorAndLength(3, bytes.length), bytes]);
	}
	if (value instanceof Uint8Array) {
		return concatBytes([encodeMajorAndLength(2, value.length), value]);
	}
	if (Array.isArray(value)) {
		const header = encodeMajorAndLength(4, value.length);
		const encodedItems = value.map((item) => encodeCanonicalCbor(item));
		return concatBytes([header, ...encodedItems]);
	}
	if (typeof value === 'object') {
		const entries: Array<{ keyBytes: Uint8Array; valBytes: Uint8Array }> = [];
		const record = value as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			const v = record[key];
			if (v === undefined) continue;
			entries.push({
				keyBytes: encodeCanonicalCbor(key),
				valBytes: encodeCanonicalCbor(v)
			});
		}
		// RFC 8949 §4.2.1 deterministic map key sort: bytewise lexicographic on encoded keys
		entries.sort((a, b) => compareBytesLex(a.keyBytes, b.keyBytes));
		const header = encodeMajorAndLength(5, entries.length);
		const parts: Uint8Array[] = [header];
		for (const entry of entries) {
			parts.push(entry.keyBytes, entry.valBytes);
		}
		return concatBytes(parts);
	}
	throw new TypeError(`unsupported_cbor_value:${typeof value}`);
}

export type C2paVerificationStatus = 'self_asserted' | 'unverified';

export interface C2paBmffV2HashAssertion {
	label: 'c2pa.hash.bmff.v2';
	data: {
		alg: 'sha256';
		hash: Uint8Array;
		hashHex: string;
		exclusions: Array<{
			xpath: string;
			data?: Array<{ offset: number; value: string }>;
		}>;
		name: string;
	};
}

export interface C2paSoftBindingAssertion {
	label: 'c2pa.soft-binding';
	data: {
		alg: string;
		uri: string;
		scope: 'audio' | 'video' | 'audio+video';
		blocks: Array<{
			scope: { timespan?: { start: number; end: number } };
			value: string;
		}>;
	};
}

export interface C2paOriginAttribution {
	originSource: string;
	originAgencyOrAuthor: string;
	originTitle: string;
	originUrl: string;
	originYear?: number | null;
	licenseCode: string;
	licenseUrl: string;
	archiveIdentifier: string;
	custodianRole?: 'archivist_custodian' | 'curated_remix_custodian';
}

export interface C2paIngredientAssertion {
	label: 'c2pa.ingredient';
	data: {
		'dc:title': string;
		'dc:format': string;
		relationship: 'parentOf' | 'inputTo';
		'dc:identifier': string;
		'dc:source': string;
		'dc:creator': string;
		'dc:rights': string;
		metadata: {
			originSource: string;
			originUrl: string;
			licenseCode: string;
			licenseUrl: string;
			archiveIdentifier: string;
			custodianRole: 'archivist_custodian' | 'curated_remix_custodian';
			originYear?: number;
		};
	};
}

export interface C2paDualBindingInput {
	title: string;
	format: string;
	claimGenerator?: string;
	assetBytes?: Uint8Array;
	assetSha256Hex?: string;
	softBindingUri?: string;
	softBindingAlg?: string;
	softBindingFingerprint?: string;
	durationSeconds?: number;
	creatorDid?: string;
	ocmeContentId?: string;
	createdAt?: string;
	originAttribution?: C2paOriginAttribution | null;
}

export interface C2paDualBindingManifest {
	specVersion: '2.4';
	/**
	 * Honest verification state: local claim construction without an externally verified
	 * X.509/COSE trust chain MUST NEVER report 'verified'.
	 */
	verificationStatus: C2paVerificationStatus;
	signed: false;
	claimGenerator: string;
	instanceId: string;
	title: string;
	format: string;
	createdAt: string;
	assertions: [C2paBmffV2HashAssertion, C2paSoftBindingAssertion, ...C2paIngredientAssertion[]];
	claim: Record<string, unknown>;
	claimCbor: Uint8Array;
	claimCborHex: string;
	claimSha256: string;
}

function hexToBytes(hex: string): Uint8Array {
	const clean = hex.trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/u.test(clean)) {
		throw new Error('invalid_sha256_hex');
	}
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

/**
 * Builds a deterministic C2PA 2.4 Dual-Binding Claim pairing:
 * 1. `c2pa.hash.bmff.v2` (hard SHA-256 BMFF binding excluding JUMBF manifest UUID box)
 * 2. `c2pa.soft-binding` (durable soft-binding URI + fingerprint for post-transcode recovery)
 */
export function buildC2paDualBindingClaim(input: C2paDualBindingInput): C2paDualBindingManifest {
	let hashHex: string;
	let hashBytes: Uint8Array;
	if (input.assetBytes) {
		const digest = createHash('sha256').update(input.assetBytes).digest();
		hashBytes = new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
		hashHex = digest.toString('hex');
	} else if (input.assetSha256Hex) {
		hashHex = input.assetSha256Hex.trim().toLowerCase();
		hashBytes = hexToBytes(hashHex);
	} else {
		throw new Error('c2pa_requires_asset_bytes_or_sha256');
	}

	const createdAt = input.createdAt ?? new Date().toISOString();
	const claimGenerator = input.claimGenerator ?? 'Open Creator Studio/0.4.0 (MIT)';
	const softBindingAlg = input.softBindingAlg ?? 'org.open-creator-studio.soft-binding.v1';
	const softBindingFingerprint =
		input.softBindingFingerprint ??
		createHash('sha256').update(`soft:${hashHex}:${input.format}`).digest('hex').slice(0, 32);
	const softBindingUri =
		input.softBindingUri ??
		(input.ocmeContentId
			? `urn:ocme:soft-binding:${input.ocmeContentId}`
			: `urn:c2pa:soft-binding:sha256:${softBindingFingerprint}`);

	const bmffAssertion: C2paBmffV2HashAssertion = {
		label: 'c2pa.hash.bmff.v2',
		data: {
			alg: 'sha256',
			hash: hashBytes,
			hashHex,
			exclusions: [
				{
					xpath: '/uuid',
					data: [{ offset: 8, value: 'd8fec3d61b0e483c92975828877ec481' }]
				},
				{ xpath: '/ftyp' }
			],
			name: 'jumbf manifest'
		}
	};

	const softAssertion: C2paSoftBindingAssertion = {
		label: 'c2pa.soft-binding',
		data: {
			alg: softBindingAlg,
			uri: softBindingUri,
			scope: input.format.startsWith('audio/') ? 'audio' : 'audio+video',
			blocks: [
				{
					scope:
						typeof input.durationSeconds === 'number' && input.durationSeconds > 0
							? { timespan: { start: 0, end: Number(input.durationSeconds.toFixed(3)) } }
							: {},
					value: softBindingFingerprint
				}
			]
		}
	};

	const instanceId = `urn:uuid:${hashHex.slice(0, 8)}-${hashHex.slice(8, 12)}-4${hashHex.slice(13, 16)}-8${hashHex.slice(17, 20)}-${hashHex.slice(20, 32)}`;

	const bmffCbor = encodeCanonicalCbor({
		alg: bmffAssertion.data.alg,
		exclusions: bmffAssertion.data.exclusions,
		hash: bmffAssertion.data.hash,
		name: bmffAssertion.data.name
	});
	const softCbor = encodeCanonicalCbor(softAssertion.data);

	const originAttr = input.originAttribution
		? {
				originSource: input.originAttribution.originSource,
				originAgencyOrAuthor: input.originAttribution.originAgencyOrAuthor,
				originTitle: input.originAttribution.originTitle,
				originUrl: input.originAttribution.originUrl,
				...(typeof input.originAttribution.originYear === 'number'
					? { originYear: input.originAttribution.originYear }
					: {}),
				licenseCode: input.originAttribution.licenseCode,
				licenseUrl: input.originAttribution.licenseUrl,
				archiveIdentifier: input.originAttribution.archiveIdentifier,
				custodianRole: input.originAttribution.custodianRole ?? ('archivist_custodian' as const)
			}
		: null;

	const ingredientAssertion: C2paIngredientAssertion | null = originAttr
		? {
				label: 'c2pa.ingredient',
				data: {
					'dc:title': originAttr.originTitle,
					'dc:format': input.format,
					relationship: 'parentOf',
					'dc:identifier': originAttr.archiveIdentifier,
					'dc:source': originAttr.originUrl,
					'dc:creator': originAttr.originAgencyOrAuthor,
					'dc:rights': `${originAttr.licenseCode} (${originAttr.licenseUrl})`,
					metadata: {
						originSource: originAttr.originSource,
						originUrl: originAttr.originUrl,
						licenseCode: originAttr.licenseCode,
						licenseUrl: originAttr.licenseUrl,
						archiveIdentifier: originAttr.archiveIdentifier,
						custodianRole: originAttr.custodianRole,
						...(originAttr.originYear !== undefined ? { originYear: originAttr.originYear } : {})
					}
				}
			}
		: null;

	const claim: Record<string, unknown> = {
		'dc:title': input.title,
		'dc:format': input.format,
		instanceID: instanceId,
		claim_generator: claimGenerator,
		claim_generator_info: [
			{
				name: 'Open Creator Studio',
				version: '0.4.0',
				license: 'MIT'
			}
		],
		spec_version: '2.4',
		created_at: createdAt,
		verification_status: 'self_asserted',
		...(input.creatorDid ? { creator_did: input.creatorDid } : {}),
		...(input.ocmeContentId ? { ocme_content_id: input.ocmeContentId } : {}),
		...(originAttr
			? {
					'dc:source': originAttr.originUrl,
					'dc:rights': `${originAttr.licenseCode} (${originAttr.licenseUrl})`,
					'dc:creator': originAttr.originAgencyOrAuthor,
					'ocme:originAttribution': originAttr
				}
			: {}),
		assertions: [
			{
				url: 'self#jumbf=c2pa.assertions/c2pa.hash.bmff.v2',
				hash: createHash('sha256').update(bmffCbor).digest()
			},
			{
				url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding',
				hash: createHash('sha256').update(softCbor).digest()
			},
			...(ingredientAssertion
				? [
						{
							url: 'self#jumbf=c2pa.assertions/c2pa.ingredient',
							hash: createHash('sha256').update(encodeCanonicalCbor(ingredientAssertion.data)).digest()
						}
					]
				: [])
		]
	};

	const claimCbor = encodeCanonicalCbor(claim);
	const claimSha256 = createHash('sha256').update(claimCbor).digest('hex');

	return {
		specVersion: '2.4',
		verificationStatus: 'self_asserted',
		signed: false,
		claimGenerator,
		instanceId,
		title: input.title,
		format: input.format,
		createdAt,
		assertions: ingredientAssertion
			? [bmffAssertion, softAssertion, ingredientAssertion]
			: [bmffAssertion, softAssertion],
		claim,
		claimCbor,
		claimCborHex: Buffer.from(claimCbor).toString('hex'),
		claimSha256
	};
}
