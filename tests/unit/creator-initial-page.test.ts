// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	cubiCodePull,
	cubiCodePushPreview,
	readLocalWorkspaceMeta
} from '$lib/server/cubicube-workspace-client';

const controlPlaneUrl = 'https://cubicube.com';
const domainId = 'dom-creator';
const domainName = 'creator.example.test';
const mode = 'managed_core_cubi';
const baseCommitSha = 'a'.repeat(40);
const page = 'src/routes/+page.svelte';
const content = '<main>Worksheet</main>';
const route = `${controlPlaneUrl}/api/v1/workspace/${domainId}`;
const lineage = {
	ready: true,
	cubicubeId: 'cube-creator',
	coreCubiId: 'cc-ocme-creator-v2',
	templateRepoOwner: 'Nexartis',
	templateRepoName: 'core-cubi-creator-v2',
	baseCommitSha
};
const status = {
	ok: true,
	domainId,
	domainName,
	mode,
	domainStatus: 'active',
	lineage,
	activeRelease: null,
	latestPreview: null,
	latestPromotedPreviewId: null,
	rollbackTarget: null,
	recentReleases: [],
	recentPreviews: []
};
const evolvable = {
	ok: true,
	domainId,
	cubicubeId: lineage.cubicubeId,
	coreCubiId: lineage.coreCubiId,
	deployedTemplate: lineage.templateRepoName,
	commitSha: baseCommitSha,
	requiredCubesActive: true,
	hasCreatorDid: true,
	deploymentId: 'job-initial',
	revision: 'e'.repeat(64),
	blockers: [],
	listing: { storeStatus: 'unlisted', visibility: 'private', isEvolvable: false },
	latestSubmission: null
};
const preview = {
	ok: true,
	domainId,
	mode,
	baseCommitSha,
	previewId: 'preview-first',
	deploymentId: 'job-preview',
	treeSha: 'f'.repeat(64),
	queued: true
};

let workspaceDir: string;
const options = () => ({ workspaceDir, domainId, controlPlaneUrl, mode, agentToken: 'fixture' }) as const;

beforeEach(async () => {
	workspaceDir = mkdtempSync(join(tmpdir(), 'ocs-creator-first-'));
	// Exercise the real metadata writer. A scaffold contains no verified revision or remote tree.
	await cubiCodePull({
		...options(),
		preferSource: 'auto',
		fetchFn: async () =>
			Response.json({
				ok: true,
				domainId,
				domainName,
				mode,
				source: 'starter_scaffold',
				baseCommitSha: null,
				previewId: null,
				editableFiles: [{ path: page, content: '<main>Starter</main>' }],
				contextFiles: [{ path: '_context/CUBI_AGENT_GUIDE.md', content: '# Creator' }],
				r2Assets: []
			})
	});
	writeFileSync(join(workspaceDir, page), content);
});

afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

type Patch = Record<string, unknown>;
function transport(changes: { status?: Patch; evolvable?: Patch; preview?: Patch } = {}) {
	const requests: string[] = [];
	const bodies: unknown[] = [];
	const fetchFn: typeof fetch = async (url, init) => {
		const request = `${init?.method ?? 'GET'} ${url}`;
		requests.push(request);
		if (request === `GET ${route}/status`) return Response.json({ ...status, ...changes.status });
		if (request === `GET ${route}/evolvable`) return Response.json({ ...evolvable, ...changes.evolvable });
		if (request === `POST ${route}/preview`) {
			bodies.push(JSON.parse(String(init?.body)));
			return Response.json({ ...preview, ...changes.preview });
		}
		throw new Error(`Unexpected request ${request}`);
	};
	return { fetchFn, requests, bodies };
}

async function expectRefusal(
	net = transport(),
	override: Partial<
		Pick<Parameters<typeof cubiCodePushPreview>[0], 'domainId' | 'mode' | 'controlPlaneUrl'>
	> = {}
) {
	const meta = join(workspaceDir, '.cubi-sync.json');
	const before = readFileSync(meta, 'utf8');
	await expect(cubiCodePushPreview({ ...options(), ...override, fetchFn: net.fetchFn })).rejects.toThrow();
	for (const request of net.requests) {
		expect([`GET ${route}/status`, `GET ${route}/evolvable`]).toContain(request);
	}
	expect(readFileSync(meta, 'utf8')).toEqual(before);
}

describe('First managed Creator v2 home page preview', () => {
	it('pins the verified live base and absence of a release before dispatching only the edited page', async () => {
		const net = transport();
		expect(readLocalWorkspaceMeta(workspaceDir)).toMatchObject({
			source: 'starter_scaffold',
			baseCommitSha: null,
			r2Assets: []
		});
		const result = await cubiCodePushPreview({ ...options(), fetchFn: net.fetchFn });
		expect(net.requests).toEqual([`GET ${route}/status`, `GET ${route}/evolvable`, `POST ${route}/preview`]);
		expect(net.bodies).toMatchObject([
			{
				mode,
				baseCommitSha,
				expectedBaseCommitSha: baseCommitSha,
				expectedReleaseId: null,
				files: [{ path: page, kind: 'text', content }]
			}
		]);
		expect(result).toMatchObject({
			ok: true,
			previewId: preview.previewId,
			baseCommitSha,
			uploadedAssets: 0
		});
		expect(readLocalWorkspaceMeta(workspaceDir)?.lastPreviewId).toBe(preview.previewId);
	});

	it.each(['domainId', 'mode', 'controlPlaneUrl'])('requires an explicit %s', async (field) => {
		await expectRefusal(transport(), { [field]: undefined });
	});

	it.each(['domainId', 'controlPlaneUrl'])('rejects whitespace-only %s', async (field) => {
		await expectRefusal(transport(), { [field]: '  ' });
	});

	it.each([
		{ source: undefined },
		{ source: 'latest_manifest' },
		{ baseCommitSha },
		{ previewId: 'old' },
		{ lastPreviewId: 'old' },
		{ releaseId: 'old' },
		{ r2Assets: [{ path: 'image.png', sha256: 'd'.repeat(64), bytes: 4, contentType: 'image/png' }] }
	])('rejects noninitial scaffold metadata %j', async (patch) => {
		const meta = readLocalWorkspaceMeta(workspaceDir);
		writeFileSync(join(workspaceDir, '.cubi-sync.json'), JSON.stringify({ ...meta, ...patch }));
		await expectRefusal();
	});

	it.each(['src/routes/other.svelte', 'image.png'])(
		'rejects an additional %s before upload',
		async (path) => {
			writeFileSync(join(workspaceDir, path), 'extra');
			await expectRefusal();
		}
	);

	it('rejects an unrelated single file even when the count is one', async () => {
		rmSync(join(workspaceDir, page));
		writeFileSync(join(workspaceDir, 'src/routes/other.svelte'), content);
		await expectRefusal();
	});

	it.each([
		{ domainId: 'other' },
		{ domainName: 'other.example.test' },
		{ domainStatus: 'pending' },
		{ mode: 'universal_app' },
		{ activeRelease: { id: 'old' } },
		{ latestPreview: { id: 'old' } },
		{ rollbackTarget: { id: 'old' } },
		{ latestPromotedPreviewId: 'old' },
		{ recentReleases: [{ id: 'old' }] },
		{ recentPreviews: [{ id: 'old' }] },
		{ activeRelease: undefined },
		{ latestPreview: undefined },
		{ rollbackTarget: undefined },
		{ latestPromotedPreviewId: undefined },
		{ recentReleases: undefined },
		{ recentPreviews: undefined }
	])('requires affirmative evidence of an unused managed workspace %j', async (patch) => {
		await expectRefusal(transport({ status: patch }));
	});

	it.each([
		{ ready: false },
		{ templateRepoName: 'core-cubi-creator-v1' },
		{ templateRepoOwner: 'elsewhere' },
		{ coreCubiId: 'other' },
		{ cubicubeId: null },
		{ baseCommitSha: null },
		{ baseCommitSha: 'short' }
	])('rejects conflicting installation lineage %j', async (patch) => {
		await expectRefusal(transport({ status: { lineage: { ...lineage, ...patch } } }));
	});

	it.each([
		{ ok: false },
		{ domainId: 'elsewhere' },
		{ cubicubeId: 'elsewhere' },
		{ coreCubiId: 'elsewhere' },
		{ deployedTemplate: 'core-cubi-creator-v1' },
		{ commitSha: 'b'.repeat(40) },
		{ requiredCubesActive: false },
		{ hasCreatorDid: false },
		{ deploymentId: null },
		{ blockers: ['unavailable'] },
		{ blockers: undefined },
		{ latestSubmission: { id: 'prior' } },
		{ latestSubmission: undefined },
		{ listing: { ...evolvable.listing, storeStatus: 'pending' } },
		{ listing: { ...evolvable.listing, visibility: 'public' } },
		{ listing: { ...evolvable.listing, isEvolvable: true } }
	])('rejects contradictory or missing deployment evidence %j', async (patch) => {
		const net = transport({ evolvable: patch });
		await expectRefusal(net);
		expect(net.requests).toContain(`GET ${route}/evolvable`);
	});

	it.each([null, 'b'.repeat(40)])('does not record a preview reporting the wrong base %s', async (base) => {
		const net = transport({ preview: { baseCommitSha: base } });
		await expect(cubiCodePushPreview({ ...options(), fetchFn: net.fetchFn })).rejects.toThrow();
		expect(net.bodies).toHaveLength(1);
		expect(readLocalWorkspaceMeta(workspaceDir)?.lastPreviewId).toBeUndefined();
	});
});
