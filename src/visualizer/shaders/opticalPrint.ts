import { buildFragmentShader } from './common';

/**
 * Unified Nous Optical Print Post-Processing Stage
 *
 * Pipeline:
 *  1. Variable coarse pixelation grid (1..6 CSS px scaled by DPR)
 *  2. Smooth Bayer dither-dissolve crossfade between previous & active family
 *  3. Transient-driven chromatic plate misregistration (re-quantized to pixel grid)
 *  4. Selectable dithering (0: bayer8, 1: bluenoise, 2: atkinson-hybrid, 3: none smooth)
 *  5. Perceptual OKLab 5-stop palette quantization (zero dynamic array indexing for D3D11!)
 *  6. Xerographic paper fiber grain & cell-locked subtle CRT scanline modulation
 *  7. Focal safe-zone optical ink veil for ultra-legible lyrics mode
 */

export const OPTICAL_PRINT_FRAG = buildFragmentShader(`
uniform sampler2D u_sceneTex;
uniform sampler2D u_prevTex;
uniform sampler2D u_blueNoiseTex;
uniform sampler2D u_artTex;
uniform sampler2D u_artPrevTex;
uniform vec4 u_art; // x: album backdrop amount, y: prev->current cover crossfade

uniform vec3 u_palette[5];
uniform vec3 u_paletteLab[5];

// ANGLE D3D11-safe constant-indexed palette lookup (avoids non-constant uniform array indexing)
vec3 getPalSrgb(int idx) {
    if (idx <= 0) return u_palette[0];
    if (idx == 1) return u_palette[1];
    if (idx == 2) return u_palette[2];
    if (idx == 3) return u_palette[3];
    return u_palette[4];
}

vec3 getPalLab(int idx) {
    if (idx <= 0) return u_paletteLab[0];
    if (idx == 1) return u_paletteLab[1];
    if (idx == 2) return u_paletteLab[2];
    if (idx == 3) return u_paletteLab[3];
    return u_paletteLab[4];
}

// Perceptual OKLab 5-stop ramp evaluation (discrete quantized OR smooth OKLab gradient)
vec3 evalPalette5(float t, bool smoothRamp) {
    float c = clamp(t, 0.0, 1.0) * 4.0;
    if (smoothRamp) {
        int i0 = int(floor(c));
        int i1 = min(i0 + 1, 4);
        float f = fract(c);
        vec3 lab = mix(getPalLab(i0), getPalLab(i1), f);
        return oklabToSrgb(lab);
    }
    int q = clamp(int(floor(c + 0.5)), 0, 4);
    return getPalSrgb(q);
}

// Sample dissolved scene (smoothly handles active Bayer dither-dissolve between families)
vec4 sampleDissolved(vec2 uv, bool useCurrent) {
    if (useCurrent) {
        return texture(u_sceneTex, uv);
    }
    return texture(u_prevTex, uv);
}

void main() {
    // -----------------------------------------------------------------------
    // 1. Variable Coarse Pixelation Grid
    // -----------------------------------------------------------------------
    float pixelScale = clamp(u_params.x, 1.0, 6.0);
    float dpr = max(u_params.w, 1.0);
    float cellPx = max(1.0, floor(pixelScale * dpr + 0.5));

    vec2 gridCoord = floor(gl_FragCoord.xy / cellPx);
    vec2 cellUV = (gridCoord + 0.5) * cellPx * u_resolution.zw;
    vec2 sampleUV = clamp(cellUV, vec2(0.001), vec2(0.999));

    // -----------------------------------------------------------------------
    // 2. Bayer Dither-Dissolve Crossfade (Family-to-Family Transition)
    // -----------------------------------------------------------------------
    float transitionT = clamp(u_morph.x, 0.0, 1.0);
    float bayerVal = bayer8x8(gridCoord);
    // Cubic ease-in-out for buttery computational wipe
    float easedT = transitionT * transitionT * (3.0 - 2.0 * transitionT);
    bool useCurrent = (transitionT >= 0.999) || (bayerVal <= easedT);

    // Subtle frontier highlight right along the moving Bayer dissolve edge
    float dissolveActive = step(0.002, transitionT) * step(transitionT, 0.998);
    float frontier = dissolveActive * (1.0 - smoothstep(0.0, 0.14, abs(bayerVal - easedT)));

    // -----------------------------------------------------------------------
    // 3. Transient-Driven Chromatic Plate Misregistration (Grid-Quantized!)
    // -----------------------------------------------------------------------
    float chromaSetting = clamp(u_params.y, 0.0, 2.0);
    bool useChroma = chromaSetting > 0.005;
    float transientKick = 0.0;
    vec2 plateDeltaCells = vec2(0.0);

    if (useChroma) {
        vec2 fromCenter = sampleUV - (vec2(0.5) + u_safe_zone.xy * 0.35);
        float distCenter = length(fromCenter);
        vec2 radialDir = distCenter > 1e-4 ? (fromCenter / distCenter) : vec2(0.707, 0.707);
        // Combine subtle radial offset with fixed risograph drum skew angle (22 deg)
        vec2 plateDir = normalize(mix(vec2(0.927, 0.375), radialDir, 0.55));

        transientKick = clamp(
            u_onsets.y * 0.85 + u_onsets.z * 0.55 + u_bands1.w * 0.45 * clamp(u_env.w, 0.4, 1.6),
            0.0,
            1.6
        );
        float chromaPx = chromaSetting * (0.45 + 3.4 * transientKick) * cellPx;
        // Snap displacement to whole virtual pixel cells so plates stay razor-crisp
        plateDeltaCells = floor(plateDir * (chromaPx / cellPx) + 0.5) * cellPx * u_resolution.zw;
    }

    vec4 sG = sampleDissolved(sampleUV, useCurrent);
    float oklabLG = srgbToOklabL(clamp(sG.rgb, 0.0, 1.0)) * 0.78;
    float lumG = oklabLG + clamp(sG.g, 0.0, 1.0) * 0.22;

    // Edge contour boost from family alpha mask (highlights ridges, membranes, wireframes)
    float frontierBoost = frontier * 0.26;
    float baseLumG = clamp(lumG + sG.a * 0.20 + frontierBoost, 0.0, 1.0);
    float baseLumR = baseLumG;
    float baseLumB = baseLumG;

    if (useChroma) {
        if (dot(plateDeltaCells, plateDeltaCells) > 0.0) {
            vec2 uvR = clamp(sampleUV + plateDeltaCells, vec2(0.001), vec2(0.999));
            vec2 uvB = clamp(sampleUV - plateDeltaCells, vec2(0.001), vec2(0.999));
            vec4 sR = sampleDissolved(uvR, useCurrent);
            vec4 sB = sampleDissolved(uvB, useCurrent);
            float lumR = srgbToOklabL(clamp(sR.rgb, 0.0, 1.0)) * 0.78 + clamp(sR.r, 0.0, 1.0) * 0.22;
            float lumB = srgbToOklabL(clamp(sB.rgb, 0.0, 1.0)) * 0.78 + clamp(sB.b, 0.0, 1.0) * 0.22;
            baseLumR = clamp(lumR + sR.a * 0.20 + frontierBoost, 0.0, 1.0);
            baseLumB = clamp(lumB + sB.a * 0.20 + frontierBoost, 0.0, 1.0);
        } else {
            // Zero cell shift: reuse sG and oklabLG (saves 2 texture fetches + 12 pow calls)
            float lumR = oklabLG + clamp(sG.r, 0.0, 1.0) * 0.22;
            float lumB = oklabLG + clamp(sG.b, 0.0, 1.0) * 0.22;
            baseLumR = clamp(lumR + sG.a * 0.20 + frontierBoost, 0.0, 1.0);
            baseLumB = clamp(lumB + sG.a * 0.20 + frontierBoost, 0.0, 1.0);
        }
    }

    // -----------------------------------------------------------------------
    // 3b. Album Backdrop: the cover, smeared by the scene and punched by kicks,
    //     printed through the same palette + dither as everything else
    // -----------------------------------------------------------------------
    float artAmt = clamp(u_art.x, 0.0, 1.0);
    vec3 artRgb = vec3(0.0);
    if (artAmt > 0.002) {
        vec2 c = sampleUV - 0.5 - u_safe_zone.xy * 0.35;
        float aspectR = u_resolution.x * u_resolution.w;
        c *= aspectR > 1.0 ? vec2(1.0, 1.0 / aspectR) : vec2(aspectR, 1.0);
        float kick = clamp(u_onsets.y * 0.6 + u_bands0.y * 0.25, 0.0, 1.0);
        c *= 0.9 - kick * 0.05 + 0.02 * sin(u_time.x * 0.11);
        c += (sG.rg - 0.5) * 0.09;
        c += vec2(sin(u_time.x * 0.07), cos(u_time.x * 0.05)) * 0.02;
        vec2 auv = vec2(c.x + 0.5, 0.5 - c.y);
        // textureLod: explicit LOD keeps ANGLE/D3D11 happy sampling inside a branch
        vec3 artCur = textureLod(u_artTex, auv, 0.0).rgb;
        vec3 artPrev = textureLod(u_artPrevTex, auv, 0.0).rgb;
        artRgb = mix(artPrev, artCur, clamp(u_art.y, 0.0, 1.0));
        float artL = srgbToOklabL(clamp(artRgb, 0.0, 1.0));
        // The visualizer rides on top: its bright features stay bright over the cover
        baseLumG = mix(baseLumG, clamp(artL * 0.95 + baseLumG * 0.55 - 0.12, 0.0, 1.0), artAmt);
        baseLumR = mix(baseLumR, clamp(artL * 0.95 + baseLumR * 0.55 - 0.12, 0.0, 1.0), artAmt);
        baseLumB = mix(baseLumB, clamp(artL * 0.95 + baseLumB * 0.55 - 0.12, 0.0, 1.0), artAmt);
    }

    // -----------------------------------------------------------------------
    // 4. Selectable Dither Mode (0: bayer8, 1: bluenoise, 2: atkinson, 3: none)
    // -----------------------------------------------------------------------
    int ditherMode = int(floor(u_params.z + 0.5));
    float ditherOffset = 0.0;
    bool smoothRamp = false;

    if (ditherMode == 0) {
        // Ordered 8x8 Bayer matrix (iconic computational plotter crosshatch, tightened to eliminate pure-black leak)
        ditherOffset = (bayerVal - 0.5) * 0.235;
    } else if (ditherMode == 1) {
        // 64x64 procedural blue-noise archival stippling
        float flatJitter = step(0.58, u_timbre.z) * floor(u_time.x * 16.0);
        vec2 bnUV = fract((gridCoord + vec2(flatJitter * 13.0, flatJitter * 29.0) + 0.5) / 64.0);
        float bn = texture(u_blueNoiseTex, bnUV).r;
        ditherOffset = (bn - 0.5) * 0.24;
    } else if (ditherMode == 2) {
        // Atkinson-style crisp print threshold: blue-noise + local Laplacian contrast sharpening
        vec2 stepUV = cellPx * u_resolution.zw;
        float nL = sampleDissolved(clamp(sampleUV - vec2(stepUV.x, 0.0), vec2(0.001), vec2(0.999)), useCurrent).g;
        float nR = sampleDissolved(clamp(sampleUV + vec2(stepUV.x, 0.0), vec2(0.001), vec2(0.999)), useCurrent).g;
        float nU = sampleDissolved(clamp(sampleUV + vec2(0.0, stepUV.y), vec2(0.001), vec2(0.999)), useCurrent).g;
        float nD = sampleDissolved(clamp(sampleUV - vec2(0.0, stepUV.y), vec2(0.001), vec2(0.999)), useCurrent).g;
        float highPass = (sG.g - 0.25 * (nL + nR + nU + nD)) * 0.65;

        vec2 bnUV = fract((gridCoord + 0.5) / 64.0);
        float bn = texture(u_blueNoiseTex, bnUV).r;
        // Sharper contrast curve mimicking 1-bit/5-tone Macintosh Atkinson print plates
        baseLumR = clamp((baseLumR - 0.5) * 1.14 + 0.5 + highPass, 0.0, 1.0);
        baseLumG = clamp((baseLumG - 0.5) * 1.14 + 0.5 + highPass, 0.0, 1.0);
        baseLumB = clamp((baseLumB - 0.5) * 1.14 + 0.5 + highPass, 0.0, 1.0);
        ditherOffset = (bn - 0.5) * 0.22;
    } else {
        // Smooth continuous perceptual OKLab ramp
        smoothRamp = true;
        ditherOffset = 0.0;
    }

    // Smoothly attenuate dither amplitude near pure obsidian void so deep shadows never leak regular polka-dots
    float ditherFadeG = smoothstep(0.0, 0.045, baseLumG);
    float ditherG = ditherOffset * ditherFadeG;

    // -----------------------------------------------------------------------
    // 5. Perceptual OKLab 5-Stop Palette Quantization + Authentic Ink Plate Split
    // -----------------------------------------------------------------------
    vec3 colCenter = evalPalette5(baseLumG + ditherG, smoothRamp);
    vec3 color = colCenter;

    if (useChroma) {
        float ditherR = ditherOffset * smoothstep(0.0, 0.045, baseLumR);
        float ditherB = ditherOffset * smoothstep(0.0, 0.045, baseLumB);
        vec3 colR = evalPalette5(baseLumR + ditherR, smoothRamp);
        vec3 colB = evalPalette5(baseLumB + ditherB, smoothRamp);
        vec3 misreg = vec3(colR.r, colCenter.g, colB.b);
        float misregBlend = clamp(chromaSetting * (0.35 + 0.65 * transientKick), 0.0, 1.0);
        color = mix(colCenter, misreg, misregBlend);
    }

    // A little of the cover's real color, posterized with the same Bayer cell
    if (artAmt > 0.002) {
        vec3 artQ = floor(artRgb * 4.0 + (bayerVal - 0.5) + 0.5) * 0.25;
        color = mix(color, artQ, artAmt * 0.28);
    }

    // -----------------------------------------------------------------------
    // 6. Xerographic Paper Fiber Grain & Cell-Locked Subtle CRT Scanlines
    // -----------------------------------------------------------------------
    vec2 grainCoord = floor(gl_FragCoord.xy);
    float fiberA = hash12(grainCoord * 0.73 + vec2(17.3, 41.9));
    float fiberB = vnoise(gl_FragCoord.xy * vec2(0.06, 0.34));
    float paperGrain = ((fiberA - 0.5) * 0.65 + (fiberB - 0.5) * 0.35);
    float grainStrength = 0.032 + 0.024 * clamp(u_timbre.z, 0.0, 1.0);
    color += paperGrain * grainStrength;

    // Gentle CRT scanline modulation locked strictly to cellPx (zero Moire aliasing)
    float localY = fract(gl_FragCoord.y / max(cellPx, 2.0));
    float scanline = 1.0 - 0.045 * (0.5 + 0.5 * cos(localY * TAU));
    color *= scanline;

    // -----------------------------------------------------------------------
    // 7. Focal Safe-Zone Optical Ink Veil (Lyrics Legibility Protection)
    // -----------------------------------------------------------------------
    float railWidth = clamp(u_safe_zone.z, 0.0, 0.65);
    float veilStrength = clamp(u_safe_zone.w, 0.0, 1.0);
    if (railWidth > 0.005 && veilStrength > 0.005) {
        float xNorm = gl_FragCoord.x * u_resolution.z;
        float veilMask = 0.0;
        if (u_safe_zone.x <= 0.0) {
            // Art shifted left, lyrics rail on right [1.0 - railWidth .. 1.0]
            float edgeStart = max(0.0, 1.0 - railWidth - 0.18);
            float edgeEnd = 1.0 - railWidth + 0.06;
            veilMask = smoothstep(edgeStart, edgeEnd, xNorm);
        } else {
            // Art shifted right, lyrics rail on left [0.0 .. railWidth]
            float edgeStart = min(1.0, railWidth + 0.18);
            float edgeEnd = railWidth - 0.06;
            veilMask = smoothstep(edgeStart, edgeEnd, xNorm);
        }
        // Smooth cosine easing preserving subtle dithered print texture underneath
        float easedMask = 0.5 - 0.5 * cos(veilMask * PI);
        vec3 deepGround = u_palette[0];
        color = mix(color, deepGround + paperGrain * 0.015, easedMask * veilStrength * 0.86);
    }

    fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`);
