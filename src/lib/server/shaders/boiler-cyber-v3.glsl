// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio V3 — Boiler Room x Cyber Underground Real-Time Borealis Vulkan Shader

// Fast deterministic hash for per-frame organic grain & glitch band slicing
float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

vec4 hook() {
    vec2 uv = HOOKED_pos;
    float t = float(frame) / 60.0;
    float bpm = 124.0;
    float beat = t * (bpm / 60.0);
    float bFrac = fract(beat);
    float halfBarFrac = fract(beat * 0.5);
    float barIdx = floor(beat / 4.0);
    float dropActive = smoothstep(3.75, 3.92, t);

    // Sharp electronic kick envelope & half-bar transition impact
    float kick = pow(max(0.0, 1.0 - bFrac * 4.2), 2.6);
    float halfHit = pow(max(0.0, 1.0 - halfBarFrac * 6.5), 3.0);
    float cutPulse = pow(max(0.0, 1.0 - fract(beat * 0.5 + 0.015) * 9.0), 2.2);

    // 1. Beat-locked micro-zoom punch (subtle optical kick pressure)
    vec2 centered = uv - 0.5;
    float zoomAmt = 1.0 - (0.026 * kick * dropActive + 0.014 * halfHit);
    vec2 p = centered * zoomAmt + 0.5;

    // 2. Aggressive GLSL glitch slice displacement / datamosh shear on beat impacts & pre-drop panic
    float panicGlitch = (1.0 - dropActive) * step(0.74, hash11(floor(t * 22.0)));
    float beatGlitch = dropActive * step(0.76, hash11(floor(beat * 4.0) + 17.3)) * (0.35 + 0.85 * halfHit);
    float glitchEnergy = max(panicGlitch * 0.9, beatGlitch);

    float bandIdx = floor(p.y * 26.0);
    float bandRnd = hash11(bandIdx * 13.7 + floor(t * 30.0));
    float sliceMask = step(0.84, bandRnd) * glitchEnergy;
    float sliceShift = (hash11(bandIdx + floor(t * 60.0)) - 0.5) * 0.075 * sliceMask;
    p.x = clamp(p.x + sliceShift, 0.001, 0.999);

    // Blocky datamosh micro-tear near half-bar cuts
    float macroBand = floor(p.y * 7.0);
    float macroTrigger = step(0.88, hash11(macroBand * 5.1 + floor(t * 16.0))) * cutPulse * dropActive;
    p.x = clamp(p.x + (hash11(macroBand + barIdx) - 0.5) * 0.09 * macroTrigger, 0.001, 0.999);

    // 3. Radial kick-reactive RGB chromatic aberration + horizontal glitch split
    vec2 dir = centered;
    float caStrength = 0.0028 + 0.0085 * kick * dropActive + 0.014 * sliceMask + 0.012 * panicGlitch;
    vec2 rUv = clamp(p + dir * caStrength + vec2(0.004 * sliceMask, 0.0), 0.001, 0.999);
    vec2 gUv = clamp(p, 0.001, 0.999);
    vec2 bUv = clamp(p - dir * caStrength - vec2(0.004 * sliceMask, 0.0), 0.001, 0.999);

    vec3 col;
    col.r = HOOKED_tex(rUv).r;
    col.g = HOOKED_tex(gUv).g;
    col.b = HOOKED_tex(bUv).b;

    // 4. Anamorphic horizontal strobe lens flare / bright-pass halation streak
    vec3 streak = vec3(0.0);
    for (int i = -4; i <= 4; i++) {
        float fi = float(i);
        vec2 suv = clamp(p + vec2(fi * 0.014, 0.0), 0.001, 0.999);
        vec3 s = HOOKED_tex(suv).rgb;
        float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
        float hi = max(0.0, lum - 0.62);
        float w = 1.0 - abs(fi) / 5.0;
        streak += s * hi * w;
    }
    streak *= (0.11 + 0.24 * kick * dropActive);
    // Tint anamorphic streak subtly acid-cyan / ice-white post-drop, crimson pre-drop
    vec3 flareTint = mix(vec3(1.35, 0.28, 0.32), vec3(0.75, 1.15, 1.25), dropActive);
    col += streak * flareTint;

    // 5. High-contrast Boiler Room darkroom grade (crushed obsidian blacks, punchy highlights)
    col = clamp((col - 0.03) * 1.12, 0.0, 1.0);
    // Subtle S-curve contrast
    col = mix(col, col * col * (3.0 - 2.0 * col), 0.28);
    // Cool underground shadows + crisp neutral/acid highlights
    float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col += vec3(-0.012, 0.006, 0.022) * (1.0 - luma);

    // 6. Strobe flash pulse on hard drop & selected half-bar hits
    float dropFlash = exp(-abs(t - 3.871) * 16.0) * 0.72;
    float strobeHit = step(0.86, hash11(floor(beat * 2.0) + 3.1)) * halfHit * dropActive * 0.22;
    col += vec3(0.95, 1.0, 1.0) * (dropFlash + strobeHit);

    // Brief 1-frame brutalist negative invert flash right before the drop (t ~ 3.78s)
    float invertFlash = step(3.75, t) * step(t, 3.82);
    col = mix(col, vec3(1.0) - col, invertFlash * 0.88);

    // 7. Edge vignette + fine 35mm cinema grain (keeps gradients ultra-clean, zero banding)
    float vig = 1.0 - dot(centered * 1.25, centered * 1.25) * 0.52;
    col *= clamp(vig, 0.42, 1.0);
    float grain = (hash21(uv * vec2(1920.0, 1080.0) + vec2(float(frame) * 17.3, float(frame) * 7.1)) - 0.5) * 0.042;
    col = clamp(col + grain, 0.0, 1.0);

    return vec4(col, 1.0);
}
