/**
 * Shared GLSL ES 3.00 headers, UBO declarations, and ANGLE D3D11-safe utility functions.
 *
 * All shaders strictly avoid:
 *  - non-constant array indexing into uniform arrays (D3D11 FXC unroll hazard)
 *  - implicit int-to-float casts (explicit 0.0 / 1.0 literals everywhere)
 *  - pow(x, p) with x <= 0 (always guarded via max(x, 1e-5))
 */

export const FULLSCREEN_VERT = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
    // Procedural oversized full-screen triangle (zero VBO, zero quad diagonal seam)
    float x = float((gl_VertexID & 1) << 2) - 1.0;
    float y = float((gl_VertexID & 2) << 1) - 1.0;
    v_uv = vec2(x * 0.5 + 0.5, y * 0.5 + 0.5);
    gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

/**
 * Matches the 256-byte (64 x f32) AudioAnalysisFrame binary contract byte-for-byte
 * in WebGL2 std140 UBO layout (binding = 0).
 */
export const AUDIO_UNIFORMS_GLSL = `
layout(std140) uniform AudioUniforms {
    vec4 u_time;       // x: time_sec, y: dt_sec, z: track_progress (0..1), w: track_seed (0..1000)
    vec4 u_env;        // x: env_fast, y: env_med, z: section_energy, w: crest_factor
    vec4 u_bands0;     // x: band_sub, y: band_bass, z: band_low_mid, w: band_mid
    vec4 u_bands1;     // x: band_upper_mid, y: band_brilliance, z: harmonic_sustain, w: percussive_energy
    vec4 u_onsets;     // x: onset_global, y: onset_low (kick), z: onset_mid (snare), w: onset_high (hat)
    vec4 u_timbre;     // x: spectral_centroid, y: spectral_rolloff, z: spectral_flatness, w: stereo_width
    vec4 u_rhythm;     // x: bpm, y: beat_phase (0..1), z: bar_phase (0..1), w: beat_confidence (0..1)
    vec4 u_macro;      // x: macro_a, y: macro_b, z: macro_c, w: energy_odometer
    vec4 u_bark32[8];  // 32 Bark-spaced spectral profile bands
};
`;

/**
 * Unified Scene & Post-Processing UBO (64 bytes, 4 x vec4, binding = 1).
 */
export const SCENE_UNIFORMS_GLSL = `
layout(std140) uniform SceneUniforms {
    vec4 u_resolution; // xy: render target px, zw: 1.0 / render target px
    vec4 u_safe_zone;  // xy: normalized focal center shift, z: lyric rail width (0..0.5), w: lyric veil strength (0..1)
    vec4 u_morph;      // x: transition_t (0..1), y: visual_density (0.3..1.8), z: motion_intensity (0.2..2.0), w: is_silent (0..1)
    vec4 u_params;     // x: pixel_scale (1..6), y: chromatic_offset (0..2), z: dither_mode (0..3), w: dpr
};
`;

/**
 * Shared GLSL ES 3.00 math, noise, curl, OKLab, Bark sampler, and 8x8 Bayer utilities.
 */
export const GLSL_COMMON_UTILS = `
const float PI = 3.14159265359;
const float TAU = 6.28318530718;

mat2 rot2(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat2(c, -s, s, c);
}

float safePow(float x, float p) {
    return pow(max(x, 1e-5), p);
}

vec3 safePow3(vec3 x, float p) {
    return pow(max(x, vec3(1e-5)), vec3(p));
}

// ANGLE D3D11-safe constant-indexed accessor for u_bark32[8] (32 floats)
float getBarkBin(int idx) {
    int c = clamp(idx, 0, 31);
    int vIdx = c >> 2;
    int comp = c & 3;
    vec4 v = u_bark32[0];
    if (vIdx == 1) v = u_bark32[1];
    else if (vIdx == 2) v = u_bark32[2];
    else if (vIdx == 3) v = u_bark32[3];
    else if (vIdx == 4) v = u_bark32[4];
    else if (vIdx == 5) v = u_bark32[5];
    else if (vIdx == 6) v = u_bark32[6];
    else if (vIdx == 7) v = u_bark32[7];

    if (comp == 0) return v.x;
    if (comp == 1) return v.y;
    if (comp == 2) return v.z;
    return v.w;
}

// Smooth 1D harmonic sampler over the 32 Bark bands (t in [0, 1])
float sampleBark(float t) {
    float f = clamp(t, 0.0, 1.0) * 31.0;
    int i0 = int(floor(f));
    int i1 = min(i0 + 1, 31);
    float frac = fract(f);
    return mix(getBarkBin(i0), getBarkBin(i1), frac);
}

// Fast, artifact-free hashes (Dave Hoskins style)
float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}

// Smooth 2D value noise
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(i + vec2(0.0, 0.0));
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Ashima / Gustavson 2D Simplex Noise
vec3 _mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec2 _mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec3 _permute(vec3 x) { return _mod289(((x * 34.0) + 1.0) * x); }

float simplex2D(vec2 v) {
    const vec4 C = vec4(
        0.211324865405187,   // (3.0 - sqrt(3.0)) / 6.0
        0.366025403784439,   // 0.5 * (sqrt(3.0) - 1.0)
        -0.577350269189626,  // -1.0 + 2.0 * C.x
        0.024390243902439    // 1.0 / 41.0
    );
    vec2 i = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);

    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;

    i = _mod289(i);
    vec3 p = _permute(_permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));

    vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m = m * m;
    m = m * m;

    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;

    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);

    vec3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
}

// 4-octave rotated Fractal Brownian Motion (for low-frequency warp fields)
float fbm4(vec2 p) {
    const mat2 M = mat2(0.80, -0.60, 0.60, 0.80);
    float sum = 0.0;
    float amp = 0.52;
    for (int i = 0; i < 4; i++) {
        sum += amp * (0.5 + 0.5 * simplex2D(p));
        p = M * p * 2.03 + vec2(17.13, 31.71);
        amp *= 0.5;
    }
    return sum;
}

// 5-octave rotated Fractal Brownian Motion (zero axis alignment artifacts)
float fbm(vec2 p) {
    const mat2 M = mat2(0.80, -0.60, 0.60, 0.80);
    float sum = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 5; i++) {
        sum += amp * (0.5 + 0.5 * simplex2D(p));
        p = M * p * 2.03 + vec2(17.13, 31.71);
        amp *= 0.5;
    }
    return sum;
}

// Divergence-free 2D curl noise from simplex potential
vec2 curlNoise(vec2 p) {
    const float e = 0.012;
    float n1 = simplex2D(p + vec2(0.0, e));
    float n2 = simplex2D(p - vec2(0.0, e));
    float n3 = simplex2D(p + vec2(e, 0.0));
    float n4 = simplex2D(p - vec2(e, 0.0));
    float inv2e = 1.0 / (2.0 * e);
    return vec2((n1 - n2) * inv2e, -(n3 - n4) * inv2e);
}

// sRGB <-> Linear <-> OKLab perceptual color space (Bjorn Ottosson)
vec3 srgbToLinear(vec3 c) {
    vec3 cl = clamp(c, 0.0, 1.0);
    return mix(
        cl / 12.92,
        safePow3((cl + 0.055) / 1.055, 2.4),
        step(vec3(0.04045), cl)
    );
}

vec3 linearToSrgb(vec3 c) {
    vec3 cl = clamp(c, 0.0, 1.0);
    return mix(
        12.92 * cl,
        1.055 * safePow3(cl, 1.0 / 2.4) - 0.055,
        step(vec3(0.0031308), cl)
    );
}

// Lightness-only OKLab L from sRGB (skips unused a/b channels in hot post-process pass)
float srgbToOklabL(vec3 srgb) {
    vec3 c = srgbToLinear(srgb);
    float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
    float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
    float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;

    float l_ = safePow(l, 0.33333333);
    float m_ = safePow(m, 0.33333333);
    float s_ = safePow(s, 0.33333333);

    return 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
}

vec3 srgbToOklab(vec3 srgb) {
    vec3 c = srgbToLinear(srgb);
    float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
    float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
    float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;

    float l_ = safePow(l, 0.33333333);
    float m_ = safePow(m, 0.33333333);
    float s_ = safePow(s, 0.33333333);

    return vec3(
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    );
}

vec3 oklabToSrgb(vec3 lab) {
    float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
    float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
    float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;

    float l = l_ * l_ * l_;
    float m = m_ * m_ * m_;
    float s = s_ * s_ * s_;

    vec3 lin = vec3(
        +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    );
    return linearToSrgb(lin);
}

// Canonical 8x8 ordered Bayer threshold matrix via pure integer bit ops (zero LUT, zero dynamic indexing)
float bayer8x8(vec2 p) {
    ivec2 q = ivec2(mod(floor(p), 8.0));
    int x = q.x;
    int y = q.y;
    int xc = x ^ y;
    int b0 = (((xc & 1) << 1) | (y & 1)) << 4;
    int b1 = ((((xc >> 1) & 1) << 1) | ((y >> 1) & 1)) << 2;
    int b2 = ((((xc >> 2) & 1) << 1) | ((y >> 2) & 1));
    return (float(b0 | b1 | b2) + 0.5) / 64.0;
}
`;

export function buildFragmentShader(body: string): string {
  return `#version 300 es
precision highp float;
precision highp int;

in vec2 v_uv;
out vec4 fragColor;

${AUDIO_UNIFORMS_GLSL}
${SCENE_UNIFORMS_GLSL}
${GLSL_COMMON_UTILS}
${body}
`;
}
