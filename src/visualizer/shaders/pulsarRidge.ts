import { buildFragmentShader } from './common';

/**
 * Family: PULSAR RIDGE (history + render)
 *
 * The last two seconds of the spectrum as a mountain range of stacked ridgelines. The front ridge
 * is the live spectrum; copies peel off it and recede to the horizon, so a kick is a wall of light
 * that marches away from you and the range behind it is the song's recent past.
 *
 * History target (64 x 128, linear, clamp):
 *   row 0      = bookkeeping, A holds the row counter the texture was last advanced to, as a
 *                64th so it survives an 8-bit target
 *   rows 1..N  = one captured spectrum each, newest first:
 *                R = Bark amplitude, G = kick onset, B = snare onset, A = fast envelope
 */

/** Rows captured per second at motion 1 (the render pass derives the same scroll phase). */
const ROW_RATE = '26.0';

export const RIDGE_HISTORY_FRAG = buildFragmentShader(`
uniform sampler2D u_prevHist;

void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    float rate = ${ROW_RATE} * clamp(u_morph.z, 0.2, 2.0);
    float counter = mod(floor(u_time.x * rate), 64.0);
    float stored = floor(texelFetch(u_prevHist, ivec2(0, 0), 0).a * 64.0 + 0.5);
    float nf = mod(counter - stored + 64.0, 64.0);
    // A seek or the first frame shows up as a huge gap: advance one row instead of flooding
    int n = nf > 8.0 ? 1 : int(nf);

    float u = (float(px.x) + 0.5) * u_resolution.z;
    vec4 fresh = vec4(sampleBark(u), u_onsets.y, u_onsets.z, u_env.x);

    if (px.y == 0) {
        fragColor = vec4(fresh.rgb, counter / 64.0);
    } else if (px.y <= n) {
        fragColor = fresh;
    } else {
        fragColor = texelFetch(u_prevHist, ivec2(px.x, px.y - n), 0);
    }
}
`);

export const RIDGE_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_hist;

const int LINES = 60;
const float HIST_ROWS = 128.0;

void main() {
    vec2 p = focalSpace(v_uv, 0.42);
    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.3, 1.8);
    float rate = ${ROW_RATE} * motion;
    float tRows = u_time.x * rate;
    float scroll = fract(tRows);
    float rowClock = floor(tRows);

    // A slow sway and a touch of roll so the range is never perfectly square to the frame
    p = rot2(0.035 * (u_macro.x - 0.5)) * p;
    p.x += 0.035 * (u_macro.y - 0.5);

    float horizon = 0.17 + 0.03 * (u_macro.z - 0.5);
    const float Z0 = 1.0;
    float dz = 0.105 / density;
    const float CAM_H = 0.66;
    float heightGain = 0.40 * (0.85 + 0.3 * u_env.z);
    float px1 = u_resolution.w;

    float lum = 0.0;
    float edge = 0.0;
    float warm = 0.0;
    bool covered = false;

    // A ridge at depth z reaches at most horizon - (CAM_H - 1.25 * heightGain) / z, which rises
    // with z, so every ridge nearer than zNeed is below this pixel: start the walk past them.
    float strokeMax = max(0.0036, px1 * 1.3);
    float headroom = horizon + strokeMax - p.y;
    float zNeed = headroom > 0.0 ? (CAM_H - 1.25 * heightGain) / headroom : 1e6;
    int jStart = zNeed <= Z0 ? 0 : int(min(max(ceil((zNeed - Z0) / dz + 1.0 - scroll), 1.0), float(LINES)));

    for (int j = jStart; j < LINES; j++) {
        float fj = float(j);
        float z = j == 0 ? Z0 : Z0 + (fj - 1.0 + scroll) * dz;
        float base = horizon - CAM_H / z;
        float inv = 1.0 / z;
        float strokeW = max(0.0036 * safePow(inv, 0.75), px1 * 1.3);
        // Above anything this ridge could reach: try the next one back
        if (p.y > base + heightGain * inv * 1.25 + strokeW) continue;

        float xw = p.x * z * 0.86;
        float u = abs(xw);
        vec4 h = j == 0
            ? vec4(sampleBark(u), u_onsets.y, u_onsets.z, u_env.x)
            : textureLod(u_hist, vec2(u, (fj + 0.5) / HIST_ROWS), 0.0);
        float window = smoothstep(1.05, 0.50, u);
        float amp = h.r * (0.30 + 0.70 * h.r) * window;
        // Each ridge keeps its own grit as it recedes
        float rowId = rowClock - fj + 1.0;
        float grit = vnoise(vec2(xw * 46.0, rowId * 17.31)) - 0.5;
        float fine = vnoise(vec2(xw * 150.0, rowId * 9.7)) - 0.5;
        amp += (grit * 0.20 + fine * 0.07) * (0.10 + amp) * window;
        amp = max(amp, 0.0);

        float ridge = base + amp * heightGain * inv;
        if (p.y <= ridge + strokeW * 0.5) {
            float d = ridge - p.y;
            float fog = exp(-(z - Z0) * 0.36);
            float kick = h.g;
            float stroke = 1.0 - smoothstep(strokeW * 0.45, strokeW, abs(d));
            // Light pooling under the crest, deeper where the ridge is tall
            float under = exp(-max(d, 0.0) / (0.010 + 0.11 * amp * inv)) * (0.012 + 1.35 * amp);
            float body = under * (0.34 + 0.9 * kick) * fog;
            float line = stroke * (0.13 + 0.87 * fog) * (0.55 + 0.45 * h.a + 0.8 * kick) * (0.45 + 0.55 * smoothstep(0.0, 0.12, amp) + 0.5 * kick)
                       * mix(0.30 + 0.70 * fog, 1.0, smoothstep(0.0, 0.10, amp));
            lum = max(body, line);
            edge = stroke * (0.25 + 0.75 * kick) * fog;
            warm = body;
            covered = true;
            break;
        }
    }

    if (!covered) {
        // Sky: a low sun behind the range, a beat ring leaving it, stars above
        vec2 sc = vec2(p.x, p.y - horizon - 0.035);
        float sr = length(sc);
        float sunR = 0.125 + 0.03 * u_bands0.x + 0.012 * u_onsets.y;
        float disc = smoothstep(sunR, sunR - 0.006, sr);
        float bands = 0.72 + 0.28 * smoothstep(-0.2, 0.9, sc.y / sunR);
        float halo = exp(-max(sr - sunR, 0.0) * (9.0 - 4.0 * u_env.y)) * (0.20 + 0.55 * u_env.y);
        float ringR = sunR + u_rhythm.y * 0.55;
        float ring = exp(-abs(sr - ringR) * 260.0) * safePow(1.0 - u_rhythm.y, 2.0) * u_rhythm.w;

        vec2 g = p * 46.0;
        vec2 id = floor(g);
        float sd = length(fract(g) - 0.5 - (hash22(id) - 0.5) * 0.7);
        float star = step(0.955, hash12(id + 7.7)) * smoothstep(0.16, 0.0, sd)
                   * (0.45 + 0.9 * u_onsets.w * step(0.5, hash12(id + floor(u_time.x * 7.0))));
        star *= smoothstep(horizon + 0.02, horizon + 0.2, p.y);

        float horizonGlow = exp(-abs(p.y - horizon) * 34.0) * (0.04 + 0.16 * u_env.y);
        lum = max(disc * bands * (0.82 + 0.18 * u_env.x), halo) + ring * 0.7 + star + horizonGlow;
        edge = ring;
        warm = disc * 0.5 + halo;
    }

    float v = clamp(lum, 0.0, 1.1);
    fragColor = vec4(clamp(v + warm * 0.12, 0.0, 1.1), v, clamp(v - warm * 0.10 + edge * 0.1, 0.0, 1.1), clamp(edge, 0.0, 1.0));
}
`);
