// SPDX-License-Identifier: MIT
//!HOOK MAIN
//!BIND HOOKED
//!DESC Open Creator Studio — High-Contrast Silver-Gelatin Monochrome + Selective Spot Accent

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

    vec3 src = HOOKED_tex(uv).rgb;
    float maxC = max(src.r, max(src.g, src.b));
    float minC = min(src.r, min(src.g, src.b));
    float sat = (maxC > 0.001) ? (maxC - minC) / maxC : 0.0;

    // Dramatic orthochromatic B&W luminance + silver-gelatin contrast curve
    float lum = dot(src, vec3(0.26, 0.62, 0.12));
    float bw = clamp((lum - 0.5) * 1.24 + 0.5, 0.0, 1.0);
    bw = mix(bw, bw * bw * (3.0 - 2.0 * bw), 0.35);

    // Selective spot accent preservation: luminous crimson/amber gold & electric cyan pop cleanly!
    float warmSpot = smoothstep(0.46, 0.72, sat) * smoothstep(0.18, 0.42, src.r - src.b);
    float cyanSpot = smoothstep(0.52, 0.78, sat) * smoothstep(0.18, 0.42, min(src.g, src.b) - src.r);
    float spotMask = clamp(max(warmSpot, cyanSpot), 0.0, 1.0) * smoothstep(0.16, 0.36, maxC);

    vec3 col = mix(vec3(bw) * vec3(0.99, 1.00, 1.02), src * 1.08, spotMask * 0.88);

    // Tactile Tri-X 400 grain + dramatic edge falloff
    float grain = (hash21(uv * vec2(1920.0, 1080.0) + fract(t * 29.71)) - 0.5) * 0.032;
    col += vec3(grain);

    float vig = 1.0 - smoothstep(0.46, 0.94, edgeDist) * 0.34;
    col *= vig;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
