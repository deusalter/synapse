import { buildFragmentShader } from '../../../src/visualizer/shaders/common';

/**
 * CHLADNI PLATE (sand simulation + render)
 *
 * Sound made visible the way physicists first did it: sand on a vibrating plate. The plate's
 * standing wave is a blend of six circular modes, one per frequency band, so a bass-heavy passage
 * draws a few broad petals and a bright mix draws fine lace. Sand is shaken off the parts that
 * move and settles along the nodal lines that don't; when the mix changes the old figure streams
 * into the new one.
 *
 * Sand target (0.5x, capped 720x405, RGBA16F):
 *   R = sand density (0..1.2)
 *   texels (0,0) and (1,0) hold the six band weights, smoothed over half a second so the figure
 *   follows the tonal balance rather than strobing with every kick.
 */

const PLATE_GLSL = `
const float PLATE_R = 0.44;

// Standing wave at plate coordinate q (|q| < 1), normalised to -1..1.
// Every angular order is a multiple of one base picked from the track seed (3, 4 or 5), so the
// figure keeps that rotational symmetry however the modes are mixed.
float plateWave(vec2 q, vec3 lo, vec3 hi) {
    float r = length(q);
    float th = atan(q.y, q.x) * (3.0 + mod(floor(u_time.w), 3.0));
    float odo = u_macro.w;
    lo *= sqrt(lo);
    hi *= sqrt(hi) * 1.7;
    float total = lo.x + lo.y + lo.z + hi.x + hi.y + hi.z + 0.05;
    float s = 0.05 * cos(r * 11.5 + 0.3) * cos(th + odo * 0.030);
    s += lo.x * cos(r * 8.2 + 0.4 + odo * 0.060);
    s += lo.y * cos(r * 10.4 - 0.7) * cos(th - odo * 0.041);
    s += lo.z * cos(r * 13.9 + 1.1) * cos(th + odo * 0.033);
    s += hi.x * cos(r * 17.6 - 0.2) * cos(2.0 * th - odo * 0.027);
    s += hi.y * cos(r * 22.3 + 0.9) * cos(2.0 * th + odo * 0.021);
    s += hi.z * cos(r * 27.2 - 1.3) * cos(3.0 * th - odo * 0.017);
    return s / total;
}
`;

export const CHLADNI_SIM_FRAG = buildFragmentShader(`
uniform sampler2D u_prevSand;
${PLATE_GLSL}
void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    float dt = clamp(u_time.y, 0.004, 0.033);
    float motion = clamp(u_morph.z, 0.2, 2.0);

    vec3 loPrev = texelFetch(u_prevSand, ivec2(0, 0), 0).rgb;
    vec3 hiPrev = texelFetch(u_prevSand, ivec2(1, 0), 0).rgb;
    if (px.y == 0 && px.x < 2) {
        vec3 target = px.x == 0 ? u_bands0.xyz : vec3(u_bands0.w, u_bands1.x, u_bands1.y);
        vec3 prev = px.x == 0 ? loPrev : hiPrev;
        fragColor = vec4(mix(prev, target, 1.0 - exp(-dt / 0.5)), 1.0);
        return;
    }

    vec2 q = focalSpace(v_uv, 0.42) / PLATE_R;
    float r = length(q);
    float s = plateWave(q, loPrev, hiPrev);
    const float e = 0.012;
    vec2 grad = vec2(
        plateWave(q + vec2(e, 0.0), loPrev, hiPrev) - plateWave(q - vec2(e, 0.0), loPrev, hiPrev),
        plateWave(q + vec2(0.0, e), loPrev, hiPrev) - plateWave(q - vec2(0.0, e), loPrev, hiPrev)) / (2.0 * e);

    float drive = (0.22 + 1.5 * u_env.x + 0.8 * u_env.z) * motion;
    // Sand rolls downhill on the vibration energy s^2, toward the nodal lines
    vec2 vel = -2.0 * s * grad * 0.011 * drive;
    float speed = length(vel);
    if (speed > 0.9) vel *= 0.9 / speed;
    // Past the rim it is simply thrown clear
    if (r > 1.0) vel = normalize(q) * (0.35 + 1.2 * u_onsets.y);

    // Every grain hops a little; a kick throws the whole plate
    vec2 hop = (hash22(gl_FragCoord.xy + fract(u_time.x * 7.31) * 97.0) - 0.5)
             * (0.003 + 0.016 * u_onsets.y + 0.006 * u_onsets.z);
    vec2 toUv = PLATE_R * vec2(u_resolution.y * u_resolution.z, 1.0);
    vec2 back = clamp(v_uv - (vel * dt + hop) * toUv, vec2(0.002), vec2(0.998));
    float dens = texture(u_prevSand, back).r;
    if (back.y * u_resolution.y < 1.5 && back.x * u_resolution.x < 2.5) dens = 0.0;

    if (r < 1.0) {
        // Distance to the nearest nodal line, so the sand lines keep one width whatever the amplitude
        float dist = abs(s) / max(length(grad), 0.6);
        float node = exp(-(dist * dist) / (0.013 * 0.013));
        dens += node * (1.15 - dens) * drive * 2.2 * dt;
        dens -= dens * smoothstep(0.016, 0.050, dist) * (0.5 + drive * 3.0) * dt;
    } else {
        dens *= exp(-dt * 6.0);
    }

    fragColor = vec4(clamp(dens, 0.0, 1.2), s * 0.5 + 0.5, 0.0, 1.0);
}
`);

export const CHLADNI_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_sand;
${PLATE_GLSL}
void main() {
    vec2 q = focalSpace(v_uv, 0.42) / PLATE_R;
    float r = length(q);
    float th = atan(q.y, q.x);
    float inside = step(r, 1.0);

    vec3 lo = texelFetch(u_sand, ivec2(0, 0), 0).rgb;
    vec3 hi = texelFetch(u_sand, ivec2(1, 0), 0).rgb;
    float s = plateWave(q, lo, hi);
    vec2 sandSize = vec2(textureSize(u_sand, 0));
    float dens = texture(u_sand, v_uv).r;
    if (v_uv.y * sandSize.y < 2.0 && v_uv.x * sandSize.x < 3.0) dens = 0.0;

    // Grains live on the print grid; they boil where the plate is moving and lie still on the lines
    float cell = max(1.0, floor(clamp(u_params.x, 1.0, 6.0) * max(u_params.w, 0.25) + 0.5));
    vec2 gcell = floor(gl_FragCoord.xy / cell);
    float shake = abs(s) * (0.25 + u_env.x + u_onsets.y) * inside + (1.0 - inside);
    float seed = floor(u_time.x * (2.0 + 30.0 * shake));
    float grain = hash12(gcell + seed * 17.13);
    float sand = step(grain, dens * 1.25 - 0.10);
    float pile = sand * (0.60 + 0.45 * dens);
    float haze = dens * 0.30;

    // The moving parts of the plate glow, hardest on a kick
    float swing = smoothstep(0.02, 0.55, abs(s));
    float ember = swing * swing * (0.02 + 0.55 * u_onsets.y + 0.16 * u_env.x + 0.14 * u_onsets.z) * inside;

    // Plate: brushed metal that barely catches the light, a rim, a centre bolt
    float sheen = (0.010 + 0.016 * (0.5 + 0.5 * cos(2.0 * th - 0.7 + u_macro.x))) * inside;
    float px = u_resolution.w / PLATE_R * 1.3;
    float rim = (1.0 - smoothstep(px * 1.2, px * 2.6, abs(r - 1.0))) * (0.50 + 0.55 * u_onsets.y);
    float rimGlow = exp(-abs(r - 1.0) * 26.0) * (0.05 + 0.40 * u_onsets.y + 0.1 * u_env.y);
    float outer = (1.0 - smoothstep(px, px * 2.0, abs(r - 1.075))) * 0.20;
    float bolt = (1.0 - smoothstep(px, px * 2.0, abs(r - 0.030))) * 0.5;

    float v = max(max(pile, haze), ember) + sheen + max(rim, bolt) + rimGlow + outer;
    v = clamp(v, 0.0, 1.1);
    float hot = clamp(v + ember * 0.5 + rimGlow * 0.4, 0.0, 1.15);
    float cool = clamp(v - ember * 0.3 + pile * 0.05, 0.0, 1.1);
    fragColor = vec4(hot, v, cool, clamp(rim * 0.7 + pile * 0.25, 0.0, 1.0));
}
`);
