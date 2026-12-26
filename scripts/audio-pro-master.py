#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Human Creativity Studio — Pro Local Audio Mastering & Multi-Band Stem Envelope Analyzer
Powered by Spotify Pedalboard (JUCE C++ DSP) + SciPy + NumPy (zero cloud APIs).

Subcommands:
  master        Apply broadcast-grade JUCE EQ, bus glue compression, gentle saturation, and peak control.
  analyze       Extract 60fps multi-band envelopes (sub/kick, punch, mid/voice, high/air, 64-pt waveform).
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, sosfiltfilt
from pedalboard import (
    Compressor,
    Distortion,
    Gain,
    HighShelfFilter,
    HighpassFilter,
    Limiter,
    LowShelfFilter,
    PeakFilter,
    Pedalboard,
)


def _parse_config_json(raw: str | None) -> dict | None:
    if not raw:
        return None
    text = raw.strip()
    if not text:
        return None
    if text.startswith("{"):
        return json.loads(text)
    cfg_path = Path(text)
    if cfg_path.exists():
        return json.loads(cfg_path.read_text(encoding="utf-8"))
    return json.loads(text)


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def cmd_master(args: argparse.Namespace) -> None:
    audio, sr = sf.read(args.input, dtype="float32", always_2d=True)
    # pedalboard expects shape (channels, samples)
    data = audio.T

    cfg = _parse_config_json(getattr(args, "config_json", None))
    mode_label = args.mode

    if cfg is not None:
        sub_db = _clamp(cfg.get("subWarmthBoostDb", 1.6), -6.0, 6.0)
        mud_db = _clamp(cfg.get("mudCutDb", -1.2), -6.0, 0.0)
        air_db = _clamp(cfg.get("airShelfBoostDb", 1.4), -6.0, 6.0)
        glue_enabled = bool(cfg.get("glueEnabled", cfg.get("busGlueCompression", True)))
        tape_drive_db = _clamp(cfg.get("tapeDriveDb", 0.8), 0.0, 6.0)
        tp_limit = _clamp(cfg.get("truePeakLimitDbtp", -1.0), -4.0, -0.1)
        stereo_width = _clamp(cfg.get("stereoWidth", 1.0), 0.5, 1.5)

        if data.shape[0] == 2 and abs(stereo_width - 1.0) > 0.01:
            mid = 0.5 * (data[0] + data[1])
            side = 0.5 * (data[0] - data[1]) * stereo_width
            data = np.vstack([mid + side, mid - side]).astype(np.float32)

        chain = [HighpassFilter(cutoff_frequency_hz=28.0)]
        if abs(sub_db) > 0.05:
            chain.append(LowShelfFilter(cutoff_frequency_hz=68.0, gain_db=sub_db, q=0.72))
        if abs(mud_db) > 0.05:
            chain.append(PeakFilter(cutoff_frequency_hz=280.0, gain_db=mud_db, q=1.15))
        if abs(air_db) > 0.05:
            chain.append(HighShelfFilter(cutoff_frequency_hz=11000.0, gain_db=air_db, q=0.72))
        if glue_enabled:
            chain.append(Compressor(threshold_db=-15.0, ratio=2.3, attack_ms=14.0, release_ms=130.0))
        if tape_drive_db > 0.05:
            chain.append(Distortion(drive_db=tape_drive_db))
        chain.append(Limiter(threshold_db=tp_limit, release_ms=48.0))
        board = Pedalboard(chain)
        mode_label = "config-json"
    elif args.mode == "voice":
        board = Pedalboard([
            HighpassFilter(cutoff_frequency_hz=85.0),
            PeakFilter(cutoff_frequency_hz=280.0, gain_db=-2.2, q=1.1),
            PeakFilter(cutoff_frequency_hz=3200.0, gain_db=3.4, q=1.0),
            HighShelfFilter(cutoff_frequency_hz=10500.0, gain_db=2.0, q=0.7),
            Compressor(threshold_db=-16.0, ratio=3.2, attack_ms=6.0, release_ms=95.0),
            Limiter(threshold_db=-1.0, release_ms=40.0),
        ])
    elif args.mode == "club":
        board = Pedalboard([
            HighpassFilter(cutoff_frequency_hz=28.0),
            LowShelfFilter(cutoff_frequency_hz=72.0, gain_db=2.2, q=0.7),
            PeakFilter(cutoff_frequency_hz=260.0, gain_db=-1.4, q=1.2),
            HighShelfFilter(cutoff_frequency_hz=11000.0, gain_db=1.8, q=0.7),
            Compressor(threshold_db=-12.0, ratio=2.6, attack_ms=12.0, release_ms=110.0),
            Distortion(drive_db=1.6),
            Gain(gain_db=0.6),
            Limiter(threshold_db=-0.6, release_ms=45.0),
        ])
    else:
        # "social-punch": crisp editorial master ready for 2-pass EBU R128 loudnorm
        board = Pedalboard([
            HighpassFilter(cutoff_frequency_hz=30.0),
            LowShelfFilter(cutoff_frequency_hz=68.0, gain_db=1.6, q=0.72),
            PeakFilter(cutoff_frequency_hz=290.0, gain_db=-1.2, q=1.15),
            PeakFilter(cutoff_frequency_hz=3000.0, gain_db=0.8, q=0.9),
            HighShelfFilter(cutoff_frequency_hz=11500.0, gain_db=1.5, q=0.7),
            Compressor(threshold_db=-14.0, ratio=2.2, attack_ms=14.0, release_ms=130.0),
            Distortion(drive_db=1.0),
            Limiter(threshold_db=-0.9, release_ms=50.0),
        ])

    processed = board(data, sr)
    # Prevent any NaN/clipping before downstream FFmpeg EBU R128 pass
    processed = np.nan_to_num(processed, nan=0.0, posinf=0.99, neginf=-0.99)
    processed = np.clip(processed, -0.995, 0.995)

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_path), processed.T, sr, subtype="FLOAT")

    peak_db = float(20.0 * np.log10(max(1e-7, float(np.max(np.abs(processed))))))
    rms_db = float(20.0 * np.log10(max(1e-7, float(np.sqrt(np.mean(processed ** 2))))))
    print(json.dumps({
        "ok": True,
        "engine": "pedalboard-juce",
        "mode": mode_label,
        "sampleRate": sr,
        "durationSeconds": round(processed.shape[1] / sr, 3),
        "peakDb": round(peak_db, 2),
        "rmsDb": round(rms_db, 2),
        "output": str(out_path),
    }))


def band_envelope(mono: np.ndarray, sr: int, low: float | None, high: float | None) -> np.ndarray:
    nyq = sr * 0.5
    if low is None and high is not None:
        sos = butter(4, min(high / nyq, 0.98), btype="lowpass", output="sos")
    elif low is not None and high is None:
        sos = butter(4, max(low / nyq, 0.0005), btype="highpass", output="sos")
    else:
        sos = butter(4, [max(low / nyq, 0.0005), min(high / nyq, 0.98)], btype="bandpass", output="sos")
    return sosfiltfilt(sos, mono)


def cmd_analyze(args: argparse.Namespace) -> None:
    audio, sr = sf.read(args.input, dtype="float32", always_2d=True)
    mono = np.mean(audio, axis=1).astype(np.float64)
    fps = int(args.fps)
    n_samples = len(mono)
    duration = n_samples / sr
    total_frames = max(1, int(np.ceil(duration * fps)))
    samples_per_frame = sr / fps

    # Zero-phase 4-band stem proxy envelopes (instant on ARM64, zero latency drift)
    sub_sig = band_envelope(mono, sr, 24.0, 115.0)
    punch_sig = band_envelope(mono, sr, 115.0, 420.0)
    mid_sig = band_envelope(mono, sr, 420.0, 3400.0)
    air_sig = band_envelope(mono, sr, 3400.0, min(16000.0, sr * 0.45))

    def frame_rms(sig: np.ndarray) -> np.ndarray:
        vals = np.zeros(total_frames, dtype=np.float64)
        for f in range(total_frames):
            s0 = int(f * samples_per_frame)
            s1 = min(n_samples, max(s0 + 1, int((f + 1) * samples_per_frame)))
            chunk = sig[s0:s1]
            vals[f] = np.sqrt(np.mean(chunk * chunk)) if len(chunk) else 0.0
        p95 = np.percentile(vals, 97) if len(vals) else 1.0
        scale = max(1e-6, float(p95))
        return np.clip(vals / scale, 0.0, 1.35)

    rms_arr = frame_rms(mono)
    sub_arr = frame_rms(sub_sig)
    punch_arr = frame_rms(punch_sig)
    mid_arr = frame_rms(mid_sig)
    air_arr = frame_rms(air_sig)

    # Kick onset detector via positive flux of sub-bass envelope
    kick_arr = np.zeros(total_frames, dtype=np.float64)
    prev = 0.0
    for f in range(total_frames):
        flux = max(0.0, sub_arr[f] - prev * 0.82)
        kick_arr[f] = min(1.0, flux * 2.4 + (0.35 if sub_arr[f] > 0.82 else 0.0))
        prev = sub_arr[f]

    # 64-point compact downsampled waveform per frame for crisp oscilloscope drawing
    waveforms = []
    win = max(64, int(samples_per_frame))
    for f in range(total_frames):
        s0 = int(f * samples_per_frame)
        s1 = min(n_samples, s0 + win)
        chunk = mono[s0:s1]
        if len(chunk) < 64:
            pts = np.zeros(64, dtype=np.float32)
        else:
            idx = np.linspace(0, len(chunk) - 1, 64).astype(int)
            pts = np.clip(chunk[idx], -1.0, 1.0)
        waveforms.append([round(float(v), 3) for v in pts])

    payload = {
        "fps": fps,
        "sampleRate": sr,
        "durationSeconds": round(duration, 4),
        "totalFrames": total_frames,
        "rms": [round(float(v), 4) for v in rms_arr],
        "sub": [round(float(v), 4) for v in sub_arr],
        "kick": [round(float(v), 4) for v in kick_arr],
        "punch": [round(float(v), 4) for v in punch_arr],
        "mid": [round(float(v), 4) for v in mid_arr],
        "air": [round(float(v), 4) for v in air_arr],
        "waveforms": waveforms,
    }

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "totalFrames": total_frames,
        "durationSeconds": round(duration, 3),
        "output": str(out_path),
    }))


def main() -> None:
    parser = argparse.ArgumentParser(description="DJ Squircle Studio Pro Audio Mastering & Stem Envelope Tool")
    sub = parser.add_subparsers(dest="command", required=True)

    p_master = sub.add_parser("master", help="Apply Pedalboard JUCE mastering chain")
    p_master.add_argument("--input", required=True)
    p_master.add_argument("--output", required=True)
    p_master.add_argument("--mode", "--preset", dest="mode", choices=["social-punch", "club", "voice"], default="social-punch")
    p_master.add_argument("--config-json", dest="config_json", default=None, help="JSON string or file path with custom mastering parameters")
    p_master.set_defaults(func=cmd_master)

    p_analyze = sub.add_parser("analyze", help="Extract 60fps multi-band stem envelopes + waveforms")
    p_analyze.add_argument("--input", required=True)
    p_analyze.add_argument("--output", required=True)
    p_analyze.add_argument("--fps", type=int, default=60)
    p_analyze.set_defaults(func=cmd_analyze)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
