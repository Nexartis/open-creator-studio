#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Human Creativity Studio — Local Kokoro-82M ONNX Voice & Character Synthesis Engine.

Features:
- Built-in Omarchy / AIMVC pronunciation dictionary (e.g. Omarchy -> Oh-mahchee, silent R per DHH / omachee.org)
- Named Character Voice Recipes (Bezz soft muppet astronaut blends!)
- Arbitrary 256-dim voice style embedding blending: --voice "am_puck:0.55,bm_fable:0.25,af_nicole:0.20"
- Optional FFmpeg librubberband pitch & formant character shaping (--pitch-semitones, --formant-ratio)
"""
import argparse
import os
import re
import shutil
import subprocess
import tempfile
import time
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro


# Named character voice blends (all sum to 1.0 over Kokoro-82M 256-dim style vectors)
CHARACTER_VOICES: dict[str, dict[str, float]] = {
    # Signature Bezz: soft, warm, slightly high-pitched muppet-vibe male astronaut VJ
    "bezz_signature": {"am_puck": 0.52, "af_nicole": 0.28, "bm_fable": 0.20},
    "bezz_soft_muppet": {"am_puck": 0.56, "af_nicole": 0.24, "bm_fable": 0.20},
    "bezz_velvet_kermit": {"am_puck": 0.48, "af_nicole": 0.32, "bm_daniel": 0.20},
    "bezz_warm_astro": {"am_puck": 0.42, "bm_fable": 0.36, "af_sky": 0.22},
    "bezz_gentle_spark": {"am_puck": 0.62, "af_sky": 0.23, "am_liam": 0.15},
    "bezz_cozy_narrator": {"bm_fable": 0.45, "am_puck": 0.35, "af_nicole": 0.20},
}

# Default subtle pitch/formant nudges for named characters when not explicitly overridden
CHARACTER_SHAPING: dict[str, tuple[float, float]] = {
    # (pitch_semitones, formant_ratio) — formant > 1.0 brightens vocal tract subtly (muppet warmth)
    "bezz_signature": (1.7, 1.08),
    "bezz_soft_muppet": (1.6, 1.07),
    "bezz_velvet_kermit": (2.1, 1.11),
    "bezz_warm_astro": (1.2, 1.05),
    "bezz_gentle_spark": (1.8, 1.08),
    "bezz_cozy_narrator": (0.8, 1.04),
}

# Canonical pronunciation fixes (case-insensitive word/phrase replacements)
PRONUNCIATION_RULES: list[tuple[str, str]] = [
    (r"\bomarchyrocks\.com\b", "Oh-mahchee rocks dot com"),
    (r"\bomarchyrocks\b", "Oh-mahchee rocks"),
    (r"\bomarchy\b", "Oh-mahchee"),
    (r"\bcubicube\.com\b", "Cue-bee-cube dot com"),
    (r"\bcubicubes?\b", "Cue-bee-cube"),
    (r"\bocmeco\.org\b", "O C M E co dot org"),
    (r"\bocmeco\b", "O C M E co"),
    (r"\bcreator\s+cubi\b", "Creator Cue-bee"),
    (r"\bshowrunner\s+cubi\b", "Show-runner Cue-bee"),
    (r"\bbroadcaster\s+cubi\b", "Broadcaster Cue-bee"),
    (r"\bcore\s+cubis?\b", "Core Cue-bee"),
    (r"\bcubi\b", "Cue-bee"),
    (r"\bhyprland\b", "Hyperland"),
    (r"\baimvc\b", "A I M V C"),
    (r"\bocme\b", "O C M E"),
    (r"\bc2pa\b", "C 2 P A"),
    (r"\brtmp\b", "R T M P"),
    (r"\bhls\b", "H L S"),
    (r"\bllms\.txt\b", "L L M S dot text"),
    (r"\bmcp\b", "M C P"),
    (r"\bqt6\b", "Cute six"),
]


def apply_pronunciation_fixes(text: str) -> str:
    out = text
    for pattern, repl in PRONUNCIATION_RULES:
        out = re.sub(pattern, repl, out, flags=re.IGNORECASE)
    return out


def resolve_voice_embedding(kokoro: Kokoro, voice_spec: str) -> tuple[str | np.ndarray, tuple[float, float] | None]:
    spec = voice_spec.strip()
    if spec in CHARACTER_VOICES:
        weights = CHARACTER_VOICES[spec]
        total = sum(weights.values())
        acc = None
        for name, w in weights.items():
            vec = kokoro.get_voice_style(name) * (w / total)
            acc = vec if acc is None else acc + vec
        return acc.astype(np.float32), CHARACTER_SHAPING.get(spec)

    if ":" in spec or "," in spec:
        parts = [p.strip() for p in spec.split(",") if p.strip()]
        pairs: list[tuple[str, float]] = []
        for p in parts:
            if ":" in p:
                name, w_str = p.split(":", 1)
                pairs.append((name.strip(), float(w_str.strip())))
            else:
                pairs.append((p, 1.0))
        total = sum(w for _, w in pairs) or 1.0
        acc = None
        for name, w in pairs:
            vec = kokoro.get_voice_style(name) * (w / total)
            acc = vec if acc is None else acc + vec
        return acc.astype(np.float32), None

    return spec, None


def apply_rubberband_shaping(in_wav: str, out_wav: str, pitch_semitones: float, formant_ratio: float) -> None:
    if abs(pitch_semitones) < 0.01 and abs(formant_ratio - 1.0) < 0.005:
        shutil.copy2(in_wav, out_wav)
        return
    pitch_scale = 2.0 ** (pitch_semitones / 12.0)
    # Use ffmpeg rubberband with formant preservation + gentle vocal tract brightening via subtle asetrate/rubberband combo
    # When formant_ratio != 1.0, shift overall pitch+formant slightly by formant_ratio, then compensate pitch via rubberband!
    if abs(formant_ratio - 1.0) >= 0.005:
        comp_pitch = pitch_scale / formant_ratio
        af = (
            f"asetrate=24000*{formant_ratio:.4f},"
            f"aresample=24000,"
            f"rubberband=tempo={1.0 / formant_ratio:.4f}:pitch={comp_pitch:.4f}:formant=preserved:pitchq=quality,"
            f"highpass=f=85,equalizer=f=320:t=q:w=1.2:g=-1.5,equalizer=f=2800:t=q:w=1.1:g=2.2"
        )
    else:
        af = f"rubberband=pitch={pitch_scale:.4f}:formant=preserved:pitchq=quality"

    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-i", in_wav, "-af", af, "-ar", "24000", "-ac", "1", out_wav,
    ]
    subprocess.run(cmd, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate local Kokoro-82M voice or blended character cue WAV")
    parser.add_argument("--model", required=True, help="Path to kokoro-v1.0.int8.onnx")
    parser.add_argument("--voices", required=True, help="Path to voices-v1.0.bin")
    parser.add_argument("--text", required=True, help="Spoken cue text")
    parser.add_argument(
        "--voice",
        default="bezz_soft_muppet",
        help="Voice preset, character name (bezz_soft_muppet, bezz_velvet_kermit, ...), or blend 'am_puck:0.6,af_nicole:0.4'",
    )
    parser.add_argument("--speed", type=float, default=0.96, help="Speech speed multiplier")
    parser.add_argument("--lang", default="en-us", help="Language code")
    parser.add_argument("--pitch-semitones", type=float, default=None, help="Override pitch shift in semitones")
    parser.add_argument("--formant-ratio", type=float, default=None, help="Override vocal-tract formant ratio (e.g. 1.08)")
    parser.add_argument("--no-pronunciation-fix", action="store_true", help="Disable Omarchy/AIMVC pronunciation dictionary")
    parser.add_argument("--out", required=True, help="Output WAV path")
    args = parser.parse_args()

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    t0 = time.perf_counter()
    spoken_text = args.text if args.no_pronunciation_fix else apply_pronunciation_fixes(args.text)

    kokoro = Kokoro(args.model, args.voices)
    voice_val, default_shaping = resolve_voice_embedding(kokoro, args.voice)
    samples, sample_rate = kokoro.create(
        spoken_text,
        voice=voice_val,
        speed=args.speed,
        lang=args.lang,
    )

    pitch_st = args.pitch_semitones if args.pitch_semitones is not None else (default_shaping[0] if default_shaping else 0.0)
    formant_r = args.formant_ratio if args.formant_ratio is not None else (default_shaping[1] if default_shaping else 1.0)

    if abs(pitch_st) >= 0.01 or abs(formant_r - 1.0) >= 0.005:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
            raw_path = tf.name
        try:
            sf.write(raw_path, samples, sample_rate)
            apply_rubberband_shaping(raw_path, args.out, pitch_st, formant_r)
        finally:
            if os.path.exists(raw_path):
                os.remove(raw_path)
        shaped, sr_out = sf.read(args.out)
        duration = len(shaped) / float(sr_out)
        sample_rate = sr_out
    else:
        sf.write(args.out, samples, sample_rate)
        duration = len(samples) / float(sample_rate)

    elapsed = time.perf_counter() - t0
    print(
        f"KOKORO_OK voice={args.voice} pitch={pitch_st:+.1f}st formant={formant_r:.2f} "
        f"duration={duration:.3f} sample_rate={sample_rate} elapsed={elapsed:.3f} out={args.out}"
    )


if __name__ == "__main__":
    main()
