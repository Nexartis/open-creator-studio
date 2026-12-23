// SPDX-License-Identifier: MIT
import { delimiter, join } from 'node:path';
import { existsSync } from 'node:fs';
import { catalog } from '../cloud-sandbox';
import { probeSystemSpeech } from '../system-speech';
import { probeAceMusic } from '../acemusic-client';
import { aceMusicRuntime, getStudioModelRegistryReport } from '../model-registry';
import type { EditorContext, inspectTimeline, sketchStoryboard } from './editor';

// File checks and read-only loopback status only. Never wake models or submit generation.
function hasBinary(name: string, path?: string) {
	if (path?.trim()) return existsSync(path.trim());
	const file = process.platform === 'win32' ? name + '.exe' : name;
	return Boolean(process.env.PATH?.split(delimiter).some((dir) => dir && existsSync(join(dir, file))));
}
export async function mediaCapabilities() {
	const probe = await probeAceMusic().catch(() => null);
	const flash = aceMusicRuntime(probe);
	const report = getStudioModelRegistryReport({ aceMusicCapability: flash });
	const ffmpeg = hasBinary('ffmpeg', process.env.OPEN_CREATOR_FFMPEG_PATH);
	const speech = await probeSystemSpeech(ffmpeg, hasBinary('ffprobe', process.env.OPEN_CREATOR_FFPROBE_PATH));
	const local = report.curated.map((m) => {
		const status = !m.mcpTool
			? 'catalog_only'
			: m.id === 'acemusic-v1-flash' && flash.service
				? probe?.readiness === 'ready'
					? 'service_ready'
					: 'service_warming'
				: m.ready
					? 'files_detected'
					: m.modelsReady && m.binaryReady
						? 'service_unavailable'
						: 'missing_files';
		return {
			id: m.id,
			name: m.name,
			modality: m.modality,
			tool: m.mcpTool,
			capabilities: m.capabilities,
			status,
			...(status === 'service_unavailable'
				? { next: 'Check the local runtime and active model in Model Lab.' }
				: {}),
			...(status === 'missing_files'
				? {
						missing: [...(!m.binaryReady ? ['binary'] : []), ...(!m.modelsReady ? ['weights'] : [])],
						next: m.installHint ?? 'Check the model registry and install the required files.'
					}
				: {}),
			...(m.id === 'acemusic-v1-flash'
				? {
						transport: flash.service ? 'loopback' : flash.cli ? 'cli' : null,
						serviceState: flash.service ? probe?.readiness : null,
						coverInputAvailable: flash.cli
					}
				: {})
		};
	});
	const operations = catalog();
	const cloud = ['fal', 'vivix'].map((provider) => {
		const models = operations.filter((m) => m.provider === provider);
		const enabled = models.filter((m) => !m.blocked).map((m) => m.id);
		return {
			provider,
			enabled,
			status: enabled.length
				? models.some((m) => m.status === 'simulation')
					? 'simulation'
					: 'operator_check_required'
				: 'disabled',
			next: enabled.length
				? 'Inspect studio_list_models and use Media providers for account verification.'
				: models[0]?.blocked
		};
	});
	const builtins = [
		...(process.platform === 'darwin'
			? [
					{
						id: 'macos-say',
						tool: 'studio_generate_system_speech',
						available: speech.ready
					}
				]
			: []),
		{ id: 'procedural-keyframe', tool: 'studio_generate_image', available: true },
		{ id: 'still-motion', tool: 'studio_animate_still', available: ffmpeg },
		{ id: 'audio-synth', tool: 'studio_generate_audio', available: ffmpeg }
	];
	return {
		builtins,
		local,
		cloud,
		scope: 'File, read-only loopback status and catalog checks only. No inference or cloud access was tested.'
	};
}

type Inspect = ReturnType<typeof inspectTimeline>;
type Board = ReturnType<typeof sketchStoryboard>;
type Media = Awaited<ReturnType<typeof mediaCapabilities>>;
export function editorCommand(text: string, s: EditorContext) {
	const scoped = s.endSeconds > s.startSeconds;
	const range = {
		projectId: s.projectId,
		...(scoped ? { startSeconds: s.startSeconds, endSeconds: s.endSeconds } : {})
	};
	if (/^inspect timeline[.!?]?$/i.test(text))
		return {
			name: 'studio_get_timeline',
			args: range,
			format: (raw: unknown) => {
				const t = raw as Inspect;
				const rows = t.clips
					.slice(0, 8)
					.map((c) => c.track + ' · ' + c.label + ' @ ' + c.startSeconds + 's (' + c.durationSeconds + 's)');
				return [
					t.durationSeconds +
						's cut · ' +
						t.bpm +
						' BPM · ' +
						t.total +
						' clips' +
						(scoped ? ' in selection' : ''),
					...rows,
					...(t.total > 8 ? ['+' + (t.total - 8) + ' more'] : [])
				].join('\n');
			}
		};
	const sketch = /^sketch storyboard(?:\s*:\s*([\s\S]+))?$/i.exec(text);
	if (sketch)
		return {
			name: 'studio_sketch_storyboard',
			args: { ...range, ...(sketch[1] ? { idea: sketch[1].slice(0, 500) } : {}) },
			format: (raw: unknown) => {
				const t = raw as Board;
				return [
					'Storyboard draft · ' + t.bpm + ' BPM',
					...t.shots.map((c) => c.startSeconds + '–' + c.endSeconds + 's · ' + c.visual + ' ' + c.audio)
				].join('\n');
			}
		};
	if (/^show generators[.!?]?$/i.test(text))
		return {
			name: 'studio_media_capabilities',
			args: {},
			format: (raw: unknown) => {
				const t = raw as Media;
				const installed = t.local.filter((m) => m.status === 'files_detected').map((m) => m.name);
				return [
					'Built in · ' +
						t.builtins
							.filter((m) => m.available)
							.map((m) => m.id)
							.join(', '),
					'Local model files · ' +
						(installed.join(', ') || 'None detected. Check Model Lab for installation options.'),
					...t.local
						.filter((m) => m.id === 'acemusic-v1-flash' && m.status !== 'files_detected')
						.map(
							(m) =>
								'ACE-Music V1 Flash · ' +
								(m.status === 'service_ready'
									? 'Local service ready'
									: m.status === 'service_warming'
										? 'Local service available. Models need to warm up.'
										: m.status === 'service_unavailable'
											? 'Check the selected model in Model Lab.'
											: 'Start the local service or install the CLI and weights.')
						),
					...t.cloud.map(
						(c) =>
							c.provider +
							' · ' +
							(c.status === 'disabled'
								? c.next
								: c.status === 'simulation'
									? 'Local simulation'
									: c.enabled.length + ' presets. Verify access in Media providers.')
					)
				].join('\n');
			}
		};
	return null;
}
