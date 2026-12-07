// SPDX-License-Identifier: MIT
// Optimistic revision-fenced timeline mutation guard for Open Creator Studio.

export class TimelineRevisionError extends Error {
	readonly code = 'timeline_revision_conflict';
	readonly httpStatus = 409;

	constructor(
		readonly entityId: string,
		readonly expectedRevision: number,
		readonly actualRevision: number
	) {
		super(
			`Timeline revision conflict for ${entityId}: expected ${expectedRevision}, actual ${actualRevision}`
		);
		this.name = 'TimelineRevisionError';
	}
}

export function assertRevisionMatch(
	expectedRevision: number,
	actualRevision: number,
	entityId: string
): void {
	if (expectedRevision !== actualRevision) {
		throw new TimelineRevisionError(entityId, expectedRevision, actualRevision);
	}
}
