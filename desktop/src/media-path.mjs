// SPDX-License-Identifier: MIT
// Finder omits Homebrew. Its standard FFmpeg build can lack text and subtitle rendering.
/**
 * @param {string} os
 * @param {string | undefined} inherited
 */
export function mediaPath(os, inherited) {
	if (os !== 'darwin') return inherited ?? '/usr/local/bin:/usr/bin:/bin';
	return [
		'/opt/homebrew/opt/ffmpeg-full/bin',
		'/usr/local/opt/ffmpeg-full/bin',
		inherited || '/usr/bin:/bin',
		'/opt/homebrew/bin',
		'/usr/local/bin'
	].join(':');
}

/** @param {string} list */
export function missingRenderFilters(list) {
	const names = new Set(list.split('\n').map((line) => line.trim().split(/\s+/u)[1]));
	return ['drawtext', 'subtitles'].filter((filter) => !names.has(filter));
}
