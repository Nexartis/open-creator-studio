// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio — Astrolabe Gold & Lapis Painted Cel Atmosphere

float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

vec4 hook() {
    vec2 uv = HOOKED_pos;
    float t = float(frame) / 60.0;
    vec2 centered = uv - 0.5;
    float edgeDist = length(centered);

    vec3 col = HOOKED_tex(uv).rgb;

    // Soft radial storybook gold bloom on bright lanterns, stars, and cel highlights
    vec3 bloom = vec3(0.0);
    for (int ix = -2; ix <= 2; ix++) {
        for (int iy = -1; iy <= 1; iy++) {
            vec2 off = vec2(float(ix) * 0.0024, float(iy) * 0.0036);
            vec3 s = HOOKED_tex(clamp(uv + off, 0.001, 0.999)).rgb;
            float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
            bloom += max(vec3(0.0), s - vec3(0.70)) * smoothstep(0.60, 1.0, lum);
        }
    }
    bloom /= 15.0;
    col += bloom * vec3(1.0, 0.84, 0.44) * 0.28;

    // Golden lapis shadow depth + warm parchment highlight glow
    col = clamp(col, 0.0, 1.0);
    float lum = clamp(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    vec3 lapisShadow = vec3(0.015, 0.026, 0.068);
    col += lapisShadow * pow(max(0.0, 1.0 - lum), 2.2) * 0.75;
    col = mix(col, col * vec3(1.03, 0.99, 0.92), smoothstep(0.55, 0.95, lum));

    // Gentle S-curve keeping painted cel midtones luminous
    vec3 cClamped = clamp(col, 0.0, 1.0);
    vec3 sCurve = cClamped * cClamped * (3.0 - 2.0 * cClamped);
    col = mix(cClamped, sCurve, 0.18);

    // Fine animation-cel paper tooth
    float tooth = (hash21(uv * vec2(1280.0, 720.0) + floor(t * 12.0) * 7.13) - 0.5) * 0.016;
    col += vec3(tooth);

    float vig = 1.0 - smoothstep(0.52, 0.98, edgeDist) * 0.22;
    col *= vig;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
