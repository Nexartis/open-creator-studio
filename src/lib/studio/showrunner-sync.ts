// SPDX-License-Identifier: MIT
// Client-safe helpers for Showrunner batch dispatch response handling and sync summaries.

export interface BatchShowrunnerDispatchItem {
	contentDid: string;
	siteDid: string;
	ok: boolean;
	reviewPending?: boolean;
	approvalUrl?: string;
	proposalId?: string;
	error?: string;
}

export interface BatchShowrunnersDispatchOutcome {
	ok: boolean;
	partialFailure: boolean;
	totalDispatches: number;
	succeededCount: number;
	failedCount: number;
	reviewPendingCount: number;
	results: BatchShowrunnerDispatchItem[];
	error?: string;
}

export async function dispatchBatchPublishShowrunners(
	params: {
		siteUrl: string;
		contentDids: string[];
		siteDids: string[];
		mode?: 'publish' | 'propose';
		showrunnerLabels?: Record<string, string>;
	},
	fetchImpl: typeof fetch = fetch
): Promise<BatchShowrunnersDispatchOutcome> {
	const expectedTotal = params.contentDids.length * params.siteDids.length;
	try {
		const res = await fetchImpl('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'batch_publish_showrunners',
				siteUrl: params.siteUrl,
				contentDids: params.contentDids,
				siteDids: params.siteDids,
				mode: params.mode ?? 'publish',
				...(params.showrunnerLabels ? { showrunnerLabels: params.showrunnerLabels } : {})
			})
		});

		const rawText = await res.text();
		let parsed: Record<string, unknown> = {};
		if (rawText) {
			try {
				const jsonVal = JSON.parse(rawText);
				if (jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)) {
					parsed = jsonVal as Record<string, unknown>;
				}
			} catch {
				return {
					ok: false,
					partialFailure: false,
					totalDispatches: expectedTotal,
					succeededCount: 0,
					failedCount: expectedTotal,
					reviewPendingCount: 0,
					results: [],
					error: `HTTP ${res.status}: ${rawText.slice(0, 160) || 'Invalid server response'}`
				};
			}
		}

		const results = Array.isArray(parsed.results)
			? (parsed.results as BatchShowrunnerDispatchItem[])
			: [];
		const firstResultError = results.find((r) => !r.ok && typeof r.error === 'string' && r.error.trim())?.error;
		const payloadError =
			typeof parsed.error === 'string' && parsed.error.trim()
				? parsed.error.trim()
				: firstResultError;

		if (!res.ok) {
			return {
				ok: false,
				partialFailure: false,
				totalDispatches: expectedTotal,
				succeededCount: 0,
				failedCount: expectedTotal,
				reviewPendingCount: 0,
				results,
				error: payloadError || `HTTP ${res.status}`
			};
		}

		const totalDispatches =
			typeof parsed.totalDispatches === 'number'
				? parsed.totalDispatches
				: results.length || expectedTotal;
		const succeededCount =
			typeof parsed.succeededCount === 'number'
				? parsed.succeededCount
				: results.filter((r) => r.ok).length;
		const failedCount =
			typeof parsed.failedCount === 'number'
				? parsed.failedCount
				: Math.max(0, totalDispatches - succeededCount);
		const reviewPendingCount =
			typeof parsed.reviewPendingCount === 'number'
				? parsed.reviewPendingCount
				: results.filter((r) => r.ok && r.reviewPending).length;

		const hasOkFlag = parsed.ok === true;
		if (!hasOkFlag || succeededCount === 0) {
			return {
				ok: false,
				partialFailure: false,
				totalDispatches,
				succeededCount,
				failedCount: failedCount || totalDispatches,
				reviewPendingCount,
				results,
				error: payloadError || 'Showrunner publish failed.'
			};
		}

		const partialFailure = failedCount > 0;
		return {
			ok: true,
			partialFailure,
			totalDispatches,
			succeededCount,
			failedCount,
			reviewPendingCount,
			results,
			...(partialFailure
				? {
						error:
							payloadError ||
							`${failedCount} of ${totalDispatches} Showrunner dispatch(es) failed.`
					}
				: {})
		};
	} catch (err) {
		return {
			ok: false,
			partialFailure: false,
			totalDispatches: expectedTotal,
			succeededCount: 0,
			failedCount: expectedTotal,
			reviewPendingCount: 0,
			results: [],
			error: err instanceof Error ? err.message : 'Network error sending to Showrunners.'
		};
	}
}

export function summarizeDirectMediaSyncOutcome(params: {
	totalChosen: number;
	uploadFailures: number;
	cubiDomain: string;
	selectedShowrunnerCount: number;
	firstUploadError?: string;
	showrunnerDispatch?: BatchShowrunnersDispatchOutcome | null;
}): {
	status: 'completed' | 'failed';
	detail: string;
	error?: string;
} {
	if (params.uploadFailures === params.totalChosen) {
		return {
			status: 'failed',
			detail: 'Media sync did not complete.',
			error:
				params.firstUploadError ||
				'Could not upload to your CubiCube. Check your Sentinel sign-in.'
		};
	}

	const syncedCount = params.totalChosen - params.uploadFailures;
	const baseDetail =
		params.uploadFailures > 0
			? `Synced ${syncedCount}/${params.totalChosen} files to ${params.cubiDomain} (${params.uploadFailures} failed)`
			: `Synced ${params.totalChosen} ${params.totalChosen === 1 ? 'file' : 'files'} to ${params.cubiDomain}`;

	if (params.selectedShowrunnerCount <= 0 || !params.showrunnerDispatch) {
		return {
			status: 'completed',
			detail: `${baseDetail}.`
		};
	}

	const sr = params.showrunnerDispatch;
	if (!sr.ok || sr.succeededCount === 0) {
		return {
			status: 'completed',
			detail: `${baseDetail}, but Showrunner publishing failed.`,
			error: `Showrunner publish failed: ${sr.error || 'unknown error'}`
		};
	}

	if (sr.partialFailure || sr.failedCount > 0) {
		return {
			status: 'completed',
			detail: `${baseDetail}; Showrunner publish partially succeeded (${sr.succeededCount}/${sr.totalDispatches}, ${sr.failedCount} failed).`,
			error: `Partial Showrunner publish failure (${sr.failedCount}/${sr.totalDispatches} failed)${sr.error ? `: ${sr.error}` : ''}`
		};
	}

	const pendingNote =
		sr.reviewPendingCount > 0 ? ` (${sr.reviewPendingCount} pending review)` : '';
	return {
		status: 'completed',
		detail: `${baseDetail} + ${params.selectedShowrunnerCount} Showrunner(s)${pendingNote}.`
	};
}
