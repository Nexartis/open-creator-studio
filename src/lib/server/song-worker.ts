// SPDX-License-Identifier: MIT
// A local worker (and any resident service it launches) should not inherit
// Studio's gateway token, publishing credentials or cloud media API keys.
export function songWorkerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const names = [
		'HOME',
		'USER',
		'LOGNAME',
		'PATH',
		'TMPDIR',
		'TMP',
		'TEMP',
		'LANG',
		'LC_ALL',
		'XDG_DATA_HOME',
		'XDG_CONFIG_HOME',
		'XDG_CACHE_HOME',
		'XDG_RUNTIME_DIR',
		'USERPROFILE',
		'APPDATA',
		'LOCALAPPDATA',
		'SystemRoot',
		'PATHEXT',
		'COMSPEC',
		'CUDA_VISIBLE_DEVICES',
		'LD_LIBRARY_PATH',
		'VK_ICD_FILENAMES',
		'VK_DRIVER_FILES'
	];
	return Object.fromEntries(names.filter((n) => env[n]).map((n) => [n, env[n]]));
}
