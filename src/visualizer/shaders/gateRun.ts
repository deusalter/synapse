import { buildFragmentShader } from './common';

/**
 * Family: GATE RUN (single pass, analytic, no raymarch)
 *
 * A flight down a twisting corridor of square gates that is locked to the bar: the camera covers
 * exactly one gate per beat (z = bar_phase * 4), so a gate passes the lens on every beat and the
 * oversized gate on every downbeat. Gate n is rotated n/16 of a turn, which winds the corridor into
 * a spiral, and four helical rails run through the gate corners into the vanishing point.
 *
 * Audio: light packets ride the rails toward you and arrive on the beat; kicks flash the nearest
 * gates and punch the field of view; every gate wears the live spectrum as a crown; the corridor
 * wall is a stream of dashes lit lane by lane from the Bark bands; hats fire speed streaks.
 */
export const GATE_FRAG = buildFragmentShader(`
const int GATES = 16;
const float SPACING = 1.5;      // world units between gates (one beat)
const float TWIST = PI / 8.0;   // rotation per gate: four gates = a quarter turn, seamless at the bar line
const float RAIL_R = 1.41421356;

float squareDist(vec2 q) {
    return max(abs(q.x), abs(q.y));
}

// The corridor bends away from the axis with distance; zero at the camera
vec2 bendAt(float z, vec2 dir) {
    return dir * z * z;
}

void main() {
    vec2 p = focalSpace(v_uv, 0.42);
    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.3, 1.8);
    float odo = u_macro.w * motion;

    p = rot2(odo * 0.045 + 0.35 * sin(odo * 0.09)) * p;
    float fov = 1.12 * (1.0 + 0.07 * u_onsets.y);
    vec2 d = p * fov;
    float rp = length(d);

    vec2 bendDir = 0.0065 * vec2(sin(odo * 0.17), cos(odo * 0.123)) * (0.6 + 0.8 * u_env.z);
    float zc = u_rhythm.z * 4.0;
    float zi0 = ceil(zc);
    float kick = u_onsets.y;
    float pxWorld = fov * u_resolution.w * 1.25; // one output pixel, in world units per unit depth

    float acc = 0.0;
    float edge = 0.0;
    float hot = 0.0;

    // ---- Gates -----------------------------------------------------------
    // Gate k's frame is the ray rotated by (zi0 + k) * TWIST. The ray and the bend are rotated once
    // for the first gate and stepped by one fixed matrix after that: no trig inside the loop.
    mat2 firstTwist = rot2(zi0 * TWIST);
    const mat2 TWIST_STEP = mat2(0.92387953, -0.38268343, 0.38268343, 0.92387953);
    vec2 dk = firstTwist * d;
    vec2 bk = firstTwist * bendDir;
    for (int k = 0; k < GATES; k++) {
        float wi = zi0 + float(k);
        float zr = wi - zc;
        float z = zr * SPACING;
        vec2 q = dk * z - bk * z * z;
        dk = TWIST_STEP * dk;
        bk = TWIST_STEP * bk;
        if (z < 0.03) continue;

        bool downbeat = mod(wi, 4.0) < 0.5;
        float R = downbeat ? 1.0 : 0.86;
        float s = squareDist(q);
        float distRing = abs(s - R);
        // Nothing of this gate (frame, glow or crown) reaches a pixel this far from its ring
        if (distRing > 1.1) continue;
        float fog = exp(-z * 0.150);
        float tw = max(downbeat ? 0.050 : 0.026, pxWorld * z);
        float line = 1.0 - smoothstep(tw * 0.5, tw, distRing);
        float glow = exp(-distRing * (downbeat ? 4.5 : 8.0));
        float near = exp(-zr * 1.3) * (0.35 + 1.5 * kick);

        // Inner echo frame on the downbeat gate
        float inner = downbeat ? (1.0 - smoothstep(tw * 0.4, tw * 0.8, abs(s - R * 0.90))) * 0.55 : 0.0;

        // The live spectrum as a crown standing off the frame, mirrored on each side
        float crown = 0.0;
        if (zr < 9.0 && s > R && s < R + 0.46 + tw) {
            float side = min(abs(q.x), abs(q.y)) / max(s, 1e-4);
            float crownAmp = (sampleBark(side * 0.90) + sampleBark(side * 0.90 + 0.05) + sampleBark(side * 0.90 - 0.05)) / 3.0;
            float crownR = R + 0.06 + 0.34 * crownAmp;
            float crownFade = smoothstep(9.0, 5.0, zr) * smoothstep(0.03, 0.12, crownAmp);
            crown = (1.0 - smoothstep(tw * 0.25, tw * 0.6, abs(s - crownR))) * crownFade;
        }

        float g = (line * (0.62 + near) + inner + glow * (0.045 + 0.55 * near) + crown * 0.42) * fog;
        acc += g;
        edge = max(edge, (line + crown * 0.3) * fog * (0.4 + near));
        hot += line * near * fog;
    }

    // ---- Rails and wall: where this pixel's ray meets the corridor cylinder ---
    float zcyl = RAIL_R / max(rp, 1e-3);
    vec2 hit = d * zcyl;
    for (int i = 0; i < 3; i++) {
        hit = d * zcyl - bendAt(zcyl, bendDir);
        zcyl *= RAIL_R / max(length(hit), 1e-3);
    }
    float maxZ = float(GATES) * SPACING;
    if (zcyl < maxZ && rp > 0.02) {
        float fog = exp(-zcyl * 0.150);
        float wz = zcyl / SPACING + zc;                 // position along the corridor, in beats
        float theta = atan(hit.y, hit.x) - PI * 0.25 - wz * TWIST;
        float quarter = PI * 0.5;
        float da = mod(theta + quarter * 0.5, quarter) - quarter * 0.5;
        float arc = abs(da) * RAIL_R;
        float tw = max(0.020, pxWorld * zcyl);
        float rail = 1.0 - smoothstep(tw * 0.5, tw, arc);
        float railGlow = exp(-arc * 9.0);

        // Packets on the rails, timed to reach the camera on the beat
        float packet = fract(wz - zc + u_rhythm.y);
        float pulse = exp(-packet * 5.5) * u_rhythm.w + exp(-(1.0 - packet) * 14.0) * 0.5 * u_rhythm.w;
        acc += (rail * (0.38 + 1.25 * pulse) + railGlow * (0.02 + 0.45 * pulse)) * fog;
        edge = max(edge, rail * fog * (0.3 + pulse));
        hot += rail * pulse * fog;

        // Wall dashes: lanes across each face, lit from the Bark bands (bass mid-face, air by the rails)
        float lanes = floor(5.0 + 4.0 * density);
        float face = (da / quarter + 0.5);
        float laneF = face * lanes;
        float lane = floor(laneF);
        float laneU = abs((lane + 0.5) / lanes * 2.0 - 1.0);
        float level = sampleBark(laneU * 0.9);
        float cellsPerBeat = 6.0;
        float cz = wz * cellsPerBeat;
        float cellId = floor(cz);
        float quad = floor((theta + quarter * 0.5) / quarter);
        float rnd = hash12(vec2(cellId, lane * 7.0 + quad * 31.0));
        float lit = step(rnd, level * 1.25 - 0.08);
        float dash = step(abs(fract(laneF) - 0.5), 0.09) * step(abs(fract(cz) - 0.5), 0.40);
        float sweep = exp(-fract(wz - zc + u_rhythm.y) * 3.0) * kick;
        float nearFade = smoothstep(1.2, 3.2, zcyl);
        acc += dash * lit * (0.22 + 0.55 * level + 0.6 * sweep) * fog * nearFade * (1.0 - rail);
    }

    // ---- Vanishing point: a core that breathes, streaks on the hats ---------
    vec2 farHit = d - bendAt(maxZ, bendDir) / maxZ;
    float core = exp(-length(farHit) * 7.0) * (0.35 + 1.0 * u_env.y + 0.6 * kick);
    float ang = atan(p.y, p.x);
    float lane = floor(ang * 28.0 / TAU * 4.0);
    float sh = hash12(vec2(lane, floor(u_time.x * 5.0)));
    float streak = step(0.90, sh) * step(abs(fract(ang * 28.0 / TAU * 4.0) - 0.5), 0.12)
                 * smoothstep(0.0, 0.25, fract(rp * 1.6 - u_time.x * 2.4 + sh * 7.0))
                 * step(fract(rp * 1.6 - u_time.x * 2.4 + sh * 7.0), 0.30)
                 * smoothstep(0.08, 0.5, rp) * u_onsets.w;
    acc += core + streak * 0.6;

    float v = 1.0 - exp(-acc * 1.15);
    float hotV = 1.0 - exp(-(acc + hot * 1.2 + core * 0.5) * 1.15);
    float coolV = 1.0 - exp(-(acc * 0.9 + streak) * 1.15);
    fragColor = vec4(hotV, v, coolV, clamp(edge, 0.0, 1.0));
}
`);
