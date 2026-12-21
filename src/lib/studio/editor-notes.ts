// SPDX-License-Identifier: MIT
export type TimeAnchor = { startSeconds: number; endSeconds: number; clipId?: string };
export type EditorNote = TimeAnchor & {
	id: string;
	timelineRevision: number;
	createdAt: string;
	text: string;
	resolved: boolean;
};
export type EditorNotebook = { revision: number; notes: EditorNote[] };
export type EditorChange =
	| (TimeAnchor & { action: 'add'; text: string; timelineRevision: number })
	| { action: 'resolve'; id: string; resolved: boolean }
	| { action: 'delete'; id: string };

export function timeAnchor(from: number, to: number, duration: number): TimeAnchor {
	const clamp = (s: number) => Number(Math.max(0, Math.min(s, duration)).toFixed(2));
	return { startSeconds: clamp(Math.min(from, to)), endSeconds: clamp(Math.max(from, to)) };
}

export function timeLabel(seconds: number) {
	const hundredths = Math.round(seconds * 100);
	return [Math.floor(hundredths / 6000), Math.floor(hundredths / 100) % 60, hundredths % 100]
		.map((n) => String(n).padStart(2, '0'))
		.join(':');
}
export function rangeLabel({ startSeconds, endSeconds }: TimeAnchor) {
	return timeLabel(startSeconds) + (endSeconds > startSeconds ? ' – ' + timeLabel(endSeconds) : '');
}
