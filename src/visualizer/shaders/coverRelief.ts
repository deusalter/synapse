import { buildFragmentShader } from './common';

/**
 * Family: COVER RELIEF (single pass, reads the album cover)
 *
 * The playing album's cover engraved as stacked scanlines and laid back in space. At rest it is a
 * line engraving of the cover: line weight carries the image. When the music plays, each line is
 * lifted by the cover's own brightness, row by row from the Bark spectrum (bass at the front edge,
 * air at the back), so the picture stands up into a landscape of itself. Every album gets a
 * different visualizer for free; with no cover it engraves a blank record instead.
 *
 * Hidden-line removal is done per pixel by walking the rows front to back and stopping at the
 * first one whose crest is above the pixel. Only the few rows that can reach the pixel are walked.
 */
export const RELIEF_FRAG = buildFragmentShader(`
uniform sampler2D u_artTex;
uniform sampler2D u_artPrevTex;
uniform vec2 u_art; // x: how much of a cover there is (0 = none, 1 = loaded), y: previous->current cover crossfade

const int ROWS = 72;
const float SIDE = 0.96;

// Stand-in when the track has no artwork: a record, grooves and label
float blankSleeve(vec2 uv) {
    float r = length(uv - 0.5);
    float grooves = smoothstep(0.47, 0.455, r) * smoothstep(0.15, 0.165, r) * (0.30 + 0.16 * cos(r * 240.0));
    float label = smoothstep(0.15, 0.14, r) * smoothstep(0.016, 0.024, r) * 0.82;
    return grooves + label;
}

float coverLum(vec2 uv) {
    // Covers are uploaded top row first
    vec2 t = vec2(uv.x, 1.0 - uv.y);
    const vec2 dv = vec2(0.004, 0.5 / float(ROWS));
    vec3 c = textureLod(u_artTex, t, 0.0).rgb * 0.5
           + textureLod(u_artTex, t + dv, 0.0).rgb * 0.25
           + textureLod(u_artTex, t - dv, 0.0).rgb * 0.25;
    if (u_art.y < 0.999) {
        vec3 prev = textureLod(u_artPrevTex, t, 0.0).rgb * 0.5
                  + textureLod(u_artPrevTex, t + dv, 0.0).rgb * 0.25
                  + textureLod(u_artPrevTex, t - dv, 0.0).rgb * 0.25;
        c = mix(prev, c, u_art.y);
    }
    float cover = smoothstep(0.04, 0.92, dot(c, vec3(0.299, 0.587, 0.114)));
    return u_art.x > 0.999 ? cover : mix(blankSleeve(uv), cover, u_art.x);
}

void main() {
    vec2 p = focalSpace(v_uv, 0.42);
    float motion = clamp(u_morph.z, 0.2, 2.0);
    float density = clamp(u_morph.y, 0.3, 1.8);
    float odo = u_macro.w * motion;

    // The slab: a square laid back, tapering a little with distance, leaning as the music moves
    float lean = 0.07 * sin(odo * 0.13) + 0.04 * (u_macro.x - 0.5);
    float lay = 0.74 + 0.05 * sin(odo * 0.07);
    float front = -0.385;
    float depth = SIDE * lay;
    float rows = floor(float(ROWS) * clamp(0.55 + 0.45 * density, 0.4, 1.0));
    float rowGap = depth / rows;
    float lift = 0.030 + 0.15 * u_env.y + 0.05 * u_env.z;
    float px1 = u_resolution.w;

    float beatR = u_rhythm.y * 0.85;
    float beatAmt = (1.0 - u_rhythm.y) * u_rhythm.w * (0.35 + u_onsets.y);
    float scanRow = fract(u_rhythm.z);

    // The tallest any crest can stand above its baseline this frame, line weight included
    float reach = lift * 1.35 + beatAmt * 0.080 + 0.012 + max(0.0072, px1);

    float lum = 0.0;
    float edge = 0.0;
    float warm = 0.0;

    // Outside the slab's silhouette nothing can cover the pixel
    bool near = abs(p.x) < SIDE * 0.5 + 0.06 && p.y > front - 0.09 && p.y < front + depth + reach;
    if (near) {
        // Rows nearer than this one cannot reach up to the pixel
        int jStart = int(clamp(ceil((p.y - front - reach) / depth * (rows - 1.0)), 0.0, rows));
        for (int j = jStart; j < ROWS; j++) {
            float fj = float(j);
            if (fj >= rows) break;
            float vc = fj / (rows - 1.0);
            float base = front + vc * depth;

            float taper = mix(1.0, 0.84, vc);
            float u = (p.x - lean * (vc - 0.5)) / (SIDE * taper) + 0.5;
            if (u < 0.0 || u > 1.0) continue;

            float cl = coverLum(vec2(u, vc));
            float rowLevel = 0.20 + 1.15 * sampleBark(vc * 0.92);
            float rr = length(vec2(u - 0.5, vc - 0.5));
            float dr = (rr - beatR) / 0.07;
            float wave = exp(-dr * dr) * beatAmt;
            float scan = exp(-abs(vc - scanRow) * 22.0);
            float h = safePow(cl, 1.15) * lift * rowLevel * taper
                    + wave * (0.020 + 0.060 * cl) + scan * 0.012 * cl;
            h *= smoothstep(0.0, 0.035, u) * smoothstep(1.0, 0.965, u);

            float crest = base + h;
            float weight = max((0.0008 + 0.0064 * cl) * taper, px1 * 0.9);
            if (p.y <= crest + weight * 0.5) {
                float d = crest - p.y;
                float stroke = 1.0 - smoothstep(weight * 0.5, weight, abs(d));
                float fog = mix(1.0, 0.72, vc);
                float under = exp(-max(d, 0.0) / (rowGap * 1.25 + h * 0.5));
                float tone = safePow(cl, 1.3) * (0.52 + 0.22 * u_env.y) * under;
                float line = stroke * (0.10 + 0.95 * cl + 0.55 * wave + 0.40 * scan) * fog;
                lum = max(tone * fog, line);
                edge = stroke * (0.2 + 0.8 * cl) * fog + wave * stroke;
                warm = tone;
                break;
            }
        }
    }

    float v = clamp(lum, 0.0, 1.1);
    fragColor = vec4(clamp(v + warm * 0.10, 0.0, 1.1), v, clamp(v - warm * 0.08, 0.0, 1.1), clamp(edge, 0.0, 1.0));
}
`);
