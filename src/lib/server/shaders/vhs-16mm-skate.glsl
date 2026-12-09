// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio — 1980s/90s VX1000 & 16mm Skate Tape Analog Shader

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
    vec2 centered = uv - 0.5;
    float edgeDist = length(centered);

    // Subtle analog horizontal tape jitter on occasional scan bands
    float lineHash = hash11(floor(uv.y * 240.0) + floor(t * 24.0) * 19.7);
    float jitter = (lineHash - 0.5) * 0.0014 * step(0.86, lineHash);
    vec2 p = vec2(clamp(uv.x + jitter, 0.001, 0.999), uv.y);

    // Warm VHS/Hi8 horizontal chroma bleed (luma stays sharp, color bleeds right)
    vec3 lumaCol = HOOKED_tex(p).rgb;
    vec3 chromaShiftR = HOOKED_tex(clamp(p + vec2(0.0024, 0.0), 0.001, 0.999)).rgb;
    vec3 chromaShiftB = HOOKED_tex(clamp(p - vec2(0.0022, 0.0), 0.001, 0.999)).rgb;
    vec3 col = vec3(
        mix(lumaCol.r, chromaShiftR.r, 0.52),
        lumaCol.g,
        mix(lumaCol.b, chromaShiftB.b, 0.52)
    );

    // Warm sunset tape highlight roll-off + slightly lifted milky VHS blacks
    col = mix(vec3(0.032, 0.024, 0.030), col, 0.96);
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(col, col * vec3(1.05, 0.98, 0.91), smoothstep(0.4, 0.9, lum));

    // Tactile phosphor micro-scanlines + 16mm/VHS snow grain
    float scan = 0.965 + 0.035 * sin(uv.y * 1080.0 * 3.14159);
    col *= scan;

    float grain = (hash21(uv * vec2(960.0, 540.0) + fract(t * 31.37)) - 0.5) * 0.036;
    col += vec3(grain);

    // Subtle fisheye/camcorder corner falloff
    float vig = 1.0 - smoothstep(0.46, 0.92, edgeDist) * 0.34;
    col *= vig;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
