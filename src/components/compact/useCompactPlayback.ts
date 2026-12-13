import { useEffect, useRef, useState } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { useTrackLyricOffset } from '../fullscreen/lyrics/lyricSync';

/**
 * Playback position interpolated between the store's ~10Hz ticks, with the same
 * drift rules as the fullscreen lyrics (snap on seeks, gentle forward pull).
 * Returns a getter, so callers poll it from their own timers without re-rendering.
 */
export function usePlaybackClock(): () => number {
  const anchorPos = useRef(usePlayerStore.getState().positionMs);
  const anchorPerf = useRef(performance.now());
  const playing = useRef(usePlayerStore.getState().isPlaying);

  useEffect(
    () =>
      usePlayerStore.subscribe((state, prev) => {
        if (state.positionMs === prev.positionMs && state.isPlaying === prev.isPlaying) return;
        const now = performance.now();
        const predicted = playing.current
          ? anchorPos.current + Math.max(0, now - anchorPerf.current)
          : anchorPos.current;
        const drift = state.positionMs - predicted;
        if (!state.isPlaying || !playing.current || Math.abs(drift) > 350) {
          anchorPos.current = state.positionMs;
          anchorPerf.current = now;
        } else if (drift > 20) {
          anchorPos.current = predicted + drift * 0.25;
          anchorPerf.current = now;
        }
        playing.current = state.isPlaying;
      }),
    []
  );

  const getterRef = useRef(() => {
    const elapsed = playing.current ? Math.max(0, performance.now() - anchorPerf.current) : 0;
    return Math.max(0, anchorPos.current + elapsed);
  });
  return getterRef.current;
}

/**
 * Runs `pick(ms)` against the lyric clock (track sync offset applied) every
 * `intervalMs` and re-renders only when the picked value changes.
 */
export function useLyricTick<T>(pick: (ms: number) => T, deps: unknown[], intervalMs = 90): T {
  const clock = usePlaybackClock();
  const trackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const offset = useTrackLyricOffset(trackId);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const [value, setValue] = useState<T>(() => pick(clock() + offset));

  useEffect(() => {
    const tick = () => {
      const next = pickRef.current(clock() + offset);
      setValue((prev) => (Object.is(prev, next) || shallowEqual(prev, next) ? prev : next));
    };
    tick();
    const id = window.setInterval(tick, intervalMs);
    return () => window.clearInterval(id);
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
