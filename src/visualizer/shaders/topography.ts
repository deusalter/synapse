import { buildFragmentShader } from './common';

/**
 * Family 2: CYBERNETIC TOPOGRAPHY (Domain-Warped fBM + Curl Flow + Quantized Iso-Contours)
 *
 * Pass 1 (Sim): Ping-pong RGBA16F curl-advected elevation memory field
 *   R = advected topographic height h (0..1)
 *   G = local curl flow kinetic energy (0..1)
 *   B = harmonic ridge memory (0..1)
 *   A = tectonic transient echo (0..1)
 *
 * Pass 2 (Render): Full-res fwidth()-antialiased iso-contours, tectonic shear,
 *   hillshade relief, and Nous / tDR cartographic coordinate reticles.
 */

export const TOPOGRAPHY_SIM_FRAG = buildFragmentShader(`
uniform sampler2D u_prevField;
uniform float u_firstFrame;

float evalTerrainHeight(vec2 p, float tOdo) {
    float seed = u_time.w * 0.19;
    float density = clamp(u_morph.y, 0.35, 1.8);
    float freq = mix(1.45, 2.75, u_timbre.x * 0.55 + (density - 0.35) * 0.3);

    vec2 q = p * freq + vec2(seed, -seed * 0.63);

    // Curl displacement + double domain warp
    vec2 curl = curlNoise(q * 0.55 + vec2(tOdo * 0.11, -tOdo * 0.08));
    float warpAmt = 0.55 + 0.55 * u_env.z + 0.35 * u_bands1.z;

    vec2 w1 = vec2(
        fbm4(q + curl * 0.35 + vec2(u_macro.x * 1.4, tOdo * 0.07)),
        fbm4(q + curl * 0.35 + vec2(5.2 - tOdo * 0.06, 1.3 + u_macro.y * 1.4))
    );
    vec2 w2 = vec2(
        fbm4(q + warpAmt * w1 + vec2(1.7 + u_macro.z, 9.2)),
        fbm4(q + warpAmt * w1 + vec2(8.3, 2.8 - u_macro.x))
    );

    float base = fbm(q + warpAmt * (w2 - 0.5));

    // Smooth spatial harmonic modulation from 32-band Bark profile (continuous waves, never bars)
    float rNorm = clamp(length(p) * 0.72, 0.0, 1.0);
    float angNorm = fract(atan(p.y, p.x) / TAU + 0.5);
    float barkLow = sampleBark(rNorm * 0.35);
    float barkMid = sampleBark(0.30 + rNorm * 0.45);
    float barkHi  = sampleBark(0.60 + angNorm * 0.35);

    float continental = sin(p.x * 2.4 + w1.x * 3.0 + tOdo * 0.25) * 0.08 * (0.3 + barkLow);
    float ridges = (1.0 - abs(simplex2D(q * 1.7 + w2 * 1.4))) * (0.14 + 0.16 * barkMid);
    float micro = simplex2D(q * 3.8 - w1 * 2.0) * 0.055 * (0.25 + barkHi);

    float h = clamp(base * 0.78 + ridges + continental + micro, 0.0, 1.0);
    // Gentle amphitheater framing around focal center
    float bowl = 1.0 - smoothstep(0.35, 1.45, length(p)) * 0.24;
    return clamp(h * bowl + 0.06, 0.0, 1.0);
}

void main() {
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 p = (v_uv - focal) * vec2(aspect, 1.0);

    float motion = clamp(u_morph.z, 0.2, 2.0);
    float tOdo = u_macro.w * 0.32 + u_time.x * 0.18;

    // Divergence-free curl advection of previous elevation memory
    vec2 flow = curlNoise(p * 1.35 + vec2(tOdo * 0.14, u_macro.y * 0.9));
    float flowSpeed = (0.0014 + 0.0038 * u_bands1.z + 0.0025 * u_env.y) * motion;
    vec2 prevUV = clamp(v_uv - flow * flowSpeed, vec2(0.002), vec2(0.998));

    vec4 prev = texture(u_prevField, prevUV);
    float hFresh = evalTerrainHeight(p, tOdo);

    float blend = u_firstFrame > 0.5 ? 1.0 : mix(0.11, 0.24, clamp(u_env.z * 0.6 + motion * 0.25, 0.0, 1.0));
    float hNext = mix(prev.r, hFresh, blend);

    float kinetic = clamp(length(flow) * 0.45 * (0.35 + u_env.y), 0.0, 1.0);
    float kineticNext = mix(prev.g, kinetic, 0.18);

    float ridgeMem = mix(prev.b * 0.965, smoothstep(0.52, 0.88, hFresh), 0.16);
    float echoNext = max(prev.a * 0.88, (u_onsets.y * 0.65 + u_onsets.z * 0.85) * smoothstep(0.45, 0.85, hFresh));

    fragColor = vec4(hNext, kineticNext, ridgeMem, clamp(echoNext, 0.0, 1.0));
}
`);

export const TOPOGRAPHY_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_fieldTex;

void main() {
    vec2 uv = v_uv;
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 p = (uv - focal) * vec2(aspect, 1.0);

    // Tectonic horizontal pixel-strata shear on snare / kick hits
    float strataBands = mix(16.0, 54.0, clamp(u_timbre.z * 0.7 + u_morph.y * 0.2, 0.0, 1.0));
    float bandId = floor(uv.y * strataBands);
    float bandRand = hash11(bandId + floor(u_time.x * 11.0) * 13.7) - 0.5;
    float shearTrigger = (u_onsets.z * 0.75 + u_onsets.y * 0.45) * smoothstep(0.2, 1.1, u_env.w);
    float shear = bandRand * shearTrigger * 0.045 * clamp(u_morph.z, 0.2, 2.0);
    vec2 sampleUV = clamp(uv + vec2(shear, 0.0), vec2(0.002), vec2(0.998));

    vec4 field = texture(u_fieldTex, sampleUV);
    float h = field.r;

    // Screen-space analytical hillshade slope
    vec2 gradH = vec2(dFdx(h), dFdy(h)) * u_resolution.x * 0.018;
    vec2 sunDir = normalize(vec2(cos(u_macro.x * 2.0 + 0.6), sin(u_macro.x * 2.0 + 0.6)));
    float hillshade = clamp(dot(gradH, sunDir) * 0.65 + 0.52, 0.0, 1.0);

    // Dynamic contour density: sparse contemplative rings in verses -> dense tectonic ridges in climaxes
    float density = clamp(u_morph.y, 0.35, 1.8);
    float strataCount = mix(6.5, 20.0, clamp(u_env.z * 0.65 + u_timbre.x * 0.35, 0.0, 1.0)) * (0.65 + 0.35 * density);

    float contourVal = h * strataCount;
    float fw = max(fwidth(contourVal), 0.0025);
    float contourDist = abs(fract(contourVal - 0.5) - 0.5) / fw;
    float isoLine = 1.0 - smoothstep(0.55, 1.35, contourDist);

    // Major index contour every 4th elevation terrace (heavier archival ink line)
    float majorVal = contourVal * 0.25;
    float fwMajor = max(fwidth(majorVal), 0.0012);
    float majorDist = abs(fract(majorVal - 0.5) - 0.5) / fwMajor;
    float majorLine = 1.0 - smoothstep(0.75, 1.75, majorDist);

    // Quantized terraced elevation fill
    float terrace = (floor(contourVal) + 0.5) / strataCount;
    float terraceBlend = mix(h, terrace, 0.58);

    // Subtle Nous / tDR mathematical coordinate reticles (+) locked softly to bar_phase
    float gridScale = mix(6.0, 10.0, clamp(density * 0.5, 0.0, 1.0));
    vec2 gCoord = p * gridScale;
    vec2 gCell = fract(gCoord) - 0.5;
    vec2 gId = floor(gCoord);
    float cellSeed = hash12(gId + floor(u_time.w));

    float barPulse = (0.5 + 0.5 * cos(u_rhythm.z * TAU)) * smoothstep(0.35, 0.75, u_rhythm.w);
    float pxWidth = max(fwidth(gCoord.x), 0.006);
    float crossH = (1.0 - smoothstep(pxWidth * 0.7, pxWidth * 1.6, abs(gCell.y)))
                 * step(abs(gCell.x), 0.11);
    float crossV = (1.0 - smoothstep(pxWidth * 0.7, pxWidth * 1.6, abs(gCell.x)))
                 * step(abs(gCell.y), 0.11);
    float reticle = max(crossH, crossV) * step(0.55, cellSeed);
    // Only reveal reticles near active topographic elevation bands & on rhythmic accents
    float reticleVis = reticle * (0.22 + 0.35 * barPulse + 0.40 * u_onsets.x) * smoothstep(0.28, 0.78, h);

    // Compose multi-channel signal for Nous Optical Print
    float baseTone = clamp(terraceBlend * 0.72 + hillshade * 0.24 - 0.06, 0.0, 1.0);
    float lineEnergy = isoLine * 0.42 + majorLine * 0.62 + reticleVis * 0.75;

    float chR = clamp(baseTone * 0.85 + majorLine * 0.55 + field.a * 0.32 + reticleVis * 0.85, 0.0, 1.15);
    float chG = clamp(baseTone * 0.88 + isoLine * 0.36 + field.b * 0.24 + reticleVis * 0.65, 0.0, 1.15);
    float chB = clamp(baseTone * 0.80 + field.g * 0.35 + majorLine * 0.35 + isoLine * 0.22, 0.0, 1.15);

    float edgeMask = clamp(lineEnergy + abs(shear) * 14.0, 0.0, 1.0);
    fragColor = vec4(chR, chG, chB, edgeMask);
}
`);
