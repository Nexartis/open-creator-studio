// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio — Lunar Gold Real-Time Borealis Vulkan Shader (128 BPM)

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
    float bpm = 128.0;
    float beat = t * (bpm / 60.0);
    float bFrac = fract(beat);
    float halfBarFrac = fract(beat * 0.5);
    float barIdx = floor(beat / 4.0);

    // Beat drop activates cleanly at 3.75s (Bar 3)
    float dropActive = smoothstep(3.65, 3.80, t);
    // Golden golden world shift around 33.75s - 41.25s (Bars 19-22)
    float goldenWindow = smoothstep(33.5, 34.0, t) * (1.0 - smoothstep(41.0, 41.5, t));

    // Crisp 128 BPM kick & half-bar transition impulses
    float kick = pow(max(0.0, 1.0 - bFrac * 4.5), 2.8);
    float halfHit = pow(max(0.0, 1.0 - halfBarFrac * 7.0), 3.0);

    // 1. Subtle optical beat-locked micro-zoom (preserves crispness on live UI text!)
    vec2 centered = uv - 0.5;
    float zoomAmt = 1.0 - (0.015 * kick * dropActive + 0.008 * halfHit);
    vec2 p = centered * zoomAmt + 0.5;

    // 2. Controlled glitch slice ONLY during cold-open villain glitch (<2.2s) & exact skin morph (~33.75s)
    float coldGlitch = (1.0 - smoothstep(1.9, 2.2, t)) * step(0.76, hash11(floor(t * 24.0)));
    float morphPulse = exp(-pow((t - 33.75) * 4.5, 2.0));
    float glitchEnergy = max(coldGlitch * 0.85, morphPulse * 1.1);

    float bandIdx = floor(p.y * 28.0);
    float sliceMask = step(0.82, hash11(bandIdx * 17.3 + floor(t * 36.0))) * glitchEnergy;
    p.x = clamp(p.x + (hash11(bandIdx + floor(t * 60.0)) - 0.5) * 0.065 * sliceMask, 0.001, 0.999);

    // 3. Surgical radial RGB prism aberration (tight on UI shots, punchier on kicks/transitions)
    float edgeDist = length(centered);
    float caStrength = (0.0016 + 0.0052 * kick * dropActive + 0.014 * sliceMask) * (0.45 + 1.15 * edgeDist);
    vec2 rUv = clamp(p + centered * caStrength, 0.001, 0.999);
    vec2 gUv = clamp(p, 0.001, 0.999);
    vec2 bUv = clamp(p - centered * caStrength, 0.001, 0.999);

    vec3 col;
    col.r = HOOKED_tex(rUv).r;
    col.g = HOOKED_tex(gUv).g;
    col.b = HOOKED_tex(bUv).b;

    // 4. Anamorphic highlight bloom streak on bright neon/gold UI highlights
    vec3 bloom = vec3(0.0);
    for (int i = -3; i <= 3; i++) {
        vec2 off = vec2(float(i) * 0.0032, 0.0);
        vec3 s = HOOKED_tex(clamp(p + off, 0.001, 0.999)).rgb;
        float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
        bloom += max(vec3(0.0), s - vec3(0.76)) * (1.0 - abs(float(i)) / 4.0) * smoothstep(0.65, 1.0, lum);
    }
    vec3 tintLunar = vec3(0.22, 0.88, 1.0);
    vec3 tintGolden = vec3(0.98, 0.76, 0.30);
    vec3 bloomTint = mix(tintLunar, tintGolden, goldenWindow);
    col += bloom * bloomTint * (0.055 + 0.065 * kick * dropActive);

    // 5. Crisp editorial S-curve + Lunar indigo / Golden gold subtle shadow grade
    col = clamp(col, 0.0, 1.0);
    vec3 sCurve = col * col * (3.0 - 2.0 * col);
    col = mix(col, sCurve, 0.24);
    vec3 shadowLift = mix(vec3(0.008, 0.014, 0.032), vec3(0.026, 0.018, 0.008), goldenWindow);
    col += shadowLift * (1.0 - col);

    // 6. Subtle tactile 35mm micro-grain & clean radial vignette
    float grain = (hash21(uv * vec2(1920.0, 1080.0) + fract(t * 17.13)) - 0.5) * 0.022;
    col += vec3(grain);

    float vig = 1.0 - smoothstep(0.48, 0.94, edgeDist) * 0.30;
    col *= vig;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
