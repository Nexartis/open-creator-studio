// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio — Cinema Noir 35mm Warmth & Anamorphic Halation

float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

vec4 hook() {
    vec2 uv = HOOKED_pos;
    float t = float(frame) / 60.0;
    vec2 centered = uv - 0.5;
    float edgeDist = length(centered * vec2(1.0, 1.28));

    // Gentle 35mm optical breathing & anamorphic edge chroma
    float ca = 0.0012 * (0.4 + 1.1 * edgeDist);
    vec3 col;
    col.r = HOOKED_tex(clamp(uv + centered * ca, 0.001, 0.999)).r;
    col.g = HOOKED_tex(uv).g;
    col.b = HOOKED_tex(clamp(uv - centered * ca, 0.001, 0.999)).b;

    // Horizontal tungsten anamorphic halation streak on speculars
    vec3 halation = vec3(0.0);
    for (int i = -4; i <= 4; i++) {
        vec2 off = vec2(float(i) * 0.0028, 0.0);
        vec3 s = HOOKED_tex(clamp(uv + off, 0.001, 0.999)).rgb;
        float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
        float w = 1.0 - abs(float(i)) / 5.0;
        halation += max(vec3(0.0), s - vec3(0.72)) * w * smoothstep(0.62, 1.0, lum);
    }
    col += halation * vec3(1.0, 0.72, 0.34) * 0.075;

    // Cinema Noir 35mm S-curve: velvet shadows + warm tungsten highlights
    col = clamp(col, 0.0, 1.0);
    vec3 sCurve = col * col * (3.0 - 2.0 * col);
    col = mix(col, sCurve, 0.34);

    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    vec3 shadowTint = vec3(0.014, 0.012, 0.024);
    vec3 highlightTint = vec3(1.04, 0.97, 0.87);
    col = mix(col + shadowTint * (1.0 - lum), col * highlightTint, smoothstep(0.45, 0.95, lum));

    // Organic 35mm silver-halide film grain + oval anamorphic vignette
    float grain = (hash21(uv * vec2(1920.0, 1080.0) + fract(t * 23.17)) - 0.5) * 0.028;
    col += vec3(grain * (0.65 + 0.55 * (1.0 - lum)));

    float vig = 1.0 - smoothstep(0.44, 0.96, edgeDist) * 0.38;
    col *= vig;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
