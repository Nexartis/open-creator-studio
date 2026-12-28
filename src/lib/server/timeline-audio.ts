// SPDX-License-Identifier: MIT
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { audioTiming, startsBeforePictureEnd } from '$lib/server/timeline-cues';
import type { PlannedAudioClip } from '$lib/studio/timeline-windows';

/** Use the same source, edit envelope, and bus processing for the WAV, audition and MP4. */
export function timelineMix(clips: PlannedAudioClip[], targetAudioDuration: number, pictureDuration = targetAudioDuration) {
	// Exclude retained edits before opening files or assigning FFmpeg input and check indices.
	const pictureMs = Math.round(pictureDuration * 1000);
	const activeAudio = clips.filter((clip) => startsBeforePictureEnd(clip, pictureMs));
	if (!activeAudio.length) throw new Error('no_active_audio_clips_to_master');
	const outputSamples = Math.round(targetAudioDuration * 1000) * 48;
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
		// Put WAV and container audio on the same sample clock before trimming or fading.
		const rate = clip.playbackRate ?? 1;
		const audibleSamples = Math.min(Math.round(dur * 48000), (pictureMs - delayMs) * 48);
		const sourceSamples = Math.round(audibleSamples * rate);
		const attack = Math.round(fadeIn * 48000);
		const release = Math.round(fadeOut * 48000);
		// Omit zero-length fades so hard cuts never pick up a default ramp.
		const inFilter = attack > 0 ? `,afade=t=in:ss=0:ns=${attack}` : '';
		const outFilter = release > 0
			? `,afade=t=out:ss=${Math.max(0, audibleSamples - release)}:ns=${release}`
			: '';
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
		const lastSample = Math.max(0, sourceSamples - 48);
		windowMaps.push('-map', `[check${idx}]`);
		filters.push(
			`[${idx}:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asettb=1/48000,` +
				// Select in media time first. A delayed track's first decoded sample need not be at zero.
				`atrim=start=${trimStart},asetpts=N/SR/TB,atrim=end_sample=${sourceSamples},asplit=2[raw${idx}][span${idx}]`,
			`[span${idx}]atrim=start_sample=${lastSample}:end_sample=${lastSample + 1},asetpts=PTS-STARTPTS[check${idx}]`,
			`[raw${idx}]anull${tempo},atrim=end_sample=${audibleSamples},asetpts=N/SR/TB${voiceChain}${inFilter}${outFilter},` +
				`volume=${gain}dB,adelay=${delayMs}|${delayMs},apad=whole_len=${outputSamples},` +
				`atrim=end_sample=${outputSamples},asetnsamples=n=1024:p=0,asetpts=N/SR/TB[a${idx}]`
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
