import type React from 'react';
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { Volume, Volume1, Volume2, VolumeX } from 'lucide-react';
import type { ThemeId } from '../../../types/synapse';
import { usePlayerStore } from '../../../stores/playerStore';
import type { SynapseVisualizerEngine } from '../../../visualizer/Engine';
import { audioStreamBridge } from '../../../services/audioStream';

/** A theme's deck look, or the theme-independent editorial plaque layout. */
export type StageWorld = ThemeId | 'plaque';
export type StageTrack = ReturnType<typeof usePlayerStore.getState>['currentTrack'];
export type EngineRef = React.MutableRefObject<SynapseVisualizerEngine | null>;

export const STUDIO_INSPECTOR_CLEARANCE = 348;

/*
 * Settle / restore choreography. Every piece of the switch between the full-controls look and
 * the settled (hidden-controls) look runs on one easing and one timeline, so it reads as a
 * single move instead of several things snapping at slightly different moments.
 *
 * Settle (~740ms):  chrome fades out 0-260 · lyrics glide to the spread 60-740 · veil crossfades
 *                   60-680 · identity slides in 220-740 (lands with the lyrics) · seek strip 320-640
 * Restore (~700ms): identity + seek strip leave 0-200 · lyrics glide back 90-690 · veil crossfades
 *                   90-690 · chrome fades in 140-560
 */
export const STAGE_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const SETTLE_T = {
  chromeOutMs: 260,
  glideDelayMs: 60,
  glideMs: 680,
  identityDelayMs: 220,
  identityMs: 520,
  stripDelayMs: 320,
  stripMs: 320,
} as const;
export const RESTORE_T = {
  identityOutMs: 200,
  glideDelayMs: 90,
  glideMs: 600,
  chromeDelayMs: 140,
  chromeInMs: 420,
} as const;
/** Reduced motion: plain short fades, nothing travels. */
export const REDUCED_FADE_MS = 180;

/** Fade timing shared by every deck, bar and plaque that follows `showChrome`. */
export function chromeFade(visible: boolean, reduceMotion: boolean): string {
  if (reduceMotion) return `opacity ${REDUCED_FADE_MS}ms linear`;
  return visible
    ? `opacity ${RESTORE_T.chromeInMs}ms ${STAGE_EASE} ${RESTORE_T.chromeDelayMs}ms, `
      + `transform ${RESTORE_T.chromeInMs}ms ${STAGE_EASE} ${RESTORE_T.chromeDelayMs}ms`
    : `opacity ${SETTLE_T.chromeOutMs}ms ${STAGE_EASE}, transform ${SETTLE_T.chromeOutMs}ms ${STAGE_EASE}`;
}

/** Show/hide styling for chrome that follows `showChrome`: fades and drifts `dy` px when hidden. */
export function chromeStyle(visible: boolean, reduceMotion: boolean, dy = 6, x = '0'): React.CSSProperties {
  return {
    opacity: visible ? 1 : 0,
    transform: `translate3d(${x}, ${visible || reduceMotion ? 0 : dy}px, 0)`,
    pointerEvents: visible ? 'auto' : 'none',
    transition: chromeFade(visible, reduceMotion),
  };
}

export function formatTimeMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Scrub preview shared by every scrubber on the stage (null while not scrubbing). Living in
 * its own store means only the time readouts re-render during playback and drags, never the
 * whole stage.
 */
export const useStageScrub = create<{ previewMs: number | null }>(() => ({ previewMs: null }));

export function previewScrub(ms: number | null): void {
  useStageScrub.setState({ previewMs: ms });
}

export function commitScrub(ms: number): void {
  previewScrub(null);
  void usePlayerStore.getState().seek(ms);
}

export function useStageTime() {
  const previewMs = useStageScrub((s) => s.previewMs);
  const positionMs = usePlayerStore((s) => s.positionMs);
  const effectiveDurationMs = usePlayerStore((s) =>
    s.durationMs > 0 ? s.durationMs : (s.currentTrack?.durationMs ?? 0)
  );
  const displayPositionMs = previewMs ?? positionMs;
  const progressPct =
    effectiveDurationMs > 0
      ? Math.min(100, Math.max(0, (displayPositionMs / effectiveDurationMs) * 100))
      : 0;
  return { displayPositionMs, effectiveDurationMs, progressPct };
}

/** Plain-text clock for deck readouts; re-renders on its own as playback moves. */
export const StageTime: React.FC<{ part: 'pos' | 'dur' | 'both' }> = ({ part }) => {
  const { displayPositionMs, effectiveDurationMs } = useStageTime();
  const pos = formatTimeMs(displayPositionMs);
  const dur = formatTimeMs(effectiveDurationMs);
  return part === 'pos' ? pos : part === 'dur' ? dur : `${pos} / ${dur}`;
};

/** Player actions with stable identities, read from the store at call time. */
export const player = {
  prev: () => void usePlayerStore.getState().prev(),
  next: () => void usePlayerStore.getState().next(),
  togglePlayPause: () => void usePlayerStore.getState().togglePlayPause(),
  toggleShuffle: () => void usePlayerStore.getState().toggleShuffle(),
  cycleRepeat: () => void usePlayerStore.getState().cycleRepeat(),
  toggleMute: () => void usePlayerStore.getState().toggleMute(),
  setVolume: (v: number) => void usePlayerStore.getState().setVolume(v),
  toggleFavorite: () => {
    const { currentTrack, toggleFavoriteTrack } = usePlayerStore.getState();
    if (currentTrack) void toggleFavoriteTrack(currentTrack);
  },
};

export function useIsFavorite(): boolean {
  return usePlayerStore((s) =>
    s.currentTrack ? s.favoriteTrackIds.has(s.currentTrack.id) || Boolean(s.currentTrack.isFavorite) : false
  );
}

/** Muted, or turned all the way down. */
export function useEffectivelyMuted(): boolean {
  return usePlayerStore((s) => s.muted || s.volume <= 0.001);
}

export function speakerIcon(level: number) {
  return level <= 0.001 ? VolumeX : level < 0.34 ? Volume : level < 0.67 ? Volume1 : Volume2;
}

/** Click handler that drops focus first, so Space keeps toggling playback afterwards. */
export function blurThen(fn: () => void) {
  return (e: React.MouseEvent<HTMLElement>) => {
    e.currentTarget.blur();
    fn();
  };
}

interface Telemetry {
  fps: number;
  bpm: number;
}

/** 4Hz fps / BPM readout. Ticks only while `active`, and re-renders only itself. */
export const LiveTelemetry: React.FC<{
  engineRef: EngineRef;
  active: boolean;
  render: (t: Telemetry) => React.ReactNode;
}> = ({ engineRef, active, render }) => {
  const [t, setT] = useState<Telemetry>({ fps: 60, bpm: 120 });
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      setT({
        fps: engineRef.current?.getStats().fps ?? 0,
        bpm: audioStreamBridge.getLatestSnapshot().bpm,
      });
    }, 250);
    return () => clearInterval(timer);
  }, [active, engineRef]);
  return render(t);
};
