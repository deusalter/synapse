import { buildFragmentShader } from './common';

/**
 * Family 3: SYNAPTIC FLUID / INK BLEED (Stable Fluids + Chromatic Risograph Bleed)
 *
 * Ping-pong RGBA16F Velocity (256x144): RG = velocity, B = scalar vorticity, A = speed
 * Ping-pong RGBA16F Pressure (256x144): R  = pressure, G = divergence
 * Ping-pong RGBA16F Dye (capped 960x540): RGB = 3-plate pigment density, A = capillary edge stain
 */

export const FLUID_INIT_FRAG = buildFragmentShader(`
void main() {
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 p = (v_uv - focal) * vec2(aspect, 1.0);

    float seed = u_time.w * 0.27;
    vec2 c = curlNoise(p * 2.2 + vec2(seed, -seed));
    float w = 0.5 + 0.5 * simplex2D(p * 3.1 + c * 0.8);
    float mask = smoothstep(0.85, 0.12, length(p));

    float r = smoothstep(0.32, 0.82, w) * mask * 0.72;
    float g = smoothstep(0.28, 0.78, 0.5 + 0.5 * simplex2D(p * 2.6 - c * 0.7 + 3.1)) * mask * 0.68;
    float b = smoothstep(0.35, 0.85, 0.5 + 0.5 * simplex2D(p * 3.4 + c * 0.6 - 2.4)) * mask * 0.65;
    fragColor = vec4(r, g, b, (r + g + b) * 0.25);
}
`);

export const FLUID_VEL_FRAG = buildFragmentShader(`
uniform sampler2D u_velTex;
uniform vec2 u_velTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_velTexel;
    float dt = clamp(u_time.y, 0.004, 0.033);
    float motion = clamp(u_morph.z, 0.2, 2.0);

    // 1. Semi-Lagrangian self-advection of velocity
    vec2 vCur = texture(u_velTex, uv).xy;
    vec2 backUV = clamp(uv - vCur * dt * 0.42 * motion, vec2(0.002), vec2(0.998));
    vec2 v = texture(u_velTex, backUV).xy;

    // Viscous damping (frame-rate normalized so 60Hz/120Hz/144Hz share identical vortex lifetimes)
    float dtScale = clamp(dt * 60.0, 0.25, 2.0);
    float baseDamp = mix(0.982, 0.992, clamp(u_env.z * 0.7 + u_bands1.z * 0.3, 0.0, 1.0));
    float damping = 1.0 - (1.0 - baseDamp) * dtScale;
    v *= damping;

    // 2. Vorticity confinement: reinject crisp swirling eddies (deduplicated diagonal fetches save 4 texture reads)
    vec2 vL = texture(u_velTex, uv - vec2(tx.x, 0.0)).xy;
    vec2 vR = texture(u_velTex, uv + vec2(tx.x, 0.0)).xy;
    vec2 vB = texture(u_velTex, uv - vec2(0.0, tx.y)).xy;
    vec2 vT = texture(u_velTex, uv + vec2(0.0, tx.y)).xy;

    vec2 vTL = texture(u_velTex, uv + vec2(-tx.x,  tx.y)).xy;
    vec2 vBL = texture(u_velTex, uv + vec2(-tx.x, -tx.y)).xy;
    vec2 vTR = texture(u_velTex, uv + vec2( tx.x,  tx.y)).xy;
    vec2 vBR = texture(u_velTex, uv + vec2( tx.x, -tx.y)).xy;

    float curlC = (vR.y - vL.y) - (vT.x - vB.x);
    float cL = abs((vCur.y - texture(u_velTex, uv - vec2(2.0 * tx.x, 0.0)).y) - (vTL.x - vBL.x));
    float cR = abs((texture(u_velTex, uv + vec2(2.0 * tx.x, 0.0)).y - vCur.y) - (vTR.x - vBR.x));
    float cB = abs((vBR.y - vBL.y) - (vCur.x - texture(u_velTex, uv - vec2(0.0, 2.0 * tx.y)).x));
    float cT = abs((vTR.y - vTL.y) - (texture(u_velTex, uv + vec2(0.0, 2.0 * tx.y)).x - vCur.x));

    vec2 vortGrad = vec2(cR - cL, cT - cB);
    float gradLen = length(vortGrad) + 1e-4;
    vec2 N = vortGrad / gradLen;

    float vortStrength = (2.8 + 7.5 * u_onsets.z + 5.5 * u_onsets.w + 3.2 * u_env.y) * motion;
    v += vec2(N.y * curlC, -N.x * curlC) * vortStrength * dt;

    // 3. Ambient curl-noise ocean current (keeps fluid gently alive even in quiet passages)
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 rel = (uv - focal) * vec2(aspect, 1.0);

    vec2 ambientCurl = curlNoise(rel * 1.9 + vec2(u_macro.w * 0.18 + u_time.x * 0.16, u_macro.y * 1.5));
    v += ambientCurl * (0.22 + 0.55 * u_bands1.z + 0.35 * u_env.z) * motion * dt;

    // 4. Orbital harmonic emitter & percussive dipole vortex jets
    float orbitAng = u_macro.w * 0.75 + u_time.x * 0.55 + u_time.w;
    vec2 emitA = vec2(cos(orbitAng), sin(orbitAng * 0.85)) * (0.20 + 0.10 * u_timbre.w);
    vec2 emitB = -emitA * 0.85;

    float dA = dot(rel - emitA, rel - emitA);
    float dB = dot(rel - emitB, rel - emitB);

    vec2 tanA = vec2(-sin(orbitAng), cos(orbitAng));
    float kickForce = (0.8 + 5.5 * u_onsets.y + 2.2 * u_bands0.x) * motion;
    v += tanA * exp(-dA * 28.0) * kickForce * dt;
    v -= tanA * exp(-dB * 28.0) * (0.7 + 4.8 * u_onsets.z + 1.8 * u_bands0.w) * motion * dt;

    // Radial shockwave puff on strong kick transients
    if (u_onsets.y > 0.18) {
        vec2 dir = normalize(rel + vec2(1e-4));
        float dr = (length(rel) - 0.16) * 10.0;
        float ring = exp(-dr * dr);
        v += dir * ring * u_onsets.y * 3.8 * motion * dt;
    }

    // Soft boundary reflection keeping vortices inside the frame
    float edgeFade = smoothstep(0.0, 0.06, uv.x) * smoothstep(1.0, 0.94, uv.x)
                   * smoothstep(0.0, 0.06, uv.y) * smoothstep(1.0, 0.94, uv.y);
    v *= mix(0.65, 1.0, edgeFade);

    // Strict velocity clamp for numerical stability under extreme transients
    float spd = length(v);
    if (spd > 4.0) {
        v = (v / spd) * 4.0;
        spd = 4.0;
    }

    fragColor = vec4(v, clamp(curlC * 0.5 + 0.5, 0.0, 1.0), clamp(spd * 0.25, 0.0, 1.0));
}
`);

export const FLUID_DIV_FRAG = buildFragmentShader(`
uniform sampler2D u_velTex;
uniform vec2 u_velTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_velTexel;

    float vL = texture(u_velTex, uv - vec2(tx.x, 0.0)).x;
    float vR = texture(u_velTex, uv + vec2(tx.x, 0.0)).x;
    float vB = texture(u_velTex, uv - vec2(0.0, tx.y)).y;
    float vT = texture(u_velTex, uv + vec2(0.0, tx.y)).y;

    float div = 0.5 * ((vR - vL) + (vT - vB));
    fragColor = vec4(0.0, div, 0.0, 1.0);
}
`);

export const FLUID_PRESSURE_FRAG = buildFragmentShader(`
uniform sampler2D u_pressureTex;
uniform sampler2D u_divTex;
uniform vec2 u_velTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_velTexel;

    float pL = texture(u_pressureTex, uv - vec2(tx.x, 0.0)).r;
    float pR = texture(u_pressureTex, uv + vec2(tx.x, 0.0)).r;
    float pB = texture(u_pressureTex, uv - vec2(0.0, tx.y)).r;
    float pT = texture(u_pressureTex, uv + vec2(0.0, tx.y)).r;
    float div = texture(u_divTex, uv).g;

    float p = (pL + pR + pB + pT - div) * 0.25;
    fragColor = vec4(clamp(p, -8.0, 8.0), div, 0.0, 1.0);
}
`);

export const FLUID_GRADSUB_FRAG = buildFragmentShader(`
uniform sampler2D u_velTex;
uniform sampler2D u_pressureTex;
uniform vec2 u_velTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_velTexel;

    vec4 velState = texture(u_velTex, uv);
    float pL = texture(u_pressureTex, uv - vec2(tx.x, 0.0)).r;
    float pR = texture(u_pressureTex, uv + vec2(tx.x, 0.0)).r;
    float pB = texture(u_pressureTex, uv - vec2(0.0, tx.y)).r;
    float pT = texture(u_pressureTex, uv + vec2(0.0, tx.y)).r;

    vec2 v = velState.xy - 0.5 * vec2(pR - pL, pT - pB);
    float spd = length(v);
    if (spd > 4.0) {
        v = (v / spd) * 4.0;
    }

    fragColor = vec4(v, velState.z, clamp(spd * 0.25, 0.0, 1.0));
}
`);

export const FLUID_DYE_FRAG = buildFragmentShader(`
uniform sampler2D u_dyeTex;
uniform sampler2D u_velTex;

void main() {
    vec2 uv = v_uv;
    float dt = clamp(u_time.y, 0.004, 0.033);
    float motion = clamp(u_morph.z, 0.2, 2.0);

    vec4 velState = texture(u_velTex, uv);
    vec2 v = velState.xy;

    // Signature SYNAPSE Twist: chromatic split advection creating risograph ink-bleed halos!
    float splitMag = (0.0014 + 0.0065 * u_bands1.w + 0.0055 * u_onsets.x) * clamp(u_params.y * 0.5 + 0.5, 0.25, 1.5);
    vec2 perp = vec2(-v.y, v.x);
    float pLen = length(perp);
    vec2 offsetDir = pLen > 1e-4 ? (perp / pLen) : vec2(0.707, 0.707);

    vec2 advBase = uv - v * dt * 0.40 * motion;
    vec2 uvR = clamp(advBase + offsetDir * splitMag, vec2(0.002), vec2(0.998));
    vec2 uvG = clamp(advBase, vec2(0.002), vec2(0.998));
    vec2 uvB = clamp(advBase - offsetDir * splitMag, vec2(0.002), vec2(0.998));

    float dyeR = texture(u_dyeTex, uvR).r;
    vec4 sG = texture(u_dyeTex, uvG);
    float dyeG = sG.g;
    float stain = sG.a;
    float dyeB = texture(u_dyeTex, uvB).b;

    // Staggered dissipation rates (frame-rate normalized for identical lush infrared plumes at 60-144Hz)
    float dtScale = clamp(dt * 60.0, 0.25, 2.0);
    float baseDecay60 = mix(0.986, 0.993, clamp(u_bands1.z * 0.6 + (1.0 - u_env.z) * 0.4, 0.0, 1.0));
    float decayR = 1.0 - (1.0 - baseDecay60) * dtScale;
    float decayG = 1.0 - (1.002 - baseDecay60) * dtScale;
    float decayB = 1.0 - (1.004 - baseDecay60) * dtScale;
    vec3 dye = vec3(dyeR * decayR, dyeG * decayG, dyeB * decayB);

    // Inject continuous harmonic plumes + percussive risograph ink bursts
    float aspect = u_resolution.x * u_resolution.w;
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    vec2 rel = (uv - focal) * vec2(aspect, 1.0);

    float orbitAng = u_macro.w * 0.75 + u_time.x * 0.55 + u_time.w;
    vec2 emitA = vec2(cos(orbitAng), sin(orbitAng * 0.85)) * (0.20 + 0.10 * u_timbre.w);
    vec2 emitB = -emitA * 0.85;
    vec2 emitC = vec2(sin(orbitAng * 0.63 + 1.2), cos(orbitAng * 0.71)) * 0.14;

    float gA = exp(-dot(rel - emitA, rel - emitA) * 58.0);
    float gB = exp(-dot(rel - emitB, rel - emitB) * 62.0);
    float gC = exp(-dot(rel - emitC, rel - emitC) * 44.0);

    // Gentle ambient ink breathing even during sparse / silent passages
    float ambientPulse = 0.045 + 0.095 * u_bands1.z + 0.065 * u_env.y;
    float kickInk = u_onsets.y * 0.55 + u_bands0.x * 0.16;
    float snareInk = u_onsets.z * 0.52 + u_bands0.w * 0.14;
    float hatInk = u_onsets.w * 0.42 + u_bands1.y * 0.12;

    float density = clamp(u_morph.y, 0.35, 1.8) * dtScale;
    dye.r += (gA * (ambientPulse + kickInk) + gC * ambientPulse * 0.65) * density;
    dye.g += (gB * (ambientPulse + snareInk) + gC * ambientPulse * 0.85) * density;
    dye.b += (gA * (ambientPulse * 0.7 + hatInk) + gB * ambientPulse * 0.8) * density;

    float stainDecay = 1.0 - 0.008 * dtScale;
    float stainNext = mix(stain * stainDecay, max(max(dye.r, dye.g), dye.b) * 0.55, 0.08 * dtScale);
    fragColor = vec4(clamp(dye, 0.0, 2.2), clamp(stainNext, 0.0, 1.2));
}
`);

export const FLUID_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_dyeTex;
uniform sampler2D u_velTex;
uniform vec2 u_dyeTexel;

void main() {
    vec2 uv = v_uv;
    vec2 tx = u_dyeTexel;

    vec4 d = texture(u_dyeTex, uv);
    vec4 vel = texture(u_velTex, uv);

    // Ink boundary filament gradient for crisp risograph edge accents
    vec3 dE = texture(u_dyeTex, uv + vec2(tx.x, 0.0)).rgb;
    vec3 dW = texture(u_dyeTex, uv - vec2(tx.x, 0.0)).rgb;
    vec3 dN = texture(u_dyeTex, uv + vec2(0.0, tx.y)).rgb;
    vec3 dS = texture(u_dyeTex, uv - vec2(0.0, tx.y)).rgb;

    float edge = length(dE - dW) + length(dN - dS);
    float filament = smoothstep(0.06, 0.42, edge);

    // Capillary feathering driven by spectral flatness (cymbals/noise feather ink boundaries)
    float feather = (vnoise(uv * u_resolution.xy * 0.16 + u_time.x * 1.5) - 0.5) * u_timbre.z * 0.14 * filament;

    // Soft HDR tone compression preserving wide tonal range across quiet & loud passages
    vec3 ink = vec3(1.0) - exp(-d.rgb * (1.05 + 0.35 * u_env.z));
    float vortGlow = abs(vel.z - 0.5) * 2.0 * vel.w * 0.35;

    vec3 outRgb = clamp(ink + vec3(vortGlow * 0.9, vortGlow * 0.7, vortGlow) + feather + d.a * 0.16, 0.0, 1.15);
    float edgeMask = clamp(filament * 0.8 + vortGlow * 0.7 + u_onsets.x * filament * 0.3, 0.0, 1.0);

    fragColor = vec4(outRgb, edgeMask);
}
`);
