import React, { useEffect, useRef } from 'react';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { audioStreamBridge } from '../../services/audioStream';
import { ditherField } from '../../services/ditherField';
import type { ThemeId } from '../../types/synapse';
import { useAlbumBackdropStore, useBackdropAmount } from '../../services/albumBackdrop';
import { useActivePaletteStore } from '../../services/customPalette';

// ============================================================================
// AMBIENT PIXEL-FIELD & RISOGRAPH DITHER BACKDROP (WebGL2)
// Paints a living, heavily textured, multicolored pixelated Nous Research field
// behind the entire application — reacting gently to the active album's OKLab
// palette and musical energy, at ultra-low GPU cost (~18fps, 1/3 internal res).
// ============================================================================

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform vec2 u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_pixelSize;
uniform float u_intensity;
uniform float u_isLight;
uniform vec3 u_c0;
uniform vec3 u_c1;
uniform vec3 u_c2;
uniform vec3 u_c3;
uniform vec3 u_c4;
uniform vec4 u_pointer;
uniform vec4 u_pulses[3];
uniform vec2 u_sweep;
uniform sampler2D u_artTex;
uniform sampler2D u_artPrevTex;
uniform vec4 u_art; // x: backdrop amount, y: prev->current crossfade

// Album cover drifting behind the field: cover-fit, slow zoom/pan, flowing with the ink warp.
vec2 artCoord(vec2 uv, float aspect, vec2 flow, float t) {
  vec2 c = uv - 0.5;
  c *= aspect > 1.0 ? vec2(1.0, 1.0 / aspect) : vec2(aspect, 1.0);
  c *= 0.84 + 0.035 * sin(t * 0.9);
  c += vec2(sin(t * 0.37), cos(t * 0.29)) * 0.022;
  c += (flow - 0.5) * 0.07;
  vec2 a = c + 0.5;
  return vec2(a.x, 1.0 - a.y); // canvas rows run top-down
}

// 8x8 Bayer ordered dithering (bit-op)
float bayer8(ivec2 p) {
  int x = p.x & 7;
  int y = p.y & 7;
  int v = 0;
  int xc = x ^ y;
  v |= ((xc & 1) << 5) | ((y & 1) << 4);
  v |= (((xc >> 1) & 1) << 3) | (((y >> 1) & 1) << 2);
  v |= (((xc >> 2) & 1) << 1) | ((y >> 2) & 1);
  return (float(v) + 0.5) / 64.0;
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm3(vec2 p) {
  float s = 0.0;
  float a = 0.54;
  const mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    s += a * vnoise(p);
    p = rot * p * 2.04 + vec2(3.1, 1.7);
    a *= 0.5;
  }
  return s;
}

float fbm4(vec2 p) {
  float s = 0.0;
  float a = 0.52;
  const mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    s += a * vnoise(p);
    p = rot * p * 2.04 + vec2(3.1, 1.7);
    a *= 0.5;
  }
  return s;
}

vec3 sampleRamp(float t) {
  float x = clamp(t, 0.0, 1.0) * 4.0;
  if (x < 1.0) return mix(u_c0, u_c1, x);
  if (x < 2.0) return mix(u_c1, u_c2, x - 1.0);
  if (x < 3.0) return mix(u_c2, u_c3, x - 2.0);
  return mix(u_c3, u_c4, x - 3.0);
}

void main() {
  float px = max(u_pixelSize, 1.0);
  vec2 fragPx = gl_FragCoord.xy;
  ivec2 cell = ivec2(floor(fragPx / px));
  vec2 invRes = 1.0 / max(u_res, vec2(1.0));
  vec2 uv = (vec2(cell) * px + 0.5 * px) * invRes;
  float aspect = u_res.x * invRes.y;

  vec2 p = (uv - 0.5) * vec2(aspect, 1.0) * 1.45;
  float t = u_time * 0.065;

  // Domain-warped organic ink-bleed clouds (Nous tapestry texture)
  vec2 q = vec2(
    fbm3(p * 1.1 + vec2(t, -t * 0.6)),
    fbm3(p * 1.1 + vec2(-t * 0.5 + 4.2, t * 0.8 + 1.9))
  );
  vec2 r = vec2(
    fbm3(p * 1.35 + q * 2.1 + vec2(1.7, 9.2) + t * 0.35),
    fbm3(p * 1.35 + q * 2.1 + vec2(8.3, 2.8) - t * 0.25)
  );
  float rawField = fbm4(p * 1.2 + r * 1.65);
  float field = smoothstep(0.18, 0.82, rawField);

  // Subtle topographic / interference contour accents
  float bands = sin((field * 7.5 + q.x * 2.2) * 3.14159) * 0.5 + 0.5;
  float contour = smoothstep(0.92, 0.99, bands) * 0.16;

  // Subtle spatial composition glow (warmer in upper-right hero zone & lower-left)
  vec2 dHero = uv - vec2(0.76, 0.78);
  vec2 dCorner = uv - vec2(0.18, 0.22);
  float heroGlow = exp(-dot(dHero, dHero) * 2.6);
  float cornerGlow = exp(-dot(dCorner, dCorner) * 3.0);

  // Live UI dither interactions (computed BEFORE Bayer quantization for crisp pixel steps)
  float interactLift = 0.0;
  float ditherBoost = 0.0;

  if (u_pointer.z > 0.005) {
    vec2 dp = (uv - u_pointer.xy) * vec2(aspect, 1.0);
    float rad = max(u_pointer.w, 0.12);
    float pFall = exp(-dot(dp, dp) / (rad * rad * 0.42));
    interactLift += pFall * u_pointer.z * 0.14 * u_intensity;
    ditherBoost += pFall * u_pointer.z * 0.055;
  }

  for (int i = 0; i < 3; i++) {
    float age = u_pulses[i].z;
    float str = u_pulses[i].w;
    if (age >= 0.0 && age <= 1.0 && str > 0.005) {
      vec2 dr = (uv - u_pulses[i].xy) * vec2(aspect, 1.0);
      float dist = length(dr);
      float ringR = 0.02 + pow(max(age, 0.0001), 0.72) * 0.52;
      float ringW = mix(0.035, 0.075, age);
      float dRing = (dist - ringR) / ringW;
      float ring = exp(-(dRing * dRing));
      float dEcho = (dist - ringR * 0.78) / (ringW * 0.85);
      float echoRing = exp(-(dEcho * dEcho)) * 0.5;
      float env = pow(max(1.0 - age, 0.0001), 1.65) * str;
      float combined = ring + echoRing;
      interactLift += combined * env * 0.17 * u_intensity;
      ditherBoost += combined * env * 0.075;
    }
  }

  if (u_sweep.x > 0.001 && u_sweep.x < 1.0) {
    float sweepPos = u_sweep.y >= 0.0 ? u_sweep.x : (1.0 - u_sweep.x);
    float dSweep = (uv.x - sweepPos) / 0.09;
    float wave = exp(-(dSweep * dSweep)) * sin(u_sweep.x * 3.14159);
    interactLift += wave * 0.12 * u_intensity;
    ditherBoost += wave * 0.06;
  }

  float value = clamp(
    field * 0.78 +
    heroGlow * (0.24 + u_energy * 0.14) +
    cornerGlow * 0.16 +
    contour * u_intensity +
    interactLift -
    0.04,
    0.0,
    1.0
  );

  // Album backdrop: the cover's tones replace the cloud field, still posterized into
  // this world's ink ramp below, so it reads as the cover printed in the theme's inks.
  float artAmt = clamp(u_art.x, 0.0, 1.0);
  vec3 artRgb = vec3(0.0);
  if (artAmt > 0.002) {
    vec2 auv = artCoord(uv, aspect, q, u_time * 0.065 + u_energy * 0.15);
    artRgb = mix(textureLod(u_artPrevTex, auv, 0.0).rgb, textureLod(u_artTex, auv, 0.0).rgb, clamp(u_art.y, 0.0, 1.0));
    float artLum = dot(artRgb, vec3(0.2126, 0.7152, 0.0722));
    if (u_isLight > 0.5) artLum = 1.0 - artLum;
    float artVal = clamp(artLum * 0.9 + (field - 0.5) * 0.16 + interactLift + 0.03, 0.0, 1.0);
    value = mix(value, artVal, artAmt);
  }

  // Ordered Bayer 8x8 dithering quantized into 5 painterly color stops
  float b = bayer8(cell) - 0.5;
  float ditherAmt = mix(0.12, 0.20, u_intensity) + ditherBoost;
  float qVal = clamp(value + b * ditherAmt, 0.0, 1.0);
  // Crisp posterized step quantization with smooth dither transitions
  float stopIdx = floor(qVal * 4.999) * 0.25;
  vec3 col = sampleRamp(stopIdx);

  // A touch of the cover's real color, posterized to 5 levels with the same dither
  if (artAmt > 0.002) {
    vec3 artQ = floor(artRgb * 4.0 + b + 0.5) * 0.25;
    col = mix(col, artQ, artAmt * 0.32);
  }

  // Subtle multicolored stipple grain (Nous xerographic dust)
  float grain = (hash21(vec2(cell) + fract(u_time * 0.02)) - 0.5) * 0.055 * u_intensity;
  col += grain;

  // Keep center reading zone calm & legible while edges stay lush and expressive
  vec2 dCenter = uv - vec2(0.54, 0.48);
  float centerMask = exp(-dot(dCenter, dCenter) * 1.45);
  vec3 baseCalm = u_c0;
  float washMix = u_isLight > 0.5
    ? mix(0.28, 0.68, centerMask) * (1.15 - u_intensity * 0.35)
    : mix(0.24, 0.64, centerMask) * (1.12 - u_intensity * 0.32);
  washMix *= (1.0 - clamp(interactLift * 2.4, 0.0, 0.45));
  washMix *= (1.0 - artAmt * 0.55);

  col = mix(col, baseCalm, clamp(washMix, 0.12, 0.78));

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

type Rgb = [number, number, number];

// 5-stop painterly Bayer-dithered color worlds matching all 6 design directions
const THEME_PALETTES: Record<
  ThemeId,
  { isLight: boolean; cellCss: number; calmMix: number; stops: [Rgb, Rgb, Rgb, Rgb, Rgb] }
> = {
  // #5 DEFAULT — NOUS PIXEL OS: Vivid coarse 5px Nous Bayer desktop wallpaper
  nous_os: {
    isLight: false,
    cellCss: 5,
    calmMix: 0.14,
    stops: [
      [0.078, 0.071, 0.149], // #141226 Deep Space Indigo
      [0.149, 0.169, 0.420], // #262B6B Royal Cobalt
      [0.255, 0.373, 0.839], // #415FD6 Electric Nous Blue
      [0.569, 0.204, 0.478], // #91347A Orchid Plum
      [0.910, 0.345, 0.220], // #E85838 Vermilion Flare (blends toward #F2B84B ochre)
    ],
  },
  // #1 — ART-FLOOD / NOUS TAPESTRY: Deep indigo-cobalt-plum-terracotta-gold tapestry
  art_flood: {
    isLight: false,
    cellCss: 4,
    calmMix: 0.26,
    stops: [
      [0.047, 0.043, 0.086], // #0C0B16 Deep Night Ink
      [0.106, 0.114, 0.235], // #1B1D3C Indigo Shadow
      [0.161, 0.243, 0.478], // #293E7A Ultramarine
      [0.427, 0.188, 0.369], // #6D305E Dusty Plum
      [0.839, 0.298, 0.204], // #D64C34 Terracotta
    ],
  },
  // #2 — DESIGNERS REPUBLIC / WIPEOUT Y2K: Obsidian, marine indigo, cyber teal & lime dusk
  tdr_y2k: {
    isLight: false,
    cellCss: 3,
    calmMix: 0.22,
    stops: [
      [0.031, 0.035, 0.055], // #08090E Obsidian
      [0.067, 0.086, 0.149], // #111626 Deep Marine
      [0.118, 0.173, 0.322], // #1E2C52 Vector Indigo
      [0.043, 0.302, 0.388], // #0B4D63 Signal Cyan Deep
      [0.137, 0.231, 0.180], // #233B2E Acid Pine
    ],
  },
  // #3 — TEENAGE ENGINEERING × WINAMP HARDWARE DECK: Anodized charcoal, slate teal & burnt sienna
  te_deck: {
    isLight: false,
    cellCss: 4,
    calmMix: 0.28,
    stops: [
      [0.067, 0.071, 0.078], // #111214 Graphite
      [0.114, 0.133, 0.161], // #1D2229 Slate Anodized
      [0.184, 0.239, 0.278], // #2F3D47 Steel Blue-Teal
      [0.353, 0.263, 0.196], // #5A4332 Warm Umber
      [0.620, 0.278, 0.165], // #9E472A Safety Sienna
    ],
  },
  // #4 — UNDERGROUND RISOGRAPH / ACID COLLAGE: Luminous warm cotton paper + cobalt, pink & yellow ink
  acid_riso: {
    isLight: true,
    cellCss: 3,
    calmMix: 0.18,
    stops: [
      [0.941, 0.914, 0.847], // #F0E9D8 Uncoated Cotton Paper
      [0.890, 0.847, 0.753], // #E3D8C0 Newsprint Cream
      [0.769, 0.804, 0.910], // #C4CDE8 Riso Cobalt Wash
      [0.949, 0.722, 0.812], // #F2B8CF Fluorescent Pink Wash
      [0.922, 0.867, 0.580], // #EBDD94 Acid Yellow Wash
    ],
  },
  // #6 — PRISMATIC DITHER / HYPER-SENSORY CHROMATIC: Velvet ultraviolet, hyper-magenta, coral & cyan
  prismatic: {
    isLight: false,
    cellCss: 4,
    calmMix: 0.18,
    stops: [
      [0.055, 0.031, 0.110], // #0E081C Velvet Void
      [0.169, 0.071, 0.349], // #2B1259 Deep Violet
      [0.490, 0.106, 0.494], // #7D1B7E Hyper Plum
      [0.910, 0.173, 0.416], // #E82C6A Electric Magenta
      [0.098, 0.761, 0.839], // #19C2D6 Prismatic Cyan
    ],
  },
};

// Zero-allocation palette blend writer into a pre-allocated 15-float buffer
function writeBlendedStops(
  theme: ThemeId,
  album5: Rgb[] | undefined,
  out15: Float32Array,
  customStops?: Rgb[] | null
): void {
  const cfg = THEME_PALETTES[theme] ?? THEME_PALETTES.nous_os;
  // A custom palette replaces the world's built-in ink ramp
  const base = customStops && customStops.length >= 5 ? customStops : cfg.stops;
  if (!album5 || album5.length < 5) {
    for (let i = 0; i < 5; i++) {
      const c = base[i];
      const o = i * 3;
      out15[o] = c[0];
      out15[o + 1] = c[1];
      out15[o + 2] = c[2];
    }
    return;
  }
  // Preserve each world's signature identity while delicately tinting mid/pop tones with active album art
  const weight = theme === 'acid_riso' ? 0.22 : theme === 'nous_os' ? 0.24 : 0.32;
  out15[0] = base[0][0];
  out15[1] = base[0][1];
  out15[2] = base[0][2];

  const w1 = weight * 0.5;
  const w2 = weight * 0.85;
  const w3 = weight;
  const w4 = weight * 0.75;

  out15[3] = base[1][0] + (album5[1][0] - base[1][0]) * w1;
  out15[4] = base[1][1] + (album5[1][1] - base[1][1]) * w1;
  out15[5] = base[1][2] + (album5[1][2] - base[1][2]) * w1;

  out15[6] = base[2][0] + (album5[2][0] - base[2][0]) * w2;
  out15[7] = base[2][1] + (album5[2][1] - base[2][1]) * w2;
  out15[8] = base[2][2] + (album5[2][2] - base[2][2]) * w2;

  out15[9] = base[3][0] + (album5[3][0] - base[3][0]) * w3;
  out15[10] = base[3][1] + (album5[3][1] - base[3][1]) * w3;
  out15[11] = base[3][2] + (album5[3][2] - base[3][2]) * w3;

  out15[12] = base[4][0] + (album5[4][0] - base[4][0]) * w4;
  out15[13] = base[4][1] + (album5[4][1] - base[4][1]) * w4;
  out15[14] = base[4][2] + (album5[4][2] - base[4][2]) * w4;
}

const MAX_BACKING_W = 640;
const MAX_BACKING_H = 360;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

export const AmbientCanvas: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const albumPalette5 = useThemeStore((s) => s.activeAlbumPalette5);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const backdropArt = useAlbumBackdropStore((s) => s.art);
  const backdropVersion = useAlbumBackdropStore((s) => s.version);
  const backdropAmt = useBackdropAmount();
  const customPalette = useActivePaletteStore((s) => s.active);
  const customStops = (customPalette?.stops as Rgb[] | undefined) ?? null;
  const customLight = customPalette ? customPalette.isLight : null;

  const stateRef = useRef({
    theme,
    sensoryLevel,
    albumPalette5,
    fullscreenOpen,
    backdropArt,
    backdropVersion,
    backdropAmt,
    customStops,
    customLight,
  });
  stateRef.current = {
    theme,
    sensoryLevel,
    albumPalette5,
    fullscreenOpen,
    backdropArt,
    backdropVersion,
    backdropAmt,
    customStops,
    customLight,
  };

  // Imperative hook into the mounted WebGL effect so fullscreen/theme/sensory changes wake or halt rAF immediately
  const syncControlRef = useRef<((forceRedraw?: boolean) => void) | null>(null);

  useEffect(() => {
    syncControlRef.current?.(true);
  }, [fullscreenOpen, theme, sensoryLevel, albumPalette5, backdropVersion, backdropAmt, customStops]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: false,
    });
    if (!gl) return;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return;
    }

    const vao = gl.createVertexArray();
    const locRes = gl.getUniformLocation(prog, 'u_res');
    const locTime = gl.getUniformLocation(prog, 'u_time');
    const locEnergy = gl.getUniformLocation(prog, 'u_energy');
    const locPixel = gl.getUniformLocation(prog, 'u_pixelSize');
    const locIntensity = gl.getUniformLocation(prog, 'u_intensity');
    const locLight = gl.getUniformLocation(prog, 'u_isLight');
    const locC0 = gl.getUniformLocation(prog, 'u_c0');
    const locC1 = gl.getUniformLocation(prog, 'u_c1');
    const locC2 = gl.getUniformLocation(prog, 'u_c2');
    const locC3 = gl.getUniformLocation(prog, 'u_c3');
    const locC4 = gl.getUniformLocation(prog, 'u_c4');
    const locPointer = gl.getUniformLocation(prog, 'u_pointer');
    const locPulses =
      gl.getUniformLocation(prog, 'u_pulses') ?? gl.getUniformLocation(prog, 'u_pulses[0]');
    const locSweep = gl.getUniformLocation(prog, 'u_sweep');
    const locArt = gl.getUniformLocation(prog, 'u_art');
    const locArtTex = gl.getUniformLocation(prog, 'u_artTex');
    const locArtPrevTex = gl.getUniformLocation(prog, 'u_artPrevTex');

    const makeArtTexture = (): WebGLTexture | null => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      return tex;
    };
    let artCurTex = makeArtTexture();
    let artPrevTex = makeArtTexture();
    let artVersion = -1;
    let hasArt = false;
    let artMix = 1;
    let artAmountCur = 0;

    // Bind immutable single-program WebGL state ONCE (zero per-frame state churn)
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.uniform1f(locPixel, 1.0);
    gl.uniform1i(locArtTex, 0);
    gl.uniform1i(locArtPrevTex, 1);

    // Pre-allocated flat Float32Arrays for zero-GC palette interpolation
    const curStops = new Float32Array(15);
    const targetStops = new Float32Array(15);
    writeBlendedStops(stateRef.current.theme, stateRef.current.albumPalette5, curStops, stateRef.current.customStops);
    targetStops.set(curStops);

    let lastTargetTheme: ThemeId = stateRef.current.theme;
    let lastTargetAlbum: Rgb[] | undefined = stateRef.current.albumPalette5;
    let lastTargetCustom: Rgb[] | null = stateRef.current.customStops;
    let curLight = (THEME_PALETTES[stateRef.current.theme] ?? THEME_PALETTES.nous_os).isLight ? 1 : 0;
    let paletteDirty = true;
    let cachedW = 0;
    let cachedH = 0;

    const getCellCss = (themeId: ThemeId, level: typeof stateRef.current.sensoryLevel): number => {
      const base = (THEME_PALETTES[themeId] ?? THEME_PALETTES.nous_os).cellCss;
      if (level === 'overdrive') return Math.min(6, base + 1);
      if (level === 'hyperfocus') return Math.max(2, base - 1);
      return base;
    };

    const resize = (): boolean => {
      // Size canvas to integer CSS pixel blocks, capped cleanly at 640x360 so 4K stays <0.3ms GPU
      const cellCss = getCellCss(stateRef.current.theme, stateRef.current.sensoryLevel);
      let w = Math.max(64, Math.ceil(window.innerWidth / cellCss));
      let h = Math.max(64, Math.ceil(window.innerHeight / cellCss));
      if (w > MAX_BACKING_W || h > MAX_BACKING_H) {
        const scale = Math.min(MAX_BACKING_W / w, MAX_BACKING_H / h);
        w = Math.max(64, Math.round(w * scale));
        h = Math.max(64, Math.round(h * scale));
      }
      if (canvas.width !== w || canvas.height !== h || cachedW !== w || cachedH !== h) {
        canvas.width = w;
        canvas.height = h;
        cachedW = w;
        cachedH = h;
        gl.viewport(0, 0, w, h);
        gl.uniform2f(locRes, w, h);
        return true;
      }
      return false;
    };
    resize();

    let rafId = 0;
    let lastDraw = 0;
    let simTime = 12.4;
    let drawnOnce = false;
    let needsImmediateRedraw = true;
    let lastActiveMotion = false;
    let lastCellCss = getCellCss(stateRef.current.theme, stateRef.current.sensoryLevel);

    const stopLoop = () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const shouldPause = (): boolean =>
      stateRef.current.fullscreenOpen || (typeof document !== 'undefined' && document.hidden);

    const uploadPaletteUniforms = () => {
      gl.uniform3f(locC0, curStops[0], curStops[1], curStops[2]);
      gl.uniform3f(locC1, curStops[3], curStops[4], curStops[5]);
      gl.uniform3f(locC2, curStops[6], curStops[7], curStops[8]);
      gl.uniform3f(locC3, curStops[9], curStops[10], curStops[11]);
      gl.uniform3f(locC4, curStops[12], curStops[13], curStops[14]);
      gl.uniform1f(locLight, curLight);
      paletteDirty = false;
    };

    const renderFrame = (now: number) => {
      rafId = 0;
      if (shouldPause() || gl.isContextLost()) {
        lastDraw = 0;
        return;
      }

      const st = stateRef.current;

      // Refresh target palette only when theme or album palette reference changes
      if (st.theme !== lastTargetTheme || st.albumPalette5 !== lastTargetAlbum || st.customStops !== lastTargetCustom) {
        lastTargetTheme = st.theme;
        lastTargetAlbum = st.albumPalette5;
        lastTargetCustom = st.customStops;
        writeBlendedStops(st.theme, st.albumPalette5, targetStops, st.customStops);
        paletteDirty = true;
        needsImmediateRedraw = true;
      }

      const cellCss = getCellCss(st.theme, st.sensoryLevel);
      const cellChanged = cellCss !== lastCellCss;
      if (cellChanged) {
        lastCellCss = cellCss;
        resize();
        needsImmediateRedraw = true;
      }

      // New cover: keep the old one in the "previous" slot and cross-fade to the new one.
      if (st.backdropVersion !== artVersion) {
        artVersion = st.backdropVersion;
        if (st.backdropArt) {
          const swap = artPrevTex;
          artPrevTex = artCurTex;
          artCurTex = swap;
          gl.bindTexture(gl.TEXTURE_2D, artCurTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, st.backdropArt);
          artMix = hasArt ? 0 : 1;
          hasArt = true;
        } else {
          hasArt = false;
        }
        needsImmediateRedraw = true;
      }

      const isHyperfocus = st.sensoryLevel === 'hyperfocus';
      const targetInterval = isHyperfocus ? 250 : lastActiveMotion ? 16 : 50; // ~60fps on live interaction, ~20fps calm drift, ~4fps hyperfocus settle

      if (!needsImmediateRedraw && drawnOnce && now - lastDraw < targetInterval) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }

      const dt = lastDraw > 0 ? Math.min(0.1, Math.max(0.001, (now - lastDraw) * 0.001)) : 0.0167;
      lastDraw = now;

      if (!isHyperfocus) {
        simTime += dt;
      }

      const dSnap = ditherField.step(performance.now(), dt, isHyperfocus);
      lastActiveMotion = dSnap.hasActiveMotion;

      // Zero-allocation exponential interpolation with convergence snap
      const targetLight = (st.customLight ?? (THEME_PALETTES[st.theme] ?? THEME_PALETTES.nous_os).isLight) ? 1 : 0;
      const lerpAlpha = 1 - Math.exp(-dt * 4.5);
      let maxDiff = Math.abs(targetLight - curLight);
      if (maxDiff > 1e-4) {
        curLight += (targetLight - curLight) * lerpAlpha;
        paletteDirty = true;
      } else if (curLight !== targetLight) {
        curLight = targetLight;
        paletteDirty = true;
      }

      for (let i = 0; i < 15; i++) {
        const diff = targetStops[i] - curStops[i];
        const absDiff = diff < 0 ? -diff : diff;
        if (absDiff > maxDiff) maxDiff = absDiff;
        if (absDiff > 1e-4) {
          curStops[i] += diff * lerpAlpha;
          paletteDirty = true;
        } else if (diff !== 0) {
          curStops[i] = targetStops[i];
          paletteDirty = true;
        }
      }

      const artTarget = hasArt ? st.backdropAmt : 0;
      const artAlpha = 1 - Math.exp(-dt * 2.2);
      if (Math.abs(artTarget - artAmountCur) > 1e-3) {
        artAmountCur += (artTarget - artAmountCur) * artAlpha;
        maxDiff = Math.max(maxDiff, Math.abs(artTarget - artAmountCur));
      } else {
        artAmountCur = artTarget;
      }
      if (artMix < 1) {
        artMix = Math.min(1, artMix + dt / 1.4);
        maxDiff = Math.max(maxDiff, 1 - artMix);
      }

      // In Calm (hyperfocus) mode, once converged & drawn, stop rAF completely (0% CPU/GPU) until a theme/resize event!
      if (isHyperfocus && drawnOnce && !needsImmediateRedraw && maxDiff <= 1e-4) {
        return;
      }

      drawnOnce = true;
      needsImmediateRedraw = false;

      const energy = isHyperfocus ? 0.08 : audioStreamBridge.getLatestEnergy();
      const intensity = st.sensoryLevel === 'overdrive' ? 1.0 : isHyperfocus ? 0.32 : 0.72;

      gl.uniform1f(locTime, simTime);
      gl.uniform1f(locEnergy, energy);
      gl.uniform1f(locIntensity, intensity);
      if (locPointer) {
        gl.uniform4f(
          locPointer,
          dSnap.pointerX,
          dSnap.pointerY,
          dSnap.pointerStrength,
          dSnap.pointerRadius
        );
      }
      if (locPulses) {
        gl.uniform4fv(locPulses, dSnap.pulses);
      }
      if (locSweep) {
        gl.uniform2f(locSweep, dSnap.sweepProgress, dSnap.sweepDir);
      }
      if (paletteDirty) {
        uploadPaletteUniforms();
      }
      if (locArt) {
        const easedMix = artMix * artMix * (3 - 2 * artMix);
        gl.uniform4f(locArt, artAmountCur, easedMix, 0, 0);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, artCurTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, artPrevTex);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Schedule next frame unless Calm mode has already settled cleanly
      if (!isHyperfocus || maxDiff > 1e-4) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const syncLoopState = (forceRedraw = false) => {
      if (forceRedraw) {
        needsImmediateRedraw = true;
      }
      if (shouldPause()) {
        stopLoop();
        lastDraw = 0;
        return;
      }
      if (rafId === 0) {
        lastDraw = 0;
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const onResize = () => {
      if (resize()) {
        syncLoopState(true);
      }
    };
    const onVisibilityChange = () => {
      syncLoopState(false);
    };

    syncControlRef.current = syncLoopState;
    const unsubWake = ditherField.onWake(() => {
      if (stateRef.current.sensoryLevel !== 'hyperfocus') {
        lastActiveMotion = true;
        syncLoopState(true);
      }
    });
    window.addEventListener('resize', onResize);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    syncLoopState(true);

    return () => {
      unsubWake();
      syncControlRef.current = null;
      stopLoop();
      window.removeEventListener('resize', onResize);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      gl.deleteVertexArray(vao);
      gl.deleteProgram(prog);
      gl.deleteTexture(artCurTex);
      gl.deleteTexture(artPrevTex);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="synapse-ambient-canvas pixelated"
    />
  );
};
