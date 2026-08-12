// ============================================================================
// SYNAPSE // DITHER FIELD INTERACTION BUS (Zero-React-Rerender)
// Bridges UI micro-interactions (hover focus, clicks, route switches, play
// actions, search/drawer reveals) directly into the live WebGL2 Bayer dither
// backdrop (`AmbientCanvas.tsx`) with zero React state updates and zero
// per-frame heap allocations.
// ============================================================================

export const MAX_DITHER_PULSES = 3;
const PULSE_LIFETIME_SEC = 0.72;
const SWEEP_LIFETIME_SEC = 0.34;

export interface DitherFieldSnapshot {
  /** Current damped pointer/focus UV (WebGL bottom-up: x 0..1, y 0..1) */
  pointerX: number;
  pointerY: number;
  /** Current damped focus intensity (0..1) */
  pointerStrength: number;
  /** Current damped focus radius in normalized viewport units */
  pointerRadius: number;
  /** Packed vec4[3]: [x, y, ageSec, strength] for active Bayer ripples */
  pulses: Float32Array;
  /** Active view-transition sweep progress (0 = idle, 0..1 = sweeping) */
  sweepProgress: number;
  /** Sweep direction (+1 left-to-right / enter, -1 right-to-left / back) */
  sweepDir: number;
  /** True whenever any ripple, sweep, or pointer motion needs high-cadence 60fps redraw */
  hasActiveMotion: boolean;
}

class DitherFieldBus {
  private targetPointerX = 0.5;
  private targetPointerY = 0.5;
  private targetPointerStrength = 0;
  private targetPointerRadius = 0.24;

  private curPointerX = 0.5;
  private curPointerY = 0.5;
  private curPointerStrength = 0;
  private curPointerRadius = 0.24;

  // Ring buffer of 3 pulses: [uvX, uvY, startTimeMs, strength]
  private pulseMeta = new Float64Array(MAX_DITHER_PULSES * 4);
  private pulseCursor = 0;

  // Packed uniform array uploaded directly via gl.uniform4fv
  private pulseUniforms = new Float32Array(MAX_DITHER_PULSES * 4);

  // Brief threshold sweep on route / stage transitions
  private sweepStartMs = -10000;
  private sweepDir = 1;

  // Cached reduced-motion media query
  private reducedMotion = false;
  private wakeListeners = new Set<() => void>();
  private lastPointerMoveMs = 0;

  private readonly snapshot: DitherFieldSnapshot = {
    pointerX: 0.5,
    pointerY: 0.5,
    pointerStrength: 0,
    pointerRadius: 0.24,
    pulses: this.pulseUniforms,
    sweepProgress: 0,
    sweepDir: 1,
    hasActiveMotion: false,
  };

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = mq.matches;
      const onChange = (e: MediaQueryListEvent) => {
        this.reducedMotion = e.matches;
      };
      mq.addEventListener?.('change', onChange);
    }
    // Initialize pulse slots as inactive (age > lifetime)
    for (let i = 0; i < MAX_DITHER_PULSES; i++) {
      this.pulseMeta[i * 4 + 2] = -10000;
      this.pulseUniforms[i * 4 + 2] = 99;
      this.pulseUniforms[i * 4 + 3] = 0;
    }
  }

  public isReducedMotion(): boolean {
    return this.reducedMotion;
  }

  /** Register a wake callback (used by AmbientCanvas to step up cadence on interaction). */
  public onWake(cb: () => void): () => void {
    this.wakeListeners.add(cb);
    return () => {
      this.wakeListeners.delete(cb);
    };
  }

  private notifyWake(): void {
    if (this.reducedMotion) return;
    for (const cb of this.wakeListeners) {
      cb();
    }
  }

  private clientToGlUv(clientX: number, clientY: number): [number, number] {
    if (typeof window === 'undefined') return [0.5, 0.5];
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const x = Math.min(1, Math.max(0, clientX / w));
    const y = Math.min(1, Math.max(0, 1 - clientY / h));
    return [x, y];
  }

  /** Subtle passive cursor drift across the viewport. */
  public setPointerClient(clientX: number, clientY: number, strength = 0.34, radius = 0.22): void {
    if (this.reducedMotion) return;
    const [x, y] = this.clientToGlUv(clientX, clientY);
    this.targetPointerX = x;
    this.targetPointerY = y;
    this.targetPointerStrength = Math.min(1, Math.max(0, strength));
    this.targetPointerRadius = Math.min(0.45, Math.max(0.1, radius));
    this.lastPointerMoveMs = performance.now();
    this.notifyWake();
  }

  /** Anchor a subtle dither warmth halo behind a hovered DOM element (album card, button, nav). */
  public focusElement(el: HTMLElement | null | undefined, strength = 0.62): void {
    if (this.reducedMotion || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const [x, y] = this.clientToGlUv(cx, cy);
    const normDiag =
      Math.hypot(rect.width / Math.max(1, window.innerWidth), rect.height / Math.max(1, window.innerHeight)) * 0.85;
    this.targetPointerX = x;
    this.targetPointerY = y;
    this.targetPointerStrength = Math.min(1, Math.max(0, strength));
    this.targetPointerRadius = Math.min(0.38, Math.max(0.14, normDiag));
    this.lastPointerMoveMs = performance.now();
    this.notifyWake();
  }

  /** Gently fade the element focus back to calm resting ambient state. */
  public releaseFocus(): void {
    this.targetPointerStrength = 0;
  }

  /** Emit a crisp quantized Bayer ripple at normalized WebGL UV coordinates (x: 0..1, y: 0..1 bottom-up). */
  public pulseUv(uvX: number, uvY: number, strength = 0.72): void {
    if (this.reducedMotion) return;
    const idx = this.pulseCursor;
    this.pulseCursor = (this.pulseCursor + 1) % MAX_DITHER_PULSES;
    const base = idx * 4;
    this.pulseMeta[base] = Math.min(1, Math.max(0, uvX));
    this.pulseMeta[base + 1] = Math.min(1, Math.max(0, uvY));
    this.pulseMeta[base + 2] = performance.now();
    this.pulseMeta[base + 3] = Math.min(1.2, Math.max(0.1, strength));
    this.notifyWake();
  }

  /** Emit a Bayer ripple at a client (mouse/pointer) screen position. */
  public pulseClient(clientX: number, clientY: number, strength = 0.72): void {
    if (this.reducedMotion) return;
    const [x, y] = this.clientToGlUv(clientX, clientY);
    this.pulseUv(x, y, strength);
  }

  /** Emit a Bayer ripple originating from the center of a DOM element. */
  public pulseElement(el: HTMLElement | null | undefined, strength = 0.72): void {
    if (this.reducedMotion || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      this.pulseUv(0.5, 0.5, strength);
      return;
    }
    this.pulseClient(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5, strength);
  }

  /** Trigger a brief quantized Bayer threshold sweep across the screen on route/stage transitions. */
  public triggerSweep(dir: 1 | -1 = 1): void {
    if (this.reducedMotion) return;
    this.sweepStartMs = performance.now();
    this.sweepDir = dir;
    this.notifyWake();
  }

  /**
   * Advance damped state & return a reused zero-allocation snapshot for the WebGL2 render loop.
   */
  public step(nowMs: number, dtSec: number, disabled: boolean): DitherFieldSnapshot {
    const snap = this.snapshot;

    if (disabled || this.reducedMotion) {
      this.curPointerStrength = 0;
      snap.pointerStrength = 0;
      snap.sweepProgress = 0;
      snap.hasActiveMotion = false;
      for (let i = 0; i < MAX_DITHER_PULSES; i++) {
        this.pulseUniforms[i * 4 + 2] = 99;
        this.pulseUniforms[i * 4 + 3] = 0;
      }
      return snap;
    }

    // Auto-decay idle pointer warmth after 1.6s of inactivity so screen rests cleanly
    if (this.targetPointerStrength > 0 && nowMs - this.lastPointerMoveMs > 1600) {
      this.targetPointerStrength *= Math.exp(-dtSec * 2.5);
      if (this.targetPointerStrength < 0.01) this.targetPointerStrength = 0;
    }

    const posAlpha = 1 - Math.exp(-dtSec * 12.0);
    const ampAlpha = 1 - Math.exp(-dtSec * 8.5);
    this.curPointerX += (this.targetPointerX - this.curPointerX) * posAlpha;
    this.curPointerY += (this.targetPointerY - this.curPointerY) * posAlpha;
    this.curPointerStrength += (this.targetPointerStrength - this.curPointerStrength) * ampAlpha;
    this.curPointerRadius += (this.targetPointerRadius - this.curPointerRadius) * ampAlpha;

    if (this.curPointerStrength < 0.004 && this.targetPointerStrength === 0) {
      this.curPointerStrength = 0;
    }

    let activeMotion =
      Math.abs(this.targetPointerX - this.curPointerX) > 0.002 ||
      Math.abs(this.targetPointerY - this.curPointerY) > 0.002 ||
      Math.abs(this.targetPointerStrength - this.curPointerStrength) > 0.008;

    // Update pulse ring buffer
    for (let i = 0; i < MAX_DITHER_PULSES; i++) {
      const base = i * 4;
      const startMs = this.pulseMeta[base + 2];
      const ageSec = (nowMs - startMs) * 0.001;
      if (ageSec >= 0 && ageSec <= PULSE_LIFETIME_SEC) {
        this.pulseUniforms[base] = this.pulseMeta[base];
        this.pulseUniforms[base + 1] = this.pulseMeta[base + 1];
        this.pulseUniforms[base + 2] = ageSec / PULSE_LIFETIME_SEC; // normalized 0..1
        this.pulseUniforms[base + 3] = this.pulseMeta[base + 3];
        activeMotion = true;
      } else {
        this.pulseUniforms[base + 2] = 2.0; // inactive sentinel
        this.pulseUniforms[base + 3] = 0;
      }
    }

    // Update sweep
    const sweepAge = (nowMs - this.sweepStartMs) * 0.001;
    if (sweepAge >= 0 && sweepAge <= SWEEP_LIFETIME_SEC) {
      snap.sweepProgress = sweepAge / SWEEP_LIFETIME_SEC;
      snap.sweepDir = this.sweepDir;
      activeMotion = true;
    } else {
      snap.sweepProgress = 0;
    }

    snap.pointerX = this.curPointerX;
    snap.pointerY = this.curPointerY;
    snap.pointerStrength = this.curPointerStrength;
    snap.pointerRadius = this.curPointerRadius;
    snap.hasActiveMotion = activeMotion;

    return snap;
  }
}

export const ditherField = new DitherFieldBus();
