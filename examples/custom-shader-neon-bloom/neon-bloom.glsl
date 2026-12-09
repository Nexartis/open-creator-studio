// SPDX-License-Identifier: MIT
// @name Neon Bloom Example
// @author Open Creator Studio Community
// @description Example custom libplacebo GLSL shader drop-in (<mediaRoot>/shaders/neon-bloom.glsl)

//!HOOK MAIN
//!BIND HOOKED
//!DESC Subtle warm highlight bloom and deep shadow lift

vec4 hook() {
    vec4 color = HOOKED_texOff(0);
    float luma = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
    float glow = smoothstep(0.68, 1.0, luma);
    vec3 tinted = color.rgb + glow * vec3(0.14, 0.08, 0.18);
    return vec4(clamp(tinted, 0.0, 1.0), color.a);
}
