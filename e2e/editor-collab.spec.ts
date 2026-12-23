// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Local sandbox only');
	await page.goto('/?station=editor');
	expect(await page.evaluate(async () => (await (await fetch('/api/cloud-clips')).json()).sandbox)).toBe(
		true
	);
	await expect(page.getByTestId('editor-companion')).toBeVisible();
});

test('drag a range, persist a private note, and explicitly draft it for the shared agent', async ({
	page
}) => {
	const panel = page.getByTestId('editor-companion');
	const messages: unknown[] = [];
	await page.route('**/api/local/agent-os/chat', (route) => {
		messages.push(route.request().postDataJSON());
		return route.fulfill({ json: { ok: true } });
	});
	const strip = page.getByTestId('editor-note-range');
	await strip.scrollIntoViewIfNeeded();
	const box = await strip.boundingBox();
	if (!box) throw Error('note lane missing');
	await page.mouse.move(box.x + box.width * 0.6, box.y + 12);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * 0.2, box.y + 12, { steps: 6 });
	await page.mouse.up();
	const note = 'Cut on the last downbeat';
	await panel.getByRole('textbox', { name: 'Timeline note' }).fill(note);
	await panel.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(panel.getByText(note, { exact: true })).toBeVisible();
	await page.reload();
	await panel.getByRole('button', { name: /^Notes/ }).click();
	await expect(panel.getByText(note, { exact: true })).toBeVisible();
	await panel.getByRole('button', { name: 'Draft in chat' }).click();
	const chat = panel.getByRole('textbox', { name: 'Ask Collab' });
	await expect(chat).toHaveValue(new RegExp(note));
	await panel.getByRole('button', { name: 'Minimize Collab' }).click();
	await expect(chat).toHaveCount(0);
	await panel.getByRole('button', { name: 'Open Collab' }).click();
	await expect(chat).toHaveValue(new RegExp(note));
	expect(messages).toEqual([]);
	await panel.getByRole('button', { name: 'Send to Collab' }).click();
	await expect(chat).toHaveValue('');
	expect(messages).toHaveLength(1);
	expect(messages[0]).toMatchObject({ reviewOnly: true, station: 'editor' });
	const sent = messages[0] as { editorContext: { startSeconds: number; endSeconds: number } };
	expect(sent.editorContext.endSeconds).toBeGreaterThan(sent.editorContext.startSeconds);
	await panel.getByRole('button', { name: /^Notes/ }).click();
	await panel.getByRole('button', { name: 'Resolve', exact: true }).click();
	await expect(panel.getByRole('button', { name: 'Reopen' })).toBeVisible();
	await panel.getByRole('button', { name: 'Delete', exact: true }).click();
	await panel.getByRole('button', { name: 'Confirm delete' }).click();
	await expect(panel.getByText(note, { exact: true })).toHaveCount(0);
});

test('editor exposes connection settings and existing approval controls on compact screens', async ({
	page
}) => {
	await page.setViewportSize({ width: 740, height: 780 });
	const panel = page.getByTestId('editor-companion');
	await expect(panel.getByRole('button', { name: /Agent connection/ })).toBeVisible();
	expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
	await panel.getByRole('button', { name: /Co-Drive/ }).click();
	await expect(page.getByRole('textbox', { name: 'Co-Drive command prompt' })).toBeVisible();
});

test('sketches a local storyboard without changing the cut or showing it in another project', async ({
	page
}) => {
	// Add a temporary second project in the browser only, leaving the shared test fixtures untouched.
	const title = 'Parallel Montage';
	const id = 'proj-parallel-montage';
	await page.route('**/api/projects', async (route) => {
		const data = await (await route.fetch()).json();
		data.projects.push({ ...data.projects[0], title, id });
		return route.fulfill({ json: data });
	});
	const source = await page.evaluate(
		async () => (await (await fetch('/api/timeline?projectId=proj-creator-launch')).json()).timeline
	);
	await page.route('**/api/timeline?projectId=' + id, (route) =>
		route.fulfill({ json: { ok: true, timeline: { ...source, id: 'cut-parallel', projectId: id } } })
	);
	await page.route('**/api/timeline/notes?projectId=' + id, (route) =>
		route.fulfill({ json: { ok: true, revision: 0, notes: [] } })
	);
	await page.reload();
	const panel = page.getByTestId('editor-companion');
	const revision = () =>
		page.evaluate(
			async () =>
				(await (await fetch('/api/timeline?projectId=proj-creator-launch')).json()).timeline.revision
		);
	const before = await revision();
	await panel.getByRole('button', { name: 'Storyboard', exact: true }).click();
	const input = panel.getByRole('textbox', { name: 'Ask Collab' });
	await expect(input).toHaveValue('sketch storyboard');
	await input.fill('sketch storyboard: Midnight train');
	await input.press('Enter');
	await expect(panel.getByText(/Storyboard draft · .* BPM/).last()).toContainText('Midnight train');
	expect(await revision()).toBe(before);
	await panel.getByRole('button', { name: /^Notes/ }).click();
	await panel.getByRole('textbox', { name: 'Timeline note' }).fill('Private note for the old cut');
	await page.keyboard.press('Control+k');
	await page.getByTestId('command-palette-input').fill(title);
	await page.keyboard.press('Enter');
	await expect(panel.getByText('Editing · ' + title)).toBeVisible();
	await expect(panel).not.toContainText('Midnight train');
	await expect(input).toHaveValue('');
	await panel.getByRole('button', { name: /^Notes/ }).click();
	await expect(panel.getByRole('textbox', { name: 'Timeline note' })).toHaveValue('');
});
