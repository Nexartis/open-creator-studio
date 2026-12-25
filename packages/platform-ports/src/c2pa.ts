// SPDX-License-Identifier: MIT
// Pure MIT RFC 8949 Deterministic Canonical CBOR Encoder & C2PA 2.4 Dual-Binding Claim Builder.
// Supports `c2pa.hash.bmff.v2` (hard cryptographic binding) + `c2pa.soft-binding` (durable URI/fingerprint)
// and reports honest `'self_asserted'` status unless externally verified against a trusted X.509/COSE chain.

import { createHash, createPublicKey, constants as cryptoConstants, verify as cryptoVerify, X509Certificate } from 'node:crypto';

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

export type C2paVerificationStatus = 'self_asserted' | 'verified' | 'unverified';

export interface C2paSignatureVerificationContext {
	instanceId: string;
	assetSha256Hex: string;
	bmffHashSha256: string;
	softBindingSha256: string;
	signingPayload: Uint8Array;
	signingPayloadSha256: string;
	certificateSha256: string;
	signatureAlg: string;
	authority: string;
}

export interface C2paSignatureVerification {
	verified: boolean;
	signatureAlg: string;
	certificateSha256: string;
	authority: string;
	verifiedAt?: string;
	signatureHex?: string;
	signatureBase64?: string;
	certificatePem?: string;
	publicKeyPem?: string;
	verificationDigestSha256?: string;
	verifyCallback?: (context: C2paSignatureVerificationContext) => boolean;
}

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
	custodianRole?: 'archivist_custodian' | 'curated_remix_custodian' | 'first_party_studio_custodian';
	sourceStartMs?: number;
	sourceEndMs?: number;
	provenanceTier?: string;
	ingredientFormat?: string;
	relationship?: 'parentOf' | 'inputTo' | 'componentOf';
}

export interface C2paIngredientAssertion {
	label: 'c2pa.ingredient';
	data: {
		'dc:title': string;
		'dc:format': string;
		relationship: 'parentOf' | 'inputTo' | 'componentOf';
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
			custodianRole: 'archivist_custodian' | 'curated_remix_custodian' | 'first_party_studio_custodian';
			originYear?: number;
			provenanceTier?: string;
			sourceStartMs?: number;
			sourceEndMs?: number;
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
	ingredients?: C2paOriginAttribution[] | null;
	signatureVerification?: C2paSignatureVerification | null;
	requestedVerificationStatus?: C2paVerificationStatus;
}

export interface C2paDualBindingManifest {
	specVersion: '2.4';
	/**
	 * Honest verification state: local claim construction without an externally verified
	 * X.509/COSE trust chain MUST NEVER report 'verified'.
	 */
	verificationStatus: C2paVerificationStatus;
	signed: boolean;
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
 * Canonical deduplication key for C2PA origin/ingredient entries:
 * normalized source identifier (`archiveIdentifier` / `originUrl` / `originTitle`) + `sourceStartMs` + `sourceEndMs`.
 */
export function buildC2paIngredientKey(ing: C2paOriginAttribution): string {
	const rawId =
		ing.archiveIdentifier?.trim() ||
		ing.originUrl?.trim() ||
		ing.originTitle?.trim() ||
		'';
	const startKey =
		typeof ing.sourceStartMs === 'number' && Number.isFinite(ing.sourceStartMs)
			? String(Math.round(ing.sourceStartMs))
			: '';
	const endKey =
		typeof ing.sourceEndMs === 'number' && Number.isFinite(ing.sourceEndMs)
			? String(Math.round(ing.sourceEndMs))
			: '';
	return `${rawId.toLowerCase()}\0${startKey}\0${endKey}`;
}

export function deduplicateC2paIngredients(
	ingredients: ReadonlyArray<C2paOriginAttribution>
): C2paOriginAttribution[] {
	const byKey = new Map<string, C2paOriginAttribution>();
	for (const ing of ingredients) {
		if (!ing) continue;
		const key = buildC2paIngredientKey(ing);
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, { ...ing });
		} else {
			if (!existing.provenanceTier && ing.provenanceTier) {
				existing.provenanceTier = ing.provenanceTier;
			}
			if (!existing.ingredientFormat && ing.ingredientFormat) {
				existing.ingredientFormat = ing.ingredientFormat;
			}
			if (!existing.relationship && ing.relationship) {
				existing.relationship = ing.relationship;
			}
		}
	}
	return Array.from(byKey.values());
}

function resolveSignatureAlgSpec(
	rawAlg: string
): { digest: string | null; rsaPss: boolean } | null {
	const alg = rawAlg.trim().toUpperCase();
	switch (alg) {
		case 'ES256':
		case 'RS256':
			return { digest: 'sha256', rsaPss: false };
		case 'ES384':
		case 'RS384':
			return { digest: 'sha384', rsaPss: false };
		case 'ES512':
		case 'RS512':
			return { digest: 'sha512', rsaPss: false };
		case 'PS256':
			return { digest: 'sha256', rsaPss: true };
		case 'PS384':
			return { digest: 'sha384', rsaPss: true };
		case 'PS512':
			return { digest: 'sha512', rsaPss: true };
		case 'ED25519':
		case 'ED448':
		case 'EDDSA':
			return { digest: null, rsaPss: false };
		default:
			return null;
	}
}

function decodeSignatureBytes(sig: C2paSignatureVerification): Uint8Array | null {
	if (typeof sig.signatureHex === 'string' && sig.signatureHex.trim().length > 0) {
		const clean = sig.signatureHex.trim();
		if (clean.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(clean)) return null;
		return new Uint8Array(Buffer.from(clean, 'hex'));
	}
	if (typeof sig.signatureBase64 === 'string' && sig.signatureBase64.trim().length > 0) {
		const buf = Buffer.from(sig.signatureBase64.trim(), 'base64');
		return buf.length > 0 ? new Uint8Array(buf) : null;
	}
	return null;
}

function verifyC2paCryptographicProof(
	sig: C2paSignatureVerification | null | undefined,
	context: C2paSignatureVerificationContext
): { verified: boolean; verificationDigestSha256?: string } {
	if (sig?.verified !== true) return { verified: false };
	if (
		typeof sig.signatureAlg !== 'string' ||
		!sig.signatureAlg.trim() ||
		typeof sig.authority !== 'string' ||
		!sig.authority.trim() ||
		typeof sig.certificateSha256 !== 'string' ||
		!/^[0-9a-f]{64}$/iu.test(sig.certificateSha256.trim())
	) {
		return { verified: false };
	}

	const expectedCertSha = sig.certificateSha256.trim().toLowerCase();
	const signatureBytes = decodeSignatureBytes(sig);

	// Path 1: Real asymmetric signature verification using X.509 certificate or SPKI public key PEM
	if (signatureBytes && (sig.certificatePem || sig.publicKeyPem)) {
		const algSpec = resolveSignatureAlgSpec(sig.signatureAlg);
		if (!algSpec) return { verified: false };
		try {
			let publicKey: ReturnType<typeof createPublicKey>;
			if (typeof sig.certificatePem === 'string' && sig.certificatePem.trim()) {
				const cert = new X509Certificate(sig.certificatePem);
				const certSha = cert.fingerprint256.replace(/:/gu, '').toLowerCase();
				if (certSha !== expectedCertSha) return { verified: false };
				publicKey = cert.publicKey;
			} else if (typeof sig.publicKeyPem === 'string' && sig.publicKeyPem.trim()) {
				publicKey = createPublicKey(sig.publicKeyPem);
				const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
				const keySha = createHash('sha256').update(spkiDer).digest('hex');
				if (keySha !== expectedCertSha) return { verified: false };
			} else {
				return { verified: false };
			}

			const ok = algSpec.rsaPss
				? cryptoVerify(
						algSpec.digest,
						context.signingPayload,
						{
							key: publicKey,
							padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
							saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
						},
						signatureBytes
					)
				: cryptoVerify(algSpec.digest, context.signingPayload, publicKey, signatureBytes);

			if (!ok) return { verified: false };
			return {
				verified: true,
				verificationDigestSha256: createHash('sha256').update(signatureBytes).digest('hex')
			};
		} catch {
			return { verified: false };
		}
	}

	// Path 2: Explicit external verifier callback confirming cryptographic verification
	if (typeof sig.verifyCallback === 'function') {
		try {
			if (sig.verifyCallback(context) !== true) {
				return { verified: false };
			}
			const digest =
				typeof sig.verificationDigestSha256 === 'string' &&
				/^[0-9a-f]{64}$/iu.test(sig.verificationDigestSha256.trim())
					? sig.verificationDigestSha256.trim().toLowerCase()
					: signatureBytes
						? createHash('sha256').update(signatureBytes).digest('hex')
						: context.signingPayloadSha256;
			return { verified: true, verificationDigestSha256: digest };
		} catch {
			return { verified: false };
		}
	}

	// Fail closed: bare boolean verified: true without cryptographic proof stays unverified/self_asserted
	return { verified: false };
}

export const DEFAULT_C2PA_STUDIO_VERSION = '0.5.0';
export const DEFAULT_C2PA_CLAIM_GENERATOR = `Open Creator Studio/${DEFAULT_C2PA_STUDIO_VERSION} (MIT)`;

function prepareC2paCore(input: C2paDualBindingInput) {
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
	const claimGenerator = input.claimGenerator ?? DEFAULT_C2PA_CLAIM_GENERATOR;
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
	const bmffHashSha256 = createHash('sha256').update(bmffCbor).digest('hex');
	const softBindingSha256 = createHash('sha256').update(softCbor).digest('hex');

	const rawOrigins: C2paOriginAttribution[] = [
		...(input.originAttribution ? [input.originAttribution] : []),
		...(Array.isArray(input.ingredients) ? input.ingredients.filter(Boolean) : [])
	];

	const normalizedOrigins = rawOrigins.map((orig) => {
		const hasStart = typeof orig.sourceStartMs === 'number' && Number.isFinite(orig.sourceStartMs);
		const hasEnd = typeof orig.sourceEndMs === 'number' && Number.isFinite(orig.sourceEndMs);
		const sourceStartMs = hasStart ? Math.round(orig.sourceStartMs!) : undefined;
		const sourceEndMs = hasEnd ? Math.round(orig.sourceEndMs!) : undefined;
		if (sourceStartMs !== undefined && sourceStartMs < 0) {
			throw new Error('c2pa_ingredient_negative_source_start_ms');
		}
		if (sourceEndMs !== undefined && sourceEndMs <= (sourceStartMs ?? 0)) {
			throw new Error('c2pa_ingredient_invalid_source_range');
		}
		const provenanceTier =
			typeof orig.provenanceTier === 'string' && orig.provenanceTier.trim()
				? orig.provenanceTier.trim()
				: undefined;
		return {
			originSource: orig.originSource,
			originAgencyOrAuthor: orig.originAgencyOrAuthor,
			originTitle: orig.originTitle,
			originUrl: orig.originUrl,
			...(typeof orig.originYear === 'number' ? { originYear: orig.originYear } : {}),
			licenseCode: orig.licenseCode,
			licenseUrl: orig.licenseUrl,
			archiveIdentifier: orig.archiveIdentifier,
			custodianRole: orig.custodianRole ?? ('archivist_custodian' as const),
			...(provenanceTier ? { provenanceTier } : {}),
			...(sourceStartMs !== undefined ? { sourceStartMs } : {}),
			...(sourceEndMs !== undefined ? { sourceEndMs } : {})
		};
	});

	const ingredientAssertions: C2paIngredientAssertion[] = normalizedOrigins.map((attr, idx) => {
		const orig = rawOrigins[idx];
		const relationship =
			orig.relationship ?? (normalizedOrigins.length > 1 ? ('componentOf' as const) : ('parentOf' as const));
		return {
			label: 'c2pa.ingredient',
			data: {
				'dc:title': attr.originTitle,
				'dc:format': orig.ingredientFormat?.trim() || input.format,
				relationship,
				'dc:identifier': attr.archiveIdentifier,
				'dc:source': attr.originUrl,
				'dc:creator': attr.originAgencyOrAuthor,
				'dc:rights': `${attr.licenseCode} (${attr.licenseUrl})`,
				metadata: {
					originSource: attr.originSource,
					originUrl: attr.originUrl,
					licenseCode: attr.licenseCode,
					licenseUrl: attr.licenseUrl,
					archiveIdentifier: attr.archiveIdentifier,
					custodianRole: attr.custodianRole,
					...(attr.originYear !== undefined ? { originYear: attr.originYear } : {}),
					...(attr.provenanceTier !== undefined ? { provenanceTier: attr.provenanceTier } : {}),
					...(attr.sourceStartMs !== undefined ? { sourceStartMs: attr.sourceStartMs } : {}),
					...(attr.sourceEndMs !== undefined ? { sourceEndMs: attr.sourceEndMs } : {})
				}
			}
		};
	});

	const assertionDigests = [
		{
			url: 'self#jumbf=c2pa.assertions/c2pa.hash.bmff.v2',
			hash: createHash('sha256').update(bmffCbor).digest()
		},
		{
			url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding',
			hash: createHash('sha256').update(softCbor).digest()
		},
		...ingredientAssertions.map((ing, idx) => ({
			url:
				idx === 0
					? 'self#jumbf=c2pa.assertions/c2pa.ingredient'
					: `self#jumbf=c2pa.assertions/c2pa.ingredient__${idx}`,
			hash: createHash('sha256').update(encodeCanonicalCbor(ing.data)).digest()
		}))
	];

	const signingPayload = encodeCanonicalCbor({
		'dc:title': input.title,
		'dc:format': input.format,
		instanceID: instanceId,
		claim_generator: claimGenerator,
		spec_version: '2.4',
		created_at: createdAt,
		...(input.creatorDid ? { creator_did: input.creatorDid } : {}),
		...(input.ocmeContentId ? { ocme_content_id: input.ocmeContentId } : {}),
		assertions: assertionDigests
	});
	const signingPayloadSha256 = createHash('sha256').update(signingPayload).digest('hex');

	return {
		hashHex,
		createdAt,
		claimGenerator,
		instanceId,
		bmffAssertion,
		softAssertion,
		bmffHashSha256,
		softBindingSha256,
		normalizedOrigins,
		ingredientAssertions,
		assertionDigests,
		signingPayload,
		signingPayloadSha256
	};
}

/**
 * Computes the deterministic canonical CBOR signing payload for external X.509/COSE signers.
 */
export function buildC2paSigningPayload(
	input: Omit<C2paDualBindingInput, 'signatureVerification' | 'requestedVerificationStatus'>
): {
	instanceId: string;
	assetSha256Hex: string;
	bmffHashSha256: string;
	softBindingSha256: string;
	signingPayload: Uint8Array;
	signingPayloadSha256: string;
	createdAt: string;
} {
	const core = prepareC2paCore(input);
	return {
		instanceId: core.instanceId,
		assetSha256Hex: core.hashHex,
		bmffHashSha256: core.bmffHashSha256,
		softBindingSha256: core.softBindingSha256,
		signingPayload: core.signingPayload,
		signingPayloadSha256: core.signingPayloadSha256,
		createdAt: core.createdAt
	};
}

/**
 * Builds a deterministic C2PA 2.4 Dual-Binding Claim pairing:
 * 1. `c2pa.hash.bmff.v2` (hard SHA-256 BMFF binding excluding JUMBF manifest UUID box)
 * 2. `c2pa.soft-binding` (durable soft-binding URI + fingerprint for post-transcode recovery)
 */
export function buildC2paDualBindingClaim(input: C2paDualBindingInput): C2paDualBindingManifest {
	const core = prepareC2paCore(input);
	const {
		hashHex,
		createdAt,
		claimGenerator,
		instanceId,
		bmffAssertion,
		softAssertion,
		bmffHashSha256,
		softBindingSha256,
		normalizedOrigins,
		ingredientAssertions,
		assertionDigests,
		signingPayload,
		signingPayloadSha256
	} = core;

	const sig = input.signatureVerification;
	const proof = sig
		? verifyC2paCryptographicProof(sig, {
				instanceId,
				assetSha256Hex: hashHex,
				bmffHashSha256,
				softBindingSha256,
				signingPayload,
				signingPayloadSha256,
				certificateSha256: typeof sig.certificateSha256 === 'string' ? sig.certificateSha256.trim().toLowerCase() : '',
				signatureAlg: typeof sig.signatureAlg === 'string' ? sig.signatureAlg.trim() : '',
				authority: typeof sig.authority === 'string' ? sig.authority.trim() : ''
			})
		: { verified: false };
	const hasCryptographicVerification = proof.verified;
	// Fail-closed honesty: never upgrade 'self_asserted' to 'verified' without an explicit, valid cryptographic signature check.
	const verificationStatus: C2paVerificationStatus = hasCryptographicVerification
		? 'verified'
		: input.requestedVerificationStatus === 'unverified'
			? 'unverified'
			: 'self_asserted';
	const signed = hasCryptographicVerification;

	const originAttr = normalizedOrigins[0] ?? null;

	const hasExplicitIngredients = Array.isArray(input.ingredients) && input.ingredients.length > 0;

	const claim: Record<string, unknown> = {
		'dc:title': input.title,
		'dc:format': input.format,
		instanceID: instanceId,
		claim_generator: claimGenerator,
		claim_generator_info: [
			{
				name: 'Open Creator Studio',
				version: DEFAULT_C2PA_STUDIO_VERSION,
				license: 'MIT'
			}
		],
		spec_version: '2.4',
		created_at: createdAt,
		verification_status: verificationStatus,
		...(hasCryptographicVerification && sig
			? {
					signature_verification: {
						verified: true,
						signatureAlg: sig.signatureAlg.trim(),
						certificateSha256: sig.certificateSha256.trim().toLowerCase(),
						authority: sig.authority.trim(),
						...(proof.verificationDigestSha256
							? { verificationDigestSha256: proof.verificationDigestSha256 }
							: {}),
						...(sig.verifiedAt ? { verifiedAt: sig.verifiedAt } : {})
					}
				}
			: {}),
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
		...(hasExplicitIngredients && normalizedOrigins.length > 0
			? { 'ocme:ingredients': normalizedOrigins }
			: {}),
		assertions: assertionDigests
	};

	const claimCbor = encodeCanonicalCbor(claim);
	const claimSha256 = createHash('sha256').update(claimCbor).digest('hex');

	return {
		specVersion: '2.4',
		verificationStatus,
		signed,
		claimGenerator,
		instanceId,
		title: input.title,
		format: input.format,
		createdAt,
		assertions: [bmffAssertion, softAssertion, ...ingredientAssertions],
		claim,
		claimCbor,
		claimCborHex: Buffer.from(claimCbor).toString('hex'),
		claimSha256
	};
}
