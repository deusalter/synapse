/**
 * High-Precision Adaptive Monotonic Playback Clock (Rate-Modulated PLL + NTP IPC Filter)
 *
 * Replaces naive one-way ratchet interpolation with a continuous, monotonic clock estimator:
 *
 * 1. NTP-style Minimum-Delay IPC Offset Filter:
 *    When backend snapshots include `clockMonoMs` (monotonic ms at snapshot capture),
 *    tracks `minOffset = min_recent(recvPerfMs - clockMonoMs)` over a sliding window.
 *    Every snapshot's exact IPC transport delay is then `(recvPerfMs - clockMonoMs) - minOffset`,
 *    which is added to `positionMs` while playing to eliminate IPC jitter and GC spikes.
 *
 * 2. Outlier-Resistant Residual Estimator:
 *    Maintains a 5-sample median residual window during steady playback so isolated
 *    scheduler hiccups cannot pull the clock off phase.
 *
 * 3. Proportional-Integral Monotonic Rate Modulation (Zero Backward Jitter):
 *    - Deadband |err| <= 5 ms: rate = 1.0 (zero wobble).
 *    - 5 ms < |err| <= 450 ms (BOTH positive AND negative!): smoothly modulates rate
 *      in [0.88, 1.12] so lyrics glide back into lock without ever moving backward or
 *      ratcheting one-way.
 *    - Integral term learns and cancels hardware audio crystal skew (±250 ppm).
 *    - Large discontinuity (> 450 ms), track change, seek, or pause/resume: crisp snap.
 *    - Buffering (`isBuffering === true`) or paused (`!isPlaying`): cleanly freezes clock.
 *
 * Pure TypeScript (zero DOM/Tauri imports) so Node unit tests and eval benchmarks run
 * against the exact production class.
 */

export interface PlaybackClockSnapshot {
  positionMs: number;
  isPlaying: boolean;
  isBuffering?: boolean;
  trackId?: string | null;
  clockMonoMs?: number;
  durationMs?: number;
}

const SNAP_THRESHOLD_MS = 450;
const DEADBAND_MS = 3;
const MIN_RATE = 0.88;
const MAX_RATE = 1.12;
/** Proportional gain (rate adjustment per ms of phase error): 50ms error -> +0.06 rate (~0.8s smooth lock). */
const KP = 0.0012;
/** Integral gain to cancel steady hardware crystal skew (±250 ppm). */
const KI = 0.000025;
const MAX_INTEGRAL = 0.005; // ±5000 ppm cap
const MAX_IPC_COMPENSATION_MS = 250;
/** Rolling window of `(recvPerf - clockMonoMs)` samples for zero-drift NTP minimum-delay tracking. */
const OFFSET_WINDOW = 30;
const RESIDUAL_WINDOW = 5;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function medianOf(arr: readonly number[]): number {
  if (arr.length === 0) return 0;
  const copy = [...arr].sort((a, b) => a - b);
  return copy[copy.length >> 1];
}

export class PlaybackClock {
  private posMs = 0;
  private lastPerfMs = 0;
  private initialized = false;
  private isPlaying = false;
  private isBuffering = false;
  private trackId: string | null = null;
  private durationMs = 0;

  /** Effective playback rate (1.0 nominal; modulated smoothly to erase phase error). */
  private rate = 1.0;
  /** Learned clock skew integral (cancels audio hardware crystal drift vs performance.now). */
  private skewIntegral = 0.0;
  /** Recent phase residuals for median outlier rejection. */
  private residuals: number[] = [];

  /** NTP-style rolling minimum `(recvPerfMs - clockMonoMs)` window for IPC delay estimation. */
  private offsetWindow: number[] = [];
  private lastClockMonoMs = -1;

  constructor(initial?: PlaybackClockSnapshot, nowPerf = 0) {
    if (initial) {
      this.reset(initial, nowPerf);
    }
  }

  /** Resets the clock immediately to a snapshot (mount, track change, or explicit snap). */
  reset(snap: PlaybackClockSnapshot, nowPerf: number): void {
    this.posMs = Math.max(0, snap.positionMs);
    this.lastPerfMs = nowPerf;
    this.initialized = true;
    this.isPlaying = snap.isPlaying;
    this.isBuffering = Boolean(snap.isBuffering);
    this.trackId = snap.trackId ?? null;
    this.durationMs = snap.durationMs ?? 0;
    this.rate = 1.0;
    this.residuals = [];
    if (typeof snap.clockMonoMs === 'number' && snap.clockMonoMs > 0) {
      const offset = nowPerf - snap.clockMonoMs;
      this.offsetWindow.push(offset);
      if (this.offsetWindow.length > OFFSET_WINDOW) this.offsetWindow.shift();
      this.lastClockMonoMs = snap.clockMonoMs;
    }
  }

  /** Optimistically jumps the clock on an explicit user seek (e.g. clicking a lyric line). */
  onOptimisticSeek(targetMs: number, nowPerf: number): void {
    this.posMs = Math.max(0, targetMs);
    this.lastPerfMs = nowPerf;
    this.initialized = true;
    this.rate = 1.0;
    this.residuals = [];
  }

  /** Ingests a backend playback snapshot at `nowPerf` (ms from `performance.now()`). */
  onSnapshot(snap: PlaybackClockSnapshot, nowPerf: number): void {
    if (!this.initialized) {
      this.reset(snap, nowPerf);
      return;
    }

    const incomingTrackId = snap.trackId ?? this.trackId;
    const trackChanged = incomingTrackId !== this.trackId;
    if (snap.durationMs !== undefined) {
      this.durationMs = snap.durationMs;
    }

    // 1. Estimate IPC transport delay via NTP rolling minimum-delay filter when clockMonoMs is present.
    let ipcDelayMs = 0;
    if (typeof snap.clockMonoMs === 'number' && snap.clockMonoMs > 0) {
      // Drop strictly out-of-order stale snapshots for the same track
      if (!trackChanged && this.lastClockMonoMs > 0 && snap.clockMonoMs < this.lastClockMonoMs) {
        return;
      }
      // If a non-position store update (volume/mute/optimistic state) re-emits the exact same
      // backend clockMonoMs, do NOT treat elapsed wall time since that old snapshot as IPC delay!
      const isDuplicateClock = !trackChanged && this.lastClockMonoMs > 0 && snap.clockMonoMs === this.lastClockMonoMs;
      this.lastClockMonoMs = snap.clockMonoMs;

      if (!isDuplicateClock) {
        const rawOffset = nowPerf - snap.clockMonoMs;
        this.offsetWindow.push(rawOffset);
        if (this.offsetWindow.length > OFFSET_WINDOW) {
          this.offsetWindow.shift();
        }
        let minOffset = this.offsetWindow[0];
        for (let i = 1; i < this.offsetWindow.length; i++) {
          if (this.offsetWindow[i] < minOffset) minOffset = this.offsetWindow[i];
        }
        ipcDelayMs = clamp(rawOffset - minOffset, 0, MAX_IPC_COMPENSATION_MS);
      }
    }

    const prevPlaying = this.isPlaying;
    const prevBuffering = this.isBuffering;
    const nextBuffering = Boolean(snap.isBuffering);
    const activeBefore = prevPlaying && !prevBuffering;
    const activeNow = snap.isPlaying && !nextBuffering;

    // Advance internal clock to `nowPerf` using previous state/rate
    const predictedMs = this.advanceTo(nowPerf);

    // Reconstruct authoritative audio position at `nowPerf`
    const authoritativeMs = Math.max(0, snap.positionMs + (activeNow ? ipcDelayMs : 0));

    // 2. Hard-snap on track change, state transition, or large seek/discontinuity
    const signedErr = authoritativeMs - predictedMs;
    if (trackChanged || !activeNow || !activeBefore || Math.abs(signedErr) > SNAP_THRESHOLD_MS) {
      this.posMs = authoritativeMs;
      this.lastPerfMs = nowPerf;
      this.isPlaying = snap.isPlaying;
      this.isBuffering = nextBuffering;
      this.trackId = incomingTrackId;
      this.rate = 1.0;
      this.residuals = [];
      if (trackChanged) {
        this.skewIntegral = 0.0;
      }
      return;
    }

    // 3. Steady-state playback: outlier-resistant median residual + PI rate modulation
    this.isPlaying = snap.isPlaying;
    this.isBuffering = nextBuffering;
    this.trackId = incomingTrackId;

    this.residuals.push(signedErr);
    if (this.residuals.length > RESIDUAL_WINDOW) {
      this.residuals.shift();
    }
    const filteredErr =
      this.residuals.length >= 3 ? medianOf(this.residuals) : signedErr;

    if (Math.abs(filteredErr) <= DEADBAND_MS) {
      this.rate = clamp(1.0 + this.skewIntegral, MIN_RATE, MAX_RATE);
    } else {
      // Update slow integral term to learn crystal clock skew without winding up on transients
      const clampedForI = clamp(filteredErr, -80, 80);
      this.skewIntegral = clamp(
        this.skewIntegral + clampedForI * KI,
        -MAX_INTEGRAL,
        MAX_INTEGRAL
      );
      this.rate = clamp(1.0 + filteredErr * KP + this.skewIntegral, MIN_RATE, MAX_RATE);
    }
  }

  /** Samples the interpolated audible playback position at `nowPerf` (monotonic while playing). */
  sample(nowPerf: number): number {
    if (!this.initialized) return 0;
    return this.advanceTo(nowPerf);
  }

  /** Current effective playback rate (for telemetry/testing). */
  getRate(): number {
    return this.isPlaying && !this.isBuffering ? this.rate : 0;
  }

  private advanceTo(nowPerf: number): number {
    const dt = Math.max(0, nowPerf - this.lastPerfMs);
    if (dt > 0) {
      if (this.isPlaying && !this.isBuffering) {
        // Guard against extreme tab-suspension dt spikes (> 2s)
        const safeDt = Math.min(dt, 2000);
        this.posMs += safeDt * this.rate;
        if (this.durationMs > 0 && this.posMs > this.durationMs) {
          this.posMs = this.durationMs;
        }
      }
      this.lastPerfMs = nowPerf;
    }
    return Math.max(0, this.posMs);
  }
}
