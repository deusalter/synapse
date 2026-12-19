import type { DitherMode, VisualizerFamily, VisualizerPalette } from '../types/synapse';
import { isLowPerf, onPerfChange } from '../services/perfTier';
import { isMac } from '../services/platform';
import {
  type FiveStopPalette,
  VISUALIZER_PALETTES,
  packPaletteToOklab,
  stepPaletteOklab,
} from './palettes';
import { FULLSCREEN_VERT } from './shaders/common';
import { RELIEF_FRAG } from './shaders/coverRelief';
import { HORIZON_FRAG } from './shaders/eventHorizon';
import { GATE_FRAG } from './shaders/gateRun';
import { RIDGE_HISTORY_FRAG, RIDGE_RENDER_FRAG } from './shaders/pulsarRidge';
import {
  FLUID_DIV_FRAG,
  FLUID_DYE_FRAG,
  FLUID_GRADSUB_FRAG,
  FLUID_INIT_FRAG,
  FLUID_PRESSURE_FRAG,
  FLUID_RENDER_FRAG,
  FLUID_VEL_FRAG,
} from './shaders/synapticFluid';
import { OPTICAL_PRINT_FRAG } from './shaders/opticalPrint';

export interface VisualizerConfig {
  family: VisualizerFamily;
  palette: VisualizerPalette;
  pixelScale: number;      // 1..6
  ditherMode: DitherMode;
  motionIntensity: number; // 0.2..2.0
  visualDensity: number;   // 0.3..1.8
  chromaticOffset: number; // 0.0..2.0
}

export interface VisualizerSafeZone {
  focalOffsetX: number; // e.g. -0.18 when lyrics rail is on the right
  focalOffsetY: number; // e.g. 0.0
  railWidth: number;    // 0..0.55 normalized lyric rail width
  veilStrength: number; // 0..1 optical contrast veil opacity
}

export interface VisualizerStats {
  fps: number;
  family: VisualizerFamily;
  drawCalls: number;
  simScale: number;
  usingFloatFbo: boolean;
  isTransitioning: boolean;
}

const DEFAULT_CONFIG: VisualizerConfig = {
  family: 'synaptic_fluid',
  palette: 'nous_parchment',
  pixelScale: 2,
  ditherMode: 'bayer8',
  motionIntensity: 1.0,
  visualDensity: 1.0,
  chromaticOffset: 0.55,
};

const AUDIO_UBO_BINDING = 0;
const SCENE_UBO_BINDING = 1;
const TRANSITION_DURATION_SEC = 0.7;
const DITHER_MODE_INDEX: Record<DitherMode, number> = { bayer8: 0, bluenoise: 1, atkinson: 2, none: 3 };

/**
 * Low-power mode: render at half the CSS resolution (the optical print pass is pixelated anyway, so
 * its 2-CSS-px cells stay the same size), cap at ~30 fps, and run fewer simulation / ray steps.
 */
const LOW_RENDER_SCALE = 0.5;
/**
 * Retina Macs report DPR 2, i.e. 4x the pixels of a 1x Windows panel for the same window; the
 * full-screen shaders don't need that, so macOS renders at most 1.25 device px per CSS px.
 */
const MAX_RENDER_DPR = isMac ? 1.25 : 2;
const LOW_MIN_FRAME_MS = 1000 / 30 - 4; // a little slack so a 60 Hz display renders every other vsync
const QUALITY = {
  full: { jacobiSteps: 6, raySteps: 48 },
  low: { jacobiSteps: 3, raySteps: 28 },
};
/** The ridge history: one captured spectrum per row, so its size is fixed whatever the canvas is. */
const RIDGE_HISTORY_SIZE: [number, number] = [64, 128];

/** Fragment source and its samplers; a sampler's texture unit is its index in the list. */
const PROGRAMS = {
  fluidInit: [FLUID_INIT_FRAG, []],
  fluidVel: [FLUID_VEL_FRAG, ['u_velTex']],
  fluidDiv: [FLUID_DIV_FRAG, ['u_velTex']],
  fluidPressure: [FLUID_PRESSURE_FRAG, ['u_pressureTex', 'u_divTex']],
  fluidGradSub: [FLUID_GRADSUB_FRAG, ['u_velTex', 'u_pressureTex']],
  fluidDye: [FLUID_DYE_FRAG, ['u_dyeTex', 'u_velTex']],
  fluidRender: [FLUID_RENDER_FRAG, ['u_dyeTex', 'u_velTex']],
  eventHorizon: [HORIZON_FRAG, []],
  ridgeHistory: [RIDGE_HISTORY_FRAG, ['u_prevHist']],
  ridgeRender: [RIDGE_RENDER_FRAG, ['u_hist']],
  gateRun: [GATE_FRAG, []],
  coverRelief: [RELIEF_FRAG, ['u_artTex', 'u_artPrevTex']],
  opticalPrint: [
    OPTICAL_PRINT_FRAG,
    ['u_sceneTex', 'u_prevTex', 'u_blueNoiseTex', 'u_artTex', 'u_artPrevTex'],
  ],
} satisfies Record<string, [string, string[]]>;

type ProgramId = keyof typeof PROGRAMS;

const FAMILY_PROGRAMS: Record<VisualizerFamily, ProgramId[]> = {
  synaptic_fluid: [
    'fluidInit',
    'fluidVel',
    'fluidDiv',
    'fluidPressure',
    'fluidGradSub',
    'fluidDye',
    'fluidRender',
  ],
  event_horizon: ['eventHorizon'],
  pulsar_ridge: ['ridgeHistory', 'ridgeRender'],
  gate_run: ['gateRun'],
  cover_relief: ['coverRelief'],
};

interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

class PingPongTarget {
  constructor(
    public read: RenderTarget,
    public write: RenderTarget
  ) {}

  public swap(): void {
    const tmp = this.read;
    this.read = this.write;
    this.write = tmp;
  }
}

/** Per-family simulation targets, created on first use of a family. */
interface SimTargets {
  fluidVel?: PingPongTarget;
  fluidPressure?: PingPongTarget;
  fluidDiv?: RenderTarget;
  fluidDye?: PingPongTarget;
  ridgeHistory?: PingPongTarget;
}

interface CompiledProgram {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

interface PendingProgram {
  id: ProgramId;
  program: WebGLProgram;
  frag: WebGLShader;
}

function disposeTarget(gl: WebGL2RenderingContext, rt: RenderTarget | PingPongTarget | null | undefined): void {
  if (!rt) return;
  if (rt instanceof PingPongTarget) {
    disposeTarget(gl, rt.read);
    disposeTarget(gl, rt.write);
    return;
  }
  gl.deleteFramebuffer(rt.fbo);
  gl.deleteTexture(rt.tex);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Exponential approach toward target that snaps once within eps; returns the new value. */
function approach(cur: number, target: number, alpha: number, eps: number): number {
  const diff = target - cur;
  return Math.abs(diff) <= eps ? target : cur + diff * alpha;
}

/**
 * A clock from the analysis stream. The stream ticks at its own 60 Hz, so against the display its
 * clocks arrive as a staircase with the odd doubled or skipped step, which shows as judder in
 * anything that moves by them. This runs the clock at its rate on every display frame and pulls it
 * toward the stream.
 */
class StreamClock {
  private value = 0;
  private rate = 0;
  private lastSrc = Number.NaN;
  private heldSec = 0;

  /** wrap: the clock's period (0 = it never wraps). snap: an error past this is a jump, not drift. */
  constructor(
    private readonly wrap: number,
    private readonly snap: number
  ) {}

  /** Advances by rate * dt and returns the smoothed clock. */
  public step(src: number, rate: number, dt: number): number {
    if (src !== this.lastSrc) {
      this.lastSrc = src;
      this.heldSec = 0;
    } else {
      this.heldSec += dt;
    }
    let value = this.value + rate * dt;
    let err = src - value;
    if (this.wrap > 0) err -= this.wrap * Math.round(err / this.wrap);
    // A stream that has stopped (paused) or jumped (seek, tempo relock) is taken as it is
    if (this.heldSec > 0.12 || !(Math.abs(err) <= this.snap)) {
      this.value = src;
      return src;
    }
    value += err * (1 - Math.exp(-dt * 8));
    if (this.wrap > 0) value -= this.wrap * Math.floor(value / this.wrap);
    this.value = value;
    return value;
  }

  /** For a clock whose rate is not known: takes it from the stream's own steps. */
  public stepEstimated(src: number, dt: number): number {
    const delta = src - this.lastSrc;
    if (delta !== 0 && Math.abs(delta) <= this.snap) {
      this.rate += (delta / (this.heldSec + dt) - this.rate) * 0.1;
    }
    return this.step(src, this.rate, dt);
  }
}

/**
 * Generates a tileable 64x64 procedural blue-noise mask (R8) in < 4ms using
 * iterative toroidal high-pass subtraction + exact rank equalization
 * (Georgiev & Fajardo / Ulichney blue-noise mask method).
 */
let cachedBlueNoise64: Uint8Array | null = null;

function generateBlueNoise64(): Uint8Array {
  if (cachedBlueNoise64) return cachedBlueNoise64;
  const N = 64;
  const total = N * N;
  const field = new Float32Array(total);
  const tmp = new Float32Array(total);
  const blur = new Float32Array(total);
  const indices = new Int32Array(total);

  // Deterministic xorshift32 PRNG for reproducible archival blue-noise grain
  let rng = 0x51a95e3d;
  for (let i = 0; i < total; i++) {
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    field[i] = (rng >>> 0) / 4294967296.0;
    indices[i] = i;
  }

  const mask = N - 1;
  // 6 iterations of separable 5-tap [1, 4, 6, 4, 1] / 16 toroidal blur subtraction + rank equalization
  for (let iter = 0; iter < 6; iter++) {
    for (let y = 0; y < N; y++) {
      const row = y * N;
      for (let x = 0; x < N; x++) {
        tmp[row + x] =
          (field[row + ((x - 2) & mask)] +
            4.0 * field[row + ((x - 1) & mask)] +
            6.0 * field[row + x] +
            4.0 * field[row + ((x + 1) & mask)] +
            field[row + ((x + 2) & mask)]) *
          0.0625;
      }
    }
    for (let y = 0; y < N; y++) {
      const ym2 = ((y - 2) & mask) * N;
      const ym1 = ((y - 1) & mask) * N;
      const y0 = y * N;
      const yp1 = ((y + 1) & mask) * N;
      const yp2 = ((y + 2) & mask) * N;
      for (let x = 0; x < N; x++) {
        blur[y0 + x] =
          (tmp[ym2 + x] + 4.0 * tmp[ym1 + x] + 6.0 * tmp[y0 + x] + 4.0 * tmp[yp1 + x] + tmp[yp2 + x]) *
          0.0625;
      }
    }
    for (let i = 0; i < total; i++) {
      field[i] -= blur[i] * 0.92;
    }
    indices.sort((a, b) => field[a] - field[b]);
    for (let r = 0; r < total; r++) {
      field[indices[r]] = (r + 0.5) / total;
    }
  }

  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    bytes[i] = clamp(Math.floor(field[i] * 256.0), 0, 255);
  }
  cachedBlueNoise64 = bytes;
  return bytes;
}

export class SynapseVisualizerEngine {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Non-blocking (KHR_parallel_shader_compile) program compilation state
  private parallelCompileExt: { COMPLETION_STATUS_KHR: number } | null = null;
  private pendingPrograms: PendingProgram[] = [];
  private queuedProgramIds = new Set<ProgramId>();
  private idlePrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  private sharedVertShader: WebGLShader | null = null;
  private readonly readyListeners = new Set<() => void>();
  private hasSignaledReady = false;
  private audioSampler: ((dtSec: number) => Float32Array) | null = null;

  private config: VisualizerConfig;
  private readonly albumPaletteStops: FiveStopPalette;

  private lowPower = isLowPerf();
  private readonly unsubscribePerf: () => void;

  // GPU capabilities
  private usingFloatFbo = false;
  private canFilterFloat = false;
  private simScale = 1.0;

  // Shared GPU resources
  private vao: WebGLVertexArrayObject | null = null;
  private audioUbo: WebGLBuffer | null = null;
  private sceneUbo: WebGLBuffer | null = null;
  private blueNoiseTex: WebGLTexture | null = null;
  private progs: Partial<Record<ProgramId, CompiledProgram>> = {};

  // Scene composition targets (current & previous for Bayer dither-dissolve)
  private currSceneFbo: RenderTarget | null = null;
  private prevSceneFbo: RenderTarget | null = null;
  private sims: SimTargets = {};
  // Targets of the single-pass families while they render below scene resolution
  private reducedOut: Partial<Record<VisualizerFamily, RenderTarget>> = {};
  private fluidNeedsInit = true;

  // Pre-allocated CPU buffers (no allocations inside the rAF render loop)
  private readonly latestAudio = new Float32Array(64);
  private readonly interpAudio = new Float32Array(64);
  // SceneUniforms: [0..3] resolution (uploaded per pass when the target size changes), [4..19] per-frame body
  private readonly sceneUboData = new Float32Array(20);
  private readonly sceneUboResView = new Float32Array(this.sceneUboData.buffer, 0, 4);
  private readonly uploadedSceneBody = new Float32Array(16);
  private sceneBodyDirty = true;

  private readonly currentPaletteLab = new Float32Array(15);
  private readonly targetPaletteLab = new Float32Array(15);
  private readonly currentPaletteSrgb = new Float32Array(15);
  private paletteUniformsDirty = true;
  private uploadedArtAmount = -1;
  private uploadedArtMix = -1;

  private readonly currentSafeZone = new Float32Array(4);
  private readonly targetSafeZone = new Float32Array(4);

  // Cached WebGL2 pipeline state (skips redundant GL driver calls every frame)
  private activeProgram: WebGLProgram | null = null;
  private activeFbo: WebGLFramebuffer | null = null;
  private activeViewportW = -1;
  private activeViewportH = -1;
  private activeTexUnit = -1;
  private readonly boundTextures: (WebGLTexture | null)[] = [null, null, null, null, null];
  private boundUbo: WebGLBuffer | null = null;

  // Album backdrop: the playing cover printed through the post pass, cross-faded on track change
  private artCurTex: WebGLTexture | null = null;
  private artPrevTex: WebGLTexture | null = null;
  private artSource: TexImageSource | null = null;
  private artDirty = false;
  private artHas = false;
  private artMix = 1;
  private artAmountTarget = 0;
  private artAmountCur = 0;
  // 0 = no cover to show, 1 = cover loaded (Cover Relief engraves a blank record in between)
  private artPresence = 0;

  // Playback / idle clock state
  private hasExternalAudio = false;
  private lastAudioPushMs = 0;
  private elapsedTimeSec = 0;
  private energyOdometer = 0;
  private isSilentSmooth = 1.0;
  private readonly timeClock = new StreamClock(0, 0.25);
  private readonly beatClock = new StreamClock(1, 0.12);
  private readonly barClock = new StreamClock(1, 0.05);
  private readonly odometerClock = new StreamClock(0, 0.5);

  // Transition state (700ms Bayer dither-dissolve)
  private previousFamily: VisualizerFamily | null = null;
  private isTransitioning = false;
  private transitionElapsed = 0;

  // Loop, resize, and governor state
  private rafId: number | null = null;
  private isRunning = false;
  private isDisposed = false;
  private contextLost = false;
  private lastFrameMs = 0;
  private canvasWidth = 1;
  private canvasHeight = 1;
  private pxPerCss = 1;

  // Telemetry / FPS governor (zero-alloc rolling metrics)
  private fpsAccumTime = 0;
  private fpsFrameCount = 0;
  private currentFps = 60;
  private lastDrawCalls = 0;
  private slowFrameStreakSec = 0;
  private fastFrameStreakSec = 0;

  private readonly onContextLostBound = (e: Event) => this.handleContextLost(e);
  private readonly onContextRestoredBound = () => this.handleContextRestored();
  private readonly onVisibilityChangeBound = () =>
    document.hidden ? this.pauseLoop() : this.resumeLoopIfVisible();
  private readonly tickBound = (nowMs: number) => this.tick(nowMs);

  constructor(canvas: HTMLCanvasElement, initialConfig?: Partial<VisualizerConfig>) {
    this.canvas = canvas;
    this.config = { ...DEFAULT_CONFIG, ...initialConfig };

    const fallback = VISUALIZER_PALETTES.album_auto.stops;
    this.albumPaletteStops = fallback.map((c) => [...c]) as FiveStopPalette;

    // Seed initial audio frame with deterministic track seed and tempo
    this.latestAudio[3] = this.interpAudio[3] = 42.17;
    this.latestAudio[24] = this.interpAudio[24] = 120.0;

    // Initialize OKLab palette buffers immediately (no initial black flash)
    packPaletteToOklab(this.resolvePaletteStops(this.config.palette), this.targetPaletteLab);
    this.currentPaletteLab.set(this.targetPaletteLab);
    stepPaletteOklab(this.currentPaletteLab, this.targetPaletteLab, this.currentPaletteSrgb, 1.0);

    this.canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    document.addEventListener('visibilitychange', this.onVisibilityChangeBound, false);
    this.unsubscribePerf = onPerfChange(() => this.applyPerfTier());

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.canvas);
    }

    this.applyCanvasImageRendering();
    this.initWebGL();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  public setConfig(partial: Partial<VisualizerConfig>): void {
    const c = this.config;
    if (partial.pixelScale !== undefined) c.pixelScale = clamp(partial.pixelScale, 1.0, 6.0);
    if (partial.ditherMode !== undefined) c.ditherMode = partial.ditherMode;
    if (partial.motionIntensity !== undefined) c.motionIntensity = clamp(partial.motionIntensity, 0.2, 2.0);
    if (partial.visualDensity !== undefined) c.visualDensity = clamp(partial.visualDensity, 0.3, 1.8);
    if (partial.chromaticOffset !== undefined) c.chromaticOffset = clamp(partial.chromaticOffset, 0.0, 2.0);
    if (partial.palette !== undefined && partial.palette !== c.palette) {
      c.palette = partial.palette;
      packPaletteToOklab(this.resolvePaletteStops(partial.palette), this.targetPaletteLab);
    }
    if (partial.family !== undefined && partial.family !== c.family) {
      this.previousFamily = c.family;
      c.family = partial.family;
      this.isTransitioning = true;
      this.transitionElapsed = 0;
      this.ensureFamilyProgramsQueued(partial.family);
      this.ensurePrevSceneFbo();
      this.ensureFamilyTargets(partial.family);
    }
  }

  /** Registers an audio frame sampler pulled directly inside Engine.tick() (eliminates a second rAF loop). */
  public setAudioSampler(sampler: ((dtSec: number) => Float32Array) | null): void {
    this.audioSampler = sampler;
  }

  public setAlbumPalette(rgb5: FiveStopPalette): void {
    for (let i = 0; i < 5; i++) {
      for (let ch = 0; ch < 3; ch++) {
        this.albumPaletteStops[i][ch] = clamp(rgb5[i][ch], 0.0, 1.0);
      }
    }
    if (this.config.palette === 'album_auto') {
      packPaletteToOklab(this.albumPaletteStops, this.targetPaletteLab);
    }
  }

  /** Cover image for the album backdrop; null clears it and the backdrop fades out. */
  public setAlbumArt(source: TexImageSource | null): void {
    this.artSource = source;
    this.artDirty = true;
  }

  /** How strongly the cover shows through the visualizer, 0..1. */
  public setAlbumArtAmount(amount: number): void {
    this.artAmountTarget = clamp(amount, 0, 1);
  }

  public setSafeZone(zone: Partial<VisualizerSafeZone>): void {
    const t = this.targetSafeZone;
    if (zone.focalOffsetX !== undefined) t[0] = clamp(zone.focalOffsetX, -0.5, 0.5);
    if (zone.focalOffsetY !== undefined) t[1] = clamp(zone.focalOffsetY, -0.5, 0.5);
    if (zone.railWidth !== undefined) t[2] = clamp(zone.railWidth, 0.0, 0.65);
    if (zone.veilStrength !== undefined) t[3] = clamp(zone.veilStrength, 0.0, 1.0);
  }

  /** Push a 64-float (256-byte) AudioAnalysisFrame into the engine (no heap allocations). */
  public pushAudioFrame(frame: Float32Array): void {
    const len = frame.length < 64 ? frame.length : 64;
    for (let i = 0; i < len; i++) {
      const v = frame[i];
      this.latestAudio[i] = Number.isFinite(v) ? v : 0.0;
    }
    this.hasExternalAudio = true;
    this.lastAudioPushMs = performance.now();
  }

  public start(): void {
    if (this.isDisposed || this.isRunning) return;
    this.isRunning = true;
    this.resumeLoopIfVisible();
  }

  public stop(): void {
    this.isRunning = false;
    this.pauseLoop();
  }

  public getStats(): VisualizerStats {
    return {
      fps: Math.round(this.currentFps),
      family: this.config.family,
      drawCalls: this.lastDrawCalls,
      simScale: this.simScale,
      usingFloatFbo: this.usingFloatFbo,
      isTransitioning: this.isTransitioning,
    };
  }

  /** Subscribe to the first fully rendered frame (fires immediately if already reached). */
  public onReady(fn: () => void): () => void {
    if (this.hasSignaledReady) {
      queueMicrotask(fn);
      return () => {};
    }
    this.readyListeners.add(fn);
    return () => {
      this.readyListeners.delete(fn);
    };
  }

  public dispose(): void {
    if (this.isDisposed) return;
    this.stop();
    this.isDisposed = true;
    if (this.idlePrewarmTimer !== null) {
      clearTimeout(this.idlePrewarmTimer);
      this.idlePrewarmTimer = null;
    }
    this.audioSampler = null;
    this.readyListeners.clear();
    this.unsubscribePerf();

    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    document.removeEventListener('visibilitychange', this.onVisibilityChangeBound, false);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    this.releaseGpuResources();
    this.gl = null;
  }

  // -------------------------------------------------------------------------
  // Loop control, sizing and power tier
  // -------------------------------------------------------------------------

  private pauseLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resumeLoopIfVisible(): void {
    if (!this.isRunning || this.isDisposed || this.contextLost || this.rafId !== null || document.hidden) {
      return;
    }
    this.lastFrameMs = performance.now();
    this.rafId = requestAnimationFrame(this.tickBound);
  }

  private applyCanvasImageRendering(): void {
    // Reduced-scale low-power frames upscale as crisp pixel cells instead of a bilinear blur
    this.canvas.style.imageRendering = this.lowPower ? 'pixelated' : '';
  }

  private applyPerfTier(): void {
    const low = isLowPerf();
    if (low === this.lowPower) return;
    this.lowPower = low;
    this.simScale = 1.0;
    this.applyCanvasImageRendering();
    this.resize(true);
  }

  private resize(force = false): void {
    const gl = this.gl;
    if (!gl || this.contextLost || this.isDisposed) return;

    // Low-power mode skips device-pixel-ratio supersampling and renders below CSS resolution
    const scale = this.lowPower ? LOW_RENDER_SCALE : clamp(window.devicePixelRatio || 1, 1, MAX_RENDER_DPR);
    // Layout size (clientWidth) ignores CSS transforms, so the stage's scale-in/out
    // animations never resize the backing store mid-transition.
    const cssW = Math.max(1, Math.floor(this.canvas.clientWidth || 1280));
    const cssH = Math.max(1, Math.floor(this.canvas.clientHeight || 720));

    // Cap backing store at 2560 px on the long side for 4K displays
    let targetW = Math.max(1, Math.floor(cssW * scale));
    let targetH = Math.max(1, Math.floor(cssH * scale));
    const maxDim = 2560;
    if (targetW > maxDim || targetH > maxDim) {
      const s = maxDim / Math.max(targetW, targetH);
      targetW = Math.max(1, Math.floor(targetW * s));
      targetH = Math.max(1, Math.floor(targetH * s));
    }

    if (!force && targetW === this.canvasWidth && targetH === this.canvasHeight && this.currSceneFbo) {
      return;
    }

    this.pxPerCss = scale;
    this.canvasWidth = this.canvas.width = targetW;
    this.canvasHeight = this.canvas.height = targetH;
    this.rebuildFramebuffers();
  }

  // -------------------------------------------------------------------------
  // WebGL2 Initialization & Resource Management
  // -------------------------------------------------------------------------

  private initWebGL(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });

    if (!gl) {
      console.error('[SYNAPSE Visualizer] WebGL2 context unavailable.');
      return;
    }

    this.gl = gl;
    this.invalidateGlStateCache();

    // Probe float render target capability (ANGLE D3D11 supports EXT_color_buffer_float)
    this.usingFloatFbo = Boolean(gl.getExtension('EXT_color_buffer_float'));
    this.canFilterFloat = this.usingFloatFbo || Boolean(gl.getExtension('OES_texture_float_linear'));

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    // Full-screen triangle VAO (empty VAO, procedural gl_VertexID positions, bound once permanently)
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    this.audioUbo = this.createUbo(gl, 256, AUDIO_UBO_BINDING);
    this.sceneUbo = this.createUbo(gl, this.sceneUboData.byteLength, SCENE_UBO_BINDING);
    this.blueNoiseTex = this.createTexture(gl, gl.NEAREST, gl.REPEAT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, generateBlueNoise64());
    this.artCurTex = this.createArtTexture(gl);
    this.artPrevTex = this.createArtTexture(gl);

    this.compileAllPrograms(gl);
    this.resize(true);
  }

  private createUbo(gl: WebGL2RenderingContext, bytes: number, binding: number): WebGLBuffer | null {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
    gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, binding, buf);
    this.boundUbo = buf;
    return buf;
  }

  /** Creates a texture bound on unit 0 (state cache updated) with the given filter and wrap. */
  private createTexture(gl: WebGL2RenderingContext, filter: number, wrap: number): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    this.bindTexture(gl, 0, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return tex;
  }

  private createArtTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = this.createTexture(gl, gl.LINEAR, gl.MIRRORED_REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return tex;
  }

  /** Uploads a newly set cover; the previous one stays in the other texture for the cross-fade. */
  private uploadAlbumArt(gl: WebGL2RenderingContext): void {
    this.artDirty = false;
    const hadArt = this.artHas;
    this.artHas = false;
    if (!this.artSource || !this.artCurTex || !this.artPrevTex) return;
    // A cover that arrives early in a cross-fade (skipping through songs) replaces the incoming
    // one and the fade carries on, instead of restarting from a picture that was barely visible.
    const midFade = hadArt && this.artMix < 0.5;
    const next = midFade ? this.artCurTex : this.artPrevTex;
    this.bindTexture(gl, 0, next);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.artSource);
    } catch {
      return; // unreadable image: the backdrop fades out
    }
    if (!midFade) {
      this.artPrevTex = this.artCurTex;
      this.artCurTex = next;
      this.artMix = hadArt ? 0 : 1;
    }
    this.artHas = true;
    // Nothing has been shown yet, so there is no blank record to fade from
    if (!this.hasSignaledReady) this.artPresence = 1;
  }

  private invalidateGlStateCache(): void {
    this.activeProgram = null;
    this.activeFbo = null;
    this.activeViewportW = -1;
    this.activeViewportH = -1;
    this.activeTexUnit = -1;
    this.boundTextures.fill(null);
    this.boundUbo = null;
    this.sceneUboData[0] = -1; // forces the resolution upload on the next pass
    this.sceneBodyDirty = true;
    this.paletteUniformsDirty = true;
    this.uploadedArtAmount = -1;
    this.uploadedArtMix = -1;
  }

  private queueProgram(gl: WebGL2RenderingContext, id: ProgramId): void {
    if (this.progs[id] || this.queuedProgramIds.has(id)) return;
    if (!this.sharedVertShader) {
      const vert = gl.createShader(gl.VERTEX_SHADER);
      if (!vert) return;
      gl.shaderSource(vert, FULLSCREEN_VERT);
      gl.compileShader(vert);
      this.sharedVertShader = vert;
    }
    const frag = gl.createShader(gl.FRAGMENT_SHADER);
    const program = frag ? gl.createProgram() : null;
    if (!frag || !program) {
      if (frag) gl.deleteShader(frag);
      return;
    }
    gl.shaderSource(frag, PROGRAMS[id][0]);
    gl.compileShader(frag);
    gl.attachShader(program, this.sharedVertShader);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    this.queuedProgramIds.add(id);
    this.pendingPrograms.push({ id, program, frag });
  }

  private ensureFamilyProgramsQueued(family: VisualizerFamily): void {
    const gl = this.gl;
    if (!gl || this.contextLost) return;
    for (const id of FAMILY_PROGRAMS[family]) {
      this.queueProgram(gl, id);
    }
  }

  /**
   * Queues ONLY the active family + opticalPrint for immediate non-blocking compilation so
   * opening FullscreenStage finishes 4-5x faster; remaining families compile lazily on switch
   * or during idle time after first frame ready.
   */
  private compileAllPrograms(gl: WebGL2RenderingContext): void {
    this.parallelCompileExt = gl.getExtension('KHR_parallel_shader_compile') as
      | { COMPLETION_STATUS_KHR: number }
      | null;
    this.queuedProgramIds.clear();
    this.queueProgram(gl, 'opticalPrint');
    for (const id of FAMILY_PROGRAMS[this.config.family]) {
      this.queueProgram(gl, id);
    }
  }

  private scheduleIdleProgramPrewarm(): void {
    if (this.idlePrewarmTimer !== null || this.isDisposed) return;
    this.idlePrewarmTimer = setTimeout(() => {
      this.idlePrewarmTimer = null;
      const gl = this.gl;
      if (!gl || this.isDisposed || this.contextLost) return;
      for (const id of Object.keys(PROGRAMS) as ProgramId[]) {
        this.queueProgram(gl, id);
      }
    }, 900);
  }

  /**
   * Finalizes programs whose parallel compile has completed. Without the KHR extension, a few
   * programs are finalized per frame (in priority order) so the sync stalls are spread out.
   */
  private pollPendingPrograms(gl: WebGL2RenderingContext): void {
    const ext = this.parallelCompileExt;
    let syncBudget = 3;
    for (let i = 0; i < this.pendingPrograms.length; ) {
      const pending = this.pendingPrograms[i];
      if (ext ? !gl.getProgramParameter(pending.program, ext.COMPLETION_STATUS_KHR) : syncBudget-- <= 0) {
        i++;
        continue;
      }
      this.pendingPrograms.splice(i, 1);
      this.finalizeProgram(gl, pending);
    }
    if (this.pendingPrograms.length === 0 && this.queuedProgramIds.size >= Object.keys(PROGRAMS).length && this.sharedVertShader) {
      gl.deleteShader(this.sharedVertShader);
      this.sharedVertShader = null;
    }
  }

  private finalizeProgram(gl: WebGL2RenderingContext, { id, program, frag }: PendingProgram): void {
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const vertLog = this.sharedVertShader ? gl.getShaderInfoLog(this.sharedVertShader) : null;
      const linkLog = gl.getProgramInfoLog(program);
      console.error(
        `[SYNAPSE Shader Program Error: ${id}]\n${gl.getShaderInfoLog(frag) || ''}` +
          `${vertLog ? `\n[vert] ${vertLog}` : ''}${linkLog ? `\n[link] ${linkLog}` : ''}`
      );
      gl.deleteShader(frag);
      gl.deleteProgram(program);
      return;
    }
    gl.deleteShader(frag);

    // Bind UBO blocks (a pass that doesn't reference a block reports INVALID_INDEX)
    const audioBlock = gl.getUniformBlockIndex(program, 'AudioUniforms');
    if (audioBlock !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, audioBlock, AUDIO_UBO_BINDING);
    const sceneBlock = gl.getUniformBlockIndex(program, 'SceneUniforms');
    if (sceneBlock !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, sceneBlock, SCENE_UBO_BINDING);

    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (info) uniforms[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, info.name);
    }

    // Sampler texture units are fixed for the program's lifetime: set them once
    this.useProgram(gl, program);
    PROGRAMS[id][1].forEach((name, unit) => {
      const loc = uniforms[name];
      if (loc) gl.uniform1i(loc, unit);
    });

    this.progs[id] = { program, uniforms };
  }

  private discardPendingPrograms(gl: WebGL2RenderingContext | null): void {
    if (gl) {
      for (const pending of this.pendingPrograms) {
        gl.deleteShader(pending.frag);
        gl.deleteProgram(pending.program);
      }
      if (this.sharedVertShader) gl.deleteShader(this.sharedVertShader);
    }
    this.pendingPrograms.length = 0;
    this.queuedProgramIds.clear();
    this.sharedVertShader = null;
  }

  private createRenderTarget(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    wrapMode: number = gl.CLAMP_TO_EDGE
  ): RenderTarget | null {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));

    const filter = this.usingFloatFbo && !this.canFilterFloat ? gl.NEAREST : gl.LINEAR;
    const tex = this.createTexture(gl, filter, wrapMode);
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return null;
    }

    const allocate = () => {
      if (this.usingFloatFbo) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    };

    this.bindFramebuffer(gl, fbo);
    let complete = allocate();
    if (!complete && this.usingFloatFbo) {
      // Fall back to RGBA8 when the driver rejects an RGBA16F attachment
      this.usingFloatFbo = false;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      complete = allocate();
    }
    if (!complete) {
      console.error('[SYNAPSE Visualizer] Incomplete framebuffer.');
      this.bindFramebuffer(gl, null);
      this.bindTexture(gl, 0, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      return null;
    }

    this.setViewport(gl, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { fbo, tex, width: w, height: h };
  }

  private createPingPong(gl: WebGL2RenderingContext, size: [number, number], wrapMode?: number) {
    const a = this.createRenderTarget(gl, size[0], size[1], wrapMode);
    const b = this.createRenderTarget(gl, size[0], size[1], wrapMode);
    if (a && b) return new PingPongTarget(a, b);
    disposeTarget(gl, a);
    disposeTarget(gl, b);
    return undefined;
  }

  private computeScaledSize(maxW: number, maxH: number, ratio: number): [number, number] {
    const aspect = this.canvasWidth / Math.max(1, this.canvasHeight);
    let w = Math.floor(this.canvasWidth * ratio * this.simScale);
    let h = Math.floor(this.canvasHeight * ratio * this.simScale);
    if (w > maxW) {
      w = maxW;
      h = Math.floor(w / Math.max(0.25, aspect));
    }
    if (h > maxH) {
      h = maxH;
      w = Math.floor(h * aspect);
    }
    return [Math.max(64, w), Math.max(64, h)];
  }

  private ensurePrevSceneFbo(): void {
    const gl = this.gl;
    if (!gl || this.contextLost || this.prevSceneFbo || !this.currSceneFbo) return;
    this.prevSceneFbo = this.createRenderTarget(gl, this.currSceneFbo.width, this.currSceneFbo.height);
  }

  private rebuildFramebuffers(): void {
    const gl = this.gl;
    if (!gl) return;
    this.disposeFramebuffers(gl);

    // Scene target capped at 1080p; prevSceneFbo exists only during a family transition
    const [sceneW, sceneH] = this.computeScaledSize(1920, 1080, 1.0 / this.simScale);
    this.currSceneFbo = this.createRenderTarget(gl, sceneW, sceneH);
    this.ensureFamilyTargets(this.config.family);
    if (this.isTransitioning && this.previousFamily) {
      this.ensurePrevSceneFbo();
      this.ensureFamilyTargets(this.previousFamily);
    }
  }

  private ensureFamilyTargets(family: VisualizerFamily): void {
    const gl = this.gl;
    if (!gl || this.contextLost) return;
    const t = this.sims;
    const clampWrap = gl.CLAMP_TO_EDGE;

    switch (family) {
      case 'synaptic_fluid':
        if (!t.fluidVel || !t.fluidPressure || !t.fluidDiv || !t.fluidDye) {
          const velSize = this.computeScaledSize(224, 126, 0.22);
          t.fluidVel = this.createPingPong(gl, velSize, clampWrap);
          t.fluidPressure = this.createPingPong(gl, velSize, clampWrap);
          t.fluidDiv = this.createRenderTarget(gl, velSize[0], velSize[1], clampWrap) ?? undefined;
          t.fluidDye = this.createPingPong(gl, this.computeScaledSize(768, 432, 0.5), clampWrap);
          this.fluidNeedsInit = true;
        }
        break;
      case 'pulsar_ridge':
        t.ridgeHistory ??= this.createPingPong(gl, RIDGE_HISTORY_SIZE, clampWrap);
        break;
    }
  }

  /**
   * Share of the scene resolution a single-pass family renders at. The print pass reads the scene
   * once per cell, so Event Horizon and Gate Run, the two heavy ones, render one pixel per cell
   * whenever a cell covers 2+ backing pixels: a quarter of the fill for the same printed picture.
   * The line families keep full resolution until the governor asks for less.
   */
  private outputScale(family: VisualizerFamily): number {
    if (family === 'synaptic_fluid') return 1;
    const cellPx = Math.max(1, Math.floor(this.config.pixelScale * this.pxPerCss + 0.5));
    const perCell = cellPx >= 2 ? 0.5 : 1;
    if (family === 'event_horizon' || family === 'gate_run') return perCell * this.simScale;
    return this.simScale < 1 ? Math.min(perCell, this.simScale) : 1;
  }

  /** The family's own smaller target when it renders below scene resolution, else the scene itself. */
  private familyOutput(gl: WebGL2RenderingContext, family: VisualizerFamily, scene: RenderTarget): RenderTarget {
    const scale = this.outputScale(family);
    const cur = this.reducedOut[family];
    const w = Math.max(64, Math.round(scene.width * scale));
    const h = Math.max(64, Math.round(scene.height * scale));
    if (scale >= 1 || w >= scene.width || h >= scene.height) {
      if (cur) {
        disposeTarget(gl, cur);
        this.reducedOut[family] = undefined;
      }
      return scene;
    }
    if (cur && cur.width === w && cur.height === h) return cur;
    disposeTarget(gl, cur);
    const made = this.createRenderTarget(gl, w, h) ?? undefined;
    this.reducedOut[family] = made;
    return made ?? scene;
  }

  private disposeFramebuffers(gl: WebGL2RenderingContext): void {
    disposeTarget(gl, this.currSceneFbo);
    disposeTarget(gl, this.prevSceneFbo);
    for (const target of Object.values(this.sims)) disposeTarget(gl, target);
    for (const target of Object.values(this.reducedOut)) disposeTarget(gl, target);
    this.forgetFramebuffers();
  }

  private forgetFramebuffers(): void {
    this.currSceneFbo = null;
    this.prevSceneFbo = null;
    this.sims = {};
    this.reducedOut = {};
  }

  private releaseGpuResources(): void {
    const gl = this.gl;
    if (!gl) return;
    this.disposeFramebuffers(gl);
    this.discardPendingPrograms(gl);
    for (const p of Object.values(this.progs)) gl.deleteProgram(p.program);
    gl.deleteTexture(this.blueNoiseTex);
    gl.deleteTexture(this.artCurTex);
    gl.deleteTexture(this.artPrevTex);
    gl.deleteBuffer(this.audioUbo);
    gl.deleteBuffer(this.sceneUbo);
    gl.deleteVertexArray(this.vao);
    this.forgetGpuHandles();
  }

  /** Drops every GPU handle without deleting (used after deletion and when the context is lost). */
  private forgetGpuHandles(): void {
    this.forgetFramebuffers();
    this.progs = {};
    this.blueNoiseTex = null;
    // A rebuilt context starts from blank cover textures and uploads the current cover again
    this.artCurTex = null;
    this.artPrevTex = null;
    this.artHas = false;
    this.artDirty = this.artSource !== null;
    this.audioUbo = null;
    this.sceneUbo = null;
    this.vao = null;
  }

  // -------------------------------------------------------------------------
  // Context Loss
  // -------------------------------------------------------------------------

  private handleContextLost(e: Event): void {
    e.preventDefault();
    this.contextLost = true;
    this.pauseLoop();
    if (this.idlePrewarmTimer !== null) {
      clearTimeout(this.idlePrewarmTimer);
      this.idlePrewarmTimer = null;
    }
    this.invalidateGlStateCache();
    // Never call gl.delete* on a lost context; restoring re-runs initWebGL() from scratch
    this.discardPendingPrograms(null);
    this.forgetGpuHandles();
  }

  private handleContextRestored(): void {
    if (this.isDisposed) return;
    this.contextLost = false;
    this.initWebGL();
    this.scheduleIdleProgramPrewarm();
    this.resumeLoopIfVisible();
  }

  private resolvePaletteStops(paletteId: VisualizerPalette): FiveStopPalette {
    return paletteId === 'album_auto' ? this.albumPaletteStops : VISUALIZER_PALETTES[paletteId].stops;
  }

  // -------------------------------------------------------------------------
  // Render Loop (no per-frame JS heap allocations)
  // -------------------------------------------------------------------------

  private tick(nowMs: number): void {
    this.rafId = null;
    const gl = this.gl;
    // Stays stopped while hidden / lost; visibilitychange and context restore resume it
    if (!this.isRunning || this.isDisposed || this.contextLost || !gl || document.hidden) return;
    this.rafId = requestAnimationFrame(this.tickBound);

    if (this.pendingPrograms.length > 0) this.pollPendingPrograms(gl);

    const rawMs = nowMs - this.lastFrameMs;
    if (this.lowPower && rawMs < LOW_MIN_FRAME_MS) return; // ~30 fps cap
    this.lastFrameMs = nowMs;
    const rawDt = rawMs * 0.001;
    const dt = clamp(rawDt > 0 ? rawDt : 0.01667, 0.001, 0.05);

    this.updateGovernor(rawDt, dt);
    if (this.audioSampler) {
      this.pushAudioFrame(this.audioSampler(dt));
    }
    this.updateAudioAndState(nowMs, dt);
    this.renderFrame(gl);

    if (!this.hasSignaledReady && this.familyReady(this.config.family) && this.progs.opticalPrint) {
      this.hasSignaledReady = true;
      const listeners = Array.from(this.readyListeners);
      this.readyListeners.clear();
      for (const fn of listeners) fn();
      this.scheduleIdleProgramPrewarm();
    }
  }

  private familyReady(family: VisualizerFamily): boolean {
    const ids = FAMILY_PROGRAMS[family];
    for (let i = 0; i < ids.length; i++) {
      if (!this.progs[ids[i]]) return false;
    }
    return true;
  }

  /** Steps the simulation scale down on sustained slow frames and back up on sustained fast ones. */
  private updateGovernor(rawDt: number, dt: number): void {
    this.fpsAccumTime += dt;
    this.fpsFrameCount++;
    if (this.fpsAccumTime >= 0.5) {
      this.currentFps = this.fpsFrameCount / this.fpsAccumTime;
      this.fpsAccumTime = 0;
      this.fpsFrameCount = 0;
    }

    const budget = this.lowPower ? 1 / 30 : 1 / 60;
    const fastBelow = this.lowPower ? budget * 1.05 : 0.013;
    if (rawDt > budget * 1.17 && rawDt < 0.1) {
      this.slowFrameStreakSec += dt;
      this.fastFrameStreakSec = 0;
      if (this.slowFrameStreakSec > 2.0 && this.simScale > 0.65) {
        this.simScale = this.simScale > 0.85 ? 0.8 : 0.65;
        this.slowFrameStreakSec = 0;
        this.rebuildFramebuffers();
      }
    } else if (rawDt < fastBelow) {
      this.fastFrameStreakSec += dt;
      this.slowFrameStreakSec = Math.max(0, this.slowFrameStreakSec - dt);
      if (this.fastFrameStreakSec > 5.0 && this.simScale < 1.0) {
        this.simScale = this.simScale < 0.75 ? 0.8 : 1.0;
        this.fastFrameStreakSec = 0;
        this.rebuildFramebuffers();
      }
    }
  }

  private updateAudioAndState(nowMs: number, dt: number): void {
    this.elapsedTimeSec += dt;
    const src = this.latestAudio;
    const dst = this.interpAudio;

    // Detect whether real-time audio frames are actively arriving
    const audioFresh = this.hasExternalAudio && nowMs - this.lastAudioPushMs < 450;
    const silentTarget = audioFresh && src[4] > 0.004 ? 0.0 : 1.0;
    this.isSilentSmooth = approach(this.isSilentSmooth, silentTarget, 1.0 - Math.exp(-dt * 4.0), 1e-4);

    if (audioFresh) {
      // Critically-damped interpolation; monotonic clocks, track seed and wrapped phases are copied, not lerped.
      // dst[1] always carries the local display dt so PDE / fluid steps stay frame-rate independent.
      const alpha = 1.0 - Math.exp(-dt * 36.0);
      dst[1] = dt;
      dst[2] = src[2];
      dst[3] = src[3];
      for (let i = 4; i < 64; i++) dst[i] += (src[i] - dst[i]) * alpha;
      // The clocks run locally at display rate, locked to the stream (see StreamClock)
      dst[0] = this.timeClock.step(src[0], 1, dt);
      dst[25] = this.beatClock.step(src[25], src[24] / 60, dt);
      dst[26] = this.barClock.step(src[26], src[24] / 240, dt);
      dst[31] = this.odometerClock.stepEstimated(src[31], dt);
    } else {
      // Tranquil ambient breathing synthesis when paused or awaiting audio stream
      const decay = Math.exp(-dt * 3.5);
      for (let i = 4; i < 64; i++) {
        dst[i] *= decay;
      }
      const t = this.elapsedTimeSec;
      this.energyOdometer += dt * 0.16;

      dst[0] = t;
      dst[1] = dt;
      dst[2] = (t / 240.0) % 1.0;
      dst[4] = 0.08 + 0.04 * Math.sin(t * 0.7);   // env_fast
      dst[5] = 0.10 + 0.05 * Math.sin(t * 0.45);  // env_med
      dst[6] = 0.14 + 0.06 * Math.sin(t * 0.21);  // section_energy
      dst[7] = 0.35;                              // crest_factor
      dst[14] = 0.24 + 0.10 * Math.sin(t * 0.31); // harmonic_sustain
      dst[20] = 0.32 + 0.10 * Math.sin(t * 0.19); // spectral_centroid
      dst[21] = 0.40;                             // spectral_rolloff
      dst[22] = 0.18;                             // spectral_flatness
      dst[23] = 0.35;                             // stereo_width
      dst[24] = 108.0;                            // bpm
      dst[25] = (t * 0.45) % 1.0;                 // beat_phase
      dst[26] = (t * 0.1125) % 1.0;               // bar_phase
      dst[27] = 0.0;                              // beat_confidence (beatless idle)
      dst[28] = Math.sin(t * 0.13);               // macro_a
      dst[29] = Math.cos(t * 0.091);              // macro_b
      dst[30] = Math.sin(t * 0.067 + 1.2);        // macro_c
      dst[31] = this.energyOdometer;              // energy_odometer

      // Gentle ambient Bark harmonic contour
      for (let b = 0; b < 32; b++) {
        const u = b / 31.0;
        dst[32 + b] = 0.12 * (0.5 + 0.5 * Math.sin(u * 5.0 + t * 0.35)) * (1.0 - u * 0.45);
      }
    }

    // Smooth OKLab palette crossfade (skips the sRGB conversion and GL upload once converged)
    const palAlpha = 1.0 - Math.exp(-dt * 4.5);
    if (stepPaletteOklab(this.currentPaletteLab, this.targetPaletteLab, this.currentPaletteSrgb, palAlpha)) {
      this.paletteUniformsDirty = true;
    }

    // Smooth focal safe-zone glide (lyrics toggle), snapping once settled so the scene UBO stays clean
    const zoneAlpha = 1.0 - Math.exp(-dt * 6.5);
    for (let i = 0; i < 4; i++) {
      this.currentSafeZone[i] = approach(this.currentSafeZone[i], this.targetSafeZone[i], zoneAlpha, 1e-4);
    }

    if (this.isTransitioning) {
      this.transitionElapsed += dt;
      if (this.transitionElapsed >= TRANSITION_DURATION_SEC) {
        this.isTransitioning = false;
        this.previousFamily = null;
        this.transitionElapsed = TRANSITION_DURATION_SEC;
        // Reclaim ~16 MB RGBA16F transition FBO VRAM once the 700ms crossfade finishes
        if (this.prevSceneFbo && this.gl) {
          for (let unit = 0; unit < this.boundTextures.length; unit++) {
            if (this.boundTextures[unit] === this.prevSceneFbo.tex) {
              this.boundTextures[unit] = null;
            }
          }
          disposeTarget(this.gl, this.prevSceneFbo);
          this.prevSceneFbo = null;
        }
      }
    }

    this.updateAlbumArtFade(dt);
  }

  private updateAlbumArtFade(dt: number): void {
    const target = this.artHas ? this.artAmountTarget : 0;
    this.artAmountCur = approach(this.artAmountCur, target, 1 - Math.exp(-dt * 2.4), 1e-3);
    if (this.artMix < 1) this.artMix = Math.min(1, this.artMix + dt / 1.4);
    this.artPresence = approach(this.artPresence, this.artHas ? 1 : 0, 1 - Math.exp(-dt * 3.0), 1e-3);
  }

  // -------------------------------------------------------------------------
  // State-cached draw helpers (also prevent ANGLE D3D11 read/write hazards)
  // -------------------------------------------------------------------------

  private useProgram(gl: WebGL2RenderingContext, program: WebGLProgram): void {
    if (this.activeProgram !== program) {
      gl.useProgram(program);
      this.activeProgram = program;
    }
  }

  private bindTexture(gl: WebGL2RenderingContext, unit: number, tex: WebGLTexture | null): void {
    if (this.boundTextures[unit] === tex) return;
    if (this.activeTexUnit !== unit) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      this.activeTexUnit = unit;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    this.boundTextures[unit] = tex;
  }

  private bindFramebuffer(gl: WebGL2RenderingContext, fbo: WebGLFramebuffer | null): void {
    if (this.activeFbo !== fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      this.activeFbo = fbo;
    }
  }

  private setViewport(gl: WebGL2RenderingContext, w: number, h: number): void {
    if (this.activeViewportW !== w || this.activeViewportH !== h) {
      gl.viewport(0, 0, w, h);
      this.activeViewportW = w;
      this.activeViewportH = h;
    }
  }

  private bindUniformBuffer(gl: WebGL2RenderingContext, buf: WebGLBuffer | null): void {
    if (this.boundUbo !== buf) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
      this.boundUbo = buf;
    }
  }

  /** Fills the per-frame SceneUniforms body and marks it dirty only if a value changed. */
  private prepareSceneUboBody(): void {
    const d = this.sceneUboData;
    const c = this.config;
    const q = this.lowPower ? QUALITY.low : QUALITY.full;
    d.set(this.currentSafeZone, 4);
    d[8] = this.isTransitioning ? clamp(this.transitionElapsed / TRANSITION_DURATION_SEC, 0.0, 1.0) : 1.0;
    d[9] = c.visualDensity;
    d[10] = c.motionIntensity;
    d[11] = this.isSilentSmooth;
    d[12] = c.pixelScale;
    d[13] = c.chromaticOffset;
    d[14] = DITHER_MODE_INDEX[c.ditherMode];
    d[15] = this.pxPerCss;
    d[16] = this.lowPower ? 1 : 0;
    d[17] = q.raySteps;

    const uploaded = this.uploadedSceneBody;
    for (let i = 0; i < 16 && !this.sceneBodyDirty; i++) {
      if (d[4 + i] !== uploaded[i]) this.sceneBodyDirty = true;
    }
  }

  private uploadSceneUbo(gl: WebGL2RenderingContext, width: number, height: number): void {
    const d = this.sceneUboData;
    const resChanged = width !== d[0] || height !== d[1];
    if (!resChanged && !this.sceneBodyDirty) return;
    if (resChanged) {
      d[0] = width;
      d[1] = height;
      d[2] = 1.0 / width;
      d[3] = 1.0 / height;
    }
    this.bindUniformBuffer(gl, this.sceneUbo);
    if (this.sceneBodyDirty) {
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, d);
      for (let i = 0; i < 16; i++) this.uploadedSceneBody[i] = d[4 + i];
      this.sceneBodyDirty = false;
    } else {
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.sceneUboResView);
    }
  }

  /** Draws the full-screen triangle with the active program into target (null = the canvas). */
  private draw(gl: WebGL2RenderingContext, target: RenderTarget | null): void {
    if (target) {
      // Unbind the target's own texture from any sampler unit (feedback loop / D3D11 SRV-RTV hazard)
      for (let unit = 0; unit < this.boundTextures.length; unit++) {
        if (this.boundTextures[unit] === target.tex) this.bindTexture(gl, unit, null);
      }
    }
    const w = target ? target.width : this.canvasWidth;
    const h = target ? target.height : this.canvasHeight;
    this.bindFramebuffer(gl, target ? target.fbo : null);
    this.setViewport(gl, w, h);
    this.uploadSceneUbo(gl, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.lastDrawCalls++;
  }

  /** Runs one pass of a ping-pong simulation: read -> write, then swap. */
  private simStep(gl: WebGL2RenderingContext, target: PingPongTarget): void {
    this.bindTexture(gl, 0, target.read.tex);
    this.draw(gl, target.write);
    target.swap();
  }

  // -------------------------------------------------------------------------
  // Family Renderers
  // -------------------------------------------------------------------------

  /**
   * Renders a family and returns the target that holds its picture: `out`, or the family's own
   * smaller target when it renders below scene resolution.
   */
  private renderFamily(gl: WebGL2RenderingContext, family: VisualizerFamily, out: RenderTarget): RenderTarget {
    this.ensureFamilyTargets(family);
    if (!this.familyReady(family)) return out;
    const p = this.progs as Record<ProgramId, CompiledProgram>;
    const t = this.sims;

    switch (family) {
      case 'synaptic_fluid': {
        const { fluidVel: vel, fluidPressure: pressure, fluidDiv: div, fluidDye: dye } = t;
        if (!vel || !pressure || !div || !dye) return out;
        const q = this.lowPower ? QUALITY.low : QUALITY.full;
        if (this.fluidNeedsInit) {
          this.useProgram(gl, p.fluidInit.program);
          this.draw(gl, dye.read);
          this.fluidNeedsInit = false;
        }
        // 1. Velocity self-advection + vorticity confinement + audio vortex jets
        this.useProgram(gl, p.fluidVel.program);
        this.simStep(gl, vel);
        // 2. Divergence
        this.useProgram(gl, p.fluidDiv.program);
        this.bindTexture(gl, 0, vel.read.tex);
        this.draw(gl, div);
        // 3. Warm-started pressure Jacobi iterations (div stays bound on unit 1)
        const jacobiSteps = this.simScale < 0.75 ? Math.max(2, q.jacobiSteps - 2) : q.jacobiSteps;
        this.useProgram(gl, p.fluidPressure.program);
        this.bindTexture(gl, 1, div.tex);
        for (let i = 0; i < jacobiSteps; i++) this.simStep(gl, pressure);
        // 4. Gradient subtract (divergence-free projection)
        this.useProgram(gl, p.fluidGradSub.program);
        this.bindTexture(gl, 1, pressure.read.tex);
        this.simStep(gl, vel);
        // 5. Chromatic split risograph ink-bleed advection
        this.useProgram(gl, p.fluidDye.program);
        this.bindTexture(gl, 1, vel.read.tex);
        this.simStep(gl, dye);
        // 6. Composite pigment + capillary edges (vel stays bound on unit 1)
        this.useProgram(gl, p.fluidRender.program);
        this.bindTexture(gl, 0, dye.read.tex);
        this.draw(gl, out);
        return out;
      }
      case 'event_horizon':
      case 'gate_run': {
        const dst = this.familyOutput(gl, family, out);
        this.useProgram(gl, (family === 'event_horizon' ? p.eventHorizon : p.gateRun).program);
        this.draw(gl, dst);
        return dst;
      }
      case 'pulsar_ridge': {
        const history = t.ridgeHistory;
        if (!history) return out;
        const dst = this.familyOutput(gl, family, out);
        // 1. Shift the spectrum history by the rows that have elapsed and capture the new ones
        this.useProgram(gl, p.ridgeHistory.program);
        this.simStep(gl, history);
        // 2. Draw the range from it
        this.useProgram(gl, p.ridgeRender.program);
        this.bindTexture(gl, 0, history.read.tex);
        this.draw(gl, dst);
        return dst;
      }
      case 'cover_relief': {
        const dst = this.familyOutput(gl, family, out);
        const relief = p.coverRelief;
        const m = this.artMix;
        this.useProgram(gl, relief.program);
        gl.uniform2f(relief.uniforms.u_art, this.artPresence, m * m * (3 - 2 * m));
        this.bindTexture(gl, 0, this.artCurTex);
        this.bindTexture(gl, 1, this.artPrevTex);
        this.draw(gl, dst);
        return dst;
      }
    }
  }

  private renderFrame(gl: WebGL2RenderingContext): void {
    const opt = this.progs.opticalPrint;
    const scene = this.currSceneFbo;
    if (!this.vao || !scene || !opt) return;
    this.lastDrawCalls = 0;
    if (this.artDirty) this.uploadAlbumArt(gl);

    // Upload the 256-byte AudioUniforms UBO once per frame
    this.bindUniformBuffer(gl, this.audioUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.interpAudio);
    this.prepareSceneUboBody();

    // 1. Active family into the scene target; the outgoing family renders only mid-transition
    const sceneTex = this.renderFamily(gl, this.config.family, scene).tex;
    let prevTex = sceneTex;
    if (this.isTransitioning && this.previousFamily) {
      this.ensurePrevSceneFbo();
      if (this.prevSceneFbo) {
        prevTex = this.renderFamily(gl, this.previousFamily, this.prevSceneFbo).tex;
      }
    }

    // 2. Nous Optical Print post pass straight to the canvas
    this.useProgram(gl, opt.program);
    if (this.uploadedArtAmount !== this.artAmountCur || this.uploadedArtMix !== this.artMix) {
      const m = this.artMix;
      gl.uniform2f(opt.uniforms.u_art, this.artAmountCur, m * m * (3 - 2 * m));
      this.uploadedArtAmount = this.artAmountCur;
      this.uploadedArtMix = m;
    }
    if (this.paletteUniformsDirty) {
      gl.uniform3fv(opt.uniforms.u_palette, this.currentPaletteSrgb);
      gl.uniform3fv(opt.uniforms.u_paletteLab, this.currentPaletteLab);
      this.paletteUniformsDirty = false;
    }
    this.bindTexture(gl, 0, sceneTex);
    this.bindTexture(gl, 1, prevTex);
    this.bindTexture(gl, 2, this.blueNoiseTex);
    this.bindTexture(gl, 3, this.artCurTex);
    this.bindTexture(gl, 4, this.artPrevTex);
    this.draw(gl, null);
  }
}
