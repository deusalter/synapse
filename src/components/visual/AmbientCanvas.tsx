import React, { useEffect, useRef } from 'react';
import { useThemeStore } from '../../stores/themeStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useCompactMode } from '../compact/compactMode';
import { useNavigationStore } from '../../stores/navigationStore';
import { audioStreamBridge } from '../../services/audioStream';
import { ditherField } from '../../services/ditherField';
import { isLowPerf, onPerfChange } from '../../services/perfTier';
import type { ThemeId } from '../../types/synapse';
import { useAlbumBackdropStore, useBackdropAmount } from '../../services/albumBackdrop';
import { useActivePaletteStore } from '../../services/customPalette';
import { BAYER8_GLSL } from '../../visualizer/shaders/common';

// ============================================================================
// AMBIENT PIXEL-FIELD & RISOGRAPH DITHER BACKDROP (WebGL2)
// A living, pixelated Bayer-dithered field behind the whole app, tinted by the
// active album palette and musical energy. It renders at one pixel per dither
// cell (capped 640x360), ~20 fps while drifting, 60 fps only during UI
// interactions, and a single static frame per change in Calm or low-power mode.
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
${BAYER8_GLSL}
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

// Value-noise fBM; octaves is a compile-time constant at every call site
float fbm(vec2 p, float a, int octaves) {
  float s = 0.0;
  const mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    if (i == octaves) break;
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
  // The backing store is one pixel per dither cell, so each fragment is one cell
  vec2 cell = floor(gl_FragCoord.xy);
  vec2 invRes = 1.0 / max(u_res, vec2(1.0));
  vec2 uv = (cell + 0.5) * invRes;
  float aspect = u_res.x * invRes.y;

  vec2 p = (uv - 0.5) * vec2(aspect, 1.0) * 1.45;
  float t = u_time * 0.065;

  // Domain-warped organic ink-bleed clouds (Nous tapestry texture)
  vec2 q = vec2(
    fbm(p * 1.1 + vec2(t, -t * 0.6), 0.54, 3),
    fbm(p * 1.1 + vec2(-t * 0.5 + 4.2, t * 0.8 + 1.9), 0.54, 3)
  );
  vec2 r = vec2(
    fbm(p * 1.35 + q * 2.1 + vec2(1.7, 9.2) + t * 0.35, 0.54, 3),
    fbm(p * 1.35 + q * 2.1 + vec2(8.3, 2.8) - t * 0.25, 0.54, 3)
  );
  float field = smoothstep(0.18, 0.82, fbm(p * 1.2 + r * 1.65, 0.52, 4));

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
      float dist = length((uv - u_pulses[i].xy) * vec2(aspect, 1.0));
      float ringR = 0.02 + pow(max(age, 0.0001), 0.72) * 0.52;
      float ringW = mix(0.035, 0.075, age);
      float dRing = (dist - ringR) / ringW;
      float dEcho = (dist - ringR * 0.78) / (ringW * 0.85);
      float combined = exp(-(dRing * dRing)) + exp(-(dEcho * dEcho)) * 0.5;
      float env = pow(max(1.0 - age, 0.0001), 1.65) * str;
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
  float b = bayer8x8(cell) - 0.5;
  float ditherAmt = mix(0.12, 0.20, u_intensity) + ditherBoost;
  float qVal = clamp(value + b * ditherAmt, 0.0, 1.0);
  vec3 col = sampleRamp(floor(qVal * 4.999) * 0.25);

  // A touch of the cover's real color, posterized to 5 levels with the same dither
  if (artAmt > 0.002) {
    vec3 artQ = floor(artRgb * 4.0 + b + 0.5) * 0.25;
    col = mix(col, artQ, artAmt * 0.32);
  }

  // Subtle multicolored stipple grain (Nous xerographic dust)
  col += (hash21(cell + fract(u_time * 0.02)) - 0.5) * 0.055 * u_intensity;

  // Keep center reading zone calm & legible while edges stay lush and expressive
  vec2 dCenter = uv - vec2(0.54, 0.48);
  float centerMask = exp(-dot(dCenter, dCenter) * 1.45);
  float washMix = u_isLight > 0.5
    ? mix(0.28, 0.68, centerMask) * (1.15 - u_intensity * 0.35)
    : mix(0.24, 0.64, centerMask) * (1.12 - u_intensity * 0.32);
  washMix *= (1.0 - clamp(interactLift * 2.4, 0.0, 0.45));
  washMix *= (1.0 - artAmt * 0.55);

  col = mix(col, u_c0, clamp(washMix, 0.12, 0.78));
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

type Rgb = [number, number, number];
type SensoryLevel = ReturnType<typeof useThemeStore.getState>['sensoryLevel'];

interface ThemeField {
  isLight: boolean;
  /** CSS px per dither cell */
  cellCss: number;
  /** How strongly the album palette tints this world's stops */
  albumWeight: number;
  stops: [Rgb, Rgb, Rgb, Rgb, Rgb];
}

// 5-stop painterly Bayer-dithered color worlds matching all 6 design directions
const THEME_FIELDS: Record<ThemeId, ThemeField> = {
  // Nous Pixel OS: vivid coarse 5px Nous Bayer desktop wallpaper
  nous_os: {
    isLight: false,
    cellCss: 5,
    albumWeight: 0.24,
    stops: [
      [0.078, 0.071, 0.149], // #141226 Deep Space Indigo
      [0.149, 0.169, 0.420], // #262B6B Royal Cobalt
      [0.255, 0.373, 0.839], // #415FD6 Electric Nous Blue
      [0.569, 0.204, 0.478], // #91347A Orchid Plum
      [0.910, 0.345, 0.220], // #E85838 Vermilion Flare
    ],
  },
  // Art-Flood / Nous Tapestry: deep indigo-cobalt-plum-terracotta tapestry
  art_flood: {
    isLight: false,
    cellCss: 4,
    albumWeight: 0.32,
    stops: [
      [0.047, 0.043, 0.086], // #0C0B16 Deep Night Ink
      [0.106, 0.114, 0.235], // #1B1D3C Indigo Shadow
      [0.161, 0.243, 0.478], // #293E7A Ultramarine
      [0.427, 0.188, 0.369], // #6D305E Dusty Plum
      [0.839, 0.298, 0.204], // #D64C34 Terracotta
    ],
  },
  // Designers Republic / WipEout Y2K: obsidian, marine indigo, cyber teal & lime dusk
  tdr_y2k: {
    isLight: false,
    cellCss: 3,
    albumWeight: 0.32,
    stops: [
      [0.031, 0.035, 0.055], // #08090E Obsidian
      [0.067, 0.086, 0.149], // #111626 Deep Marine
      [0.118, 0.173, 0.322], // #1E2C52 Vector Indigo
      [0.043, 0.302, 0.388], // #0B4D63 Signal Cyan Deep
      [0.137, 0.231, 0.180], // #233B2E Acid Pine
    ],
  },
  // Hardware Deck: anodized charcoal, slate teal & burnt sienna
  te_deck: {
    isLight: false,
    cellCss: 4,
    albumWeight: 0.32,
    stops: [
      [0.067, 0.071, 0.078], // #111214 Graphite
      [0.114, 0.133, 0.161], // #1D2229 Slate Anodized
      [0.184, 0.239, 0.278], // #2F3D47 Steel Blue-Teal
      [0.353, 0.263, 0.196], // #5A4332 Warm Umber
      [0.620, 0.278, 0.165], // #9E472A Safety Sienna
    ],
  },
  // Acid Risograph: luminous warm cotton paper + cobalt, pink & yellow ink washes
  acid_riso: {
    isLight: true,
    cellCss: 3,
    albumWeight: 0.22,
    stops: [
      [0.941, 0.914, 0.847], // #F0E9D8 Uncoated Cotton Paper
      [0.890, 0.847, 0.753], // #E3D8C0 Newsprint Cream
      [0.769, 0.804, 0.910], // #C4CDE8 Riso Cobalt Wash
      [0.949, 0.722, 0.812], // #F2B8CF Fluorescent Pink Wash
      [0.922, 0.867, 0.580], // #EBDD94 Acid Yellow Wash
    ],
  },
  // Prismatic Dither: velvet ultraviolet, hyper-magenta, coral & cyan
  prismatic: {
    isLight: false,
    cellCss: 4,
    albumWeight: 0.32,
    stops: [
      [0.055, 0.031, 0.110], // #0E081C Velvet Void
      [0.169, 0.071, 0.349], // #2B1259 Deep Violet
      [0.490, 0.106, 0.494], // #7D1B7E Hyper Plum
      [0.910, 0.173, 0.416], // #E82C6A Electric Magenta
      [0.098, 0.761, 0.839], // #19C2D6 Prismatic Cyan
    ],
  },
};

// Per-stop share of the album tint: the ground stays the world's own, mid/pop tones take the most
const ALBUM_STOP_SHARE = [0, 0.5, 0.85, 1, 0.75];

const MAX_BACKING_W = 640;
const MAX_BACKING_H = 360;

function themeField(theme: ThemeId): ThemeField {
  return THEME_FIELDS[theme] ?? THEME_FIELDS.nous_os;
}

/** Writes the world's (or custom) stops, lightly tinted by the album palette, into a 15-float buffer. */
function writeBlendedStops(theme: ThemeId, album5: Rgb[] | undefined, out15: Float32Array, custom?: Rgb[] | null) {
  const field = themeField(theme);
  // A custom palette replaces the world's built-in ink ramp
  const base = custom && custom.length >= 5 ? custom : field.stops;
  const hasAlbum = album5 !== undefined && album5.length >= 5;
  for (let i = 0; i < 5; i++) {
    const w = hasAlbum ? field.albumWeight * ALBUM_STOP_SHARE[i] : 0;
    for (let ch = 0; ch < 3; ch++) {
      out15[i * 3 + ch] = base[i][ch] + (hasAlbum ? (album5[i][ch] - base[i][ch]) * w : 0);
    }
  }
}

function cellCssFor(theme: ThemeId, level: SensoryLevel): number {
  const base = themeField(theme).cellCss;
  if (level === 'overdrive') return Math.min(6, base + 1);
  if (level === 'hyperfocus') return Math.max(2, base - 1);
  return base;
}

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
  const isCompact = useCompactMode((s) => s.mode !== 'normal');
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const backdropArt = useAlbumBackdropStore((s) => s.art);
  const backdropVersion = useAlbumBackdropStore((s) => s.version);
  const backdropAmt = useBackdropAmount();
  const customPalette = useActivePaletteStore((s) => s.active);
  const customStops = (customPalette?.stops as Rgb[] | undefined) ?? null;
  const customLight = customPalette ? customPalette.isLight : null;

  const state = {
    theme,
    sensoryLevel,
    albumPalette5,
    fullscreenOpen,
    isCompact,
    isPlaying,
    backdropArt,
    backdropVersion,
    backdropAmt,
    customStops,
    customLight,
  };
  const stateRef = useRef(state);
  stateRef.current = state;

  // Imperative hook into the mounted WebGL effect so fullscreen/theme/sensory changes wake or halt it immediately
  const syncControlRef = useRef<((forceRedraw?: boolean) => void) | null>(null);

  useEffect(() => {
    syncControlRef.current?.(true);
  }, [fullscreenOpen, isCompact, isPlaying, theme, sensoryLevel, albumPalette5, backdropVersion, backdropAmt, customStops]);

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
    const prog = vs && fs ? gl.createProgram() : null;
    if (!vs || !fs || !prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return;
    }

    const loc = (name: string) => gl.getUniformLocation(prog, name);
    const locRes = loc('u_res');
    const locTime = loc('u_time');
    const locEnergy = loc('u_energy');
    const locIntensity = loc('u_intensity');
    const locLight = loc('u_isLight');
    const locStops = [loc('u_c0'), loc('u_c1'), loc('u_c2'), loc('u_c3'), loc('u_c4')];
    const locPointer = loc('u_pointer');
    const locPulses = loc('u_pulses') ?? loc('u_pulses[0]');
    const locSweep = loc('u_sweep');
    const locArt = loc('u_art');

    const makeArtTexture = (unit: number): WebGLTexture | null => {
      const tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      return tex;
    };
    // Unit 0 holds the current cover, unit 1 the previous one; uploads swap which texture sits where
    let artCurTex = makeArtTexture(0);
    let artPrevTex = makeArtTexture(1);
    let artVersion = -1;
    let hasArt = false;
    let artMix = 1;
    let artAmountCur = 0;

    // Single program, so all fixed GL state is bound once
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(prog);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.uniform1i(loc('u_artTex'), 0);
    gl.uniform1i(loc('u_artPrevTex'), 1);

    // Pre-allocated palette buffers for allocation-free interpolation
    const curStops = new Float32Array(15);
    const targetStops = new Float32Array(15);
    writeBlendedStops(state.theme, state.albumPalette5, curStops, state.customStops);
    targetStops.set(curStops);

    let lastTargetTheme: ThemeId = state.theme;
    let lastTargetAlbum: Rgb[] | undefined = state.albumPalette5;
    let lastTargetCustom: Rgb[] | null = state.customStops;
    let curLight = themeField(state.theme).isLight ? 1 : 0;
    let paletteDirty = true;
    let lastCellCss = 0;

    /** Sizes the backing store to one pixel per CSS dither cell, capped at 640x360. */
    const resize = (): boolean => {
      const st = stateRef.current;
      const cellCss = cellCssFor(st.theme, st.sensoryLevel);
      let w = Math.max(64, Math.ceil(window.innerWidth / cellCss));
      let h = Math.max(64, Math.ceil(window.innerHeight / cellCss));
      if (w > MAX_BACKING_W || h > MAX_BACKING_H) {
        const scale = Math.min(MAX_BACKING_W / w, MAX_BACKING_H / h);
        w = Math.max(64, Math.round(w * scale));
        h = Math.max(64, Math.round(h * scale));
      }
      lastCellCss = cellCss;
      if (canvas.width === w && canvas.height === h) return false;
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
      gl.uniform2f(locRes, w, h);
      return true;
    };
    resize();
    // A StrictMode remount reuses the sized canvas with a fresh program, so set these unconditionally
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(locRes, canvas.width, canvas.height);

    let rafId = 0;
    let timerId = 0;
    let lastDraw = 0;
    let simTime = 12.4;
    let needsRedraw = true;
    // Largest remaining palette / backdrop distance this frame, tracked by ease()
    let maxDiff = 0;
    const ease = (cur: number, target: number, alpha: number, eps: number): number => {
      const diff = Math.abs(target - cur);
      if (diff <= eps) return target;
      if (diff > maxDiff) maxDiff = diff;
      return cur + (target - cur) * alpha;
    };

    const stopLoop = () => {
      cancelAnimationFrame(rafId);
      clearTimeout(timerId);
      rafId = 0;
      timerId = 0;
    };

    /** Next frame after delayMs: a plain timer for the slow cadences, so the page isn't woken every vsync. */
    const scheduleFrame = (delayMs: number) => {
      if (rafId !== 0 || timerId !== 0) return;
      if (delayMs <= 0) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }
      timerId = window.setTimeout(() => {
        timerId = 0;
        rafId = requestAnimationFrame(renderFrame);
      }, delayMs);
    };

    const shouldPause = (): boolean =>
      stateRef.current.fullscreenOpen ||
      stateRef.current.isCompact ||
      document.hidden ||
      gl.isContextLost();

    const renderFrame = (now: number): void => {
      rafId = 0;
      if (shouldPause()) {
        lastDraw = 0;
        return;
      }
      const st = stateRef.current;
      const isHyperfocus = st.sensoryLevel === 'hyperfocus';
      // Calm mode and low-power mode draw one settled frame per change instead of animating
      const isStatic = isHyperfocus || isLowPerf();

      if (st.theme !== lastTargetTheme || st.albumPalette5 !== lastTargetAlbum || st.customStops !== lastTargetCustom) {
        lastTargetTheme = st.theme;
        lastTargetAlbum = st.albumPalette5;
        lastTargetCustom = st.customStops;
        writeBlendedStops(st.theme, st.albumPalette5, targetStops, st.customStops);
        needsRedraw = true;
      }
      if (cellCssFor(st.theme, st.sensoryLevel) !== lastCellCss) {
        resize();
        needsRedraw = true;
      }

      // New cover (or backdrop intensity raised from 0 -> >0 on the current cover):
      // the old texture moves to the "previous" unit and the field cross-fades to the new one.
      const needsArtUpload =
        st.backdropVersion !== artVersion ||
        (st.backdropAmt > 0 && st.backdropArt !== null && !hasArt);
      if (needsArtUpload) {
        artVersion = st.backdropVersion;
        if (st.backdropArt && st.backdropAmt > 0) {
          const swap = artPrevTex;
          artPrevTex = artCurTex;
          artCurTex = swap;
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, artPrevTex);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, artCurTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, st.backdropArt);
          artMix = hasArt ? 0 : 1;
          hasArt = true;
        } else {
          hasArt = false;
        }
        needsRedraw = true;
      }

      const dt = lastDraw > 0 ? Math.min(0.1, Math.max(0.001, (now - lastDraw) * 0.001)) : 0.0167;
      lastDraw = now;
      if (!isStatic) simTime += dt;

      const dSnap = ditherField.step(performance.now(), dt, isStatic);

      // Exponential palette / light / backdrop easing that snaps once converged (or at once when static)
      const lerpAlpha = isLowPerf() ? 1 : 1 - Math.exp(-dt * 4.5);
      maxDiff = 0;
      const targetLight = (st.customLight ?? themeField(st.theme).isLight) ? 1 : 0;
      const prevLight = curLight;
      curLight = ease(curLight, targetLight, lerpAlpha, 1e-4);
      paletteDirty ||= curLight !== prevLight;
      for (let i = 0; i < 15; i++) {
        const prev = curStops[i];
        curStops[i] = ease(prev, targetStops[i], lerpAlpha, 1e-4);
        paletteDirty ||= curStops[i] !== prev;
      }
      const artAlpha = isLowPerf() ? 1 : 1 - Math.exp(-dt * 2.2);
      artAmountCur = ease(artAmountCur, hasArt ? st.backdropAmt : 0, artAlpha, 1e-3);
      artMix = isLowPerf() ? 1 : Math.min(1, artMix + dt / 1.4);
      maxDiff = Math.max(maxDiff, 1 - artMix);
      const settled = maxDiff <= 1e-4;

      if (isStatic && !needsRedraw && settled) return;
      needsRedraw = false;

      gl.uniform1f(locTime, simTime);
      gl.uniform1f(locEnergy, isStatic ? 0.08 : audioStreamBridge.getLatestEnergy());
      gl.uniform1f(locIntensity, st.sensoryLevel === 'overdrive' ? 1.0 : isHyperfocus ? 0.32 : 0.72);
      gl.uniform4f(locPointer, dSnap.pointerX, dSnap.pointerY, dSnap.pointerStrength, dSnap.pointerRadius);
      gl.uniform4fv(locPulses, dSnap.pulses);
      gl.uniform2f(locSweep, dSnap.sweepProgress, dSnap.sweepDir);
      if (paletteDirty) {
        for (let i = 0; i < 5; i++) {
          gl.uniform3f(locStops[i], curStops[i * 3], curStops[i * 3 + 1], curStops[i * 3 + 2]);
        }
        gl.uniform1f(locLight, curLight);
        paletteDirty = false;
      }
      gl.uniform4f(locArt, artAmountCur, artMix * artMix * (3 - 2 * artMix), 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // ~60fps on live interaction, ~20fps calm drift while playing; go dormant (0 rAF/s) when paused & settled!
      if (!isStatic) {
        if (dSnap.hasActiveMotion) {
          scheduleFrame(0);
        } else if (st.isPlaying || !settled) {
          scheduleFrame(46);
        }
      } else if (!settled) {
        scheduleFrame(isHyperfocus ? 242 : 0);
      }
    };

    const syncLoopState = (forceRedraw = false) => {
      if (forceRedraw) needsRedraw = true;
      if (shouldPause()) {
        stopLoop();
        lastDraw = 0;
        return;
      }
      if (rafId === 0) {
        clearTimeout(timerId);
        timerId = 0;
        lastDraw = 0;
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const onResize = () => {
      if (resize()) syncLoopState(true);
    };
    const onVisibilityChange = () => syncLoopState(false);

    syncControlRef.current = syncLoopState;
    const unsubWake = ditherField.onWake(() => {
      if (stateRef.current.sensoryLevel !== 'hyperfocus' && !isLowPerf()) syncLoopState(true);
    });
    const unsubPerf = onPerfChange(() => syncLoopState(true));
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibilityChange);

    syncLoopState(true);

    return () => {
      unsubWake();
      unsubPerf();
      syncControlRef.current = null;
      stopLoop();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(prog);
      gl.deleteTexture(artCurTex);
      gl.deleteTexture(artPrevTex);
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden="true" className="synapse-ambient-canvas pixelated" />;
};
