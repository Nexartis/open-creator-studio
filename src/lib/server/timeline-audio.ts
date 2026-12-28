// SPDX-License-Identifier: MIT
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { audioTiming } from '$lib/server/timeline-cues';
import type { PlannedAudioClip } from '$lib/studio/timeline-windows';

/** Use the same source, edit envelope, and bus processing for the WAV, audition and MP4. */
export function timelineMix(activeAudio: PlannedAudioClip[], targetAudioDuration: number) {
	if (!activeAudio.length) throw new Error('no_active_audio_clips_to_master');
	const roots = resolveAllAuthorizedMediaRoots();
	const inputArgs: string[] = [];
	const filters: string[] = [];
	const windowMaps: string[] = [];
	const musicLabels: string[] = [];
	const voiceLabels: string[] = [];
	const sfxLabels: string[] = [];

	activeAudio.forEach((clip, idx) => {
		const src = assertPathWithinMediaRoots(clip.sourcePath, roots).realPath;
		inputArgs.push('-i', src);
		const { delayMs, trimStart, dur } = audioTiming(clip, idx);
		const gain = Number.isFinite(clip.gainDb) ? clip.gainDb : 0;
		const fadeIn = Number.isFinite(clip.fadeInSeconds ?? 0.03)
			? Math.max(0, Math.min(3, clip.fadeInSeconds ?? 0.03))
			: 0.03;
		const fadeOut = Number.isFinite(clip.fadeOutSeconds ?? 0.1)
			? Math.max(0, Math.min(3, clip.fadeOutSeconds ?? 0.1))
			: 0.1;
		const audibleDuration = Math.min(dur, targetAudioDuration - delayMs / 1000);
		if (audibleDuration <= 0) throw new Error('audio_clip_outside_picture');
		const fadeOutStart = Math.max(0, audibleDuration - fadeOut);
		// FFmpeg interprets d=0 as its default ramp, even on a hard cut.
		const inFilter = Number(fadeIn.toFixed(3)) > 0 ? `,afade=t=in:st=0:d=${fadeIn.toFixed(3)}` : '';
		const outFilter = Number(fadeOut.toFixed(3)) > 0
			? `,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`
			: '';
		const rate = clip.playbackRate ?? 1;
		// Keep each tempo stage in the 0.5–2 range to avoid skipping input samples.
		const tempo = rate === 1 ? '' : rate >= 0.5 && rate <= 2
			? `,atempo=${rate}`
			: `,atempo=${Math.sqrt(rate)},atempo=${Math.sqrt(rate)}`;
		const voiceChain =
			clip.bus === 'voice'
				? ',highpass=f=85,equalizer=f=3200:t=q:w=1.4:g=2.5,acompressor=threshold=-18dB:ratio=3:attack=8:release=110'
				: '';

		// Require a decoded sample at the end of each requested source window, before
		// tempo, mixing or padding can conceal a short input. Allow 1 ms for rounding.
		const lastSample = Math.max(0, Math.round((audibleDuration * rate - 0.001) * 48000));
		windowMaps.push('-map', `[check${idx}]`);
		filters.push(
			`[${idx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${trimStart}:duration=${dur * rate},asetpts=PTS-STARTPTS,asplit=2[raw${idx}][span${idx}]`,
			`[span${idx}]atrim=start_sample=${lastSample}:end_sample=${lastSample + 1},asetpts=PTS-STARTPTS[check${idx}]`,
			`[raw${idx}]anull${tempo},atrim=duration=${dur}${voiceChain}${inFilter}${outFilter},volume=${gain}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${targetAudioDuration.toFixed(3)},atrim=0:${targetAudioDuration.toFixed(3)}[a${idx}]`
		);
		if (clip.bus === 'voice') voiceLabels.push(`[a${idx}]`);
		else if (clip.bus === 'sfx') sfxLabels.push(`[a${idx}]`);
		else musicLabels.push(`[a${idx}]`);
	});

	const busOutputs: string[] = [];
	let musicBusLabel: string | null = null;
	if (musicLabels.length === 1) {
		musicBusLabel = musicLabels[0];
	} else if (musicLabels.length > 1) {
		filters.push(`${musicLabels.join('')}amix=inputs=${musicLabels.length}:normalize=0[mbus]`);
		musicBusLabel = '[mbus]';
	}

	let voiceBusLabel: string | null = null;
	if (voiceLabels.length === 1) {
		voiceBusLabel = voiceLabels[0];
	} else if (voiceLabels.length > 1) {
		filters.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0[vbus]`);
		voiceBusLabel = '[vbus]';
	}

	if (sfxLabels.length === 1) {
		busOutputs.push(sfxLabels[0]);
	} else if (sfxLabels.length > 1) {
		filters.push(`${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:normalize=0[sbus]`);
		busOutputs.push('[sbus]');
	}

	// Automatic broadcast sidechain ducking when both music and voice are active
	if (musicBusLabel && voiceBusLabel) {
		filters.push(`${voiceBusLabel}asplit=2[vsc][vout]`);
		filters.push(
			`${musicBusLabel}[vsc]sidechaincompress=threshold=0.025:ratio=4.5:attack=15:release=220[mduck]`
		);
		busOutputs.push('[mduck]', '[vout]');
	} else {
		if (musicBusLabel) busOutputs.push(musicBusLabel);
		if (voiceBusLabel) busOutputs.push(voiceBusLabel);
	}

	const amix =
		busOutputs.length === 1
			? `${busOutputs[0]}atrim=0:${targetAudioDuration.toFixed(3)}[aout]`
			: `${busOutputs.join('')}amix=inputs=${busOutputs.length}:normalize=0,atrim=0:${targetAudioDuration.toFixed(3)}[aout]`;

	return {
		inputArgs: ['-abort_on', 'empty_output_stream', ...inputArgs],
		graph: [...filters, amix].join(';'),
		checkOutput: [...windowMaps, '-f', 'null', '-']
	};
}
