import { buildFragmentShader } from '../../../src/visualizer/shaders/common';

/**
 * PHOSPHOR KNOT (curve points + feedback + render)
 *
 * A scope beam chasing its own tail around a torus knot that the music bends. The beam is a
 * ribbon three laps long, bright at the head and fading to nothing at the tail, so the winding
 * ratio can drift freely (the figure precesses instead of ever closing) and you can see it being
 * drawn. A persistence buffer keeps the afterglow, and a kick blows that glow outward as an echo.
 *
 * Pass 1, points (192 x 1, RGBA16F, nearest): the ribbon sampled once per frame
 *   xy = screen position, z = depth, w = brightness along the ribbon
 * Pass 2, feedback (0.5x, capped 960x540, RGBA16F): nearest-segment distance against those points
 *   R = beam + afterglow, G = slow burn-in ghost, B = this frame's beam only, A = unused
 * Pass 3, render: tone curve + scope graticule
 */

const POINTS = 192;

export const KNOT_POINTS_FRAG = buildFragmentShader(`
void main() {
    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.3, 1.8);
    float along = (gl_FragCoord.x - 0.5) / ${POINTS - 1}.0;      // 0 = tail, 1 = head
    float laps = 2.4 + 0.8 * density;
    float head = u_time.x * TAU * 0.42 * motion + u_macro.w * 0.35;
    float tau = head - (1.0 - along) * laps * TAU;

    // Winding ratio drifts between 3:2 and 5:2; snares shove the phase forward
    float ratio = 2.5 + 2.0 * u_macro.x;
    float phi = tau * ratio + u_onsets.z * 0.55 + u_macro.w * 0.05;

    float major = 0.235 + 0.030 * u_env.y + 0.050 * u_onsets.y;
    float tube = 0.105 + 0.070 * u_bands0.y + 0.030 * u_bands0.x;
    tube += 0.034 * u_bands0.w * sin(tau * 5.0 + u_macro.w * 0.9);
    tube += 0.024 * u_bands1.x * sin(tau * 9.0 - u_macro.w * 1.3);
    tube += 0.014 * (u_bands1.y + u_onsets.w) * sin(tau * 14.0 + u_macro.w * 2.1);

    float ring = major + tube * cos(phi);
    vec3 q = vec3(ring * cos(tau), tube * sin(phi), ring * sin(tau));

    // Spin about the vertical, then tip the ring toward the viewer
    float a = u_macro.w * 0.10 + u_time.w;
    float b = 0.95 + 0.38 * sin(u_macro.w * 0.045 + 1.3);
    q.xz = rot2(a) * q.xz;
    q.yz = rot2(b) * q.yz;

    float persp = 1.0 / (1.0 + q.z * 0.9);
    float fade = smoothstep(0.0, 0.08, along) * (0.30 + 0.70 * along * along);
    fragColor = vec4(q.xy * persp, q.z, fade);
}
`);

export const KNOT_FEEDBACK_FRAG = buildFragmentShader(`
uniform sampler2D u_prev;
uniform sampler2D u_points;

void main() {
    vec2 uv = v_uv;
    vec2 p = focalSpace(uv, 0.42);
    float dt = clamp(u_time.y, 0.004, 0.033);
    float dtScale = dt * 60.0;
    vec2 tx = u_resolution.zw;

    // Afterglow: the previous frame, blown outward on a kick, blooming slightly as it fades
    vec2 focal = vec2(0.5) + u_safe_zone.xy * 0.42;
    float push = (0.0004 + 0.014 * u_onsets.y) * dtScale;
    vec2 src = focal + (uv - focal) / (1.0 + push);
    vec4 prev = texture(u_prev, src);
    vec4 blur = 0.25 * (
        texture(u_prev, src + vec2(tx.x, 0.0)) + texture(u_prev, src - vec2(tx.x, 0.0)) +
        texture(u_prev, src + vec2(0.0, tx.y)) + texture(u_prev, src - vec2(0.0, tx.y)));
    float persistence = mix(0.07, 0.22, clamp(u_bands1.z * 0.9 + (1.0 - u_env.z) * 0.25, 0.0, 1.0));
    // The small constant subtraction stops a faint haze from ever building up in the void
    float glow = max(mix(prev.r, blur.r, 0.22) * exp(-dt / persistence) - 0.006 * dtScale, 0.0);
    float ghost = max(mix(prev.g, blur.g, 0.35) * exp(-dt / 1.1) - 0.002 * dtScale, 0.0);

    float beam = 0.0;
    if (dot(p, p) < 0.30) {
        float width = 0.0026 + 0.0022 * u_env.x;
        // Low power already renders a quarter of the pixels; halving the points too shows as facets
        vec4 a = texelFetch(u_points, ivec2(0, 0), 0);
        for (int i = 1; i < ${POINTS}; i++) {
            vec4 b = texelFetch(u_points, ivec2(i, 0), 0);
            vec2 pa = p - a.xy;
            vec2 ba = b.xy - a.xy;
            float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
            vec2 dv = pa - ba * h;
            float near = clamp(0.72 - mix(a.z, b.z, h) * 1.25, 0.34, 1.0);
            float w = width * (0.60 + 0.75 * near);
            float hit = exp(-dot(dv, dv) / (w * w)) * near * mix(a.w, b.w, h);
            beam = max(beam, hit);
            a = b;
        }
    }

    fragColor = vec4(min(max(glow, beam * 1.5), 1.8), min(max(ghost, beam * 0.6), 1.0), beam, 1.0);
}
`);

export const KNOT_RENDER_FRAG = buildFragmentShader(`
uniform sampler2D u_trail;

void main() {
    vec2 p = focalSpace(v_uv, 0.42);
    vec4 s = texture(u_trail, v_uv);

    float glow = 1.0 - exp(-s.r * 2.0);
    float ghost = s.g * 0.16;

    // Scope graticule: bezel ring, reticle and tick marks, quiet enough to print as a sparse dither
    float r = length(p);
    float px = u_resolution.w * 1.4;
    float inside = step(r, 0.455);
    float ring = 1.0 - smoothstep(px, px * 2.0, abs(r - 0.455));
    float axis = (1.0 - smoothstep(px * 0.6, px * 1.4, min(abs(p.x), abs(p.y)))) * inside;
    vec2 tk = abs(fract(p * 22.0 + 0.5) - 0.5) / 22.0;
    float tick = (step(abs(p.y), 0.008) * (1.0 - smoothstep(px * 0.6, px * 1.4, tk.x))
                + step(abs(p.x), 0.008) * (1.0 - smoothstep(px * 0.6, px * 1.4, tk.y))) * inside;
    float grat = (ring * 0.30 + axis * 0.07 + tick * 0.20) * (0.55 + 0.45 * u_env.y);

    // A sweep ring leaves the centre on each beat
    float sweep = exp(-abs(r - 0.455 * u_rhythm.y) * 110.0) * (1.0 - u_rhythm.y) * u_rhythm.w * 0.16 * inside;

    float v = clamp(max(glow, grat) + ghost + sweep, 0.0, 1.1);
    float hot = clamp(v + s.b * 0.35, 0.0, 1.15);
    float cool = clamp(v * 0.92 + ghost * 0.6, 0.0, 1.1);
    float edge = clamp(s.b * 0.9 + glow * glow * 0.4, 0.0, 1.0);
    fragColor = vec4(hot, v, cool, edge);
}
`);
