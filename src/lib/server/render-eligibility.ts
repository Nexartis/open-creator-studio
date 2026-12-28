// SPDX-License-Identifier: MIT
import type { StudioStore } from './studio-store';
import { renderTimingKey } from './timeline-cues';

type Receipt = ReturnType<StudioStore['matchUploadReceipts']>[number];

interface PassedRender {
	projectId: string;
	revision: number;
	sha256: string;
	audioSha256: string;
	peaksSha256: string;
}

export function savePassedRender(store: StudioStore, id: string, passed: PassedRender) {
	store.setMeta(`render_qc_v1:${id}`, JSON.stringify({ ...passed, id }));
}

// The older sources-v1 record only attests the input lineage. It cannot attest QC.
export function currentPassedRender(store: StudioStore, receipt: Receipt): PassedRender | null {
	if (receipt.kind !== 'timeline-master' || receipt.status !== 'completed') return null;
	const raw = store.getMeta(`render_qc_v1:${receipt.id}`);
	if (!raw) return null;
	try {
		const passed = JSON.parse(raw) as PassedRender & { id: string };
		if (passed.id !== receipt.id) return null;
		const timeline = store.getTimeline(receipt.projectId, { initialize: false });
		if (passed.projectId !== receipt.projectId || passed.revision !== timeline.revision ||
			passed.sha256 !== receipt.sha256 || timeline.lastMasterPath !== receipt.outputPath) return null;
		const binding = store.getMeta(renderTimingKey(receipt.projectId, receipt.outputPath));
		const prefix = `sources-v1:${passed.revision}:${passed.sha256}:`;
		if (!binding?.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(binding.slice(prefix.length))) return null;
		return passed;
	} catch {
		return null;
	}
}
