import { buildFragmentShader } from './common';

/**
 * Family: EVENT HORIZON (single pass)
 *
 * A black hole with a spectrum-driven accretion disk. Every pixel's ray is bent by integrating the
 * Schwarzschild null geodesic (units: Schwarzschild radius = 1), so the far side of the disk arcs
 * over the shadow and the background stars smear into an Einstein ring.
 *
 * Audio: disk radius maps to the Bark spectrum (bass at the inner edge, air at the rim); each beat
 * sends a shock ring outward through the disk; kicks flash the photon ring and punch the camera;
 * section energy fires the polar jets; hats make the lensed stars twinkle.
 *
 * Output: RGB = three slightly different exposures of the same HDR intensity, A = ring / shock edges.
 *
 * Cost: the engine renders this pass at half size whenever a print cell is two or more backing
 * pixels wide (the print pass reads one sample per cell, so nothing is lost), and u_quality.y sets
 * the step budget.
 */
export const HORIZON_FRAG = buildFragmentShader(`
const float R_IN = 2.6;
const float R_OUT = 9.2;

// Keplerian shear: blobs of noise are wound into spiral streaks; two phases cross-fade so the
// winding never runs away.
float diskStreaks(vec2 xz, float r, float tt) {
    float omega = 2.6 * safePow(r, -1.5);
    const float T = 14.0;
    float acc = 0.0;
    for (int k = 0; k < 2; k++) {
        float ph = fract(tt / T + float(k) * 0.5);
        float tau = 12.0 + ph * T;
        vec2 q = rot2(-omega * tau) * xz;
        acc += fbm(q * 0.85 + float(k) * 7.3, 0.57, 2) * (1.0 - abs(2.0 * ph - 1.0));
    }
    return acc;
}

void main() {
    vec2 p = focalSpace(v_uv, 0.42);
    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.3, 1.8);
    float tt = (u_macro.w * 0.55 + u_time.x * 0.35) * motion;

    // Camera: slow orbit, inclination drifting between edge-on and a higher three-quarter view
    float incl = mix(0.06, 0.40, u_macro.y);
    float az = tt * 0.06 + u_time.w;
    float roll = -0.28 + 0.24 * (u_macro.z - 0.5);
    float dist = 17.0 - 1.4 * u_env.z;
    vec3 ro = dist * vec3(cos(incl) * cos(az), sin(incl), cos(incl) * sin(az));
    vec3 fw = normalize(-ro);
    vec3 rt = normalize(cross(fw, vec3(0.0, 1.0, 0.0)));
    vec3 up = cross(rt, fw);
    vec2 sp = rot2(roll) * p;
    float zoom = 0.88 * (1.0 - 0.05 * u_onsets.y);
    vec3 rd = normalize(fw + (sp.x * rt + sp.y * up) * zoom);

    int steps = int(clamp(u_quality.y * 1.5, 36.0, 72.0));
    float stepK = 6.0 / float(steps);

    vec3 pos = ro;
    vec3 vel = rd;
    vec3 hv = cross(pos, vel);
    float h2 = dot(hv, hv);

    float emit = 0.0;
    float shockAcc = 0.0;
    float trans = 1.0;
    float minR = 1000.0;
    float jet = 0.0;
    bool captured = false;

    float beatRadius = mix(R_IN, R_OUT, u_rhythm.y);
    float beatFade = safePow(1.0 - u_rhythm.y, 1.5) * u_rhythm.w * (0.45 + u_bands0.y);

    for (int i = 0; i < 72; i++) {
        if (i >= steps) break;
        float r2 = dot(pos, pos);
        float r = sqrt(r2);
        if (r < 1.0) { captured = true; break; }
        if (r > 24.0 && dot(pos, vel) > 0.0) break;
        minR = min(minR, r);

        float dt = clamp(stepK * r, 0.04, 2.0);
        vel += -1.5 * h2 * pos / (r2 * r2 * r) * dt;
        vec3 np = pos + vel * dt;

        if (pos.y * np.y < 0.0 && trans > 0.02) {
            vec3 hit = mix(pos, np, pos.y / (pos.y - np.y));
            float rr = length(hit.xz);
            if (rr > R_IN && rr < R_OUT) {
                float rn = (rr - R_IN) / (R_OUT - R_IN);
                float streak = diskStreaks(hit.xz, rr, tt);
                float spec = sampleBark(rn * 0.94);
                float radial = safePow(R_IN / rr, 1.5);
                float rim = smoothstep(0.0, 0.05, rn) * smoothstep(1.0, 0.70, rn);
                float grooves = 0.72 + 0.28 * sin(rr * (6.0 + 5.0 * density) + streak * 4.0);

                float e = radial * (0.22 + 1.35 * smoothstep(0.22, 0.68, streak)) * grooves;
                e *= 0.50 + 2.6 * spec + 0.5 * u_env.x;
                e *= 1.0 + 1.6 * u_onsets.y * (1.0 - rn) * (1.0 - rn);

                float dr = (rr - beatRadius) / 0.38;
                float shock = exp(-dr * dr) * beatFade;
                e += shock * 1.7;

                // Relativistic beaming: the side of the disk rotating toward the camera is brighter
                vec3 orbitDir = normalize(vec3(-hit.z, 0.0, hit.x));
                float dop = 1.0 + 0.55 * sqrt(R_IN / rr) * dot(orbitDir, -normalize(vel));
                e *= dop * dop * dop * rim;

                emit += trans * e;
                shockAcc += trans * shock * rim;
                trans *= 1.0 - clamp(0.30 + e * 0.8, 0.0, 0.94) * rim;
            }
        }

        // Polar jets: exact line integral of a gaussian column around the spin axis, taken once
        // where the ray passes closest to it (large ray steps would otherwise sample it as blobs)
        vec3 seg = np - pos;
        float segXZ = dot(seg.xz, seg.xz);
        float sClosest = -dot(pos.xz, seg.xz) / max(segXZ, 1e-6);
        if (sClosest >= 0.0 && sClosest < 1.0) {
            vec3 c = pos + seg * sClosest;
            float ay = abs(c.y);
            float w = 0.15 + 0.065 * ay;
            float knots = 0.5 + 0.5 * sin(ay * 2.1 - tt * 7.0 + u_onsets.z * 2.0);
            float along = min(length(seg) / sqrt(max(segXZ, 1e-6)), 4.0);
            jet += exp(-dot(c.xz, c.xz) / (w * w)) * 1.772 * w * along
                 * exp(-ay * 0.13) * smoothstep(1.0, 2.4, ay) * (0.45 + 0.55 * knots) * trans;
        }

        pos = np;
    }

    float sky = 0.0;
    float ring = 0.0;
    if (!captured) {
        vec3 d = normalize(vel);
        vec2 sph = vec2(atan(d.z, d.x), asin(clamp(d.y, -1.0, 1.0)));
        vec2 g = sph * (22.0 + 10.0 * density);
        vec2 id = floor(g);
        vec2 fr = fract(g) - 0.5;
        float h = hash12(id + 3.7);
        float sd = length(fr - (hash22(id) - 0.5) * 0.7);
        float twinkle = 0.55 + 0.45 * hash12(id + 9.1) + 1.2 * u_onsets.w * step(0.5, hash12(id + floor(u_time.x * 8.0)));
        sky = step(0.80, h) * smoothstep(0.05 + 0.07 * hash12(id + 1.3), 0.0, sd) * twinkle;

        float dR = (minR - 1.52) / 0.11;
        ring = exp(-dR * dR) * (0.22 + 1.5 * u_onsets.y + 0.5 * u_env.x);
    }

    float jetGain = 0.03 + 1.6 * u_env.z * u_env.z * u_env.z + 0.6 * u_onsets.z * u_env.z;
    float jets = jet * jetGain;

    float intensity = emit + (ring + sky) * trans + jets;
    float v = 1.0 - exp(-intensity * 1.25);
    float hot = 1.0 - exp(-(emit * 1.45 + ring * trans) * 1.25);
    float cool = 1.0 - exp(-(emit * 0.85 + (sky * 1.6 + ring) * trans + jets * 1.5) * 1.25);

    float edge = clamp(ring * trans * 0.8 + shockAcc * 0.9, 0.0, 1.0);
    fragColor = vec4(hot, v, cool, edge);
}
`);
