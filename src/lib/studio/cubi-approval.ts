// SPDX-License-Identifier: MIT
const remote = new Set(['cubicube_request_handoff', 'cubicube_receive_handoff', 'cubicube_report_handoff']);
export const requiresAgentSession = (action: string) => remote.has(action);
export function cubiApproval(action: string, args: Record<string, unknown> = {}) {
	const names =
		action === 'cubi_code_preflight'
			? ['target', 'workspaceDir', 'cubeSlug']
			: remote.has(action)
				? ['controlPlaneUrl', 'requestId', 'decision']
				: [];
	return names
		.filter((key) => typeof args[key] === 'string')
		.map((key) => key + ' · ' + JSON.stringify(args[key]))
		.join('\n');
}
