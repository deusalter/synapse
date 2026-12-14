/**
 * Visualizer lab: runs candidate shader families through the app's real print post pass
 * (src/visualizer/shaders/opticalPrint.ts) with the same two uniform blocks the engine uploads,
 * so what shows here is what the family would look like inside Synapse.
 */
import { FULLSCREEN_VERT } from '../../src/visualizer/shaders/common';
import { OPTICAL_PRINT_FRAG } from '../../src/visualizer/shaders/opticalPrint';
import {
  VISUALIZER_PALETTES,
  packPaletteToOklab,
  stepPaletteOklab,
  type FiveStopPalette,
} from '../../src/visualizer/palettes';
import { LiveAudio, SECTIONS, SimAudio, type AudioSource, type Section } from './audio';
import { FAMILIES, type FamilyDef, type PassRunner, type PingPong, type RT } from './families';

declare const __COVERS__: string[];

const params = new URLSearchParams(location.search);
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

const canvas = document.getElementById('stage') as HTMLCanvasElement;
const gl = canvas.getContext('webgl2', {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  preserveDrawingBuffer: true,
  powerPreference: 'high-performance',
}) as WebGL2RenderingContext;
if (!gl) throw new Error('WebGL2 unavailable');
const floatFbo = Boolean(gl.getExtension('EXT_color_buffer_float'));
gl.getExtension('OES_texture_float_linear');

// ---------------------------------------------------------------------------
// Settings (the same knobs the app's visualizer panel has)
// ---------------------------------------------------------------------------
const PALETTE_IDS = Object.keys(VISUALIZER_PALETTES) as (keyof typeof VISUALIZER_PALETTES)[];
const DITHERS = ['bayer8', 'bluenoise', 'atkinson', 'none'];
const cfg = {
  family: params.get('f') ?? FAMILIES[1].id,
  palette: (params.get('pal') ?? 'infrared_signal') as keyof typeof VISUALIZER_PALETTES,
  pixelScale: Number(params.get('px') ?? 2),
  dither: Number(params.get('dither') ?? 0),
  motion: 1.0,
  density: 1.0,
  chroma: 0.65,
  lyrics: params.get('lyrics') === '1',
  backdrop: 0,
  cover: Number(params.get('cover') ?? 0),
  paused: false,
};

// ---------------------------------------------------------------------------
// GL plumbing
// ---------------------------------------------------------------------------
function compile(type: number, src: string, label: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '';
    const lines = src.split('\n');
    const detail = log.replace(/ERROR: \d+:(\d+):/g, (m, n) => `${m} >> ${(lines[Number(n) - 1] ?? '').trim()} <<`);
    console.error(`[shader ${label}] ${detail}`);
    reportError(`${label}: ${log.split('\n')[0]}`);
  }
  return sh;
}

interface Prog {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

const vert = compile(gl.VERTEX_SHADER, FULLSCREEN_VERT, 'vert');
function link(frag: string, samplers: string[], label: string): Prog {
  const program = gl.createProgram()!;
  gl.attachShader(program, vert);
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, frag, label));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error(`[link ${label}] ${gl.getProgramInfoLog(program)}`);
  }
  const audioBlock = gl.getUniformBlockIndex(program, 'AudioUniforms');
  if (audioBlock !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, audioBlock, 0);
  const sceneBlock = gl.getUniformBlockIndex(program, 'SceneUniforms');
  if (sceneBlock !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, sceneBlock, 1);
  const uniforms: Prog['uniforms'] = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(program, i);
    if (info) uniforms[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, info.name);
  }
  gl.useProgram(program);
  samplers.forEach((name, unit) => {
    if (uniforms[name]) gl.uniform1i(uniforms[name], unit);
  });
  return { program, uniforms };
}

function makeTexture(filter: number, wrap: number): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  return tex;
}

function makeTarget(w: number, h: number, wrap: number = gl.CLAMP_TO_EDGE, filter: number = gl.LINEAR): RT {
  const width = Math.max(1, Math.floor(w));
  const height = Math.max(1, Math.floor(h));
  const tex = makeTexture(filter, wrap);
  if (floatFbo) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.viewport(0, 0, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  return { fbo, tex, width, height };
}

function freeTarget(t: RT | PingPong | undefined): void {
  if (!t) return;
  if ('read' in t) {
    freeTarget(t.read);
    freeTarget(t.write);
    return;
  }
  gl.deleteFramebuffer(t.fbo);
  gl.deleteTexture(t.tex);
}

function makeUbo(bytes: number, binding: number): WebGLBuffer {
  const buf = gl.createBuffer()!;
  gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
  gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, binding, buf);
  return buf;
}

/** Void-and-cluster-ish blue noise, same recipe as the engine's generateBlueNoise64. */
function blueNoise64(): Uint8Array {
  const N = 64;
  const total = N * N;
  const field = new Float32Array(total);
  const tmp = new Float32Array(total);
  const blur = new Float32Array(total);
  const idx = new Int32Array(total);
  let rng = 0x51a95e3d;
  for (let i = 0; i < total; i++) {
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    field[i] = (rng >>> 0) / 4294967296;
    idx[i] = i;
  }
  const m = N - 1;
  const k = [1, 4, 6, 4, 1];
  for (let iter = 0; iter < 6; iter++) {
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        let s = 0;
        for (let j = -2; j <= 2; j++) s += k[j + 2] * field[y * N + ((x + j) & m)];
        tmp[y * N + x] = s / 16;
      }
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        let s = 0;
        for (let j = -2; j <= 2; j++) s += k[j + 2] * tmp[((y + j) & m) * N + x];
        blur[y * N + x] = s / 16;
      }
    for (let i = 0; i < total; i++) field[i] -= blur[i] * 0.92;
    idx.sort((a, b) => field[a] - field[b]);
    for (let r = 0; r < total; r++) field[idx[r]] = (r + 0.5) / total;
  }
  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i++) bytes[i] = clamp(Math.floor(field[i] * 256), 0, 255);
  return bytes;
}

gl.disable(gl.DEPTH_TEST);
gl.disable(gl.BLEND);
gl.bindVertexArray(gl.createVertexArray());
const audioUbo = makeUbo(256, 0);
const sceneUbo = makeUbo(80, 1);
const sceneData = new Float32Array(20);
const blueTex = makeTexture(gl.NEAREST, gl.REPEAT);
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, blueNoise64());
const artTex = makeTexture(gl.LINEAR, gl.MIRRORED_REPEAT);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
const printProg = link(
  OPTICAL_PRINT_FRAG,
  ['u_sceneTex', 'u_prevTex', 'u_blueNoiseTex', 'u_artTex', 'u_artPrevTex'],
  'opticalPrint'
);

// ---------------------------------------------------------------------------
// Families: programs and targets are built on first use
// ---------------------------------------------------------------------------
interface LiveFamily {
  def: FamilyDef;
  progs: Record<string, Prog>;
  targets: Record<string, RT | PingPong>;
  first: boolean;
  sizeKey: string;
}
const live = new Map<string, LiveFamily>();
let sceneA: RT | null = null;
let sceneB: RT | null = null;
let lowPower = params.get('low') === '1';
/** A/B switches: scene resolution as a share of the canvas, and how much of a cover Cover Relief has. */
const sceneScale = Number(params.get('scale') ?? 1);
const artPresence = Number(params.get('art') ?? 1);

function scaledSize(ratio: number, max: [number, number]): [number, number] {
  const aspect = canvas.width / Math.max(1, canvas.height);
  let w = Math.floor(canvas.width * ratio);
  let h = Math.floor(canvas.height * ratio);
  if (w > max[0]) {
    w = max[0];
    h = Math.floor(w / aspect);
  }
  if (h > max[1]) {
    h = max[1];
    w = Math.floor(h * aspect);
  }
  return [Math.max(64, w), Math.max(64, h)];
}

function familyState(id: string): LiveFamily {
  let fam = live.get(id);
  const def = FAMILIES.find((f) => f.id === id) ?? FAMILIES[0];
  if (!fam) {
    const progs: Record<string, Prog> = {};
    for (const [name, [frag, samplers]] of Object.entries(def.programs)) progs[name] = link(frag, samplers, `${id}.${name}`);
    fam = { def, progs, targets: {}, first: true, sizeKey: '' };
    live.set(id, fam);
  }
  const sizeKey = `${canvas.width}x${canvas.height}`;
  if (fam.sizeKey !== sizeKey) {
    for (const t of Object.values(fam.targets)) freeTarget(t);
    fam.targets = {};
    for (const [name, spec] of Object.entries(def.targets)) {
      const [w, h] = spec.fixed ?? scaledSize(spec.ratio ?? 1, spec.max ?? [1920, 1080]);
      const wrap = spec.wrap === 'repeat' ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      const filter = spec.filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
      fam.targets[name] = spec.pingpong
        ? { read: makeTarget(w, h, wrap, filter), write: makeTarget(w, h, wrap, filter) }
        : makeTarget(w, h, wrap, filter);
    }
    fam.first = true;
    fam.sizeKey = sizeKey;
  }
  return fam;
}

let currentProg: Prog | null = null;
function runner(fam: LiveFamily): PassRunner {
  return {
    t: fam.targets,
    art: artTex,
    artPresence,
    low: lowPower,
    use(name) {
      currentProg = fam.progs[name];
      gl.useProgram(currentProg.program);
    },
    bind(unit, tex) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
    },
    set1f(name, v) {
      const loc = currentProg?.uniforms[name];
      if (loc) gl.uniform1f(loc, v);
    },
    set2f(name, x, y) {
      const loc = currentProg?.uniforms[name];
      if (loc) gl.uniform2f(loc, x, y);
    },
    draw(target) {
      drawTo(target);
    },
    step(pp) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, pp.read.tex);
      drawTo(pp.write);
      const tmp = pp.read;
      pp.read = pp.write;
      pp.write = tmp;
    },
  };
}

function drawTo(target: RT | null): void {
  const w = target ? target.width : canvas.width;
  const h = target ? target.height : canvas.height;
  gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
  gl.viewport(0, 0, w, h);
  sceneData[0] = w;
  sceneData[1] = h;
  sceneData[2] = 1 / w;
  sceneData[3] = 1 / h;
  gl.bindBuffer(gl.UNIFORM_BUFFER, sceneUbo);
  gl.bufferSubData(gl.UNIFORM_BUFFER, 0, sceneData);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function renderFamily(id: string, out: RT): void {
  const fam = familyState(id);
  fam.def.render(runner(fam), out, fam.first);
  fam.first = false;
}

// ---------------------------------------------------------------------------
// Audio, palette, cover
// ---------------------------------------------------------------------------
const sim = new SimAudio();
let source: AudioSource = sim;
const interp = new Float32Array(64);
if (params.get('sec')) sim.forced = params.get('sec') as Section;
sim.t = Number(params.get('t') ?? 15.5); // open on the verse, 8 bars in, rather than the sparse intro

const albumStops: FiveStopPalette = VISUALIZER_PALETTES.album_auto.stops.map((c) => [...c]) as FiveStopPalette;
const palCur = new Float32Array(15);
const palTarget = new Float32Array(15);
const palSrgb = new Float32Array(15);
let palDirty = true;
function applyPalette(snap = false): void {
  const stops = cfg.palette === 'album_auto' ? albumStops : VISUALIZER_PALETTES[cfg.palette].stops;
  packPaletteToOklab(stops, palTarget);
  if (snap) {
    palCur.set(palTarget);
    stepPaletteOklab(palCur, palTarget, palSrgb, 1);
    palDirty = true;
  }
}
applyPalette(true);

/** Five spot inks from a cover: luminance quintiles, pushed to a dark ground and a light paper. */
function paletteFromImage(img: CanvasImageSource): void {
  const c = document.createElement('canvas');
  c.width = c.height = 40;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, 40, 40);
  const px = g.getImageData(0, 0, 40, 40).data;
  const items: [number, number, number, number][] = [];
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255;
    const gg = px[i + 1] / 255;
    const b = px[i + 2] / 255;
    items.push([0.2126 * r + 0.7152 * gg + 0.0722 * b, r, gg, b]);
  }
  items.sort((a, b) => a[0] - b[0]);
  const n = items.length;
  const targetL = [0.035, 0.2, 0.42, 0.68, 0.93];
  for (let s = 0; s < 5; s++) {
    const lo = Math.floor((n * s) / 5);
    const hi = Math.floor((n * (s + 1)) / 5);
    // weight toward saturated pixels so the inks keep the cover's character
    let wr = 0, wg = 0, wb = 0, ws = 0;
    for (let i = lo; i < hi; i++) {
      const [, r, gg, b] = items[i];
      const sat = Math.max(r, gg, b) - Math.min(r, gg, b);
      const w = 0.15 + sat * sat * 4;
      wr += r * w; wg += gg * w; wb += b * w; ws += w;
    }
    let r = wr / ws, gg = wg / ws, b = wb / ws;
    const l = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    const k = targetL[s] / Math.max(l, 0.02);
    r = clamp(r * k, 0, 1); gg = clamp(gg * k, 0, 1); b = clamp(b * k, 0, 1);
    if (s === 4) { r = 0.6 * r + 0.4; gg = 0.6 * gg + 0.4; b = 0.6 * b + 0.4; }
    albumStops[s] = [r, gg, b];
  }
  applyPalette();
}

const coverImages: (HTMLImageElement | HTMLCanvasElement)[] = [];
function proceduralCover(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d')!;
  const sky = g.createLinearGradient(0, 0, 0, 512);
  sky.addColorStop(0, '#1b1036');
  sky.addColorStop(0.55, '#d8456b');
  sky.addColorStop(1, '#ffb347');
  g.fillStyle = sky;
  g.fillRect(0, 0, 512, 512);
  g.fillStyle = '#fff4d6';
  g.beginPath();
  g.arc(256, 250, 120, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#12091f';
  for (let i = 0; i < 7; i++) g.fillRect(0, 300 + i * 32, 512, 6 + i * 3);
  g.beginPath();
  g.moveTo(0, 512); g.lineTo(150, 330); g.lineTo(260, 430); g.lineTo(380, 300); g.lineTo(512, 440); g.lineTo(512, 512);
  g.fill();
  return c;
}
function setCover(index: number): void {
  const img = coverImages[index];
  if (!img) return;
  cfg.cover = index;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, artTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  paletteFromImage(img);
  syncUi();
}
function loadCovers(): Promise<void> {
  const list = typeof __COVERS__ !== 'undefined' ? __COVERS__ : [];
  coverImages.push(proceduralCover());
  return Promise.all(
    list.map(
      (src, i) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            coverImages[i + 1] = img;
            resolve();
          };
          img.onerror = () => resolve();
          img.src = src;
        })
    )
  ).then(() => undefined);
}

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------
const safeCur = new Float32Array(4);
let prevFamily: string | null = null;
let transition = 1;
let fps = 60;
let fpsAcc = 0;
let fpsN = 0;
let slowStreak = 0;

function resize(): void {
  // Low power renders at half the CSS size, as the engine does, and upscales as crisp cells
  const dpr = lowPower ? 0.5 : clamp(window.devicePixelRatio || 1, 1, 2);
  canvas.style.imageRendering = lowPower ? 'pixelated' : '';
  const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
  if (w === canvas.width && h === canvas.height && sceneA) return;
  canvas.width = w;
  canvas.height = h;
  freeTarget(sceneA ?? undefined);
  freeTarget(sceneB ?? undefined);
  const [sw, sh] = scaledSize(sceneScale, [1920 * sceneScale, 1080 * sceneScale]);
  sceneA = makeTarget(sw, sh);
  sceneB = makeTarget(sw, sh);
}

function frame(dt: number): void {
  resize();
  if (!sceneA || !sceneB) return;

  source.update(dt);
  const src = source.frame;
  const alpha = 1 - Math.exp(-dt * 36);
  interp[0] = src[0];
  interp[1] = dt;
  interp[2] = src[2];
  interp[3] = src[3];
  for (let i = 4; i < 64; i++) interp[i] = i === 25 || i === 26 ? src[i] : interp[i] + (src[i] - interp[i]) * alpha;
  gl.bindBuffer(gl.UNIFORM_BUFFER, audioUbo);
  gl.bufferSubData(gl.UNIFORM_BUFFER, 0, interp);

  const zoneAlpha = 1 - Math.exp(-dt * 6.5);
  const zone = cfg.lyrics ? [-0.18, 0, 0.42, 0.8] : [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) safeCur[i] += (zone[i] - safeCur[i]) * zoneAlpha;
  if (transition < 1) transition = Math.min(1, transition + dt / 0.7);
  const dpr = canvas.width / Math.max(1, canvas.clientWidth);
  sceneData.set(safeCur, 4);
  sceneData[8] = transition;
  sceneData[9] = cfg.density;
  sceneData[10] = cfg.motion;
  sceneData[11] = 0;
  sceneData[12] = cfg.pixelScale;
  sceneData[13] = cfg.chroma;
  sceneData[14] = cfg.dither;
  sceneData[15] = dpr;
  sceneData[16] = lowPower ? 1 : 0;
  sceneData[17] = lowPower ? 28 : 48;

  renderFamily(cfg.family, sceneA);
  let prevTex = sceneA.tex;
  if (transition < 1 && prevFamily) {
    renderFamily(prevFamily, sceneB);
    prevTex = sceneB.tex;
  }

  if (stepPaletteOklab(palCur, palTarget, palSrgb, 1 - Math.exp(-dt * 4.5))) palDirty = true;
  gl.useProgram(printProg.program);
  gl.uniform2f(printProg.uniforms.u_art, cfg.backdrop, 1);
  if (palDirty) {
    gl.uniform3fv(printProg.uniforms.u_palette, palSrgb);
    gl.uniform3fv(printProg.uniforms.u_paletteLab, palCur);
    palDirty = false;
  }
  const units = [sceneA.tex, prevTex, blueTex, artTex, artTex];
  units.forEach((tex, unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  });
  drawTo(null);
}

let last = performance.now();
function tick(now: number): void {
  requestAnimationFrame(tick);
  const raw = (now - last) / 1000;
  last = now;
  if (cfg.paused) return;
  const dt = clamp(raw > 0 ? raw : 1 / 60, 0.001, 0.05);
  fpsAcc += raw;
  fpsN++;
  if (fpsAcc > 0.5) {
    fps = fpsN / fpsAcc;
    fpsAcc = 0;
    fpsN = 0;
    // No usable GPU (software WebGL): drop to low power once rather than crawl
    slowStreak = fps < 26 ? slowStreak + 1 : 0;
    if (slowStreak >= 3 && !lowPower) {
      lowPower = true;
      syncUi();
    }
    updateReadout();
  }
  frame(dt);
}

function setFamily(id: string): void {
  if (id === cfg.family || !FAMILIES.some((f) => f.id === id)) return;
  prevFamily = cfg.family;
  cfg.family = id;
  transition = 0;
  syncUi();
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const el = (tag: string, cls = '', text = '') => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
};

function reportError(msg: string): void {
  const box = $('#errors');
  if (!box) return;
  box.hidden = false;
  box.appendChild(el('div', '', msg));
}

function updateReadout(): void {
  $('#readout').textContent = `${source.label()} · ${Math.round(fps)} fps · ${canvas.width}×${canvas.height}`;
}

function chipRow(host: HTMLElement, items: { key: string; label: string; swatch?: string[] }[], onPick: (key: string) => void) {
  host.textContent = '';
  for (const item of items) {
    const b = el('button', 'chip', item.swatch ? '' : item.label) as HTMLButtonElement;
    b.dataset.key = item.key;
    b.title = item.label;
    if (item.swatch) {
      b.classList.add('chip--swatch');
      for (const hex of item.swatch) {
        const s = el('i');
        s.style.background = hex;
        b.appendChild(s);
      }
    }
    b.onclick = () => onPick(item.key);
    host.appendChild(b);
  }
}

function slider(host: HTMLElement, label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void) {
  const row = el('label', 'slider');
  const name = el('span', '', label);
  const val = el('em', '', get().toFixed(step < 1 ? 2 : 0));
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(get());
  input.oninput = () => {
    set(Number(input.value));
    val.textContent = Number(input.value).toFixed(step < 1 ? 2 : 0);
  };
  row.append(name, input, val);
  host.appendChild(row);
}

function buildUi(): void {
  const cards = $('#cards');
  FAMILIES.forEach((fam, i) => {
    const card = el('button', 'card') as HTMLButtonElement;
    card.dataset.id = fam.id;
    card.append(el('span', 'card__key', String(i)), el('span', 'card__name', fam.name), el('span', 'card__kicker', fam.kicker));
    card.onclick = () => setFamily(fam.id);
    cards.appendChild(card);
  });

  chipRow(
    $('#sections'),
    [{ key: 'auto', label: 'auto' }, ...SECTIONS.map((s) => ({ key: s, label: s }))],
    (key) => {
      sim.forced = key === 'auto' ? null : (key as Section);
      syncUi();
    }
  );
  chipRow(
    $('#palettes'),
    PALETTE_IDS.map((id) => ({
      key: id,
      label: VISUALIZER_PALETTES[id].name,
      swatch: id === 'album_auto' ? undefined : VISUALIZER_PALETTES[id].hexStops,
    })).map((p) => (p.key === 'album_auto' ? { key: p.key, label: 'cover inks' } : p)),
    (key) => {
      cfg.palette = key as typeof cfg.palette;
      applyPalette();
      syncUi();
    }
  );
  chipRow($('#dithers'), DITHERS.map((d, i) => ({ key: String(i), label: d })), (key) => {
    cfg.dither = Number(key);
    syncUi();
  });

  const sl = $('#sliders');
  slider(sl, 'pixel', 1, 6, 1, () => cfg.pixelScale, (v) => (cfg.pixelScale = v));
  slider(sl, 'motion', 0.2, 2, 0.05, () => cfg.motion, (v) => (cfg.motion = v));
  slider(sl, 'density', 0.3, 1.8, 0.05, () => cfg.density, (v) => (cfg.density = v));
  slider(sl, 'misprint', 0, 2, 0.05, () => cfg.chroma, (v) => (cfg.chroma = v));
  slider(sl, 'cover wash', 0, 1, 0.05, () => cfg.backdrop, (v) => (cfg.backdrop = v));

  $('#lyrics').onclick = () => {
    cfg.lyrics = !cfg.lyrics;
    syncUi();
  };
  $('#lowpower').onclick = () => {
    lowPower = !lowPower;
    syncUi();
  };

  const covers = $('#covers');
  coverImages.forEach((img, i) => {
    const b = el('button', 'cover') as HTMLButtonElement;
    b.dataset.key = String(i);
    const thumb = document.createElement('canvas');
    thumb.width = thumb.height = 56;
    thumb.getContext('2d')!.drawImage(img, 0, 0, 56, 56);
    b.appendChild(thumb);
    b.onclick = () => setCover(i);
    covers.appendChild(b);
  });

  const fileInput = $<HTMLInputElement>('#file');
  $('#pick').onclick = () => fileInput.click();
  fileInput.onchange = () => {
    if (fileInput.files?.[0]) takeFile(fileInput.files[0]);
  };
  $('#usesim').onclick = () => {
    if (source instanceof LiveAudio) source.dispose();
    source = sim;
    syncUi();
  };
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) takeFile(file);
  });
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const n = Number(e.key);
    if (e.key >= '0' && e.key <= '9' && FAMILIES[n]) setFamily(FAMILIES[n].id);
    else if (e.key === 'h' || e.key === 'H') document.body.classList.toggle('clean');
    else if (e.key === 'p' || e.key === 'P') {
      const i = PALETTE_IDS.indexOf(cfg.palette);
      cfg.palette = PALETTE_IDS[(i + 1) % PALETTE_IDS.length];
      applyPalette();
      syncUi();
    } else if (e.key === 'l' || e.key === 'L') {
      cfg.lyrics = !cfg.lyrics;
      syncUi();
    } else if (e.key === ' ') {
      e.preventDefault();
      if (source instanceof LiveAudio) source.el.paused ? void source.el.play() : source.el.pause();
      else cfg.paused = !cfg.paused;
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const i = FAMILIES.findIndex((f) => f.id === cfg.family);
      const d = e.key === 'ArrowRight' ? 1 : FAMILIES.length - 1;
      setFamily(FAMILIES[(i + d) % FAMILIES.length].id);
    }
  });
}

function takeFile(file: File): void {
  if (file.type.startsWith('image/')) {
    const img = new Image();
    img.onload = () => {
      coverImages.push(img);
      setCover(coverImages.length - 1);
    };
    img.src = URL.createObjectURL(file);
    return;
  }
  if (source instanceof LiveAudio) source.dispose();
  source = new LiveAudio(file);
  syncUi();
}

function syncUi(): void {
  const fam = FAMILIES.find((f) => f.id === cfg.family) ?? FAMILIES[0];
  $('#name').textContent = fam.name;
  $('#pitch').textContent = fam.pitch;
  const reacts = $('#reacts');
  reacts.textContent = '';
  for (const [cue, what] of fam.reacts) {
    const row = el('li');
    row.append(el('b', '', cue), el('span', '', what));
    reacts.appendChild(row);
  }
  const candidates = FAMILIES.filter((f) => !f.reference);
  $('#slot').textContent = fam.reference
    ? 'already in the app'
    : `candidate ${candidates.indexOf(fam) + 1} of ${candidates.length}`;
  const mark = (sel: string, key: string) =>
    document.querySelectorAll<HTMLElement>(sel).forEach((n) => n.classList.toggle('on', n.dataset.key === key));
  document.querySelectorAll<HTMLElement>('.card').forEach((n) => n.classList.toggle('on', n.dataset.id === cfg.family));
  mark('#sections .chip', sim.forced ?? 'auto');
  mark('#palettes .chip', cfg.palette);
  mark('#dithers .chip', String(cfg.dither));
  mark('#covers .cover', String(cfg.cover));
  $('#lyrics').classList.toggle('on', cfg.lyrics);
  $('#lowpower').classList.toggle('on', lowPower);
  $('#usesim').hidden = source === sim;
  $('#simrow').hidden = source !== sim;
  updateReadout();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
// Console helper: average GPU milliseconds per frame for a family at the current canvas size
(window as unknown as { labBench: (id: string, frames?: number) => number }).labBench = (id, frames = 120) => {
  cfg.family = id;
  transition = 1;
  const px = new Uint8Array(4);
  for (let i = 0; i < 10; i++) frame(1 / 60);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) frame(1 / 60);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return (performance.now() - t0) / frames;
};

if (params.get('hud') === '0') document.body.classList.add('clean');
void loadCovers().then(() => {
  buildUi();
  setCover(clamp(cfg.cover, 0, coverImages.length - 1));
  syncUi();
  // ?ff=N renders N frames at a fixed 60 Hz step before the first paint (repeatable screenshots)
  const ff = Number(params.get('ff') ?? 0);
  for (let i = 0; i < ff; i++) frame(1 / 60);
  if (ff > 0) gl.finish();
  document.body.dataset.ready = '1';
  if (params.get('freeze') === '1') return;
  last = performance.now();
  requestAnimationFrame(tick);
});
