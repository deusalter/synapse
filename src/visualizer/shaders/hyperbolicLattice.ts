import { buildFragmentShader } from './common';

/**
 * Family 4: HYPERBOLIC LATTICE / FRACTAL GEOMETER
 * (7-Iteration KIFS Folded SDF Raymarcher + Phosphor Edge Plotter)
 *
 * Pass 1 (Raymarch, 0.55x viewport capped 960x540, RGBA16F):
 *   R = AO-shaded matte clay luminance + harmonic slice glow
 *   G = orbit-trap tonal index (0..1)
 *   B = normalized log-depth (0..1)
 *   A = Fresnel / surface curvature edge factor (0..1)
 *
 * Pass 2 (Composite, full-res):
 *   3x3 Sobel depth + orbit-trap wireframe edge extraction + phosphor cross-hatch relief.
 */

export const LATTICE_RAYMARCH_FRAG = buildFragmentShader(`
// Uniform-only KIFS parameters hoisted ONCE per fragment (eliminates ~670 trig calls/pixel across 56 SDF evals)
struct KifsParams {
    float scale;
    float invScale7;
    vec3 offsetScaled;
    float zFold;
    float negHalfZFold;
    mat2 mA;
    mat2 mB;
    float twistAmp;
};

KifsParams buildKifsParams() {
    float density = clamp(u_morph.y, 0.35, 1.8);
    float scale = mix(1.92, 2.26, clamp(u_env.z * 0.50 + (0.5 + 0.5 * sin(u_macro.x * 1.4)) * 0.30 + (density - 1.0) * 0.14, 0.0, 1.0));

    float t = u_time.x;
    float seed = u_time.w * 0.17;
    vec3 offset = vec3(
        1.00 + 0.16 * sin(u_macro.y * 2.4 + seed),
        0.96 + 0.18 * u_bands0.y + 0.10 * cos(u_macro.z * 2.1 + seed * 0.7),
        1.02 + 0.14 * u_timbre.x + 0.08 * sin(u_macro.x * 1.9 - seed * 0.5)
    );

    // Periodically bounded fold angles so 100% of track seeds stay inside the KIFS attractor
    float rotA = 0.22 * sin(seed * 1.13 + u_macro.x * 1.5) + 0.14 * sin(t * 0.22) + u_bands1.z * 0.08;
    float rotB = 0.19 * cos(seed * 0.87 + u_macro.y * 1.3) + 0.12 * cos(t * 0.19) + u_onsets.y * 0.06;

    float sm1 = scale - 1.0;
    float s2 = scale * scale;
    float s7 = s2 * s2 * s2 * scale;
    float zFold = offset.z * sm1;

    KifsParams kp;
    kp.scale = scale;
    kp.invScale7 = 1.0 / s7;
    kp.offsetScaled = offset * sm1;
    kp.zFold = zFold;
    kp.negHalfZFold = -0.5 * zFold;
    kp.mA = rot2(rotA);
    kp.mB = rot2(rotB);
    kp.twistAmp = 0.08 + 0.12 * u_timbre.w;
    return kp;
}

// Fast distance-only KIFS evaluator for march steps, normals, and AO (skips trap & log2)
float mapKIFSDist(vec3 p, KifsParams kp) {
    float twist = kp.twistAmp * sin(u_macro.y + p.z * 0.42);
    p.xy = rot2(twist) * p.xy;

    // Fixed 7 Knighty KIFS iterations (rotate BEFORE abs/octahedral sort + true Menger z-wrap)
    for (int i = 0; i < 7; i++) {
        p.xy = kp.mA * p.xy;
        p.yz = kp.mB * p.yz;

        p = abs(p);
        if (p.x < p.y) p.xy = p.yx;
        if (p.x < p.z) p.xz = p.zx;
        if (p.y < p.z) p.yz = p.zy;

        p = p * kp.scale - kp.offsetScaled;
        if (p.z < kp.negHalfZFold) {
            p.z += kp.zFold;
        }
    }

    vec3 q = abs(p) - vec3(1.06);
    float boxDist = length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
    return boxDist * kp.invScale7;
}

// Orbit-trap evaluator called ONCE only on ray hit
float evalKIFSTrap(vec3 p, KifsParams kp) {
    float twist = kp.twistAmp * sin(u_macro.y + p.z * 0.42);
    p.xy = rot2(twist) * p.xy;

    float trap = 1e6;
    for (int i = 0; i < 7; i++) {
        p.xy = kp.mA * p.xy;
        p.yz = kp.mB * p.yz;

        p = abs(p);
        if (p.x < p.y) p.xy = p.yx;
        if (p.x < p.z) p.xz = p.zx;
        if (p.y < p.z) p.yz = p.zy;

        p = p * kp.scale - kp.offsetScaled;
        if (p.z < kp.negHalfZFold) {
            p.z += kp.zFold;
        }

        trap = min(trap, dot(p, p));
    }
    return clamp(log2(max(trap, 1e-4) + 1.0) * 0.34, 0.0, 1.0);
}

vec3 calcNormal(vec3 p, KifsParams kp) {
    const vec2 e = vec2(0.0020, -0.0020);
    return normalize(
        e.xyy * mapKIFSDist(p + e.xyy, kp) +
        e.yyx * mapKIFSDist(p + e.yyx, kp) +
        e.yxy * mapKIFSDist(p + e.yxy, kp) +
        e.xxx * mapKIFSDist(p + e.xxx, kp)
    );
}

float calcAO(vec3 pos, vec3 nor, KifsParams kp) {
    float occ = 0.0;
    float sca = 1.0;
    for (int i = 0; i < 4; i++) {
        float h = 0.024 + 0.082 * float(i);
        float d = mapKIFSDist(pos + h * nor, kp);
        occ += (h - d) * sca;
        sca *= 0.72;
    }
    return clamp(1.0 - 2.35 * occ, 0.10, 1.0);
}

void main() {
    KifsParams kp = buildKifsParams();

    float aspect = u_resolution.x * u_resolution.w;
    vec2 screen = (v_uv * 2.0 - 1.0) * vec2(aspect, 1.0);
    // Shift focal viewport smoothly during lyrics mode so lattice frames the open canvas
    screen -= u_safe_zone.xy * vec2(aspect * 0.75, 0.75);

    float motion = clamp(u_morph.z, 0.2, 2.0);
    float barSway = sin(u_rhythm.z * TAU) * smoothstep(0.35, 0.80, u_rhythm.w) * 0.16;
    float camAng = (u_macro.w * 0.16 + u_time.x * 0.11) * motion + u_time.w * 0.37 + barSway;
    float camElev = 0.44 * sin(u_macro.y * 1.4 + u_time.x * 0.07);
    float camRad = mix(3.65, 3.15, clamp(u_env.z * 0.55 + u_bands1.z * 0.35, 0.0, 1.0))
                 - u_onsets.y * 0.08;

    vec3 ro = vec3(
        cos(camAng) * camRad,
        camElev,
        sin(camAng) * camRad
    );
    vec3 target = vec3(0.0, 0.05 * cos(u_macro.x * 1.5), 0.0);

    vec3 ww = normalize(target - ro);
    vec3 uu = normalize(cross(ww, vec3(0.0, 1.0, 0.0)));
    vec3 vv = cross(uu, ww);

    float fov = mix(1.38, 1.22, clamp(u_timbre.w * 0.6 + u_onsets.x * 0.25, 0.0, 1.0));
    vec3 rd = normalize(screen.x * uu + screen.y * vv + fov * ww);

    // Bounded 48-step raymarcher with adaptive epsilon for razor-sharp KIFS geometry
    float t = 0.05;
    float minDist = 1e5;
    float glowAccum = 0.0;
    bool hit = false;

    for (int i = 0; i < 48; i++) {
        vec3 p = ro + rd * t;
        float d = mapKIFSDist(p, kp);
        minDist = min(minDist, d);
        glowAccum += exp(-max(d, 0.0) * 26.0) * 0.018;
        if (d < 0.0014 * t) {
            hit = true;
            break;
        }
        if (t > 12.0) {
            break;
        }
        t += d * 0.85;
    }

    if (hit) {
        vec3 pos = ro + rd * t;
        float trap = evalKIFSTrap(pos, kp);
        vec3 nor = calcNormal(pos, kp);
        float ao = calcAO(pos, nor, kp);

        vec3 keyLight = normalize(vec3(0.58, 0.78, 0.38));
        vec3 fillLight = normalize(vec3(-0.7, -0.25, -0.6));
        float diff = clamp(dot(nor, keyLight) * 0.58 + 0.42, 0.0, 1.0);
        float fill = clamp(dot(nor, fillLight) * 0.5 + 0.5, 0.0, 1.0);
        float fresnel = safePow(1.0 - max(dot(nor, -rd), 0.0), 2.2);

        // Harmonic interference slice planes driven by percussive_energy & Bark harmonics
        float sliceFreq = mix(6.5, 14.5, u_timbre.x);
        float sliceWave = abs(sin((pos.x + pos.y * 0.7 + pos.z * 0.5) * sliceFreq + u_macro.w * 1.6));
        float slicePulse = smoothstep(0.89, 0.992, sliceWave) * (0.22 + 0.62 * u_bands1.w + 0.42 * u_onsets.z);
        float barkAccent = sampleBark(clamp(trap, 0.0, 1.0)) * 0.24;

        // Subtle architectural wireframe grid ribs in object space
        vec3 gridCell = abs(fract(pos * 4.0 + 0.5) - 0.5);
        float gridLine = 1.0 - smoothstep(0.025, 0.085, min(gridCell.x, min(gridCell.y, gridCell.z)));
        float latticeGlow = gridLine * (0.14 + 0.26 * u_bands1.z + 0.22 * u_onsets.x);

        float depthNorm = clamp(log2(1.0 + t) / log2(13.0), 0.0, 1.0);
        float fog = 1.0 - smoothstep(0.58, 1.0, depthNorm);

        float clay = (diff * 0.70 + fill * 0.22) * ao * fog
                   + (slicePulse + latticeGlow) * fog
                   + barkAccent * ao * 0.52;
        float edgeVal = clamp(fresnel * 0.88 + slicePulse * 0.65 + latticeGlow * 0.75, 0.0, 1.0) * fog;

        fragColor = vec4(
            clamp(clay, 0.0, 1.2),
            clamp(trap * fog, 0.0, 1.0),
            depthNorm,
            edgeVal
        );
    } else {
        // Subtle atmospheric wireframe halo near silhouette grazing rays (zero background leak)
        float halo = exp(-minDist * 15.0) * (0.22 + 0.28 * u_bands1.z + 0.28 * u_onsets.x)
                   + clamp(glowAccum, 0.0, 0.35) * (0.45 + 0.45 * u_env.z);
        halo *= smoothstep(0.04, 0.18, halo);
        fragColor = vec4(halo * 0.48, halo * 0.38, 1.0, halo * 0.72);
    }
}
`);

export const LATTICE_COMPOSITE_FRAG = buildFragmentShader(`
uniform sampler2D u_raymarchTex;
uniform vec2 u_rayTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_rayTexel;

    vec4 c  = texture(u_raymarchTex, uv);
    vec4 tl = texture(u_raymarchTex, uv + vec2(-tx.x,  tx.y));
    vec4 t  = texture(u_raymarchTex, uv + vec2( 0.0,   tx.y));
    vec4 tr = texture(u_raymarchTex, uv + vec2( tx.x,  tx.y));
    vec4 l  = texture(u_raymarchTex, uv + vec2(-tx.x,  0.0));
    vec4 r  = texture(u_raymarchTex, uv + vec2( tx.x,  0.0));
    vec4 bl = texture(u_raymarchTex, uv + vec2(-tx.x, -tx.y));
    vec4 b  = texture(u_raymarchTex, uv + vec2( 0.0,  -tx.y));
    vec4 br = texture(u_raymarchTex, uv + vec2( tx.x, -tx.y));

    // 3x3 Sobel edge detector on log-depth (B) and orbit-trap structure (G)
    float gxD = -tl.b - 2.0 * l.b - bl.b + tr.b + 2.0 * r.b + br.b;
    float gyD = -tl.b - 2.0 * t.b - tr.b + bl.b + 2.0 * b.b + br.b;
    float depthEdge = sqrt(gxD * gxD + gyD * gyD);

    float gxT = -tl.g - 2.0 * l.g - bl.g + tr.g + 2.0 * r.g + br.g;
    float gyT = -tl.g - 2.0 * t.g - tr.g + bl.g + 2.0 * b.g + br.g;
    float trapEdge = sqrt(gxT * gxT + gyT * gyT);

    float wireDepth = smoothstep(0.048, 0.22, depthEdge);
    float wireTrap  = smoothstep(0.12, 0.44, trapEdge);
    float wireframe = clamp(wireDepth * 0.96 + wireTrap * 0.52, 0.0, 1.0);

    // Subtle plotter architectural cross-hatch shading in mid-shadow facets
    float hatchFreq = mix(58.0, 96.0, u_timbre.x);
    float hatchA = smoothstep(0.65, 0.95, sin((uv.x * u_resolution.x * u_resolution.w + uv.y) * hatchFreq));
    float hatchMask = smoothstep(0.12, 0.42, c.r) * (1.0 - smoothstep(0.42, 0.72, c.r)) * (1.0 - c.b);
    float hatch = hatchA * hatchMask * 0.14;

    float transientFlash = 0.30 + 0.70 * clamp(u_onsets.x * 0.85 + u_onsets.z * 0.55 + u_env.z * 0.35, 0.0, 1.0);
    float surfaceMask = 1.0 - smoothstep(0.96, 0.999, c.b);

    float chR = clamp(c.r * 0.86 + wireframe * 0.62 * transientFlash + hatch, 0.0, 1.15);
    float chG = clamp(c.r * 0.78 + c.g * 0.36 + wireframe * 0.50 * transientFlash, 0.0, 1.15);
    float chB = clamp(surfaceMask * (1.0 - c.b) * 0.44 + c.r * 0.48 + c.a * 0.40 + wireframe * 0.42, 0.0, 1.15);

    float edgeMask = clamp(wireframe * (0.68 + 0.32 * transientFlash) + c.a * 0.48, 0.0, 1.0);
    fragColor = vec4(chR, chG, chB, edgeMask);
}
`);
