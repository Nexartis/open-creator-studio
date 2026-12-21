// SPDX-License-Identifier: MIT
// A bearer and its destination must always come from the same authority.
const names = [
	'GEN_AI_GATEWAY_URL',
	'GEN_AI_GATEWAY_ID',
	'GEN_AI_GATEWAY_MODEL',
	'GEN_AI_TENANT_ID',
	'GEN_AI_API_TOKEN'
] as const;

export function desktopGatewayProfile(
	readProcess: (name: string) => string | undefined,
	privateProfile: Record<string, string>
): Record<string, string> {
	const env = names.map((name) => readProcess(name));
	const source = env.some((value) => value !== undefined)
		? env
		: names.map((name) => privateProfile[name]);
	if (source.some((value) => !value?.trim())) return {};
	return Object.fromEntries(names.map((name, i) => [name, source[i]!]));
}
