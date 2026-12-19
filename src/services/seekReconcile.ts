import type { PlaybackSnapshot } from '../types/synapse';

/**
 * Seek guard: after a user seek, playback ticks emitted before the backend applied it
 * still carry the OLD position. Once the backend acknowledges the seek via an incremented
 * monotonic `seekSeq`, the guard clears immediately — even if a coarse MP3/AAC/OGG seek
 * landed 400–900 ms away from the requested target (`actual_ts` rebasing).
 *
 * For legacy/preview backends that omit `seekSeq`, falls back to a generous tolerance window.
 */
export const SEEK_GUARD_MAX_MS = 2500;
export const SEEK_FALLBACK_TOLERANCE_MS = 1200;

export interface SeekGuardState {
  trackId: string | null;
  targetMs: number;
  atPerf: number;
  baseSeekSeq: number | null;
}

export class SeekReconciler {
  private guard: SeekGuardState | null = null;

  arm(trackId: string | null, targetMs: number, atPerf: number, currentSeekSeq?: number): void {
    this.guard = {
      trackId,
      targetMs,
      atPerf,
      baseSeekSeq: typeof currentSeekSeq === 'number' ? currentSeekSeq : null,
    };
  }

  clear(): void {
    this.guard = null;
  }

  isArmed(): boolean {
    return this.guard !== null;
  }

  /**
   * Reconciles an incoming snapshot against any active seek guard.
   * Mutates `snap.positionMs` (and clears `snap.clockMonoMs` whenever `positionMs` is
   * synthesized/overridden so `PlaybackClock` never adds stale IPC delay on top of `now`).
   */
  reconcile(snap: PlaybackSnapshot, nowPerf: number): PlaybackSnapshot {
    const guard = this.guard;
    if (!guard) return snap;

    const trackId = snap.currentTrack?.id ?? null;
    if (trackId !== guard.trackId || nowPerf - guard.atPerf > SEEK_GUARD_MAX_MS) {
      this.guard = null;
      return snap;
    }

    // Authoritative backend seek acknowledgment: clear immediately regardless of coarse actual_ts delta!
    if (
      guard.baseSeekSeq !== null &&
      typeof snap.seekSeq === 'number' &&
      snap.seekSeq > guard.baseSeekSeq
    ) {
      this.guard = null;
      return snap;
    }

    const expected = guard.targetMs + (snap.isPlaying ? Math.max(0, nowPerf - guard.atPerf) : 0);

    // Fallback settling for backends that do not populate `seekSeq`
    if (
      guard.baseSeekSeq === null &&
      Math.abs(snap.positionMs - expected) <= SEEK_FALLBACK_TOLERANCE_MS
    ) {
      this.guard = null;
      return snap;
    }

    // Override stale pre-seek tick and clear `clockMonoMs` so `expected` (already at `nowPerf`)
    // is never double-compensated with old IPC transit delay!
    snap.positionMs = Math.round(expected);
    snap.clockMonoMs = undefined;
    return snap;
  }
}
