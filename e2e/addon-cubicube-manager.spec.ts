// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.describe('External Add-On Package Manager & CubiCube Full-Stack Manager Station', () => {
	test('mounts default-installed CubiCubes add-on station and supports live deactivate/reactivate via Add-Ons modal', async ({
		page
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
		});
		page.on('pageerror', (err) => pageErrors.push(err.message));

		await page.route('**/api/plugins/cubicube-manager/templates*', (route) => route.fulfill({
			json: { ok: true, templates: [] }
		}));
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/?station=cubicubes');

		// CubiCubes Full-Stack Manager station mounts cleanly and appears in revealed sidebar Tools
		await expect(page.getByTestId('station-cubicubes-root')).toBeVisible();
		await expect(page.getByTestId('cubicubes-hydrate-btn')).toBeVisible();
		await expect(page.getByTestId('sidebar-tool-cubicubes')).toBeVisible();

		// Toggle the progressive-disclosure Full-Stack Builder panel
		await page.getByTestId('cubicubes-build-toggle').click();
		await expect(page.getByTestId('cubicubes-build-panel')).toBeVisible();

		// Open External Add-On Packages modal via Command Palette
		await page.keyboard.press('Control+k');
		await expect(page.getByTestId('command-palette')).toBeVisible();
		await page.getByTestId('command-palette-input').fill('Manage Add-On Packages');
		await page.keyboard.press('Enter');

		const modal = page.getByTestId('plugin-manager-modal');
		await expect(modal).toBeVisible();
		await expect(page.getByTestId('addon-row-cubicube-manager')).toBeVisible();

		// Deactivate live -> CubiCubes sidebar tool unmounts cleanly
		await page.getByTestId('addon-toggle-cubicube-manager').click();
		await expect(page.getByTestId('sidebar-tool-cubicubes')).toHaveCount(0);

		// Re-activate live -> CubiCubes sidebar tool returns cleanly
		await page.getByTestId('addon-toggle-cubicube-manager').click();
		await expect(page.getByTestId('sidebar-tool-cubicubes')).toBeVisible();

		// Close modal with Escape
		await page.keyboard.press('Escape');
		await expect(modal).toHaveCount(0);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});

	test('keeps the last confirmed build on lookup errors and reports failed jobs and domain setup', async ({ page }) => {
		const deploymentId = 'deploy-journal';
		await page.route('**/api/plugins/cubicube-manager/state', (route) => route.fulfill({
			json: { ok: true, auth: { configured: true } }
		}));
		await page.route('**/api/plugins/cubicube-manager/templates*', (route) => route.fulfill({
			json: { ok: true, templates: [] }
		}));
		await page.route('**/api/plugins/cubicube-manager/deploy', (route) => route.fulfill({
			json: { ok: true, deploymentId, domainName: 'journal.cubicube.com', status: 'queued' }
		}));
		const replies = [
			{ ok: false, deployment: { deploymentId: 'another-job', status: 'failed' }, error: 'Pegasus deployment failed.' },
			{ ok: false, deployment: { deploymentId, status: 'failed' }, error: 'Pegasus deployment failed.' },
			{ ok: false, error: 'private diagnostic' },
			{ ok: true, deployment: { deploymentId, status: 'in_progress' } },
			{ ok: false, deployment: { deploymentId, status: 'completed' }, error: 'CubiCube reports a domain setup failure.' }
		];
		await page.route('**/api/plugins/cubicube-manager/deployment?*', (route) => {
			const json = replies.shift();
			return route.fulfill({ status: json?.ok ? 200 : 400, json });
		});
		await page.goto('/?station=cubicubes');
		await page.getByTestId('cubicubes-build-toggle').click();
		const panel = page.getByTestId('cubicubes-build-panel');
		await panel.getByPlaceholder('shop').fill('journal');
		await panel.getByRole('button', { name: 'Provision & Deploy Full-Stack CubiCube' }).click();
		const poll = panel.getByRole('button', { name: 'Check Build Status' });
		const warning = page.getByText('Could not confirm the latest deployment status.', { exact: false });
		await expect(panel).toContainText('Status: queued');
		await poll.click();
		await expect(warning).toBeVisible();
		await expect(panel).toContainText('Status: queued');
		await poll.click();
		await expect(panel).toContainText('Status: failed · Pegasus deployment failed.');
		await poll.click();
		await expect(warning).toBeVisible();
		await expect(panel).toContainText('Status: failed');
		await expect(page.getByTestId('station-cubicubes-root')).not.toContainText('private diagnostic');
		await poll.click();
		await expect(panel).toContainText('Status: in_progress');
		await expect(panel).not.toContainText('Pegasus deployment failed.');
		await poll.click();
		await expect(panel).toContainText('Status: completed · CubiCube reports a domain setup failure.');
	});
});

const devEndpoint = '**/api/plugins/cubicube-manager/dev*';
const baseReview = {
	appId: 'app-showrunner',
	host: 'dev.tenant.example',
	generation: 2,
	activity: 7,
	releaseId: 'release-one',
	candidateId: 'candidate-two',
	reviewer: 'Marisol',
	canBuild: true,
	canReplace: true,
	canPublish: false,
	blockers: [],
	services: [],
	feedback: []
};

async function mockFleet(page: import('@playwright/test').Page, domainId: string | null = 'domain-one') {
	await page.route('**/api/plugins/cubicube-manager/state', (route) => route.fulfill({
		json: {
			state: {
				controlPlaneUrl: 'https://cubicube.com',
				connectedControlPlane: true,
				lastFleetHydrationAt: null,
				cubicubes: [{
					id: 'app-showrunner', domainId, origin: 'https://tenant.example',
					domainName: 'tenant.example', title: 'Showrunner', stackRole: 'showrunner-v2',
					source: domainId ? 'control-plane' : 'manual', readiness: { status: 'healthy' },
					mcpTools: [], pendingProposals: []
				}],
				activeDeployments: [], templates: []
			}
		}
	}));
}

test.describe('Private Dev tenant review', () => {
	test('opens the shared Dev panel in Spanish and asks before replacing a teammate’s review', async ({ page }) => {
		await mockFleet(page);
		const mutations: unknown[] = [];
		await page.route(devEndpoint, (route) => {
			const req = route.request();
			if (req.method() === 'GET') return route.fulfill({ json: { ok: true, dev: baseReview } });
			mutations.push(req.postDataJSON());
			return route.fulfill({ json: {
				ok: true,
				dev: { ...baseReview, generation: 3, activity: 8, releaseId: 'candidate-two', candidateId: null }
			} });
		});
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const panel = page.getByRole('region', { name: 'Private Dev' });
		await expect(panel.getByRole('heading', { name: 'Private Dev' })).toBeFocused();
		await panel.getByRole('combobox', { name: 'Language' }).selectOption('es');
		const spanish = page.getByRole('region', { name: 'Dev privado' });
		const currentBuild = spanish.locator('dt:text-is("Versión actual") + dd');
		await expect(page.getByRole('button', { name: 'Probar en Dev' })).toBeVisible();
		await expect(spanish).toContainText('Tu equipo comparte un sitio privado de Dev');
		await expect(currentBuild).toHaveText('release-one');
		await spanish.getByRole('button', { name: 'Probar versión' }).click();
		await expect(spanish.getByRole('group')).toContainText('Marisol está revisando release-one');
		await spanish.getByRole('button', { name: 'Mantener revisión' }).click();
		await expect(currentBuild).toHaveText('release-one');
		expect(mutations).toEqual([]);
		await spanish.getByRole('button', { name: 'Probar versión' }).click();
		await spanish.getByRole('button', { name: 'Reemplazar versión de Dev' }).click();
		await expect(currentBuild).toHaveText('candidate-two');
		expect(mutations).toEqual([{
			domainId: 'domain-one', action: 'replace', generation: 2, activity: 7,
			releaseId: 'release-one', candidateId: 'candidate-two', confirmed: true
		}]);
		await expect(spanish.getByRole('button', { name: 'Publicar en producción' })).toHaveCount(0);
	});

	test('explains unavailable Dev without falling back to Live', async ({ page }) => {
		await mockFleet(page);
		const calls: string[] = [];
		await page.route(devEndpoint, (route) => {
			calls.push(route.request().method());
			return route.fulfill({ status: 503, json: { ok: false, error: 'DEV_UNAVAILABLE' } });
		});
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const panel = page.getByRole('region', { name: 'Private Dev' });
		await expect(panel.getByRole('alert')).toContainText('Private Dev is unavailable for this app.');
		await expect(panel.getByRole('button', { name: 'Open Dev' })).toHaveCount(0);
		await expect(panel.getByRole('link')).toHaveCount(0);
		await expect(page.getByRole('link', { name: 'Open live site' })).toHaveAttribute('href', 'https://tenant.example');
		expect(calls).toEqual(['GET']);
	});

	test('offers CubiCube setup for an unapproved plan with a token-free bilingual handoff', async ({ page, context }) => {
		await mockFleet(page);
		const setup = 'https://cubicube.com/workspace/domain-one/dev/setup';
		const requests: Array<{ url: string; referer?: string; authorization?: string }> = [];
		await context.route(setup, (route) => {
			const request = route.request();
			requests.push({
				url: request.url(), referer: request.headers().referer, authorization: request.headers().authorization
			});
			return route.fulfill({ contentType: 'text/html', body: '<h1>CubiCube Dev setup</h1>' });
		});
		await page.route(devEndpoint, (route) => route.fulfill({
			status: 409, json: { ok: false, error: 'DEV_PLAN_UNAVAILABLE', setupUrl: setup }
		}));
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const panel = page.getByRole('region', { name: 'Private Dev' });
		await expect(panel.getByRole('alert')).toContainText('Approve a private Dev build plan');
		await expect(panel.getByRole('link', { name: 'Review Dev setup in CubiCube' })).toHaveAttribute('href', setup);
		await panel.getByRole('combobox', { name: 'Language' }).selectOption('es');
		const spanish = page.getByRole('region', { name: 'Dev privado' });
		await expect(spanish).toHaveAttribute('lang', 'es-MX');
		await expect(spanish.getByRole('alert')).toContainText('Aprueba un plan de compilación de Dev privado');
		const link = spanish.getByRole('link', { name: 'Revisar la configuración de Dev en CubiCube' });
		await expect(link).toHaveAttribute('target', '_blank');
		await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
		expect(requests).toEqual([]);
		const opened = context.waitForEvent('page');
		await link.click();
		const popup = await opened;
		await expect(popup.getByRole('heading', { name: 'CubiCube Dev setup' })).toBeVisible();
		await expect(popup).toHaveURL(setup);
		expect(await popup.evaluate(() => window.opener)).toBeNull();
		expect(requests).toEqual([{ url: setup, referer: undefined, authorization: undefined }]);
		await expect(page.getByRole('link', { name: 'Abrir sitio público' })).toHaveAttribute('href', 'https://tenant.example');
	});

	test('explains invalid plans and unavailable builders, and hides a mismatched setup URL', async ({ page }) => {
		await mockFleet(page);
		let state = true;
		await page.route(devEndpoint, (route) => state
			? route.fulfill({
				json: {
					ok: true, dev: { ...baseReview, canBuild: false, blockers: ['DEV_PLAN_INVALID'] },
					setupUrl: 'https://tenant.example/workspace/domain-one/dev/setup'
				}
			})
			: route.fulfill({
				status: 503, json: {
					ok: false, error: 'PRIVATE_BUILD_UNAVAILABLE',
					setupUrl: 'https://cubicube.com/workspace/other-domain/dev/setup'
				}
			})
		);
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const panel = page.getByRole('region', { name: 'Private Dev' });
		await expect(panel.getByRole('list', { name: 'Build readiness' })).toContainText('no longer matches this app');
		await expect(panel.getByRole('button', { name: 'Preview', exact: true })).toBeEnabled();
		await expect(panel.getByRole('button', { name: 'Build for Dev' })).toHaveCount(0);
		await expect(panel.getByRole('link')).toHaveCount(0);
		state = false;
		await panel.getByRole('button', { name: 'Refresh' }).click();
		await expect(panel.getByRole('alert')).toContainText('The private build service is unavailable.');
		await expect(panel.getByRole('link')).toHaveCount(0);
	});

	test('handles a manually connected app with no authoritative domain ID', async ({ page }) => {
		await mockFleet(page, null);
		const calls: string[] = [];
		await page.route(devEndpoint, (route) => {
			calls.push(route.request().method());
			return route.abort();
		});
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const panel = page.getByRole('region', { name: 'Private Dev' });
		await expect(panel.getByRole('status')).toContainText('Refresh the CubiCube fleet');
		await expect(panel.getByRole('button', { name: 'Open Dev' })).toHaveCount(0);
		expect(calls).toEqual([]);
	});

	test('opens only an explicit private session and does not expose the code in Studio or the HTTP request', async ({ page, context }) => {
		await mockFleet(page);
		const code = 'fake_one_use_code_for_browser_test';
		const session = 'https://dev.tenant.example/.well-known/cubicube-dev/session';
		const requests: Array<{ url: string; referer?: string }> = [];
		await context.route('https://dev.tenant.example/**', (route) => {
			const req = route.request();
			requests.push({ url: req.url(), referer: req.headers().referer });
			return route.fulfill({
				contentType: 'text/html',
				body: '<script>history.replaceState(null, "", location.pathname)</script><h1>Private Dev handoff</h1>'
			});
		});
		const mutations: unknown[] = [];
		await page.route(devEndpoint, (route) => {
			const req = route.request();
			if (req.method() === 'GET') return route.fulfill({ json: { ok: true, dev: baseReview } });
			mutations.push(req.postDataJSON());
			return route.fulfill({ json: { ok: true, dev: baseReview, accessUrl: `${session}#${code}` } });
		});
		await page.goto('/?station=cubicubes');
		await page.getByRole('button', { name: 'Preview in Dev' }).click();
		const openDev = page.getByRole('button', { name: 'Open Dev' });
		await expect(openDev).toBeVisible();
		expect(mutations).toEqual([]);
		const popupPromise = page.waitForEvent('popup');
		await openDev.click();
		const popup = await popupPromise;
		await expect(popup.getByRole('heading', { name: 'Private Dev handoff' })).toBeVisible();
		await expect(popup).toHaveURL(session);
		expect(await popup.evaluate(() => window.opener)).toBeNull();
		expect(requests).toEqual([{ url: session, referer: undefined }]);
		expect(await page.content()).not.toContain(code);
		expect(mutations).toEqual([{
			domainId: 'domain-one', action: 'access', generation: 2, activity: 7,
			releaseId: 'release-one', candidateId: 'candidate-two'
		}]);
	});
});
