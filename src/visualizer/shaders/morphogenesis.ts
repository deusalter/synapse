import { buildFragmentShader } from './common';

/**
 * Family 1: MORPHOGENESIS (Anisotropic Gray-Scott Reaction-Diffusion PDE)
 *
 * State RGBA16F channels:
 *   R = U (substrate concentration, 0..1)
 *   G = V (catalyst concentration, 0..1)
 *   B = smoothed |dV/dt| chemical growth front velocity (0..1)
 *   A = archival chemical age / ink history trail (0..1)
 */

export const MORPHOGENESIS_INIT_FRAG = buildFragmentShader(`
void main() {
    float aspect = u_resolution.x * u_resolution.w;
    vec2 center = vec2(0.5) + u_safe_zone.xy * 0.45;
    // Full-viewport isotropic coordinates covering the entire 16:9 canvas
    vec2 p = (v_uv - center) * vec2(aspect, 1.0);
    vec2 norm = (v_uv - center) * 2.0;

    float seed = u_time.w * 0.137;
    vec2 seedVec = vec2(seed, -seed * 0.73);

    // Two-octave organic domain warp for flowing biological coral & labyrinth currents
    vec2 warp1 = vec2(
        simplex2D(p * 2.1 + seedVec),
        simplex2D(p * 2.1 + seedVec + vec2(5.2, 1.3))
    );
    vec2 warp2 = vec2(
        simplex2D(p * 4.4 + warp1 * 1.25 - seedVec * 0.55),
        simplex2D(p * 4.4 + warp1 * 1.25 + vec2(3.7, 8.1))
    );
    vec2 wp = p + warp1 * 0.22 + warp2 * 0.085;

    // Multi-frequency Turing labyrinth & anastomosing coral vein network
    // Wavelengths tuned to Gray-Scott's natural ridge scale so PDE locks in immediately
    float coralNet = sin(wp.x * 66.0 + warp2.y * 2.6) * cos(wp.y * 64.0 - warp2.x * 2.6);
    float labyStripes = sin((wp.x * 0.76 + wp.y * 0.65) * 76.0 + warp1.x * 4.2);
    float ridgeWaves = 1.0 - abs(simplex2D(wp * 11.5 + vec2(-seed * 0.4, seed * 0.6)));

    // Smooth regional transition between cellular coral reefs and sweeping Turing fingerprints
    float regimeMix = smoothstep(-0.35, 0.45, simplex2D(p * 1.65 + seedVec * 0.4));
    float organicField = mix(coralNet * 0.85 + 0.15, labyStripes * 0.72, regimeMix);
    organicField = mix(organicField, (ridgeWaves - 0.52) * 1.85, 0.34);

    // Sculptural macro composition across the full [-1, 1] widescreen canvas
    float macroNoise = fbm(p * 1.55 + warp1 * 0.45 + seedVec * 0.25);
    float radialBreath = 0.5 + 0.5 * cos(length(norm * vec2(0.82, 0.92)) * 3.1 - seed * 0.6);
    float reefEnvelope = smoothstep(0.18, 0.62, macroNoise * 0.82 + radialBreath * 0.26);

    // Gentle border feathering preserves seamless toroidal wrap without dead corners
    vec2 edgeDist = abs(v_uv - 0.5) * 2.0;
    float edgeSoft = 1.0 - smoothstep(0.95, 1.0, max(edgeDist.x, edgeDist.y)) * 0.20;

    // Seed catalyst V in Gray-Scott's active self-sustaining band (0.24..0.38)
    float veins = smoothstep(-0.04, 0.56, organicField) * reefEnvelope;
    float fineFilaments = smoothstep(0.66, 0.92, ridgeWaves) * (0.45 + 0.55 * macroNoise) * 0.74;

    float v = clamp(max(veins * 0.37, fineFilaments * 0.31) * edgeSoft, 0.0, 0.39);
    // Complement substrate U (~0.45..0.65 inside veins, ~0.95..1.0 in channels)
    float u = clamp(1.0 - v * 1.38, 0.44, 1.0);
    float vel = smoothstep(0.08, 0.36, v) * 0.52;
    float trail = smoothstep(0.04, 0.34, v) * 0.58;

    fragColor = vec4(u, v, vel, trail);
}
`);

export const MORPHOGENESIS_SIM_FRAG = buildFragmentShader(`
uniform sampler2D u_prevState;
uniform vec2 u_simTexel;
uniform float u_substepIdx;

// Curated Pearson (F, k) stability spline inside the interconnected Turing coral / labyrinth regime:
//   0.00 -> Dense Coral          (0.0370, 0.0600)
//   0.33 -> Branching Labyrinth  (0.0420, 0.0610)
//   0.66 -> Sinuous Maze         (0.0460, 0.0605)
//   1.00 -> Rich Waves / Stripes (0.0300, 0.0570)
vec2 samplePearsonSpline(float t) {
    vec2 s0 = vec2(0.037, 0.060);
    vec2 s1 = vec2(0.042, 0.061);
    vec2 s2 = vec2(0.046, 0.0605);
    vec2 s3 = vec2(0.030, 0.057);

    float s = clamp(t, 0.0, 1.0) * 3.0;
    if (s < 1.0) {
        return mix(s0, s1, smoothstep(0.0, 1.0, s));
    } else if (s < 2.0) {
        return mix(s1, s2, smoothstep(0.0, 1.0, s - 1.0));
    }
    return mix(s2, s3, smoothstep(0.0, 1.0, s - 2.0));
}

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_simTexel;

    vec4 state = texture(u_prevState, uv);
    float u = state.r;
    float v = state.g;
    float vel = state.b;
    float trail = state.a;

    // Sample 8 neighbors for anisotropic 9-point Laplacian
    vec2 nN  = texture(u_prevState, uv + vec2( 0.0,  tx.y)).rg;
    vec2 nS  = texture(u_prevState, uv + vec2( 0.0, -tx.y)).rg;
    vec2 nE  = texture(u_prevState, uv + vec2( tx.x,  0.0)).rg;
    vec2 nW  = texture(u_prevState, uv + vec2(-tx.x,  0.0)).rg;
    vec2 nNE = texture(u_prevState, uv + vec2( tx.x,  tx.y)).rg;
    vec2 nNW = texture(u_prevState, uv + vec2(-tx.x,  tx.y)).rg;
    vec2 nSE = texture(u_prevState, uv + vec2( tx.x, -tx.y)).rg;
    vec2 nSW = texture(u_prevState, uv + vec2(-tx.x, -tx.y)).rg;

    // Slowly rotating anisotropic diffusion tensor perturbed by stereo width & snare hits
    float anisoAngle = u_macro.x * PI + u_time.w * 0.21 + u_onsets.z * 0.85;
    float anisoAmt = (0.014 + 0.022 * u_timbre.w + 0.014 * u_onsets.z) * clamp(u_morph.z, 0.3, 1.6);
    float ax = clamp(cos(2.0 * anisoAngle) * anisoAmt, -0.042, 0.042);
    float ad = clamp(sin(2.0 * anisoAngle) * anisoAmt * 0.55, -0.020, 0.020);

    // Weights strictly sum to 0.0 with all neighbor weights > 0 (CFL stable)
    vec2 lap =
        -vec2(u, v)
        + (0.20 + ax) * (nE + nW)
        + (0.20 - ax) * (nN + nS)
        + (0.05 + ad) * (nNE + nSW)
        + (0.05 - ad) * (nNW + nSE);

    // Spatial variation + musical traversal along Pearson spline
    float spatialWave = 0.5 + 0.5 * simplex2D(uv * 2.4 + vec2(u_macro.y * 0.7, u_macro.z * 0.7));
    float splinePos = clamp(
        u_env.z * 0.62
        + u_bands1.z * 0.22
        + (0.5 + 0.5 * sin(u_macro.x * 1.35 + u_macro.w * 0.08)) * 0.20
        + (spatialWave - 0.5) * 0.16,
        0.0,
        1.0
    );

    vec2 fk = samplePearsonSpline(splinePos);
    float F = fk.x + (u_morph.y - 1.0) * 0.0045 + u_bands0.z * 0.0025;
    float k = fk.y - u_bands0.x * 0.0018 - u_onsets.y * 0.0012;

    // Gentle saturation guardrail: if local colony floods, raise k slightly to carve negative space
    float avgV = (v + nN.y + nS.y + nE.y + nW.y) * 0.2;
    k += smoothstep(0.40, 0.62, avgV) * 0.0075;

    F = clamp(F, 0.022, 0.068);
    k = clamp(k, 0.052, 0.068);

    float Du = 0.208;
    float Dv = 0.104;
    float uvv = u * v * v;

    float dt = mix(0.82, 1.05, clamp(u_morph.z * 0.65, 0.0, 1.0));
    float du = (Du * lap.x - uvv + F * (1.0 - u)) * dt;
    float dv = (Dv * lap.y + uvv - (F + k) * v) * dt;

    float uNext = clamp(u + du, 0.0, 1.0);
    float vNext = clamp(v + dv, 0.0, 1.0);

    // First substep only: transient audio seeding & extinction rescue
    if (u_substepIdx < 0.5) {
        float aspect = u_resolution.x * u_resolution.w;
        vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.45;
        vec2 rel = (uv - focal) * vec2(aspect, 1.0);

        // Kick onset injects localized catalyst droplets across full 16:9 elliptical canvas
        if (u_onsets.y > 0.16) {
            float beatIdx = floor(u_macro.w * 2.2 + u_time.x * 1.4);
            float ang = beatIdx * 2.399963 + u_time.w;
            float rad = 0.14 + 0.82 * fract(beatIdx * 0.381966);
            vec2 seedUvOffset = vec2(cos(ang) * 0.415, sin(ang) * 0.365) * rad;
            vec2 seedPos = seedUvOffset * vec2(aspect, 1.0);
            float d = length(rel - seedPos);
            float dropMask = exp(-d * d * 820.0) * smoothstep(0.16, 0.65, u_onsets.y);
            vNext = clamp(vNext + dropMask * 0.34, 0.0, 0.92);
            uNext = clamp(uNext - dropMask * 0.22, 0.08, 1.0);
        }

        // Snare / mid onset injects fine twin bifurcation sparks spanning left & right wings
        if (u_onsets.z > 0.20) {
            float idx2 = floor(u_time.x * 3.1 + u_macro.w);
            float ang2 = -idx2 * 2.399963 + u_time.w * 1.7;
            float rad2 = 0.20 + 0.76 * fract(idx2 * 0.618034);
            vec2 pA = vec2(cos(ang2) * 0.42, sin(ang2) * 0.36) * rad2 * vec2(aspect, 1.0);
            vec2 pB = -pA * 0.78;
            float mA = exp(-dot(rel - pA, rel - pA) * 1250.0);
            float mB = exp(-dot(rel - pB, rel - pB) * 1250.0);
            float spark = (mA + mB) * smoothstep(0.20, 0.75, u_onsets.z) * 0.26;
            vNext = clamp(vNext + spark, 0.0, 0.92);
        }

        // Extinction Rescue: 4 slowly orbiting elliptical rescue loci ensure full-bleed colony NEVER dies
        // Early-out when local colony is healthy (avgV >= 0.08) to skip 4x trig + exp on ~85% of pixels
        float rescueNeed = smoothstep(0.08, 0.015, avgV);
        if (rescueNeed > 0.001) {
            for (int i = 0; i < 4; i++) {
                float fi = float(i);
                float a = u_time.x * (0.12 + 0.04 * fi) + fi * 1.570796 + u_time.w;
                float rOrb = 0.34 + 0.44 * (0.5 + 0.5 * sin(u_time.x * 0.17 + fi * 1.7));
                vec2 rPos = vec2(cos(a) * 0.41, sin(a) * 0.35) * rOrb * vec2(aspect, 1.0);
                float d2 = dot(rel - rPos, rel - rPos);
                float rescueMask = exp(-d2 * 960.0) * rescueNeed;
                vNext = clamp(vNext + rescueMask * 0.24, 0.0, 0.9);
                uNext = clamp(uNext - rescueMask * 0.15, 0.1, 1.0);
            }
        }
    }

    float growthSpeed = clamp(abs(dv) * 34.0, 0.0, 1.0);
    float velNext = mix(vel, growthSpeed, 0.18);
    float trailNext = mix(trail * 0.992, max(vNext * 1.35, trail), 0.10);

    fragColor = vec4(uNext, vNext, clamp(velNext, 0.0, 1.0), clamp(trailNext, 0.0, 1.0));
}
`);

export const MORPHOGENESIS_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_simTex;
uniform vec2 u_simTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_simTexel;
    vec2 tx2 = tx * 2.5;

    vec4 c = texture(u_simTex, uv);

    // Fine-scale chemical gradient & Laplacian (razor-sharp membrane walls and ridge spines)
    float vN = texture(u_simTex, uv + vec2(0.0, tx.y)).g;
    float vS = texture(u_simTex, uv - vec2(0.0, tx.y)).g;
    float vE = texture(u_simTex, uv + vec2(tx.x, 0.0)).g;
    float vW = texture(u_simTex, uv - vec2(tx.x, 0.0)).g;

    // Broad-scale chemical gradient (sculptural woodcut halo & midtone depth)
    float vN2 = texture(u_simTex, uv + vec2(0.0, tx2.y)).g;
    float vS2 = texture(u_simTex, uv - vec2(0.0, tx2.y)).g;
    float vE2 = texture(u_simTex, uv + vec2(tx2.x, 0.0)).g;
    float vW2 = texture(u_simTex, uv - vec2(tx2.x, 0.0)).g;

    vec2 gradFine = vec2(vE - vW, vN - vS) * 4.4;
    vec2 gradBroad = vec2(vE2 - vW2, vN2 - vS2) * 3.0;
    float gradMagFine = length(gradFine);
    float gradMagBroad = length(gradBroad);

    float lapFine = (vN + vS + vE + vW) * 0.25 - c.g;
    float lapBroad = (vN2 + vS2 + vE2 + vW2) * 0.25 - c.g;

    // Directional lithographic relief lighting rotating gently with macro phase
    vec2 lightDir = normalize(vec2(cos(u_macro.y * 2.5 + 0.7), sin(u_macro.y * 2.5 + 0.7)));
    float relief = clamp(dot(gradFine * 0.65 + gradBroad * 0.55, lightDir) * 0.55 + 0.5, 0.0, 1.0);

    // Subtle spatial harmonic modulation from 32-band Bark profile (never bars)
    vec2 ellipCentered = (uv - (vec2(0.5) + u_safe_zone.xy * 0.45)) * 2.0;
    float radial = clamp(length(ellipCentered) * 0.72, 0.0, 1.0);
    float barkHalo = sampleBark(radial) * 0.20;

    // Rich multi-tier tonal fields so all 5 stops of the Nous Optical Print palette sing vividly:
    //   Stop 0: Deep substrate lagoons
    //   Stop 1: Substrate depletion aura (1 - u) + archival chemical ink trail
    //   Stop 2: Sculptural biological body + woodcut relief
    //   Stop 3: Multi-scale membrane contours + active growth fronts
    //   Stop 4: Luminous Laplacian ridge crests & lit membrane rims
    float substrateDepletion = smoothstep(0.05, 0.60, 1.0 - c.r);
    float historyWash = smoothstep(0.04, 0.62, c.a);
    float body = smoothstep(0.04, 0.36, c.g);
    float coreMass = smoothstep(0.18, 0.42, c.g);
    float membraneFine = smoothstep(0.05, 0.36, gradMagFine);
    float membraneBroad = smoothstep(0.06, 0.38, gradMagBroad);
    float ridgeSpine = smoothstep(0.002, 0.048, -lapFine) * body;
    float broadCrest = smoothstep(0.004, 0.065, -lapBroad) * body;
    float growthGlow = smoothstep(0.06, 0.64, c.b) * (0.50 + 0.50 * u_env.x);

    // Distinct RGB print-plate channels so chromatic misregistration creates crisp overprint fringes
    float chR = clamp(
        substrateDepletion * 0.22
        + body * 0.44
        + coreMass * 0.16
        + membraneFine * 0.30
        + ridgeSpine * 0.28
        + growthGlow * 0.34
        + barkHalo * (0.35 + 0.65 * body),
        0.0,
        1.15
    );
    float chG = clamp(
        substrateDepletion * 0.26
        + historyWash * 0.16
        + body * 0.46
        + relief * (body * 0.30 + membraneBroad * 0.18)
        + broadCrest * 0.24
        + membraneFine * 0.16,
        0.0,
        1.15
    );
    float chB = clamp(
        substrateDepletion * 0.42
        + historyWash * 0.28
        + body * 0.30
        + membraneBroad * 0.20
        + ridgeSpine * 0.16
        + u_bands1.z * 0.14 * body,
        0.0,
        1.15
    );

    // Crisp membrane & ridge contour mask for final optical-print highlight lift
    float edgeMask = clamp(
        membraneFine * 0.68
        + ridgeSpine * 0.48
        + growthGlow * 0.34
        + u_onsets.x * membraneFine * 0.28,
        0.0,
        1.0
    );

    // Subtle aspect-aware paper vignette preserving rich edge-to-edge 16:9 coverage
    float vig = 1.0 - smoothstep(0.88, 1.62, length(ellipCentered)) * 0.14;
    fragColor = vec4(vec3(chR, chG, chB) * vig, edgeMask);
}
`);
