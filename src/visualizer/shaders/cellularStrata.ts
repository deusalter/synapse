import { buildFragmentShader } from './common';

/**
 * Family 5: CELLULAR STRATA / STIPPLED SWARM
 * (Voronoi Ridge Attractors + GPU Feedback Stipple Field + Acid-Riso Moire Fringes)
 *
 * Pass 1 (Feedback, 0.65x viewport capped 960x540, RGBA16F):
 *   R = accumulated pointillist stipple density (0..1.5)
 *   G = Voronoi membrane ridge attraction energy (0..1)
 *   B = harmonic crystalline strata memory (0..1)
 *   A = transient shockwave & polarity flash (0..1)
 *
 * Pass 2 (Render, full-res):
 *   Composites crisp dual-scale Voronoi borders, feedback stipple swarm, and
 *   emergent climax Moire interference waves.
 */

export const CELLULAR_FEEDBACK_FRAG = buildFragmentShader(`
uniform sampler2D u_prevFeedback;
uniform float u_firstFrame;

// Returns vec4(edgeDist F2-F1, F1, cellIdHash, ridgeDirX) & outputs gradient dir toward nearest edge
vec3 voronoiEdge(vec2 x, float phase, out vec2 toEdgeDir) {
    vec2 n = floor(x);
    vec2 f = fract(x);

    vec2 mr1 = vec2(0.0);
    vec2 mr2 = vec2(0.0);
    vec2 bestCell = n;
    float md1 = 8.0;
    float md2 = 8.0;

    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 g = vec2(float(i), float(j));
            vec2 cell = n + g;
            vec2 o = hash22(cell);
            o = 0.5 + 0.42 * sin(phase + TAU * o);
            vec2 r = g + o - f;
            float d = dot(r, r);
            if (d < md1) {
                md2 = md1;
                mr2 = mr1;
                md1 = d;
                mr1 = r;
                bestCell = cell;
            } else if (d < md2) {
                md2 = d;
                mr2 = r;
            }
        }
    }

    vec2 diff = mr2 - mr1;
    float diffLen = max(length(diff), 1e-4);
    vec2 dir = diff / diffLen;
    float edgeDist = dot(0.5 * (mr1 + mr2), dir);
    toEdgeDir = dir;
    return vec3(edgeDist, sqrt(md1), hash12(bestCell));
}

void main() {
    vec2 uv = v_uv;
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 p = (uv - focal) * vec2(aspect, 1.0);

    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.35, 1.8);
    float phase = (u_macro.w * 0.28 + u_time.x * 0.24) * motion + u_time.w * 0.13;

    float cellScale = mix(3.4, 7.2, clamp(density * 0.48 + u_timbre.x * 0.32, 0.0, 1.0));
    vec2 toEdge = vec2(0.0);
    vec3 vor = voronoiEdge(p * cellScale, phase, toEdge);

    // Hybrid advection vector:
    //  - Low spectral flatness (tonal): particles condense onto crisp Voronoi membranes
    //  - High spectral flatness (noisy/cymbals): curl-noise disperses into stochastic ink swarm
    vec2 curl = curlNoise(p * 2.8 + vec2(phase * 0.35, -phase * 0.22));
    float tonalLock = 1.0 - clamp(u_timbre.z * 1.35, 0.0, 0.92);
    vec2 radialDir = normalize(p + vec2(1e-4));
    float shockPush = u_onsets.y * 0.012 * exp(-length(p) * 1.4);

    vec2 drift = mix(curl * 0.0042, toEdge * (0.0028 * smoothstep(0.02, 0.35, vor.x)), tonalLock);
    drift += radialDir * shockPush;

    vec2 advUV = clamp(uv - drift * motion, vec2(0.002), vec2(0.998));
    vec4 prev = u_firstFrame > 0.5 ? vec4(0.0) : texture(u_prevFeedback, advUV);

    // Trail persistence breathes smoothly with harmonic sustain
    float decay = mix(0.87, 0.955, clamp(u_bands1.z * 0.65 + (1.0 - u_env.z) * 0.25, 0.0, 1.0));
    float stippleMem = prev.r * decay;

    // Stochastic pointillist grain injection (delicate ink dust in quiet, dense swarm in climax)
    float grainGrid = mix(84.0, 168.0, clamp(u_timbre.y * 0.6 + density * 0.3, 0.0, 1.0));
    vec2 sCell = floor((p + curl * 0.04) * grainGrid);
    float tick = floor(u_time.x * mix(10.0, 26.0, u_env.y));
    float rnd = hash12(sCell + vec2(tick * 1.37, vor.z * 19.3));

    float ridgeWeight = 1.0 - smoothstep(0.015, 0.14, vor.x);
    float barkEnergy = sampleBark(clamp(vor.z, 0.0, 1.0));

    float spawnProb = mix(0.982, 0.89, clamp(u_env.z * 0.55 + ridgeWeight * 0.35 + u_onsets.w * 0.22, 0.0, 1.0));
    float freshGrain = smoothstep(spawnProb, 1.0, rnd) * (0.35 + 0.65 * barkEnergy + 0.45 * u_onsets.x);
    // Keep serene breathing stipples along Voronoi nodes even in quiet / silent passages
    float sereneDust = smoothstep(0.988, 1.0, hash12(sCell + vec2(floor(u_time.x * 4.0) * 3.1, 7.7))) * (0.28 + 0.45 * ridgeWeight);

    float stippleNext = clamp(stippleMem + freshGrain * 0.58 + sereneDust * 0.42, 0.0, 1.5);
    float ridgeNext = mix(prev.g * 0.90, ridgeWeight * (0.38 + 0.62 * barkEnergy), 0.28);
    float crystalNext = mix(prev.b * 0.95, smoothstep(0.15, 0.85, vor.y) * (0.3 + 0.7 * vor.z), 0.12);
    float shockNext = max(prev.a * 0.84, (u_onsets.y * 0.8 + u_onsets.z * 0.6) * smoothstep(0.35, 1.25, u_env.w));

    fragColor = vec4(stippleNext, ridgeNext, crystalNext, clamp(shockNext, 0.0, 1.0));
}
`);

export const CELLULAR_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_feedbackTex;

// Fast 3x3 Voronoi edge evaluation at full display resolution for razor-sharp ridges
vec2 voronoiSharp(vec2 x, float phase) {
    vec2 n = floor(x);
    vec2 f = fract(x);
    vec2 mr1 = vec2(0.0);
    vec2 mr2 = vec2(0.0);
    vec2 bestCell = n;
    float md1 = 8.0;
    float md2 = 8.0;

    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 g = vec2(float(i), float(j));
            vec2 cell = n + g;
            vec2 o = hash22(cell);
            o = 0.5 + 0.42 * sin(phase + TAU * o);
            vec2 r = g + o - f;
            float d = dot(r, r);
            if (d < md1) {
                md2 = md1;
                mr2 = mr1;
                md1 = d;
                mr1 = r;
                bestCell = cell;
            } else if (d < md2) {
                md2 = d;
                mr2 = r;
            }
        }
    }
    vec2 diff = mr2 - mr1;
    float edgeDist = dot(0.5 * (mr1 + mr2), diff / max(length(diff), 1e-4));
    return vec2(edgeDist, hash12(bestCell));
}

// Distance-only 3x3 Voronoi edge evaluation (skips unused cellId hash for secondary strata)
float voronoiEdgeDistOnly(vec2 x, float phase) {
    vec2 n = floor(x);
    vec2 f = fract(x);
    vec2 mr1 = vec2(0.0);
    vec2 mr2 = vec2(0.0);
    float md1 = 8.0;
    float md2 = 8.0;

    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 g = vec2(float(i), float(j));
            vec2 o = hash22(n + g);
            o = 0.5 + 0.42 * sin(phase + TAU * o);
            vec2 r = g + o - f;
            float d = dot(r, r);
            if (d < md1) {
                md2 = md1;
                mr2 = mr1;
                md1 = d;
                mr1 = r;
            } else if (d < md2) {
                md2 = d;
                mr2 = r;
            }
        }
    }
    vec2 diff = mr2 - mr1;
    return dot(0.5 * (mr1 + mr2), diff / max(length(diff), 1e-4));
}

void main() {
    vec2 uv = v_uv;
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 p = (uv - focal) * vec2(aspect, 1.0);

    vec4 fb = texture(u_feedbackTex, uv);

    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.35, 1.8);
    float phase = (u_macro.w * 0.28 + u_time.x * 0.24) * motion + u_time.w * 0.13;

    // Dual-scale Voronoi strata
    float scaleA = mix(3.4, 7.2, clamp(density * 0.48 + u_timbre.x * 0.32, 0.0, 1.0));
    vec2 vA = voronoiSharp(p * scaleA, phase);
    float vBEdge = voronoiEdgeDistOnly(p * (scaleA * 2.05) + vec2(3.7, -2.1), -phase * 0.7);

    float fwA = max(fwidth(vA.x), 0.004);
    float ridgeA = 1.0 - smoothstep(0.018, 0.018 + fwA * 2.0, vA.x);
    float ridgeB = (1.0 - smoothstep(0.012, 0.048, vBEdge)) * (0.25 + 0.45 * u_env.z);

    float cellBark = sampleBark(clamp(vA.y, 0.0, 1.0));
    float stipple = 1.0 - exp(-fb.r * 1.45);

    // Acid-risograph Moire interference fringes emerging during high energy & high spectral flatness
    float moireAmt = smoothstep(0.38, 0.85, u_env.z * 0.72 + u_timbre.z * 0.45);
    float moire = 0.0;
    if (moireAmt > 0.001) {
        float beatShift = u_rhythm.y * TAU * smoothstep(0.35, 0.75, u_rhythm.w);
        float rDist = length(p);
        vec2 pRot = rot2(u_macro.x * 1.2 + 0.45) * p;
        float w1 = sin(rDist * mix(28.0, 56.0, u_timbre.x) - beatShift - u_macro.w * 1.4);
        float w2 = sin((pRot.x * 34.0 + pRot.y * 19.0) + u_macro.y * 4.0 + vA.x * 12.0);
        moire = smoothstep(0.25, 0.88, 0.5 + 0.5 * (w1 * w2)) * moireAmt * 0.48;
    }

    // Subtle ridge polarity inversion flash on dramatic drops
    float polarity = smoothstep(0.55, 0.95, fb.a) * 0.35;

    float baseField = clamp(
        stipple * 0.72
        + fb.b * 0.24
        + ridgeA * (0.38 + 0.34 * cellBark)
        + ridgeB * 0.22
        + moire,
        0.0,
        1.12
    );
    baseField = mix(baseField, 1.0 - baseField * 0.85, polarity);

    float chR = clamp(baseField * 0.92 + ridgeA * 0.35 + moire * 0.45, 0.0, 1.15);
    float chG = clamp(baseField * 0.86 + stipple * 0.26 + fb.g * 0.22, 0.0, 1.15);
    float chB = clamp(baseField * 0.80 + ridgeB * 0.38 + cellBark * 0.24 * stipple, 0.0, 1.15);

    float edgeMask = clamp(ridgeA * 0.85 + ridgeB * 0.45 + moire * 0.7 + stipple * 0.35, 0.0, 1.0);
    fragColor = vec4(chR, chG, chB, edgeMask);
}
`);
