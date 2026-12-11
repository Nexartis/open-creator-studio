// SPDX-License-Identifier: MIT
// External Add-On & Plugin Package Management API (`GET/POST /api/plugins`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	activatePlugin,
	deactivatePlugin,
	ensurePluginsBootstrapped,
	installLocalPluginPackage,
	listActiveCopilotSkills,
	listInstalledPlugins,
	resolveUserPluginsDir,
	uninstallPluginPackage,
	updatePluginConfig
} from '$lib/server/plugins/manager';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { getStudioExtensionSummary } from '$lib/server/plugins/registry';

async function buildPayload() {
	await ensurePluginsBootstrapped();
	const summary = getStudioExtensionSummary();
	return {
		ok: true,
		...summary,
		userPluginsDir: resolveUserPluginsDir(),
		installedPlugins: listInstalledPlugins(),
		activeSkills: listActiveCopilotSkills()
	};
}

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/plugins' });
	if (blocked) return blocked;
	return json(await buildPayload());
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/plugins' });
	if (blocked) return blocked;
	const { request } = event;
	await ensurePluginsBootstrapped();

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	const action = String(body.action ?? '').trim();
	const pluginId = String(body.pluginId ?? '').trim();

	if (action === 'activate') {
		if (!pluginId) return json({ ok: false, error: 'pluginId_required' }, { status: 400 });
		const res = await activatePlugin(pluginId);
		return json(
			{ ...(await buildPayload()), ok: res.ok, plugin: res.plugin, error: res.error },
			{ status: res.ok ? 200 : 400 }
		);
	}

	if (action === 'deactivate') {
		if (!pluginId) return json({ ok: false, error: 'pluginId_required' }, { status: 400 });
		const res = await deactivatePlugin(pluginId);
		return json(
			{ ...(await buildPayload()), ok: res.ok, plugin: res.plugin, error: res.error },
			{ status: res.ok ? 200 : 400 }
		);
	}

	if (action === 'install_local') {
		const sourcePath = String(body.sourcePath ?? '').trim();
		const res = await installLocalPluginPackage(sourcePath);
		return json(
			{ ...(await buildPayload()), ok: res.ok, plugin: res.plugin, error: res.error },
			{ status: res.ok ? 200 : 400 }
		);
	}

	if (action === 'uninstall') {
		if (!pluginId) return json({ ok: false, error: 'pluginId_required' }, { status: 400 });
		const res = await uninstallPluginPackage(pluginId);
		return json(
			{ ...(await buildPayload()), ok: res.ok, error: res.error },
			{ status: res.ok ? 200 : 400 }
		);
	}

	if (action === 'update_config') {
		if (!pluginId) return json({ ok: false, error: 'pluginId_required' }, { status: 400 });
		const config =
			body.config && typeof body.config === 'object'
				? (body.config as Record<string, unknown>)
				: {};
		const res = updatePluginConfig(pluginId, config);
		return json(
			{ ...(await buildPayload()), ok: res.ok, plugin: res.plugin, error: res.error },
			{ status: res.ok ? 200 : 400 }
		);
	}

	return json({ ok: false, error: `unknown_plugin_action:${action}` }, { status: 400 });
};
