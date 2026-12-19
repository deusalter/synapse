import { useEffect, useRef, useState } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { useEffectiveLyricOffset } from '../fullscreen/lyrics/lyricSync';
import { PlaybackClock } from '../../services/playbackClock';

/**
 * Shared high-precision monotonic playback clock (rate-modulated PLL + NTP IPC filter).
 * Returns a getter so callers poll it from rAF or deadline timers without re-rendering.
 */
export function usePlaybackClock(): () => number {
  const clockRef = useRef<PlaybackClock | null>(null);
  if (clockRef.current === null) {
    const s = usePlayerStore.getState();
    clockRef.current = new PlaybackClock(
      {
        positionMs: s.positionMs,
        isPlaying: s.isPlaying,
        isBuffering: s.isBuffering,
        trackId: s.currentTrack?.id ?? null,
        clockMonoMs: s.snapshot.clockMonoMs,
        durationMs: s.durationMs,
      },
      performance.now()
    );
  }

  useEffect(
    () =>
      usePlayerStore.subscribe((state, prev) => {
        if (
          state.positionMs === prev.positionMs &&
          state.isPlaying === prev.isPlaying &&
          state.isBuffering === prev.isBuffering &&
          state.currentTrack?.id === prev.currentTrack?.id &&
          state.snapshot.clockMonoMs === prev.snapshot.clockMonoMs
        ) {
          return;
        }
        clockRef.current?.onSnapshot(
          {
            positionMs: state.positionMs,
            isPlaying: state.isPlaying,
            isBuffering: state.isBuffering,
            trackId: state.currentTrack?.id ?? null,
            clockMonoMs: state.snapshot.clockMonoMs,
            durationMs: state.durationMs,
          },
          performance.now()
        );
      }),
    []
  );

  const getterRef = useRef(() => clockRef.current?.sample(performance.now()) ?? 0);
  return getterRef.current;
}

/**
 * Runs `pick(ms)` against the lyric clock (effective track + device sync offset applied).
 * When `nextBoundaryMs` is supplied, schedules wakeups at the exact next lyric transition
 * (clamped to [16ms, 250ms]) instead of blind polling, slashing quantization lag from ~45ms to <8ms
 * while using less CPU between lines.
 */
export function useLyricTick<T>(
  pick: (ms: number) => T,
  deps: unknown[],
  intervalMs = 90,
  nextBoundaryMs?: (ms: number) => number | null
): T {
  const clock = usePlaybackClock();
  const trackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const offset = useEffectiveLyricOffset(trackId);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const nextRef = useRef(nextBoundaryMs);
  nextRef.current = nextBoundaryMs;
  const [value, setValue] = useState<T>(() => pick(clock() + offset));

  useEffect(() => {
    let timer = 0;
    let disposed = false;

    const schedule = () => {
      if (disposed) return;
      const nowMs = clock() + offset;
      const next = pickRef.current(nowMs);
      setValue((prev) => (Object.is(prev, next) || shallowEqual(prev, next) ? prev : next));

      // Do not arm a polling timer while paused — the store subscription below wakes us
      // immediately on resume, seek, or track change (avoids 62 Hz spin near a line boundary).
      if (!usePlayerStore.getState().isPlaying) {
        return;
      }

      let waitMs = intervalMs;
      const boundaryFn = nextRef.current;
      if (boundaryFn) {
        const boundary = boundaryFn(nowMs);
        if (boundary !== null && Number.isFinite(boundary)) {
          const until = boundary - nowMs;
          waitMs = until <= 16 ? 16 : Math.min(250, Math.ceil(until));
        } else {
          waitMs = 200;
        }
      }
      timer = window.setTimeout(schedule, waitMs);
    };

    // Re-evaluate immediately when play/pause, seek, or track changes
    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (
        state.isPlaying !== prev.isPlaying ||
        state.currentTrack?.id !== prev.currentTrack?.id ||
        Math.abs(state.positionMs - prev.positionMs) > 400 ||
        (!state.isPlaying && state.positionMs !== prev.positionMs)
      ) {
        window.clearTimeout(timer);
        schedule();
      }
    });

    schedule();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offset, intervalMs, ...deps]);

  return value;
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a as object);
  if (ka.length !== Object.keys(b as object).length) return false;
  return ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
