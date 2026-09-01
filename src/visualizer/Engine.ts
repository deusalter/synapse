import type { DitherMode, VisualizerFamily, VisualizerPalette } from '../types/synapse';
import {
  type FiveStopPalette,
  VISUALIZER_PALETTES,
  packPaletteToOklab,
  stepPaletteOklab,
} from './palettes';
import { FULLSCREEN_VERT } from './shaders/common';
import {
  MORPHOGENESIS_INIT_FRAG,
  MORPHOGENESIS_RENDER_FRAG,
  MORPHOGENESIS_SIM_FRAG,
} from './shaders/morphogenesis';
import { TOPOGRAPHY_RENDER_FRAG, TOPOGRAPHY_SIM_FRAG } from './shaders/topography';
import {
  FLUID_DIV_FRAG,
  FLUID_DYE_FRAG,
  FLUID_GRADSUB_FRAG,
  FLUID_INIT_FRAG,
  FLUID_PRESSURE_FRAG,
  FLUID_RENDER_FRAG,
  FLUID_VEL_FRAG,
} from './shaders/synapticFluid';
import {
  LATTICE_COMPOSITE_FRAG,
  LATTICE_RAYMARCH_FRAG,
} from './shaders/hyperbolicLattice';
import {
  CELLULAR_FEEDBACK_FRAG,
  CELLULAR_RENDER_FRAG,
} from './shaders/cellularStrata';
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
  family: 'morphogenesis',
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

interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

class PingPongTarget {
  public read: RenderTarget;
  public write: RenderTarget;

  constructor(a: RenderTarget, b: RenderTarget) {
    this.read = a;
    this.write = b;
  }

  public swap(): void {
    const tmp = this.read;
    this.read = this.write;
    this.write = tmp;
  }

  public dispose(gl: WebGL2RenderingContext): void {
    disposeTarget(gl, this.read);
    disposeTarget(gl, this.write);
  }
}

interface CompiledProgram {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

interface PendingProgram {
  label: string;
  program: WebGLProgram;
  frag: WebGLShader;
  uniformNames: string[];
  samplers: [string, number][];
  assign: (prog: CompiledProgram | null) => void;
}

function disposeTarget(gl: WebGL2RenderingContext, rt: RenderTarget | null): void {
  if (!rt) return;
  gl.deleteFramebuffer(rt.fbo);
  gl.deleteTexture(rt.tex);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function ditherModeToFloat(mode: DitherMode): number {
  switch (mode) {
    case 'bayer8':
      return 0.0;
    case 'bluenoise':
      return 1.0;
    case 'atkinson':
      return 2.0;
    case 'none':
      return 3.0;
  }
}

/**
 * Generates a tileable 64x64 procedural blue-noise mask (R8) in < 4ms using
 * iterative toroidal high-pass subtraction + exact rank equalization
 * (Georgiev & Fajardo / Ulichney blue-noise mask method).
 */
function generateBlueNoise64(): Uint8Array {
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
    field[i] = ((rng >>> 0) / 4294967296.0);
    indices[i] = i;
  }

  const mask = N - 1;
  // 6 iterations of separable 5-tap toroidal Gaussian subtraction + uniform rank equalization
  for (let iter = 0; iter < 6; iter++) {
    // Horizontal 5-tap [1, 4, 6, 4, 1] / 16
    for (let y = 0; y < N; y++) {
      const row = y * N;
      for (let x = 0; x < N; x++) {
        const s =
          field[row + ((x - 2) & mask)] +
          4.0 * field[row + ((x - 1) & mask)] +
          6.0 * field[row + x] +
          4.0 * field[row + ((x + 1) & mask)] +
          field[row + ((x + 2) & mask)];
        tmp[row + x] = s * 0.0625;
      }
    }
    // Vertical 5-tap
    for (let y = 0; y < N; y++) {
      const ym2 = ((y - 2) & mask) * N;
      const ym1 = ((y - 1) & mask) * N;
      const y0 = y * N;
      const yp1 = ((y + 1) & mask) * N;
      const yp2 = ((y + 2) & mask) * N;
      for (let x = 0; x < N; x++) {
        blur[y0 + x] =
          (tmp[ym2 + x] +
            4.0 * tmp[ym1 + x] +
            6.0 * tmp[y0 + x] +
            4.0 * tmp[yp1 + x] +
            tmp[yp2 + x]) *
          0.0625;
      }
    }
    // Subtract low-pass frequencies
    for (let i = 0; i < total; i++) {
      field[i] -= blur[i] * 0.92;
    }
    // Rank-equalize back to uniform [0, 1) distribution
    indices.sort((a, b) => field[a] - field[b]);
    const invTotal = 1.0 / total;
    for (let r = 0; r < total; r++) {
      field[indices[r]] = (r + 0.5) * invTotal;
    }
  }

  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    bytes[i] = clamp(Math.floor(field[i] * 256.0), 0, 255);
  }
  return bytes;
}

export class SynapseVisualizerEngine {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Non-blocking (KHR_parallel_shader_compile) program compilation state
  private parallelCompileExt: { COMPLETION_STATUS_KHR: number } | null = null;
  private pendingPrograms: PendingProgram[] = [];
  private sharedVertShader: WebGLShader | null = null;
  private readonly readyListeners = new Set<() => void>();
  private hasSignaledReady = false;

  private config: VisualizerConfig;
  private albumPaletteStops: FiveStopPalette;

  // GPU capabilities
  private usingFloatFbo = false;
  private canFilterFloat = false;
  private simScale = 1.0;

  // Shared GPU resources
  private vao: WebGLVertexArrayObject | null = null;
  private audioUbo: WebGLBuffer | null = null;
  private sceneUbo: WebGLBuffer | null = null;
  private blueNoiseTex: WebGLTexture | null = null;

  // Compiled shader programs
  private progMorphInit: CompiledProgram | null = null;
  private progMorphSim: CompiledProgram | null = null;
  private progMorphRender: CompiledProgram | null = null;

  private progTopoSim: CompiledProgram | null = null;
  private progTopoRender: CompiledProgram | null = null;

  private progFluidInit: CompiledProgram | null = null;
  private progFluidVel: CompiledProgram | null = null;
  private progFluidDiv: CompiledProgram | null = null;
  private progFluidPressure: CompiledProgram | null = null;
  private progFluidGradSub: CompiledProgram | null = null;
  private progFluidDye: CompiledProgram | null = null;
  private progFluidRender: CompiledProgram | null = null;

  private progLatticeRay: CompiledProgram | null = null;
  private progLatticeComp: CompiledProgram | null = null;

  private progCellFeedback: CompiledProgram | null = null;
  private progCellRender: CompiledProgram | null = null;

  private progOpticalPrint: CompiledProgram | null = null;

  // Scene composition targets (current & previous for Bayer dither-dissolve)
  private currSceneFbo: RenderTarget | null = null;
  private prevSceneFbo: RenderTarget | null = null;

  // Per-family simulation targets
  private morphSim: PingPongTarget | null = null;
  private morphInitialized = false;

  private topoSim: PingPongTarget | null = null;
  private topoFirstFrame = true;

  private fluidVel: PingPongTarget | null = null;
  private fluidPressure: PingPongTarget | null = null;
  private fluidDiv: RenderTarget | null = null;
  private fluidDye: PingPongTarget | null = null;
  private fluidInitialized = false;

  private latticeRayFbo: RenderTarget | null = null;

  private cellFeedback: PingPongTarget | null = null;
  private cellFirstFrame = true;

  // Pre-allocated CPU buffers (ZERO allocations inside rAF render loop)
  private readonly latestAudio = new Float32Array(64);
  private readonly interpAudio = new Float32Array(64);
  private readonly sceneUboData = new Float32Array(16);
  private readonly sceneUboResView = new Float32Array(this.sceneUboData.buffer, 0, 4);
  private readonly uploadedSceneBody = new Float32Array(12);

  private readonly currentPaletteLab = new Float32Array(15);
  private readonly targetPaletteLab = new Float32Array(15);
  private readonly currentPaletteSrgb = new Float32Array(15);

  private readonly currentSafeZone = new Float32Array(4);
  private readonly targetSafeZone = new Float32Array(4);

  // Cached WebGL2 pipeline state (skips redundant GL driver calls every frame)
  private activeProgram: WebGLProgram | null = null;
  private activeFbo: WebGLFramebuffer | null = null;
  private activeViewportW = -1;
  private activeViewportH = -1;
  private activeTexUnit = -1;
  private readonly boundTextures: (WebGLTexture | null)[] = [null, null, null, null, null];

  // Album backdrop: the cover printed through the final pass, cross-faded on track change
  private artCurTex: WebGLTexture | null = null;
  private artPrevTex: WebGLTexture | null = null;
  private artSource: TexImageSource | null = null;
  private artSourceVersion = 0;
  private artUploadedVersion = -1;
  private artHas = false;
  private artMix = 1;
  private artAmountTarget = 0;
  private artAmountCur = 0;
  private artLastMs = 0;
  private boundUbo: WebGLBuffer | null = null;
  private uploadedSceneW = -1;
  private uploadedSceneH = -1;
  private sceneBodyDirty = true;
  private paletteUniformsDirty = true;

  // Cached per-program texel uniform dimensions (upload uniform2f only on resize)
  private cachedMorphTexelW = -1;
  private cachedMorphTexelH = -1;
  private cachedFluidVelW = -1;
  private cachedFluidVelH = -1;
  private cachedFluidDyeW = -1;
  private cachedFluidDyeH = -1;
  private cachedLatticeRayW = -1;
  private cachedLatticeRayH = -1;

  // Playback / idle clock state
  private hasExternalAudio = false;
  private lastAudioPushMs = 0;
  private elapsedTimeSec = 0;
  private energyOdometer = 0;
  private isSilentSmooth = 1.0;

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
  private dpr = 1;

  // Telemetry / FPS governor (zero-alloc rolling metrics)
  private fpsAccumTime = 0;
  private fpsFrameCount = 0;
  private currentFps = 60;
  private lastDrawCalls = 0;
  private slowFrameStreakSec = 0;
  private fastFrameStreakSec = 0;

  // Bound event listeners for clean teardown
  private readonly onContextLostBound: (e: Event) => void;
  private readonly onContextRestoredBound: () => void;
  private readonly onVisibilityChangeBound: () => void;
  private readonly tickBound: (nowMs: number) => void;

  constructor(canvas: HTMLCanvasElement, initialConfig?: Partial<VisualizerConfig>) {
    this.canvas = canvas;
    this.config = { ...DEFAULT_CONFIG, ...initialConfig };

    const defaultAlbumStops = VISUALIZER_PALETTES.album_auto.stops;
    this.albumPaletteStops = [
      [...defaultAlbumStops[0]],
      [...defaultAlbumStops[1]],
      [...defaultAlbumStops[2]],
      [...defaultAlbumStops[3]],
      [...defaultAlbumStops[4]],
    ];

    // Seed initial audio frame with deterministic track seed
    this.latestAudio[3] = 42.17;
    this.interpAudio[3] = 42.17;
    this.latestAudio[24] = 120.0;
    this.interpAudio[24] = 120.0;

    // Initialize OKLab palette buffers immediately (no initial black flash)
    const startStops = this.resolvePaletteStops(this.config.palette);
    packPaletteToOklab(startStops, this.targetPaletteLab);
    this.currentPaletteLab.set(this.targetPaletteLab);
    stepPaletteOklab(this.currentPaletteLab, this.targetPaletteLab, this.currentPaletteSrgb, 1.0);

    this.onContextLostBound = (e: Event) => this.handleContextLost(e);
    this.onContextRestoredBound = () => this.handleContextRestored();
    this.onVisibilityChangeBound = () => this.handleVisibilityChange();
    this.tickBound = (nowMs: number) => this.tick(nowMs);

    this.canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChangeBound, false);
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.isDisposed) {
          this.resize();
        }
      });
      this.resizeObserver.observe(this.canvas);
    }

    this.initWebGL();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  public setConfig(partial: Partial<VisualizerConfig>): void {
    const prevFamily = this.config.family;
    const prevPalette = this.config.palette;

    if (partial.pixelScale !== undefined) {
      this.config.pixelScale = clamp(partial.pixelScale, 1.0, 6.0);
    }
    if (partial.ditherMode !== undefined) {
      this.config.ditherMode = partial.ditherMode;
    }
    if (partial.motionIntensity !== undefined) {
      this.config.motionIntensity = clamp(partial.motionIntensity, 0.2, 2.0);
    }
    if (partial.visualDensity !== undefined) {
      this.config.visualDensity = clamp(partial.visualDensity, 0.3, 1.8);
    }
    if (partial.chromaticOffset !== undefined) {
      this.config.chromaticOffset = clamp(partial.chromaticOffset, 0.0, 2.0);
    }
    if (partial.palette !== undefined && partial.palette !== prevPalette) {
      this.config.palette = partial.palette;
      packPaletteToOklab(this.resolvePaletteStops(partial.palette), this.targetPaletteLab);
    }
    if (partial.family !== undefined && partial.family !== prevFamily) {
      this.previousFamily = prevFamily;
      this.config.family = partial.family;
      this.isTransitioning = true;
      this.transitionElapsed = 0;
      this.ensurePrevSceneFbo();
      this.ensureFamilyTargets(partial.family);
    }
  }

  public setAlbumPalette(rgb5: FiveStopPalette): void {
    for (let i = 0; i < 5; i++) {
      this.albumPaletteStops[i][0] = clamp(rgb5[i][0], 0.0, 1.0);
      this.albumPaletteStops[i][1] = clamp(rgb5[i][1], 0.0, 1.0);
      this.albumPaletteStops[i][2] = clamp(rgb5[i][2], 0.0, 1.0);
    }
    if (this.config.palette === 'album_auto') {
      packPaletteToOklab(this.albumPaletteStops, this.targetPaletteLab);
    }
  }

  /** Cover image for the album backdrop (null clears it; fades out). */
  public setAlbumArt(source: TexImageSource | null): void {
    this.artSource = source;
    this.artSourceVersion += 1;
  }

  /** How strongly the cover shows through the visualizer, 0..1. */
  public setAlbumArtAmount(amount: number): void {
    this.artAmountTarget = clamp(amount, 0, 1);
  }

  private createArtTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.activeTexture(gl.TEXTURE0);
    this.activeTexUnit = 0;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    this.boundTextures[0] = tex;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return tex;
  }

  /** Uploads a new cover when one arrives and advances the fade/cross-fade. */
  private updateAlbumArt(gl: WebGL2RenderingContext): void {
    if (!this.artCurTex) this.artCurTex = this.createArtTexture(gl);
    if (!this.artPrevTex) this.artPrevTex = this.createArtTexture(gl);

    if (this.artUploadedVersion !== this.artSourceVersion) {
      this.artUploadedVersion = this.artSourceVersion;
      if (this.artSource) {
        const swap = this.artPrevTex;
        this.artPrevTex = this.artCurTex;
        this.artCurTex = swap;
        gl.activeTexture(gl.TEXTURE0);
        this.activeTexUnit = 0;
        gl.bindTexture(gl.TEXTURE_2D, this.artCurTex);
        this.boundTextures[0] = this.artCurTex;
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.artSource);
          this.artMix = this.artHas ? 0 : 1;
          this.artHas = true;
        } catch {
          this.artHas = false;
        }
      } else {
        this.artHas = false;
      }
    }

    const now = performance.now();
    const dt = this.artLastMs > 0 ? Math.min(0.1, (now - this.artLastMs) / 1000) : 0.016;
    this.artLastMs = now;
    const target = this.artHas ? this.artAmountTarget : 0;
    this.artAmountCur += (target - this.artAmountCur) * (1 - Math.exp(-dt * 2.4));
    if (Math.abs(target - this.artAmountCur) < 1e-3) this.artAmountCur = target;
    if (this.artMix < 1) this.artMix = Math.min(1, this.artMix + dt / 1.4);
  }

  public setSafeZone(
    zone: Partial<VisualizerSafeZone> | [number, number, number, number]
  ): void {
    if (Array.isArray(zone)) {
      this.targetSafeZone[0] = clamp(zone[0], -0.5, 0.5);
      this.targetSafeZone[1] = clamp(zone[1], -0.5, 0.5);
      this.targetSafeZone[2] = clamp(zone[2], 0.0, 0.65);
      this.targetSafeZone[3] = clamp(zone[3], 0.0, 1.0);
      return;
    }
    if (zone.focalOffsetX !== undefined) {
      this.targetSafeZone[0] = clamp(zone.focalOffsetX, -0.5, 0.5);
    }
    if (zone.focalOffsetY !== undefined) {
      this.targetSafeZone[1] = clamp(zone.focalOffsetY, -0.5, 0.5);
    }
    if (zone.railWidth !== undefined) {
      this.targetSafeZone[2] = clamp(zone.railWidth, 0.0, 0.65);
    }
    if (zone.veilStrength !== undefined) {
      this.targetSafeZone[3] = clamp(zone.veilStrength, 0.0, 1.0);
    }
  }

  /**
   * Push a 64-float (256-byte) AudioAnalysisFrame into the engine.
   * Performs zero heap allocations.
   */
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

  private pauseLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resumeLoopIfVisible(): void {
    if (
      !this.isRunning ||
      this.isDisposed ||
      this.contextLost ||
      this.rafId !== null ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      return;
    }
    this.lastFrameMs = performance.now();
    this.rafId = requestAnimationFrame(this.tickBound);
  }

  public resize(): void {
    const gl = this.gl;
    if (!gl || this.contextLost || this.isDisposed) return;

    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    // Layout size (clientWidth) ignores CSS transforms, so the stage's scale-in/out
    // animations never resize the backing store mid-transition.
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.floor(this.canvas.clientWidth || rect.width || 1280));
    const cssH = Math.max(1, Math.floor(this.canvas.clientHeight || rect.height || 720));

    // Cap backing store at 2560x1440 for crispness + locked 60fps on 4K displays
    let targetW = Math.floor(cssW * dpr);
    let targetH = Math.floor(cssH * dpr);
    const maxDim = 2560;
    if (targetW > maxDim || targetH > maxDim) {
      const s = maxDim / Math.max(targetW, targetH);
      targetW = Math.max(1, Math.floor(targetW * s));
      targetH = Math.max(1, Math.floor(targetH * s));
    }

    if (targetW === this.canvasWidth && targetH === this.canvasHeight && dpr === this.dpr && this.currSceneFbo) {
      return;
    }

    this.dpr = dpr;
    this.canvasWidth = targetW;
    this.canvasHeight = targetH;
    this.canvas.width = targetW;
    this.canvas.height = targetH;

    this.rebuildFramebuffers();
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

  public dispose(): void {
    if (this.isDisposed) return;
    this.stop();
    this.isDisposed = true;
    this.readyListeners.clear();

    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChangeBound, false);
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    this.releaseGpuResources();
    this.gl = null;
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
    const extFloat = gl.getExtension('EXT_color_buffer_float');
    const extFloatLinear = gl.getExtension('OES_texture_float_linear');
    this.usingFloatFbo = Boolean(extFloat);
    // RGBA16F linear filtering is core in WebGL2; keep explicit guard for safety
    this.canFilterFloat = this.usingFloatFbo || Boolean(extFloatLinear);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    // Full-screen triangle VAO (empty VAO, procedural gl_VertexID positions — bound ONCE permanently)
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // Allocate std140 UBOs (AudioUniforms: 256B, SceneUniforms: 64B)
    this.audioUbo = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.audioUbo);
    gl.bufferData(gl.UNIFORM_BUFFER, 256, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, AUDIO_UBO_BINDING, this.audioUbo);

    this.sceneUbo = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.sceneUbo);
    gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, SCENE_UBO_BINDING, this.sceneUbo);
    this.boundUbo = this.sceneUbo;

    // Build 64x64 procedural blue-noise texture (R8, REPEAT, NEAREST)
    this.blueNoiseTex = this.createBlueNoiseTexture(gl);

    // Compile all shader programs once (including immutable texture-unit bindings)
    this.compileAllPrograms(gl);

    // Size canvas & build FBOs
    this.resize();
  }

  private invalidateGlStateCache(): void {
    this.activeProgram = null;
    this.activeFbo = null;
    this.activeViewportW = -1;
    this.activeViewportH = -1;
    this.activeTexUnit = -1;
    this.boundTextures.fill(null);
    this.boundUbo = null;
    this.uploadedSceneW = -1;
    this.uploadedSceneH = -1;
    this.sceneBodyDirty = true;
    this.paletteUniformsDirty = true;
    this.cachedMorphTexelW = -1;
    this.cachedMorphTexelH = -1;
    this.cachedFluidVelW = -1;
    this.cachedFluidVelH = -1;
    this.cachedFluidDyeW = -1;
    this.cachedFluidDyeH = -1;
    this.cachedLatticeRayW = -1;
    this.cachedLatticeRayH = -1;
  }

  private createBlueNoiseTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    const data = generateBlueNoise64();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  private createShaderNoWait(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    // NOTE: never query COMPILE_STATUS here: that forces a synchronous driver compile and
    // stalls the main thread (hundreds of ms on ANGLE D3D11) right as the stage fades in.
    gl.compileShader(shader);
    return shader;
  }

  /**
   * Queues every shader program for compilation without blocking. With
   * KHR_parallel_shader_compile the driver compiles/links on worker threads and
   * pollPendingPrograms() finalizes each program once COMPLETION_STATUS_KHR flips.
   */
  private compileAllPrograms(gl: WebGL2RenderingContext): void {
    this.parallelCompileExt = gl.getExtension('KHR_parallel_shader_compile') as
      | { COMPLETION_STATUS_KHR: number }
      | null;

    const vert = this.createShaderNoWait(gl, gl.VERTEX_SHADER, FULLSCREEN_VERT);
    if (!vert) return;
    this.sharedVertShader = vert;

    const queue = (
      label: string,
      fragSource: string,
      uniformNames: string[],
      samplers: [string, number][],
      assign: (prog: CompiledProgram | null) => void
    ) => {
      const frag = this.createShaderNoWait(gl, gl.FRAGMENT_SHADER, fragSource);
      const program = frag ? gl.createProgram() : null;
      if (!frag || !program) {
        if (frag) gl.deleteShader(frag);
        assign(null);
        return;
      }
      gl.attachShader(program, vert);
      gl.attachShader(program, frag);
      gl.linkProgram(program);
      this.pendingPrograms.push({ label, program, frag, uniformNames, samplers, assign });
    };

    queue('MORPH_INIT', MORPHOGENESIS_INIT_FRAG, [], [], (p) => (this.progMorphInit = p));
    queue(
      'MORPH_SIM',
      MORPHOGENESIS_SIM_FRAG,
      ['u_prevState', 'u_simTexel', 'u_substepIdx'],
      [['u_prevState', 0]],
      (p) => (this.progMorphSim = p)
    );
    queue(
      'MORPH_RENDER',
      MORPHOGENESIS_RENDER_FRAG,
      ['u_simTex', 'u_simTexel'],
      [['u_simTex', 0]],
      (p) => (this.progMorphRender = p)
    );
    queue(
      'TOPO_SIM',
      TOPOGRAPHY_SIM_FRAG,
      ['u_prevField', 'u_firstFrame'],
      [['u_prevField', 0]],
      (p) => (this.progTopoSim = p)
    );
    queue(
      'TOPO_RENDER',
      TOPOGRAPHY_RENDER_FRAG,
      ['u_fieldTex'],
      [['u_fieldTex', 0]],
      (p) => (this.progTopoRender = p)
    );
    queue('FLUID_INIT', FLUID_INIT_FRAG, [], [], (p) => (this.progFluidInit = p));
    queue(
      'FLUID_VEL',
      FLUID_VEL_FRAG,
      ['u_velTex', 'u_velTexel'],
      [['u_velTex', 0]],
      (p) => (this.progFluidVel = p)
    );
    queue(
      'FLUID_DIV',
      FLUID_DIV_FRAG,
      ['u_velTex', 'u_velTexel'],
      [['u_velTex', 0]],
      (p) => (this.progFluidDiv = p)
    );
    queue(
      'FLUID_PRESSURE',
      FLUID_PRESSURE_FRAG,
      ['u_pressureTex', 'u_divTex', 'u_velTexel'],
      [
        ['u_pressureTex', 0],
        ['u_divTex', 1],
      ],
      (p) => (this.progFluidPressure = p)
    );
    queue(
      'FLUID_GRADSUB',
      FLUID_GRADSUB_FRAG,
      ['u_velTex', 'u_pressureTex', 'u_velTexel'],
      [
        ['u_velTex', 0],
        ['u_pressureTex', 1],
      ],
      (p) => (this.progFluidGradSub = p)
    );
    queue(
      'FLUID_DYE',
      FLUID_DYE_FRAG,
      ['u_dyeTex', 'u_velTex'],
      [
        ['u_dyeTex', 0],
        ['u_velTex', 1],
      ],
      (p) => (this.progFluidDye = p)
    );
    queue(
      'FLUID_RENDER',
      FLUID_RENDER_FRAG,
      ['u_dyeTex', 'u_velTex', 'u_dyeTexel'],
      [
        ['u_dyeTex', 0],
        ['u_velTex', 1],
      ],
      (p) => (this.progFluidRender = p)
    );
    queue('LATTICE_RAY', LATTICE_RAYMARCH_FRAG, [], [], (p) => (this.progLatticeRay = p));
    queue(
      'LATTICE_COMP',
      LATTICE_COMPOSITE_FRAG,
      ['u_raymarchTex', 'u_rayTexel'],
      [['u_raymarchTex', 0]],
      (p) => (this.progLatticeComp = p)
    );
    queue(
      'CELL_FEEDBACK',
      CELLULAR_FEEDBACK_FRAG,
      ['u_prevFeedback', 'u_firstFrame'],
      [['u_prevFeedback', 0]],
      (p) => (this.progCellFeedback = p)
    );
    queue(
      'CELL_RENDER',
      CELLULAR_RENDER_FRAG,
      ['u_feedbackTex'],
      [['u_feedbackTex', 0]],
      (p) => (this.progCellRender = p)
    );
    queue(
      'OPTICAL_PRINT',
      OPTICAL_PRINT_FRAG,
      ['u_sceneTex', 'u_prevTex', 'u_blueNoiseTex', 'u_palette', 'u_paletteLab', 'u_art'],
      [
        ['u_sceneTex', 0],
        ['u_prevTex', 1],
        ['u_blueNoiseTex', 2],
        ['u_artTex', 3],
        ['u_artPrevTex', 4],
      ],
      (p) => (this.progOpticalPrint = p)
    );
  }

  /**
   * Finalizes programs whose parallel compile has completed. Without the KHR extension,
   * a few programs are finalized per frame so the unavoidable sync stalls are spread out
   * instead of landing in a single long frame.
   */
  private pollPendingPrograms(gl: WebGL2RenderingContext): void {
    const ext = this.parallelCompileExt;
    let syncBudget = 3;
    for (let i = this.pendingPrograms.length - 1; i >= 0; i--) {
      const pending = this.pendingPrograms[i];
      if (ext) {
        if (!gl.getProgramParameter(pending.program, ext.COMPLETION_STATUS_KHR)) continue;
      } else if (syncBudget-- <= 0) {
        break;
      }
      this.pendingPrograms.splice(i, 1);
      pending.assign(this.finalizeProgram(gl, pending));
    }
    if (this.pendingPrograms.length === 0 && this.sharedVertShader) {
      gl.deleteShader(this.sharedVertShader);
      this.sharedVertShader = null;
    }
  }

  private finalizeProgram(gl: WebGL2RenderingContext, pending: PendingProgram): CompiledProgram | null {
    const { program, frag, label, uniformNames, samplers } = pending;

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const fragLog = gl.getShaderInfoLog(frag);
      const vertLog = this.sharedVertShader ? gl.getShaderInfoLog(this.sharedVertShader) : null;
      const linkLog = gl.getProgramInfoLog(program);
      console.error(
        `[SYNAPSE Shader Program Error: ${label}]\n${fragLog || ''}${vertLog ? `\n[vert] ${vertLog}` : ''}${linkLog ? `\n[link] ${linkLog}` : ''}`
      );
      gl.deleteShader(frag);
      gl.deleteProgram(program);
      return null;
    }
    gl.deleteShader(frag);

    // Bind UBO blocks safely (ignore INVALID_INDEX when a pass doesn't reference a block)
    const audioBlock = gl.getUniformBlockIndex(program, 'AudioUniforms');
    if (audioBlock !== gl.INVALID_INDEX) {
      gl.uniformBlockBinding(program, audioBlock, AUDIO_UBO_BINDING);
    }
    const sceneBlock = gl.getUniformBlockIndex(program, 'SceneUniforms');
    if (sceneBlock !== gl.INVALID_INDEX) {
      gl.uniformBlockBinding(program, sceneBlock, SCENE_UBO_BINDING);
    }

    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (let i = 0; i < uniformNames.length; i++) {
      const name = uniformNames[i];
      uniforms[name] =
        gl.getUniformLocation(program, name) ??
        gl.getUniformLocation(program, `${name}[0]`);
    }

    // Bind fixed sampler texture-unit uniforms ONCE (persists for program lifetime)
    if (samplers.length > 0) {
      gl.useProgram(program);
      this.activeProgram = program;
      for (let i = 0; i < samplers.length; i++) {
        const loc = uniforms[samplers[i][0]];
        if (loc !== null && loc !== undefined) {
          gl.uniform1i(loc, samplers[i][1]);
        }
      }
    }

    return { program, uniforms };
  }

  /** True once every shader program has finished compiling and the first frame has been drawn. */
  public isReady(): boolean {
    return this.hasSignaledReady;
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

  private discardPendingPrograms(gl: WebGL2RenderingContext | null): void {
    if (gl) {
      for (const pending of this.pendingPrograms) {
        gl.deleteShader(pending.frag);
        gl.deleteProgram(pending.program);
      }
      if (this.sharedVertShader) gl.deleteShader(this.sharedVertShader);
    }
    this.pendingPrograms.length = 0;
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

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) {
      if (tex) gl.deleteTexture(tex);
      if (fbo) gl.deleteFramebuffer(fbo);
      return null;
    }

    const internalFormat = this.usingFloatFbo ? gl.RGBA16F : gl.RGBA8;
    const type = this.usingFloatFbo ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    const filter = this.usingFloatFbo && !this.canFilterFloat ? gl.NEAREST : gl.LINEAR;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapMode);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapMode);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      // Fallback to RGBA8 if RGBA16F FBO attachment was rejected by driver
      if (this.usingFloatFbo) {
        this.usingFloatFbo = false;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error('[SYNAPSE Visualizer] Incomplete FBO status:', status);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(tex);
        return null;
      }
    }

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    // Sync state cache after direct GL setup mutations
    this.activeFbo = null;
    this.activeViewportW = w;
    this.activeViewportH = h;
    if (this.activeTexUnit >= 0 && this.activeTexUnit < this.boundTextures.length) {
      this.boundTextures[this.activeTexUnit] = null;
    } else {
      this.boundTextures[0] = null;
    }
    return { fbo, tex, width: w, height: h };
  }

  private createPingPong(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    wrapMode: number = gl.CLAMP_TO_EDGE
  ): PingPongTarget | null {
    const a = this.createRenderTarget(gl, width, height, wrapMode);
    const b = this.createRenderTarget(gl, width, height, wrapMode);
    if (!a || !b) {
      disposeTarget(gl, a);
      disposeTarget(gl, b);
      return null;
    }
    return new PingPongTarget(a, b);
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
    this.prevSceneFbo = this.createRenderTarget(
      gl,
      this.currSceneFbo.width,
      this.currSceneFbo.height
    );
  }

  private rebuildFramebuffers(): void {
    const gl = this.gl;
    if (!gl) return;

    this.disposeFramebuffers(gl);

    // Scene output target (capped at 1920x1080 for locked 60-144fps on 4K displays)
    // prevSceneFbo is lazily allocated ONLY when a family transition starts (saves ~16.6MB VRAM steady-state)
    const [sceneW, sceneH] = this.computeScaledSize(1920, 1080, 1.0 / this.simScale);
    this.currSceneFbo = this.createRenderTarget(gl, sceneW, sceneH);
    if (this.isTransitioning && this.previousFamily) {
      this.prevSceneFbo = this.createRenderTarget(gl, sceneW, sceneH);
    }

    // Ensure active (and transitioning) family buffers exist immediately
    this.ensureFamilyTargets(this.config.family);
    if (this.isTransitioning && this.previousFamily) {
      this.ensureFamilyTargets(this.previousFamily);
    }
  }

  private ensureFamilyTargets(family: VisualizerFamily): void {
    const gl = this.gl;
    if (!gl || this.contextLost) return;

    switch (family) {
      case 'morphogenesis': {
        if (!this.morphSim) {
          const [w, h] = this.computeScaledSize(512, 288, 0.5);
          this.morphSim = this.createPingPong(gl, w, h, gl.REPEAT);
          this.morphInitialized = false;
          this.cachedMorphTexelW = -1;
          this.cachedMorphTexelH = -1;
        }
        break;
      }
      case 'topography': {
        if (!this.topoSim) {
          const [w, h] = this.computeScaledSize(720, 405, 0.45);
          this.topoSim = this.createPingPong(gl, w, h, gl.CLAMP_TO_EDGE);
          this.topoFirstFrame = true;
        }
        break;
      }
      case 'synaptic_fluid': {
        if (!this.fluidVel || !this.fluidPressure || !this.fluidDiv || !this.fluidDye) {
          // Tuned for silky 120-144fps while preserving sharp vortices & glowing infrared plumes
          const [vw, vh] = this.computeScaledSize(224, 126, 0.22);
          const [dw, dh] = this.computeScaledSize(768, 432, 0.50);
          this.fluidVel = this.createPingPong(gl, vw, vh, gl.CLAMP_TO_EDGE);
          this.fluidPressure = this.createPingPong(gl, vw, vh, gl.CLAMP_TO_EDGE);
          this.fluidDiv = this.createRenderTarget(gl, vw, vh, gl.CLAMP_TO_EDGE);
          this.fluidDye = this.createPingPong(gl, dw, dh, gl.CLAMP_TO_EDGE);
          this.fluidInitialized = false;
          this.cachedFluidVelW = -1;
          this.cachedFluidVelH = -1;
          this.cachedFluidDyeW = -1;
          this.cachedFluidDyeH = -1;
        }
        break;
      }
      case 'hyperbolic_lattice': {
        if (!this.latticeRayFbo) {
          const [w, h] = this.computeScaledSize(960, 540, 0.55);
          this.latticeRayFbo = this.createRenderTarget(gl, w, h, gl.CLAMP_TO_EDGE);
          this.cachedLatticeRayW = -1;
          this.cachedLatticeRayH = -1;
        }
        break;
      }
      case 'cellular_strata': {
        if (!this.cellFeedback) {
          const [w, h] = this.computeScaledSize(960, 540, 0.65);
          this.cellFeedback = this.createPingPong(gl, w, h, gl.CLAMP_TO_EDGE);
          this.cellFirstFrame = true;
        }
        break;
      }
    }
  }

  private disposeFramebuffers(gl: WebGL2RenderingContext): void {
    disposeTarget(gl, this.currSceneFbo);
    disposeTarget(gl, this.prevSceneFbo);
    this.currSceneFbo = null;
    this.prevSceneFbo = null;

    if (this.morphSim) {
      this.morphSim.dispose(gl);
      this.morphSim = null;
      this.morphInitialized = false;
    }
    if (this.topoSim) {
      this.topoSim.dispose(gl);
      this.topoSim = null;
      this.topoFirstFrame = true;
    }
    if (this.fluidVel) {
      this.fluidVel.dispose(gl);
      this.fluidVel = null;
    }
    if (this.fluidPressure) {
      this.fluidPressure.dispose(gl);
      this.fluidPressure = null;
    }
    disposeTarget(gl, this.fluidDiv);
    this.fluidDiv = null;
    if (this.fluidDye) {
      this.fluidDye.dispose(gl);
      this.fluidDye = null;
    }
    this.fluidInitialized = false;

    disposeTarget(gl, this.latticeRayFbo);
    this.latticeRayFbo = null;

    if (this.cellFeedback) {
      this.cellFeedback.dispose(gl);
      this.cellFeedback = null;
      this.cellFirstFrame = true;
    }
  }

  private releaseGpuResources(): void {
    const gl = this.gl;
    if (!gl) return;

    this.disposeFramebuffers(gl);
    this.discardPendingPrograms(gl);

    const programs: (CompiledProgram | null)[] = [
      this.progMorphInit,
      this.progMorphSim,
      this.progMorphRender,
      this.progTopoSim,
      this.progTopoRender,
      this.progFluidInit,
      this.progFluidVel,
      this.progFluidDiv,
      this.progFluidPressure,
      this.progFluidGradSub,
      this.progFluidDye,
      this.progFluidRender,
      this.progLatticeRay,
      this.progLatticeComp,
      this.progCellFeedback,
      this.progCellRender,
      this.progOpticalPrint,
    ];
    for (let i = 0; i < programs.length; i++) {
      const p = programs[i];
      if (p) gl.deleteProgram(p.program);
    }
    this.progMorphInit = null;
    this.progMorphSim = null;
    this.progMorphRender = null;
    this.progTopoSim = null;
    this.progTopoRender = null;
    this.progFluidInit = null;
    this.progFluidVel = null;
    this.progFluidDiv = null;
    this.progFluidPressure = null;
    this.progFluidGradSub = null;
    this.progFluidDye = null;
    this.progFluidRender = null;
    this.progLatticeRay = null;
    this.progLatticeComp = null;
    this.progCellFeedback = null;
    this.progCellRender = null;
    this.progOpticalPrint = null;

    if (this.blueNoiseTex) {
      gl.deleteTexture(this.blueNoiseTex);
      this.blueNoiseTex = null;
    }
    if (this.artCurTex) gl.deleteTexture(this.artCurTex);
    if (this.artPrevTex) gl.deleteTexture(this.artPrevTex);
    this.artCurTex = null;
    this.artPrevTex = null;
    this.artUploadedVersion = -1;
    this.artHas = false;
    if (this.audioUbo) {
      gl.deleteBuffer(this.audioUbo);
      this.audioUbo = null;
    }
    if (this.sceneUbo) {
      gl.deleteBuffer(this.sceneUbo);
      this.sceneUbo = null;
    }
    if (this.vao) {
      gl.deleteVertexArray(this.vao);
      this.vao = null;
    }
  }

  // -------------------------------------------------------------------------
  // Context Loss & Occlusion Handlers
  // -------------------------------------------------------------------------

  private handleContextLost(e: Event): void {
    e.preventDefault();
    this.contextLost = true;
    this.pauseLoop();
    this.invalidateGlStateCache();

    // Null all dead GPU resource pointers (never call gl.delete* on a lost context)
    // so handleContextRestored() -> initWebGL() -> resize() always rebuilds FBOs cleanly.
    this.currSceneFbo = null;
    this.prevSceneFbo = null;
    this.discardPendingPrograms(null);

    this.morphSim = null;
    this.morphInitialized = false;
    this.topoSim = null;
    this.topoFirstFrame = true;
    this.fluidVel = null;
    this.fluidPressure = null;
    this.fluidDiv = null;
    this.fluidDye = null;
    this.fluidInitialized = false;
    this.latticeRayFbo = null;
    this.cellFeedback = null;
    this.cellFirstFrame = true;

    this.progMorphInit = null;
    this.progMorphSim = null;
    this.progMorphRender = null;
    this.progTopoSim = null;
    this.progTopoRender = null;
    this.progFluidInit = null;
    this.progFluidVel = null;
    this.progFluidDiv = null;
    this.progFluidPressure = null;
    this.progFluidGradSub = null;
    this.progFluidDye = null;
    this.progFluidRender = null;
    this.progLatticeRay = null;
    this.progLatticeComp = null;
    this.progCellFeedback = null;
    this.progCellRender = null;
    this.progOpticalPrint = null;

    this.blueNoiseTex = null;
    this.artCurTex = null;
    this.artPrevTex = null;
    this.artUploadedVersion = -1;
    this.artHas = false;
    this.audioUbo = null;
    this.sceneUbo = null;
    this.vao = null;
  }

  private handleContextRestored(): void {
    if (this.isDisposed) return;
    this.contextLost = false;
    this.initWebGL();
    this.resumeLoopIfVisible();
  }

  private handleVisibilityChange(): void {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      this.pauseLoop();
    } else {
      this.resumeLoopIfVisible();
    }
  }

  private resolvePaletteStops(paletteId: VisualizerPalette): FiveStopPalette {
    if (paletteId === 'album_auto') {
      return this.albumPaletteStops;
    }
    return VISUALIZER_PALETTES[paletteId].stops;
  }

  // -------------------------------------------------------------------------
  // Render Loop (ZERO per-frame JS heap allocations)
  // -------------------------------------------------------------------------

  private tick(nowMs: number): void {
    this.rafId = null;
    if (!this.isRunning || this.isDisposed) return;

    // Halt rAF completely when window/tab is hidden or WebGL context is lost (0% CPU/GPU)
    if (
      this.contextLost ||
      !this.gl ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      return;
    }

    this.rafId = requestAnimationFrame(this.tickBound);

    const rawDt = (nowMs - this.lastFrameMs) * 0.001;
    this.lastFrameMs = nowMs;
    const dt = clamp(rawDt > 0 ? rawDt : 0.01667, 0.001, 0.05);

    if (this.pendingPrograms.length > 0) {
      this.pollPendingPrograms(this.gl);
      if (this.pendingPrograms.length > 0) {
        // Shaders still compiling off-thread: keep the main thread free, draw nothing yet
        return;
      }
    }

    this.updateGovernor(rawDt, dt);
    this.updateAudioAndState(nowMs, dt);
    this.renderFrame();

    if (!this.hasSignaledReady && this.progOpticalPrint) {
      this.hasSignaledReady = true;
      const listeners = Array.from(this.readyListeners);
      this.readyListeners.clear();
      for (const fn of listeners) fn();
    }
  }

  private updateGovernor(rawDt: number, dt: number): void {
    this.fpsAccumTime += dt;
    this.fpsFrameCount++;
    if (this.fpsAccumTime >= 0.5) {
      this.currentFps = this.fpsFrameCount / this.fpsAccumTime;
      this.fpsAccumTime = 0;
      this.fpsFrameCount = 0;
    }

    // Dynamic frame-time governor: keep iGPUs locked to 60fps smoothly
    if (rawDt > 0.0195 && rawDt < 0.1) {
      this.slowFrameStreakSec += dt;
      this.fastFrameStreakSec = 0;
      if (this.slowFrameStreakSec > 2.0 && this.simScale > 0.65) {
        this.simScale = this.simScale > 0.85 ? 0.8 : 0.65;
        this.slowFrameStreakSec = 0;
        this.rebuildFramebuffers();
      }
    } else if (rawDt < 0.013) {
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

    // Detect whether real-time audio frames are actively arriving
    const audioFresh = this.hasExternalAudio && nowMs - this.lastAudioPushMs < 450;
    const silentTarget = audioFresh && this.latestAudio[4] > 0.004 ? 0.0 : 1.0;
    const silentDiff = silentTarget - this.isSilentSmooth;
    if (silentDiff !== 0) {
      if (Math.abs(silentDiff) <= 1e-4) {
        this.isSilentSmooth = silentTarget;
      } else {
        this.isSilentSmooth += silentDiff * (1.0 - Math.exp(-dt * 4.0));
      }
    }

    if (audioFresh) {
      // Critically-damped high-refresh interpolation (silky at 120Hz/144Hz/240Hz, branch-free loops)
      const alpha = 1.0 - Math.exp(-dt * 36.0);
      const src = this.latestAudio;
      const dst = this.interpAudio;
      // Never lerp monotonic clocks, track seed, or wrapped sawtooth phases
      dst[0] = src[0];
      // Always feed accurate local display dt_sec so PDE/fluid steps stay frame-rate independent
      dst[1] = dt;
      dst[2] = src[2];
      dst[3] = src[3];
      for (let i = 4; i < 25; i++) {
        dst[i] += (src[i] - dst[i]) * alpha;
      }
      dst[25] = src[25];
      dst[26] = src[26];
      for (let i = 27; i < 64; i++) {
        dst[i] += (src[i] - dst[i]) * alpha;
      }
    } else {
      // Tranquil ambient breathing synthesis when paused or awaiting audio stream
      const decay = Math.exp(-dt * 3.5);
      for (let i = 4; i < 64; i++) {
        this.interpAudio[i] *= decay;
      }
      const t = this.elapsedTimeSec;
      this.energyOdometer += dt * 0.16;

      this.interpAudio[0] = t;
      this.interpAudio[1] = dt;
      this.interpAudio[2] = (t / 240.0) % 1.0;
      this.interpAudio[4] = 0.08 + 0.04 * Math.sin(t * 0.7);  // env_fast
      this.interpAudio[5] = 0.10 + 0.05 * Math.sin(t * 0.45); // env_med
      this.interpAudio[6] = 0.14 + 0.06 * Math.sin(t * 0.21); // section_energy
      this.interpAudio[7] = 0.35;                             // crest_factor
      this.interpAudio[14] = 0.24 + 0.10 * Math.sin(t * 0.31); // harmonic_sustain
      this.interpAudio[20] = 0.32 + 0.10 * Math.sin(t * 0.19); // spectral_centroid
      this.interpAudio[21] = 0.40;                             // spectral_rolloff
      this.interpAudio[22] = 0.18;                             // spectral_flatness
      this.interpAudio[23] = 0.35;                             // stereo_width
      this.interpAudio[24] = 108.0;                            // bpm
      this.interpAudio[25] = (t * 0.45) % 1.0;                 // beat_phase
      this.interpAudio[26] = (t * 0.1125) % 1.0;               // bar_phase
      this.interpAudio[27] = 0.0;                              // beat_confidence (beatless idle)
      this.interpAudio[28] = Math.sin(t * 0.13);               // macro_a
      this.interpAudio[29] = Math.cos(t * 0.091);              // macro_b
      this.interpAudio[30] = Math.sin(t * 0.067 + 1.2);        // macro_c
      this.interpAudio[31] = this.energyOdometer;              // energy_odometer

      // Gentle ambient Bark harmonic contour
      for (let b = 0; b < 32; b++) {
        const u = b / 31.0;
        this.interpAudio[32 + b] =
          0.12 * (0.5 + 0.5 * Math.sin(u * 5.0 + t * 0.35)) * (1.0 - u * 0.45);
      }
    }

    // Smooth OKLab palette interpolation (1.8s perceptual crossfade, skips pow + GL upload once converged)
    const palAlpha = 1.0 - Math.exp(-dt * 4.5);
    if (
      stepPaletteOklab(
        this.currentPaletteLab,
        this.targetPaletteLab,
        this.currentPaletteSrgb,
        palAlpha
      )
    ) {
      this.paletteUniformsDirty = true;
    }

    // Smooth focal safe-zone glide (lyrics toggle, snaps once settled so SceneUBO stays clean)
    const zoneAlpha = 1.0 - Math.exp(-dt * 6.5);
    for (let i = 0; i < 4; i++) {
      const diff = this.targetSafeZone[i] - this.currentSafeZone[i];
      if (diff !== 0) {
        if (Math.abs(diff) <= 1e-4) {
          this.currentSafeZone[i] = this.targetSafeZone[i];
        } else {
          this.currentSafeZone[i] += diff * zoneAlpha;
        }
      }
    }

    // Advance 700ms Bayer dither-dissolve family transition
    if (this.isTransitioning) {
      this.transitionElapsed += dt;
      if (this.transitionElapsed >= TRANSITION_DURATION_SEC) {
        this.isTransitioning = false;
        this.previousFamily = null;
        this.transitionElapsed = TRANSITION_DURATION_SEC;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Low-Level State-Cached Draw Helpers (Strict ANGLE D3D11 Hazard Prevention)
  // -------------------------------------------------------------------------

  private useProgram(gl: WebGL2RenderingContext, program: WebGLProgram): void {
    if (this.activeProgram !== program) {
      gl.useProgram(program);
      this.activeProgram = program;
    }
  }

  private bindTexture(
    gl: WebGL2RenderingContext,
    unit: 0 | 1 | 2 | 3 | 4,
    tex: WebGLTexture | null
  ): void {
    if (this.boundTextures[unit] === tex) return;
    if (this.activeTexUnit !== unit) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      this.activeTexUnit = unit;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    this.boundTextures[unit] = tex;
  }

  private bindUniformBuffer(gl: WebGL2RenderingContext, buf: WebGLBuffer | null): void {
    if (this.boundUbo !== buf) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
      this.boundUbo = buf;
    }
  }

  private prepareFrameSceneUboBody(): void {
    const d = this.sceneUboData;
    d[4] = this.currentSafeZone[0];
    d[5] = this.currentSafeZone[1];
    d[6] = this.currentSafeZone[2];
    d[7] = this.currentSafeZone[3];

    d[8] = this.isTransitioning
      ? clamp(this.transitionElapsed / TRANSITION_DURATION_SEC, 0.0, 1.0)
      : 1.0;
    d[9] = this.config.visualDensity;
    d[10] = this.config.motionIntensity;
    d[11] = this.isSilentSmooth;

    d[12] = this.config.pixelScale;
    d[13] = this.config.chromaticOffset;
    d[14] = ditherModeToFloat(this.config.ditherMode);
    d[15] = this.dpr;

    if (!this.sceneBodyDirty) {
      const prev = this.uploadedSceneBody;
      for (let i = 0; i < 12; i++) {
        if (d[4 + i] !== prev[i]) {
          this.sceneBodyDirty = true;
          break;
        }
      }
    }
  }

  private uploadSceneUbo(gl: WebGL2RenderingContext, width: number, height: number): void {
    const resChanged = width !== this.uploadedSceneW || height !== this.uploadedSceneH;
    if (!this.sceneBodyDirty && !resChanged) {
      return;
    }

    const d = this.sceneUboData;
    if (resChanged) {
      d[0] = width;
      d[1] = height;
      d[2] = 1.0 / Math.max(1, width);
      d[3] = 1.0 / Math.max(1, height);
      this.uploadedSceneW = width;
      this.uploadedSceneH = height;
    }

    this.bindUniformBuffer(gl, this.sceneUbo);
    if (this.sceneBodyDirty) {
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, d);
      const prev = this.uploadedSceneBody;
      for (let i = 0; i < 12; i++) {
        prev[i] = d[4 + i];
      }
      this.sceneBodyDirty = false;
    } else {
      // Only u_resolution (first 16 bytes) changed between passes — partial upload!
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.sceneUboResView);
    }
  }

  private drawFullscreenPass(
    gl: WebGL2RenderingContext,
    target: RenderTarget | null,
    prog: CompiledProgram | null
  ): void {
    if (!prog) return;
    const w = target ? target.width : this.canvasWidth;
    const h = target ? target.height : this.canvasHeight;
    const fbo = target ? target.fbo : null;

    // Targeted ANGLE D3D11 SRV/RTV hazard prevention: unbind ONLY a texture slot if it holds target.tex
    if (target) {
      const targetTex = target.tex;
      if (this.boundTextures[0] === targetTex) this.bindTexture(gl, 0, null);
      if (this.boundTextures[1] === targetTex) this.bindTexture(gl, 1, null);
      if (this.boundTextures[2] === targetTex) this.bindTexture(gl, 2, null);
    }

    if (this.activeFbo !== fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      this.activeFbo = fbo;
    }
    if (this.activeViewportW !== w || this.activeViewportH !== h) {
      gl.viewport(0, 0, w, h);
      this.activeViewportW = w;
      this.activeViewportH = h;
    }
    this.uploadSceneUbo(gl, w, h);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.lastDrawCalls++;
  }

  // -------------------------------------------------------------------------
  // Family Renderers
  // -------------------------------------------------------------------------

  private renderFamilyToTarget(
    gl: WebGL2RenderingContext,
    family: VisualizerFamily,
    outTarget: RenderTarget
  ): void {
    this.ensureFamilyTargets(family);
    switch (family) {
      case 'morphogenesis':
        this.renderMorphogenesis(gl, outTarget);
        break;
      case 'topography':
        this.renderTopography(gl, outTarget);
        break;
      case 'synaptic_fluid':
        this.renderSynapticFluid(gl, outTarget);
        break;
      case 'hyperbolic_lattice':
        this.renderHyperbolicLattice(gl, outTarget);
        break;
      case 'cellular_strata':
        this.renderCellularStrata(gl, outTarget);
        break;
    }
  }

  private renderMorphogenesis(gl: WebGL2RenderingContext, outTarget: RenderTarget): void {
    const sim = this.morphSim;
    if (!sim || !this.progMorphInit || !this.progMorphSim || !this.progMorphRender) return;

    const simW = sim.read.width;
    const simH = sim.read.height;
    const texelDirty = simW !== this.cachedMorphTexelW || simH !== this.cachedMorphTexelH;
    const tx = 1.0 / simW;
    const ty = 1.0 / simH;

    if (!this.morphInitialized) {
      this.useProgram(gl, this.progMorphInit.program);
      this.drawFullscreenPass(gl, sim.read, this.progMorphInit);

      // One-shot 144-substep PDE warmup so frame #1 settles into deeply evolved Turing coral & labyrinths
      this.useProgram(gl, this.progMorphSim.program);
      gl.uniform2f(this.progMorphSim.uniforms.u_simTexel, tx, ty);
      gl.uniform1f(this.progMorphSim.uniforms.u_substepIdx, 1.0);
      for (let w = 0; w < 144; w++) {
        this.bindTexture(gl, 0, sim.read.tex);
        this.drawFullscreenPass(gl, sim.write, this.progMorphSim);
        sim.swap();
      }
      this.morphInitialized = true;
    }

    // 4 substeps (reduced to 3 if governor steps down) for organic fluid PDE growth
    const substeps = this.simScale < 0.75 ? 3 : 4;

    this.useProgram(gl, this.progMorphSim.program);
    if (texelDirty) {
      gl.uniform2f(this.progMorphSim.uniforms.u_simTexel, tx, ty);
    }

    for (let s = 0; s < substeps; s++) {
      gl.uniform1f(this.progMorphSim.uniforms.u_substepIdx, s);
      this.bindTexture(gl, 0, sim.read.tex);
      this.drawFullscreenPass(gl, sim.write, this.progMorphSim);
      sim.swap();
    }

    this.useProgram(gl, this.progMorphRender.program);
    if (texelDirty) {
      gl.uniform2f(this.progMorphRender.uniforms.u_simTexel, tx, ty);
      this.cachedMorphTexelW = simW;
      this.cachedMorphTexelH = simH;
    }
    this.bindTexture(gl, 0, sim.read.tex);
    this.drawFullscreenPass(gl, outTarget, this.progMorphRender);
  }

  private renderTopography(gl: WebGL2RenderingContext, outTarget: RenderTarget): void {
    const sim = this.topoSim;
    if (!sim || !this.progTopoSim || !this.progTopoRender) return;

    this.useProgram(gl, this.progTopoSim.program);
    gl.uniform1f(this.progTopoSim.uniforms.u_firstFrame, this.topoFirstFrame ? 1.0 : 0.0);
    this.bindTexture(gl, 0, sim.read.tex);
    this.drawFullscreenPass(gl, sim.write, this.progTopoSim);
    sim.swap();
    this.topoFirstFrame = false;

    this.useProgram(gl, this.progTopoRender.program);
    this.bindTexture(gl, 0, sim.read.tex);
    this.drawFullscreenPass(gl, outTarget, this.progTopoRender);
  }

  private renderSynapticFluid(gl: WebGL2RenderingContext, outTarget: RenderTarget): void {
    const vel = this.fluidVel;
    const pressure = this.fluidPressure;
    const div = this.fluidDiv;
    const dye = this.fluidDye;
    if (
      !vel ||
      !pressure ||
      !div ||
      !dye ||
      !this.progFluidInit ||
      !this.progFluidVel ||
      !this.progFluidDiv ||
      !this.progFluidPressure ||
      !this.progFluidGradSub ||
      !this.progFluidDye ||
      !this.progFluidRender
    ) {
      return;
    }

    if (!this.fluidInitialized) {
      this.useProgram(gl, this.progFluidInit.program);
      this.drawFullscreenPass(gl, dye.read, this.progFluidInit);
      this.fluidInitialized = true;
    }

    const velW = vel.read.width;
    const velH = vel.read.height;
    const velTexelDirty = velW !== this.cachedFluidVelW || velH !== this.cachedFluidVelH;
    const vtx = 1.0 / velW;
    const vty = 1.0 / velH;

    // 1. Velocity self-advection + vorticity confinement + audio vortex jets
    this.useProgram(gl, this.progFluidVel.program);
    if (velTexelDirty) gl.uniform2f(this.progFluidVel.uniforms.u_velTexel, vtx, vty);
    this.bindTexture(gl, 0, vel.read.tex);
    this.drawFullscreenPass(gl, vel.write, this.progFluidVel);
    vel.swap();

    // 2. Divergence
    this.useProgram(gl, this.progFluidDiv.program);
    if (velTexelDirty) gl.uniform2f(this.progFluidDiv.uniforms.u_velTexel, vtx, vty);
    this.bindTexture(gl, 0, vel.read.tex);
    this.drawFullscreenPass(gl, div, this.progFluidDiv);

    // 3. Warm-started Pressure Jacobi iterations (6 steps normal, 4 on low-scale; div stays bound on TEXTURE1!)
    const jacobiSteps = this.simScale < 0.75 ? 4 : 6;
    this.useProgram(gl, this.progFluidPressure.program);
    if (velTexelDirty) gl.uniform2f(this.progFluidPressure.uniforms.u_velTexel, vtx, vty);
    this.bindTexture(gl, 1, div.tex);
    for (let i = 0; i < jacobiSteps; i++) {
      this.bindTexture(gl, 0, pressure.read.tex);
      this.drawFullscreenPass(gl, pressure.write, this.progFluidPressure);
      pressure.swap();
    }

    // 4. Gradient subtract (incompressible divergence-free projection)
    this.useProgram(gl, this.progFluidGradSub.program);
    if (velTexelDirty) {
      gl.uniform2f(this.progFluidGradSub.uniforms.u_velTexel, vtx, vty);
      this.cachedFluidVelW = velW;
      this.cachedFluidVelH = velH;
    }
    this.bindTexture(gl, 0, vel.read.tex);
    this.bindTexture(gl, 1, pressure.read.tex);
    this.drawFullscreenPass(gl, vel.write, this.progFluidGradSub);
    vel.swap();

    // 5. Chromatic split risograph ink-bleed advection
    this.useProgram(gl, this.progFluidDye.program);
    this.bindTexture(gl, 0, dye.read.tex);
    this.bindTexture(gl, 1, vel.read.tex);
    this.drawFullscreenPass(gl, dye.write, this.progFluidDye);
    dye.swap();

    // 6. Composite fluid pigment + capillary edges to scene target (vel.read.tex stays bound on TEXTURE1!)
    this.useProgram(gl, this.progFluidRender.program);
    const dyeW = dye.read.width;
    const dyeH = dye.read.height;
    if (dyeW !== this.cachedFluidDyeW || dyeH !== this.cachedFluidDyeH) {
      gl.uniform2f(this.progFluidRender.uniforms.u_dyeTexel, 1.0 / dyeW, 1.0 / dyeH);
      this.cachedFluidDyeW = dyeW;
      this.cachedFluidDyeH = dyeH;
    }
    this.bindTexture(gl, 0, dye.read.tex);
    this.bindTexture(gl, 1, vel.read.tex);
    this.drawFullscreenPass(gl, outTarget, this.progFluidRender);
  }

  private renderHyperbolicLattice(gl: WebGL2RenderingContext, outTarget: RenderTarget): void {
    const rayFbo = this.latticeRayFbo;
    if (!rayFbo || !this.progLatticeRay || !this.progLatticeComp) return;

    this.useProgram(gl, this.progLatticeRay.program);
    this.drawFullscreenPass(gl, rayFbo, this.progLatticeRay);

    this.useProgram(gl, this.progLatticeComp.program);
    if (rayFbo.width !== this.cachedLatticeRayW || rayFbo.height !== this.cachedLatticeRayH) {
      gl.uniform2f(
        this.progLatticeComp.uniforms.u_rayTexel,
        1.0 / rayFbo.width,
        1.0 / rayFbo.height
      );
      this.cachedLatticeRayW = rayFbo.width;
      this.cachedLatticeRayH = rayFbo.height;
    }
    this.bindTexture(gl, 0, rayFbo.tex);
    this.drawFullscreenPass(gl, outTarget, this.progLatticeComp);
  }

  private renderCellularStrata(gl: WebGL2RenderingContext, outTarget: RenderTarget): void {
    const fb = this.cellFeedback;
    if (!fb || !this.progCellFeedback || !this.progCellRender) return;

    this.useProgram(gl, this.progCellFeedback.program);
    gl.uniform1f(this.progCellFeedback.uniforms.u_firstFrame, this.cellFirstFrame ? 1.0 : 0.0);
    this.bindTexture(gl, 0, fb.read.tex);
    this.drawFullscreenPass(gl, fb.write, this.progCellFeedback);
    fb.swap();
    this.cellFirstFrame = false;

    this.useProgram(gl, this.progCellRender.program);
    this.bindTexture(gl, 0, fb.read.tex);
    this.drawFullscreenPass(gl, outTarget, this.progCellRender);
  }

  // -------------------------------------------------------------------------
  // Main Frame Orchestration
  // -------------------------------------------------------------------------

  private renderFrame(): void {
    const gl = this.gl;
    if (!gl || !this.vao || !this.currSceneFbo || !this.progOpticalPrint) {
      return;
    }

    this.lastDrawCalls = 0;

    // Upload 256-byte AudioUniforms UBO once per frame
    this.bindUniformBuffer(gl, this.audioUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.interpAudio);

    // Prepare SceneUniforms UBO body once per frame (uploads only changed parts)
    this.prepareFrameSceneUboBody();

    // 1. Render active generative art family to currSceneFbo
    this.renderFamilyToTarget(gl, this.config.family, this.currSceneFbo);

    // 2. ONLY render outgoing family into prevSceneFbo when mid-transition (zero steady-state waste!)
    let prevTexForOptical = this.currSceneFbo.tex;
    if (this.isTransitioning && this.previousFamily) {
      this.ensurePrevSceneFbo();
      if (this.prevSceneFbo) {
        this.renderFamilyToTarget(gl, this.previousFamily, this.prevSceneFbo);
        prevTexForOptical = this.prevSceneFbo.tex;
      }
    }

    // 3. Final Nous Optical Print post-processing pass directly to display backbuffer
    this.updateAlbumArt(gl);
    const opt = this.progOpticalPrint;
    this.useProgram(gl, opt.program);
    if (opt.uniforms.u_art) {
      const m = this.artMix;
      gl.uniform4f(opt.uniforms.u_art, this.artAmountCur, m * m * (3 - 2 * m), 0, 0);
    }
    if (this.paletteUniformsDirty) {
      gl.uniform3fv(opt.uniforms.u_palette, this.currentPaletteSrgb);
      gl.uniform3fv(opt.uniforms.u_paletteLab, this.currentPaletteLab);
      this.paletteUniformsDirty = false;
    }

    this.bindTexture(gl, 0, this.currSceneFbo.tex);
    this.bindTexture(gl, 1, prevTexForOptical);
    this.bindTexture(gl, 2, this.blueNoiseTex);
    this.bindTexture(gl, 3, this.artCurTex);
    this.bindTexture(gl, 4, this.artPrevTex);

    this.drawFullscreenPass(gl, null, opt);
  }
}
