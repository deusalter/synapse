import { hideSeekHover, showSeekHover, wheelSeek } from './SeekAssist';
import { volumeWheelStep } from '../../services/wheelSteps';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { Heart, ListOrdered, Volume2, VolumeX } from 'lucide-react';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useThemeStore } from '../../stores/themeStore';
import { useCompactMode } from '../compact/compactMode';
import { isLowPerf } from '../../services/perfTier';
import { audioStreamBridge } from '../../services/audioStream';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { AddToPlaylistButton } from '../views/_shared';
import { QualityBadge } from './PlaybackPath';
import {
  GlyphDisc,
  GlyphNext,
  GlyphPause,
  GlyphPlay,
  GlyphPrev,
  GlyphRepeat,
  GlyphShuffle,
  GlyphStage,
} from '../visual/SynapseIcons';

const VOLUME_STEPS = 10;

const TE_ADD_PLAYLIST_STYLE: React.CSSProperties = {
  width: 22,
  height: 22,
  color: '#a4aebc',
};

const TDR_ADD_PLAYLIST_STYLE: React.CSSProperties = {
  width: 22,
  height: 22,
  color: '#6f84a8',
  flexShrink: 0,
};

const PRISMATIC_ADD_PLAYLIST_STYLE: React.CSSProperties = {
  width: 22,
  height: 22,
  color: 'rgba(240,232,255,0.62)',
  flexShrink: 0,
};

const RISO_ADD_PLAYLIST_STYLE: React.CSSProperties = {
  width: 28,
  height: 28,
  border: '1.5px solid rgba(243,237,224,0.28)',
  color: 'rgba(243,237,224,0.72)',
  flexShrink: 0,
};

const ART_FLOOD_ADD_PLAYLIST_STYLE: React.CSSProperties = {
  width: 22,
  height: 22,
  color: 'rgba(250,246,238,0.62)',
  flexShrink: 0,
};

/* Per-skin looks for the clickable quality / source badge */
const TE_QUALITY_STYLE: React.CSSProperties = {
  fontSize: 9,
  color: '#7b8696',
  letterSpacing: '0.08em',
  padding: 0,
};

const PRISMATIC_QUALITY_STYLE: React.CSSProperties = {
  fontSize: 9,
  padding: '1px 5px',
  background: 'rgba(0,240,255,0.14)',
  border: '1px solid var(--accent-secondary)',
  color: 'var(--accent-secondary)',
};

const PRISMATIC_QUALITY_ERROR_STYLE: React.CSSProperties = {
  color: 'var(--accent-danger)',
  borderColor: 'var(--accent-danger)',
  background: 'rgba(255,46,136,0.12)',
};

const RISO_QUALITY_STYLE: React.CSSProperties = {
  fontSize: 8,
  padding: '2px 5px',
  background: 'var(--accent-secondary)',
  color: 'var(--bg-surface-solid)',
};

const RISO_QUALITY_ERROR_STYLE: React.CSSProperties = {
  background: 'var(--accent-danger)',
  color: '#ffffff',
};

const ART_FLOOD_QUALITY_STYLE: React.CSSProperties = {
  fontSize: 9.5,
  letterSpacing: '0.08em',
  color: 'rgba(250,246,238,0.5)',
  padding: 0,
};

const ART_FLOOD_QUALITY_ACTION_STYLE: React.CSSProperties = {
  ...ART_FLOOD_QUALITY_STYLE,
  color: 'var(--accent-secondary)',
};

/** Local preview store that syncs split scrubber bars & timecode readouts without re-rendering TransportChassis */
interface TransportScrubPreviewState {
  isScrubbing: boolean;
  previewMs: number;
  showRemaining: boolean;
  setScrubbing: (active: boolean, previewMs?: number) => void;
  toggleRemaining: () => void;
}

const useTransportScrubStore = create<TransportScrubPreviewState>((set) => ({
  isScrubbing: false,
  previewMs: 0,
  showRemaining: false,
  setScrubbing: (active, previewMs) =>
    set((s) => ({
      isScrubbing: active,
      previewMs: previewMs !== undefined ? previewMs : s.previewMs,
    })),
  toggleRemaining: () => set((s) => ({ showRemaining: !s.showRemaining })),
}));

/** Shared 10Hz playback timing hook used ONLY inside isolated scrubber / timecode leaf components */
function usePlaybackTiming() {
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const hasTrack = usePlayerStore((s) => s.currentTrack !== null);
  const trackDurationMs = usePlayerStore((s) => s.currentTrack?.durationMs ?? 0);
  const isScrubbing = useTransportScrubStore((s) => s.isScrubbing);
  const previewMs = useTransportScrubStore((s) => s.previewMs);
  const showRemaining = useTransportScrubStore((s) => s.showRemaining);
  const toggleRemaining = useTransportScrubStore((s) => s.toggleRemaining);

  const effectiveDuration = durationMs > 0 ? durationMs : trackDurationMs;
  const canSeek = hasTrack && effectiveDuration > 0;
  const displayPosition = isScrubbing ? previewMs : positionMs;
  const remainingMs = Math.max(0, effectiveDuration - displayPosition);
  const progressPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (displayPosition / effectiveDuration) * 100))
      : 0;

  return {
    positionMs,
    effectiveDuration,
    canSeek,
    displayPosition,
    remainingMs,
    progressPct,
    isScrubbing,
    showRemaining,
    toggleRemaining,
  };
}

/** Pointer-capture scrub interaction hook for isolated scrubber bars */
function useScrubInteraction() {
  const timing = usePlaybackTiming();
  const seek = usePlayerStore((s) => s.seek);
  const setScrubbing = useTransportScrubStore((s) => s.setScrubbing);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubPreviewRef = useRef(0);

  const computeMsFromClientX = (clientX: number): number => {
    const el = scrubRef.current;
    if (!el || timing.effectiveDuration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * timing.effectiveDuration);
  };

  const scrubHandlers = {
    className: 'synapse-scrub-hit',
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!timing.canSeek || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const ms = computeMsFromClientX(e.clientX);
      scrubPreviewRef.current = ms;
      setScrubbing(true, ms);
      showSeekHover(e, ms, true);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!timing.canSeek) return;
      const ms = computeMsFromClientX(e.clientX);
      showSeekHover(e, ms, timing.isScrubbing);
      if (!timing.isScrubbing) return;
      scrubPreviewRef.current = ms;
      setScrubbing(true, ms);
    },
    onPointerLeave: () => {
      if (!timing.isScrubbing) hideSeekHover();
    },
    onWheel: wheelSeek,
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!timing.isScrubbing) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const ms = computeMsFromClientX(e.clientX);
      scrubPreviewRef.current = ms;
      setScrubbing(false, ms);
      void seek(ms);
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientY < r.top - 8 || e.clientY > r.bottom + 8) hideSeekHover();
    },
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!timing.isScrubbing) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setScrubbing(false);
      hideSeekHover();
      void seek(scrubPreviewRef.current);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!timing.canSeek) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        e.preventDefault();
        void seek(Math.min(timing.effectiveDuration, timing.positionMs + 5000));
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        e.preventDefault();
        void seek(Math.max(0, timing.positionMs - 5000));
      }
    },
  };

  return { ...timing, scrubRef, scrubHandlers };
}

function formatTimecode(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Mini 16-bar OLED spectrum canvas for TE Hardware Deck */
const TeOledSpectrum: React.FC<{ isPlaying: boolean }> = React.memo(({ isPlaying }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const isCompact = useCompactMode((s) => s.mode !== 'normal');
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;

  useEffect(() => {
    if (fullscreenOpen || isCompact) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 128;
    const H = 16;
    canvas.width = W;
    canvas.height = H;

    const BARS = 16;
    const vals = new Float32Array(BARS);
    const peaks = new Float32Array(BARS);
    const gap = 2;
    const bw = Math.floor((W - (BARS - 1) * gap) / BARS);

    const drawResting = () => {
      ctx.clearRect(0, 0, W, H);
      for (let i = 0; i < BARS; i++) {
        const x = i * (bw + gap);
        ctx.fillStyle = '#00c4a7';
        ctx.fillRect(x, H - 2, bw, 2);
      }
    };

    // Completely dormant (0 rAF/s) when paused, calm, compact, or low-perf
    if (!isPlaying || sensoryLevel === 'hyperfocus' || isLowPerf()) {
      drawResting();
      return;
    }

    let rafId = 0;
    let last = 0;

    const tick = (now: number) => {
      if (document.hidden || !playingRef.current) {
        rafId = 0;
        drawResting();
        return;
      }
      rafId = requestAnimationFrame(tick);
      if (now - last < 40) return;
      const dt = Math.min(0.1, (now - (last || now)) / 1000);
      last = now;

      const frame = audioStreamBridge.sampleFrame(dt);
      const t = now * 0.0025;

      ctx.clearRect(0, 0, W, H);

      for (let i = 0; i < BARS; i++) {
        const b = ((frame[32 + i * 2] ?? 0) + (frame[32 + i * 2 + 1] ?? 0)) * 0.6;
        const target = Math.min(1, Math.max(0.12, b * 1.2 + 0.08 * Math.sin(t * 2.5 + i)));

        vals[i] += (target - vals[i]) * (target > vals[i] ? 0.5 : 0.25);
        peaks[i] = vals[i] >= peaks[i] ? vals[i] : Math.max(vals[i], peaks[i] - dt * 0.6);

        const h = Math.max(2, Math.round(vals[i] * (H - 3)));
        const x = i * (bw + gap);
        ctx.fillStyle = '#00c4a7';
        ctx.fillRect(x, H - h, bw, h);

        const ph = Math.min(H - 1, Math.max(h + 1, Math.round(peaks[i] * (H - 1))));
        ctx.fillStyle = '#ff4f17';
        ctx.fillRect(x, H - ph, bw, 1.5);
      }
    };

    const onVis = () => {
      if (!document.hidden && !rafId && playingRef.current) {
        last = 0;
        rafId = requestAnimationFrame(tick);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) rafId = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [fullscreenOpen, isCompact, isPlaying, sensoryLevel]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pixelated"
      style={{ width: 128, height: 16, display: 'block', flexShrink: 0 }}
    />
  );
});

/** Interactive Drawn Brushed-Aluminum Rotary Volume Knob for TE Hardware Deck */
const TeRotaryKnob: React.FC<{
  volume: number;
  muted: boolean;
  onChange: (vol: number) => void;
  onToggleMute: () => void;
}> = React.memo(({ volume, muted, onChange, onToggleMute }) => {
  const dragStartRef = useRef<{ y: number; x: number; startVol: number } | null>(null);
  const effVol = muted ? 0 : volume;
  // Sweep from -135 deg (0%) to +135 deg (100%)
  const angle = -135 + effVol * 270;
  const pct = Math.round(effVol * 100);
  const db = effVol <= 0.005 ? '-∞ dB' : `${(20 * Math.log10(effVol)).toFixed(1)} dB`;

  return (
    <div
      onWheel={(e) => {
        const step = volumeWheelStep(e);
        if (step === 0) return;
        const delta = step * 0.05;
        onChange(Math.max(0, Math.min(1, Math.round((effVol + delta) * 100) / 100)));
      }}
      style={{
        height: 68,
        padding: '6px 10px',
        borderRadius: 7,
        background: '#101216',
        border: '1px solid rgba(255,255,255,0.06)',
        boxShadow: 'inset 0 2px 7px rgba(0,0,0,0.88), 0 1px 0 rgba(255,255,255,0.08)',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexShrink: 0,
      }}
    >
      <div
        role="slider"
        tabIndex={0}
        aria-label="Master Volume Rotary Knob"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        title="Drag vertically/horizontally or scroll to turn volume knob"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragStartRef.current = { y: e.clientY, x: e.clientX, startVol: effVol };
        }}
        onPointerMove={(e) => {
          const st = dragStartRef.current;
          if (!st) return;
          const dy = st.y - e.clientY;
          const dx = e.clientX - st.x;
          const delta = (dy + dx * 0.5) / 110;
          const nextVol = Math.max(0, Math.min(1, Math.round((st.startVol + delta) * 100) / 100));
          onChange(nextVol);
        }}
        onPointerUp={(e) => {
          const st = dragStartRef.current;
          if (!st) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          const moved = Math.hypot(e.clientX - st.x, e.clientY - st.y);
          dragStartRef.current = null;
          // Click without drag steps volume cleanly
          if (moved < 3) {
            const stepped = effVol >= 0.95 ? 0.25 : Math.min(1, Math.round((effVol + 0.15) * 20) / 20);
            onChange(stepped);
          }
        }}
        onPointerCancel={() => {
          dragStartRef.current = null;
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            onChange(Math.min(1, Math.round((effVol + 0.05) * 100) / 100));
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            onChange(Math.max(0, Math.round((effVol - 0.05) * 100) / 100));
          }
        }}
        style={{
          position: 'relative',
          width: 54,
          height: 54,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'ns-resize',
          touchAction: 'none',
          flexShrink: 0,
        }}
      >
        {/* SVG Arc Tick Ring */}
        <svg
          width={54}
          height={54}
          viewBox="0 0 54 54"
          style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
          aria-hidden="true"
        >
          {Array.from({ length: 11 }, (_, i) => {
            const deg = -135 + i * 27;
            const rad = ((deg - 90) * Math.PI) / 180;
            const x1 = 27 + Math.cos(rad) * 23;
            const y1 = 27 + Math.sin(rad) * 23;
            const x2 = 27 + Math.cos(rad) * 26;
            const y2 = 27 + Math.sin(rad) * 26;
            const lit = i / 10 <= effVol + 0.01 && effVol > 0.005;
            return (
              <line
                key={i}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={lit ? (i >= 8 ? '#ff4f17' : '#00c4a7') : '#383d47'}
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            );
          })}
        </svg>

        {/* Machined Aluminum Rotary Body */}
        <div
          style={{
            position: 'relative',
            width: 38,
            height: 38,
            borderRadius: '50%',
            background:
              'conic-gradient(from 0deg, #e8e5dc 0deg, #b8b5ac 55deg, #f2f0e8 125deg, #9f9c94 210deg, #e5e2d9 285deg, #c2bfb6 360deg)',
            boxShadow:
              '0 4px 8px rgba(0,0,0,0.85), 0 0 0 2px #262930, inset 0 1px 1px rgba(255,255,255,0.85)',
            transform: `rotate(${angle}deg)`,
          }}
        >
          <div
            style={{
              position: 'absolute',
              inset: 4,
              borderRadius: '50%',
              background:
                'radial-gradient(circle at 35% 30%, #f0ede5 0%, #d4d0c5 75%, #b9b5aa 100%)',
              boxShadow: 'inset 0 1px 2px rgba(255,255,255,0.9)',
            }}
          />
          <span
            style={{
              position: 'absolute',
              top: 3,
              left: '50%',
              width: 3,
              height: 10,
              marginLeft: -1.5,
              borderRadius: 1.5,
              background: muted ? '#5c616c' : 'var(--accent-primary)',
              boxShadow: muted ? undefined : '0 0 4px rgba(255,79,23,0.7)',
            }}
          />
        </div>
      </div>

      <div className="synapse-transport-aux" style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 52 }}>
        <button
          type="button"
          onClick={onToggleMute}
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
          className="font-mono"
          style={{
            fontSize: 8.5,
            letterSpacing: '0.12em',
            color: muted ? 'var(--accent-primary)' : '#777e8a',
            textAlign: 'left',
          }}
        >
          {muted ? 'MUTED' : 'LEVEL'}
        </button>
        <span
          className="font-mono"
          style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink-primary)', lineHeight: 1.1 }}
        >
          {pct}%
        </span>
        <span className="font-mono" style={{ fontSize: 9, color: 'var(--accent-secondary)' }}>
          {db}
        </span>
      </div>
    </div>
  );
});

/** Live Stereo L/R LED VU Bars for tDR Y2K (direct DOM ref updates — zero React re-renders & dormant when paused) */
const TdrStereoVu: React.FC<{ isPlaying: boolean }> = React.memo(({ isPlaying }) => {
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const isCompact = useCompactMode((s) => s.mode !== 'normal');
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const ledsRef = useRef<Array<HTMLSpanElement | null>>([]);
  const prevLevelsRef = useRef<[number, number]>([-1, -1]);

  useEffect(() => {
    const paint = (l: number, r: number) => {
      if (prevLevelsRef.current[0] === l && prevLevelsRef.current[1] === r) return;
      prevLevelsRef.current[0] = l;
      prevLevelsRef.current[1] = r;
      const lvls = [l, r];
      for (let row = 0; row < 2; row++) {
        const level = lvls[row];
        for (let idx = 0; idx < 10; idx++) {
          const el = ledsRef.current[row * 10 + idx];
          if (!el) continue;
          const on = idx < level;
          el.style.background = !on
            ? 'rgba(244,246,250,0.10)'
            : idx >= 8
              ? 'var(--accent-tertiary)'
              : idx >= 5
                ? 'var(--accent-primary)'
                : 'var(--accent-secondary)';
        }
      }
    };

    if (!isPlaying || fullscreenOpen || isCompact || sensoryLevel === 'hyperfocus' || isLowPerf()) {
      paint(0, 0);
      return;
    }

    let rafId = 0;
    let last = 0;
    const tick = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(tick);
      if (now - last < 65) return;
      const dt = Math.min(0.1, (now - (last || now)) / 1000);
      last = now;
      const frame = audioStreamBridge.sampleFrame(dt);
      const energy = frame[5] ?? 0;
      const bass = frame[9] ?? 0;
      const stereoWidth = frame[23] ?? 0;
      const base = Math.min(1, energy * 1.15 + bass * 0.35);
      const wobble = 0.08 * Math.sin(now * 0.008);
      const l = Math.min(10, Math.max(1, Math.round((base + wobble) * 10)));
      const r = Math.min(10, Math.max(1, Math.round((base - wobble + stereoWidth * 0.1) * 10)));
      paint(l, r);
    };

    const onVis = () => {
      if (!document.hidden && !rafId) {
        last = 0;
        rafId = requestAnimationFrame(tick);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) rafId = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [fullscreenOpen, isCompact, isPlaying, sensoryLevel]);

  return (
    <div
      aria-hidden="true"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        padding: '5px 7px',
        background: 'rgba(4, 6, 12, 0.92)',
        border: '1px solid rgba(0, 229, 255, 0.28)',
      }}
    >
      {(['L', 'R'] as const).map((ch, rowIdx) => (
        <div key={ch} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span className="font-pixel" style={{ fontSize: 7.5, color: '#6f84a8', width: 8 }}>
            {ch}
          </span>
          <div style={{ display: 'flex', gap: 2 }}>
            {Array.from({ length: 10 }, (_, idx) => (
              <span
                key={idx}
                ref={(el) => {
                  ledsRef.current[rowIdx * 10 + idx] = el;
                }}
                style={{ width: 4, height: 7, background: 'rgba(244,246,250,0.10)', display: 'block' }}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
});

/** Full-width pixelated rainbow 8x8 Bayer progress canvas for Prismatic Dither */
const PrismaticRainbowBayerCanvas: React.FC = React.memo(() => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 360;
    const H = 4;
    canvas.width = W;
    canvas.height = H;

    const bayer4 = [
      [0, 8, 2, 10],
      [12, 4, 14, 6],
      [3, 11, 1, 9],
      [15, 7, 13, 5],
    ];
    const stops: Array<[number, number, number]> = [
      [0, 240, 255],   // Cyan
      [139, 61, 255],  // Ultraviolet
      [255, 46, 136],  // Magenta
      [255, 123, 41],  // Orange
      [255, 214, 10],  // Gold
    ];

    const img = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const u = (x / W) * (stops.length - 1);
        const idx = Math.min(stops.length - 2, Math.floor(u));
        const frac = u - idx;
        const thresh = (bayer4[y & 3][x & 3] + 0.5) / 16;
        const pick = frac > thresh ? stops[idx + 1] : stops[idx];
        const off = (y * W + x) * 4;
        img.data[off] = pick[0];
        img.data[off + 1] = pick[1];
        img.data[off + 2] = pick[2];
        img.data[off + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pixelated"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        display: 'block',
        pointerEvents: 'none',
      }}
    />
  );
});

/* ============================================================================
   ISOLATED 10Hz SCRUBBER & TIMECODE SUB-COMPONENTS (ONLY positionMs SUBSCRIBERS)
   ============================================================================ */

const TeOledTimecode: React.FC = React.memo(() => {
  const { displayPosition, effectiveDuration, remainingMs, showRemaining, toggleRemaining } =
    usePlaybackTiming();
  return (
    <button
      type="button"
      onClick={toggleRemaining}
      className="font-mono"
      style={{ fontSize: 12, color: '#ff7744', letterSpacing: '0.05em' }}
    >
      {formatTimecode(displayPosition)}
      <span style={{ color: '#5c6573', margin: '0 3px' }}>/</span>
      <span style={{ color: '#a4aebc' }}>
        {showRemaining && effectiveDuration > 0
          ? `-${formatTimecode(remainingMs)}`
          : formatTimecode(effectiveDuration)}
      </span>
    </button>
  );
});

const TeOledScrubBar: React.FC = React.memo(() => {
  const { scrubRef, canSeek, effectiveDuration, displayPosition, progressPct, scrubHandlers } =
    useScrubInteraction();
  return (
    <div
      ref={scrubRef}
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="Track seek position"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDuration)}
      aria-valuenow={Math.round(displayPosition)}
      {...scrubHandlers}
      style={{
        height: 8,
        borderRadius: 2,
        background: '#141920',
        border: '1px solid rgba(255,255,255,0.07)',
        cursor: canSeek ? 'pointer' : 'default',
        touchAction: 'none',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      <div
        style={{
          height: '100%',
          width: `${progressPct}%`,
          background: 'linear-gradient(90deg, var(--accent-secondary) 0%, var(--accent-secondary) 75%, var(--accent-primary) 100%)',
          pointerEvents: 'none',
        }}
      />
    </div>
  );
});

const TDR_SEGMENTS = 40;
const TdrScrubRow: React.FC = React.memo(() => {
  const {
    scrubRef,
    canSeek,
    effectiveDuration,
    displayPosition,
    remainingMs,
    progressPct,
    showRemaining,
    toggleRemaining,
    scrubHandlers,
  } = useScrubInteraction();
  const filledSegs = Math.round((progressPct / 100) * TDR_SEGMENTS);

  return (
    <div style={{ width: '100%', maxWidth: 520, display: 'flex', alignItems: 'center', gap: 8 }}>
      <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--accent-secondary)', minWidth: 36 }}>
        {formatTimecode(displayPosition)}
      </span>
      <div
        ref={scrubRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track seek position"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDuration)}
        aria-valuenow={Math.round(displayPosition)}
        {...scrubHandlers}
        style={{
          flex: 1,
          height: 12,
          display: 'grid',
          gridTemplateColumns: `repeat(${TDR_SEGMENTS}, 1fr)`,
          gap: 2,
          alignItems: 'center',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
        }}
      >
        {Array.from({ length: TDR_SEGMENTS }, (_, i) => {
          const isHead = canSeek && i === Math.min(TDR_SEGMENTS - 1, filledSegs);
          const isFilled = i < filledSegs;
          return (
            <span
              key={i}
              style={{
                height: 8,
                transform: 'skewX(-16deg)',
                background: isHead
                  ? 'var(--accent-primary)'
                  : isFilled
                    ? 'var(--accent-secondary)'
                    : 'rgba(244,246,250,0.13)',
                boxShadow: isHead ? '0 0 6px var(--accent-primary)' : undefined,
                pointerEvents: 'none',
              }}
            />
          );
        })}
      </div>
      <button
        type="button"
        onClick={toggleRemaining}
        className="font-mono"
        style={{ fontSize: 10.5, color: '#8ca0c4', minWidth: 40, textAlign: 'right' }}
      >
        {showRemaining && effectiveDuration > 0
          ? `-${formatTimecode(remainingMs)}`
          : formatTimecode(effectiveDuration)}
      </button>
    </div>
  );
});

const PrismaticTopScrubber: React.FC = React.memo(() => {
  const { scrubRef, canSeek, effectiveDuration, displayPosition, progressPct, scrubHandlers } =
    useScrubInteraction();
  return (
    <div
      ref={scrubRef}
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="Track seek position"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDuration)}
      aria-valuenow={Math.round(displayPosition)}
      {...scrubHandlers}
      style={{
        position: 'relative',
        width: '100%',
        height: 9,
        background: '#0d081c',
        cursor: canSeek ? 'pointer' : 'default',
        touchAction: 'none',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      <PrismaticRainbowBayerCanvas />
      {/* Unplayed velvet veil */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          width: `${100 - progressPct}%`,
          background: 'rgba(11, 8, 22, 0.76)',
          pointerEvents: 'none',
        }}
      />
      {canSeek && (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: `${progressPct}%`,
            width: 4,
            background: 'var(--ink-on-primary)',
            boxShadow: '0 0 10px var(--accent-secondary), 0 0 4px var(--ink-on-primary)',
            pointerEvents: 'none',
          }}
        />
      )}
    </div>
  );
});

const PrismaticElapsedTime: React.FC = React.memo(() => {
  const { displayPosition } = usePlaybackTiming();
  return (
    <span className="font-mono" style={{ fontSize: 11, color: 'var(--accent-secondary)', minWidth: 38, textAlign: 'right' }}>
      {formatTimecode(displayPosition)}
    </span>
  );
});

const PrismaticDurationTime: React.FC = React.memo(() => {
  const { effectiveDuration, remainingMs, showRemaining, toggleRemaining } = usePlaybackTiming();
  return (
    <button
      type="button"
      onClick={toggleRemaining}
      className="font-mono"
      style={{ fontSize: 11, color: 'rgba(240,232,255,0.7)', minWidth: 40, textAlign: 'left' }}
    >
      {showRemaining && effectiveDuration > 0
        ? `-${formatTimecode(remainingMs)}`
        : formatTimecode(effectiveDuration)}
    </button>
  );
});

const AcidRisoScrubRow: React.FC = React.memo(() => {
  const {
    scrubRef,
    canSeek,
    effectiveDuration,
    displayPosition,
    remainingMs,
    progressPct,
    showRemaining,
    toggleRemaining,
    scrubHandlers,
  } = useScrubInteraction();

  return (
    <div
      style={{
        width: '100%',
        maxWidth: 560,
        display: 'grid',
        gridTemplateColumns: '40px 1fr 44px',
        alignItems: 'center',
        gap: 9,
      }}
    >
      <span className="font-mono" style={{ fontSize: 10.5, color: 'rgba(243,237,224,0.82)' }}>
        {formatTimecode(displayPosition)}
      </span>

      <div
        ref={scrubRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track seek position"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDuration)}
        aria-valuenow={Math.round(displayPosition)}
        {...scrubHandlers}
        style={{
          height: 10,
          background: '#23212a',
          border: '1.5px solid var(--bg-elevated)',
          position: 'relative',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${progressPct}%`,
            background: 'var(--accent-primary)',
            position: 'relative',
            pointerEvents: 'none',
          }}
        >
          {canSeek && (
            <span
              style={{
                position: 'absolute',
                right: -4,
                top: -3,
                width: 8,
                height: 13,
                background: 'var(--accent-tertiary)',
                border: '1.5px solid var(--accent-quaternary)',
              }}
            />
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={toggleRemaining}
        className="font-mono"
        style={{ fontSize: 10.5, color: 'rgba(243,237,224,0.82)', textAlign: 'right' }}
      >
        {showRemaining && effectiveDuration > 0
          ? `-${formatTimecode(remainingMs)}`
          : formatTimecode(effectiveDuration)}
      </button>
    </div>
  );
});

const ArtFloodTopScrubber: React.FC = React.memo(() => {
  const {
    scrubRef,
    canSeek,
    effectiveDuration,
    displayPosition,
    progressPct,
    isScrubbing,
    scrubHandlers,
  } = useScrubInteraction();

  return (
    <div
      ref={scrubRef}
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="Track seek position"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDuration)}
      aria-valuenow={Math.round(displayPosition)}
      {...scrubHandlers}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: isScrubbing ? 5 : 3,
        background: 'rgba(250,246,238,0.14)',
        cursor: canSeek ? 'pointer' : 'default',
        touchAction: 'none',
        transition: 'height 100ms ease',
      }}
    >
      <div
        style={{
          height: '100%',
          width: `${progressPct}%`,
          background: 'linear-gradient(90deg, var(--accent-secondary) 0%, var(--accent-primary) 100%)',
          pointerEvents: 'none',
        }}
      />
    </div>
  );
});

const ArtFloodElapsedTime: React.FC = React.memo(() => {
  const { displayPosition } = usePlaybackTiming();
  return (
    <span className="font-mono" style={{ fontSize: 11, color: 'rgba(250,246,238,0.62)', width: 38, textAlign: 'right' }}>
      {formatTimecode(displayPosition)}
    </span>
  );
});

const ArtFloodDurationTime: React.FC = React.memo(() => {
  const { effectiveDuration, remainingMs, showRemaining, toggleRemaining } = usePlaybackTiming();
  return (
    <button
      type="button"
      onClick={toggleRemaining}
      className="font-mono"
      style={{ fontSize: 11, color: 'rgba(250,246,238,0.62)', width: 42, textAlign: 'left' }}
    >
      {showRemaining && effectiveDuration > 0
        ? `-${formatTimecode(remainingMs)}`
        : formatTimecode(effectiveDuration)}
    </button>
  );
});

export const TransportChassis: React.FC = React.memo(() => {
  const theme = useThemeStore((s) => s.theme);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const isBuffering = usePlayerStore((s) => s.isBuffering);
  const currentTrack = usePlayerStore(useShallow((s) => s.currentTrack));
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const queueLength = usePlayerStore((s) => s.queue.length);
  const isFav = usePlayerStore((s) =>
    s.currentTrack
      ? s.favoriteTrackIds.has(s.currentTrack.id) || Boolean(s.currentTrack.isFavorite)
      : false
  );

  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const next = usePlayerStore((s) => s.next);
  const prev = usePlayerStore((s) => s.prev);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);

  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openDiscover = useNavigationStore((s) => s.openDiscover);
  const queueDrawerOpen = useNavigationStore((s) => s.queueDrawerOpen);
  const toggleQueueDrawer = useNavigationStore((s) => s.toggleQueueDrawer);
  const setFullscreen = useNavigationStore((s) => s.setFullscreen);

  // Stepped / linear volume drag
  const volRef = useRef<HTMLDivElement | null>(null);
  const [draggingVol, setDraggingVol] = useState(false);

  const handleKnobVolume = useCallback((v: number) => void setVolume(v), [setVolume]);
  const handleKnobMute = useCallback(() => void toggleMute(), [toggleMute]);

  const effectiveVolume = muted ? 0 : volume;
  const litBars =
    effectiveVolume <= 0.001
      ? 0
      : Math.min(VOLUME_STEPS, Math.max(1, Math.round(effectiveVolume * VOLUME_STEPS)));

  const applyLinearVolFromClientX = (clientX: number) => {
    const el = volRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    void setVolume(Math.round(ratio * 20) / 20);
  };

  const openTrackAlbum = () => {
    if (currentTrack?.albumId) {
      openAlbum(currentTrack.albumId, currentTrack.albumTitle);
    } else if (currentTrack) {
      setFullscreen(true);
    } else {
      openDiscover();
    }
  };

  /* ==========================================================================
     DECK 1: TE HARDWARE DECK (te_deck) — Anodized Graphite, OLED, Rotary Knob
     ========================================================================== */
  if (theme === 'te_deck') {
    return (
      <footer
        className="synapse-transport synapse-transport--te"
        aria-label="Playback Controls"
        style={{
          padding: '0 14px 10px',
          display: 'flex',
          alignItems: 'flex-end',
        }}
      >
        <div
          className="synapse-transport-te-body"
          style={{
            position: 'relative',
            width: '100%',
            height: 82,
            borderRadius: 9,
            background: 'linear-gradient(180deg, #25282f 0%, #1b1e23 26%, #15171b 100%)',
            border: '1px solid rgba(255,255,255,0.12)',
            boxShadow:
              'inset 0 1px 0 rgba(255,255,255,0.16), inset 0 -2px 0 rgba(0,0,0,0.75), 0 12px 28px rgba(0,0,0,0.65)',
            padding: '0 16px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
          }}
        >
          {/* Corner Recessed Hardware Screws */}
          {(['tl', 'tr', 'bl', 'br'] as const).map((pos) => (
            <span
              key={pos}
              aria-hidden="true"
              style={{
                position: 'absolute',
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'radial-gradient(circle at 35% 35%, #3c4049, #101216)',
                boxShadow: 'inset 0 1px 1px rgba(0,0,0,0.85), 0 1px 0 rgba(255,255,255,0.08)',
                top: pos.startsWith('t') ? 5 : undefined,
                bottom: pos.startsWith('b') ? 5 : undefined,
                left: pos.endsWith('l') ? 6 : undefined,
                right: pos.endsWith('r') ? 6 : undefined,
                pointerEvents: 'none',
              }}
            />
          ))}

          {/* Recessed Cover Bay */}
          <button
            type="button"
            className="synapse-transport-te-cover"
            onClick={() => setFullscreen(true)}
            title="Open Fullscreen Visualizer (F)"
            aria-label="Open Fullscreen Visualizer (F)"
            style={{
              width: 62,
              height: 62,
              padding: 3,
              borderRadius: 6,
              background: '#0d0f12',
              boxShadow: 'inset 0 2px 5px rgba(0,0,0,0.9), 0 1px 0 rgba(255,255,255,0.1)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              cursor: 'pointer',
            }}
          >
            {currentTrack ? (
              <ArtworkPlate
                url={currentTrack.artworkUrl}
                alt={currentTrack.title}
                size={56}
                eager
                showRegistration={false}
              />
            ) : (
              <GlyphDisc size={22} color="#686d78" />
            )}
          </button>

          {/* Tactile Transport Keybed */}
          <div
            role="group"
            aria-label="Transport Keys"
            className="synapse-transport-te-keybed"
            style={{
              height: 64,
              padding: '6px 8px',
              borderRadius: 7,
              background: '#101216',
              border: '1px solid rgba(255,255,255,0.05)',
              boxShadow: 'inset 0 2px 7px rgba(0,0,0,0.88), 0 1px 0 rgba(255,255,255,0.08)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={() => void toggleShuffle()}
              aria-label="Toggle Shuffle"
              aria-pressed={shuffle}
              title={shuffle ? 'Shuffle On' : 'Shuffle Off'}
              style={{
                width: 34,
                height: 46,
                borderRadius: 5,
                background: 'linear-gradient(180deg, #343841 0%, #24272e 100%)',
                color: shuffle ? 'var(--accent-secondary)' : 'var(--ink-secondary)',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.16), 0 3px 0 #0a0b0e',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
              }}
            >
              <GlyphShuffle size={12} />
              <span
                style={{
                  width: 4,
                  height: 4,
                  borderRadius: '50%',
                  background: shuffle ? 'var(--accent-secondary)' : '#353942',
                  boxShadow: shuffle ? '0 0 5px var(--accent-secondary)' : undefined,
                }}
              />
            </button>

            <button
              type="button"
              onClick={() => void prev()}
              aria-label="Previous Track"
              title="Previous"
              style={{
                width: 36,
                height: 46,
                borderRadius: 5,
                background: 'linear-gradient(180deg, #343841 0%, #24272e 100%)',
                color: 'var(--ink-primary)',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.16), 0 3px 0 #0a0b0e',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphPrev size={13} />
            </button>

            {/* Signature TE Safety-Orange Play/Pause Key */}
            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              style={{
                width: 50,
                height: 48,
                borderRadius: 6,
                background: 'linear-gradient(180deg, #ff6733 0%, var(--accent-primary) 55%, #d93b09 100%)',
                color: 'var(--ink-on-primary)',
                boxShadow:
                  'inset 0 1px 0 rgba(255,255,255,0.45), 0 3px 0 #8f2403, 0 5px 12px rgba(255,79,23,0.35)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isBuffering ? 0.72 : 1,
              }}
            >
              {isPlaying ? <GlyphPause size={16} /> : <GlyphPlay size={16} />}
            </button>

            <button
              type="button"
              onClick={() => void next()}
              aria-label="Next Track"
              title="Next"
              style={{
                width: 36,
                height: 46,
                borderRadius: 5,
                background: 'linear-gradient(180deg, #343841 0%, #24272e 100%)',
                color: 'var(--ink-primary)',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.16), 0 3px 0 #0a0b0e',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphNext size={13} />
            </button>

            <button
              type="button"
              onClick={() => void cycleRepeat()}
              aria-label={`Repeat: ${repeatMode}`}
              aria-pressed={repeatMode !== 'off'}
              title={`Repeat: ${repeatMode}`}
              style={{
                width: 34,
                height: 46,
                borderRadius: 5,
                background: 'linear-gradient(180deg, #343841 0%, #24272e 100%)',
                color: repeatMode !== 'off' ? '#00c4a7' : '#b4b8c2',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.16), 0 3px 0 #0a0b0e',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
              }}
            >
              <GlyphRepeat size={12} one={repeatMode === 'one'} />
              <span
                style={{
                  width: 4,
                  height: 4,
                  borderRadius: '50%',
                  background: repeatMode !== 'off' ? '#00c4a7' : '#353942',
                  boxShadow: repeatMode !== 'off' ? '0 0 5px #00c4a7' : undefined,
                }}
              />
            </button>
          </div>

          {/* Recessed Dark OLED Track + Mini Spectrum + Scrub Display */}
          <div
            className="synapse-transport-te-oled"
            style={{
              flex: 1,
              minWidth: 0,
              height: 68,
              borderRadius: 7,
              background: 'linear-gradient(180deg, #07090b 0%, #0b0e12 100%)',
              border: '1.5px solid #050607',
              boxShadow:
                'inset 0 3px 10px rgba(0,0,0,0.96), 0 1px 0 rgba(255,255,255,0.11)',
              padding: '6px 12px 7px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              overflow: 'visible',
              backgroundImage:
                'linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px)',
              backgroundSize: '3px 3px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
                <button
                  type="button"
                  onClick={openTrackAlbum}
                  className="font-pixel"
                  style={{
                    fontSize: 15,
                    color: '#f3f6f0',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    lineHeight: 1,
                  }}
                >
                  {currentTrack ? currentTrack.title : 'DECK IDLE'}
                </button>
                {currentTrack && (
                  <button
                    type="button"
                    onClick={() => {
                      if (currentTrack.artistId) {
                        openArtist(currentTrack.artistId, currentTrack.artistName);
                      }
                    }}
                    className="font-mono"
                    style={{
                      fontSize: 10.5,
                      color: 'var(--accent-secondary)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {currentTrack.artistName}
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {currentTrack && (
                  <>
                    <button
                      type="button"
                      onClick={() => void toggleFavoriteTrack(currentTrack)}
                      aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                      style={{ color: isFav ? 'var(--accent-primary)' : '#5c6573', display: 'inline-flex' }}
                    >
                      <Heart size={12} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                    <AddToPlaylistButton
                      track={currentTrack}
                      compact
                      placement="up"
                      align="left"
                      buttonClassName=""
                      buttonStyle={TE_ADD_PLAYLIST_STYLE}
                    />
                  </>
                )}
                <span className="synapse-transport-label" style={{ display: 'contents' }}>
                  <TeOledTimecode />
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <span className="synapse-transport-aux" style={{ display: 'contents' }}>
                <TeOledSpectrum isPlaying={isPlaying} />
              </span>
              <QualityBadge className="font-mono" style={TE_QUALITY_STYLE} placement="up" align="right" />

            </div>

            {/* OLED Scrub Track */}
            <TeOledScrubBar />
          </div>

          {/* Interactive Drawn Rotary Volume Knob */}
          <TeRotaryKnob
            volume={volume}
            muted={muted}
            onChange={handleKnobVolume}
            onToggleMute={handleKnobMute}
          />

          {/* Queue + Teal-LED STAGE [F] Hardware Bank */}
          <div
            className="synapse-transport-te-bank"
            style={{
              height: 68,
              padding: '6px 8px',
              borderRadius: 7,
              background: '#101216',
              border: '1px solid rgba(255,255,255,0.05)',
              boxShadow: 'inset 0 2px 7px rgba(0,0,0,0.88), 0 1px 0 rgba(255,255,255,0.08)',
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={() => toggleQueueDrawer()}
              aria-label="Toggle Up Next Queue"
              aria-pressed={queueDrawerOpen}
              className="font-mono"
              style={{
                height: 52,
                padding: '0 10px',
                borderRadius: 5,
                border: `1px solid ${queueDrawerOpen ? 'var(--accent-primary)' : 'rgba(255,255,255,0.09)'}`,
                background: 'linear-gradient(180deg, #2e323a 0%, #21242b 100%)',
                color: queueDrawerOpen ? 'var(--ink-on-primary)' : 'var(--ink-secondary)',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12), 0 3px 0 #0a0b0e',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                fontSize: 9,
                letterSpacing: '0.08em',
              }}
            >
              <ListOrdered size={13} />
              <span>Q · {queueLength}</span>
            </button>

            <button
              type="button"
              onClick={() => setFullscreen(true)}
              aria-label="Open Fullscreen Visualizer"
              title="Open Fullscreen Visualizer (F)"
              className="font-mono synapse-transport-te-stage"
              style={{
                width: 84,
                height: 52,
                borderRadius: 5,
                border: '1px solid rgba(0,196,167,0.6)',
                background: 'linear-gradient(180deg, #1b3230 0%, #122121 100%)',
                color: '#f0f4f2',
                boxShadow:
                  'inset 0 1px 0 rgba(0,196,167,0.35), 0 3px 0 #070d0d, 0 0 14px rgba(0,196,167,0.28)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                fontSize: 10,
                fontWeight: 600,
                letterSpacing: '0.1em',
              }}
            >
              <span
                style={{
                  width: 26,
                  height: 4,
                  borderRadius: 2,
                  background: 'var(--accent-secondary)',
                  boxShadow: '0 0 8px var(--accent-secondary)',
                }}
              />
              <span>
                STAGE<span className="synapse-transport-label"> [F]</span>
              </span>
            </button>
          </div>
        </div>
      </footer>
    );
  }

  /* ==========================================================================
     DECK 2: tDR Y2K (tdr_y2k) — Chamfered Acid-Lime Play, Segmented Seek, L/R VU
     ========================================================================== */
  if (theme === 'tdr_y2k') {
    return (
      <footer
        className="synapse-transport synapse-transport--grid"
        aria-label="Playback Controls"
        style={{
          background: 'rgba(7, 9, 16, 0.96)',
          borderTop: '1px solid var(--accent-secondary)',
          display: 'grid',
          gridTemplateColumns: 'minmax(220px, 340px) 1fr auto',
          alignItems: 'center',
          gap: 14,
          padding: '0 14px',
        }}
      >
        {/* Top Acid-Lime Micro Accent */}
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: 220,
            height: 2,
            background: 'var(--accent-primary)',
          }}
        />

        {/* Left: Chamfered Cover + Track Meta */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            minWidth: 0,
            paddingRight: 12,
            borderRight: '1px solid rgba(244,246,250,0.12)',
          }}
        >
          <button
            type="button"
            onClick={() => setFullscreen(true)}
            title="Open Fullscreen Visualizer (F)"
            aria-label="Open Fullscreen Visualizer (F)"
            style={{
              width: 52,
              height: 52,
              padding: 1,
              background: 'var(--accent-primary)',
              clipPath:
                'polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px))',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <div
              style={{
                width: '100%',
                height: '100%',
                background: 'var(--bg-void)',
                clipPath:
                  'polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px))',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              {currentTrack ? (
                <ArtworkPlate
                  url={currentTrack.artworkUrl}
                  alt={currentTrack.title}
                  size={50}
                  eager
                  showRegistration={false}
                />
              ) : (
                <GlyphDisc size={20} color="#6f84a8" />
              )}
            </div>
          </button>

          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <button
                type="button"
                onClick={openTrackAlbum}
                className="font-syne"
                style={{
                  fontSize: 13,
                  fontWeight: 800,
                  letterSpacing: '0.04em',
                  textTransform: 'uppercase',
                  color: 'var(--accent-quaternary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  textAlign: 'left',
                }}
              >
                {currentTrack ? currentTrack.title : 'DECK IDLE'}
              </button>
              {currentTrack && (
                <>
                  <button
                    type="button"
                    onClick={() => void toggleFavoriteTrack(currentTrack)}
                    aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                    style={{ color: isFav ? 'var(--accent-tertiary)' : '#6f84a8', flexShrink: 0, display: 'inline-flex' }}
                  >
                    <Heart size={12} fill={isFav ? 'currentColor' : 'none'} />
                  </button>
                  <AddToPlaylistButton
                    track={currentTrack}
                    compact
                    placement="up"
                    align="left"
                    buttonClassName=""
                    buttonStyle={TDR_ADD_PLAYLIST_STYLE}
                  />
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                if (currentTrack?.artistId) {
                  openArtist(currentTrack.artistId, currentTrack.artistName);
                }
              }}
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                color: 'var(--accent-secondary)',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                textAlign: 'left',
              }}
            >
              {currentTrack ? currentTrack.artistName : 'SELECT TRANSMISSION'}
            </button>
          </div>
        </div>

        {/* Center: Chamfered Acid-Lime Play + Segmented Neon Seek Meter */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
          }}
        >
          <div className="synapse-transport-center" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={() => void toggleShuffle()}
              aria-label="Toggle Shuffle"
              aria-pressed={shuffle}
              style={{
                width: 28,
                height: 24,
                background: 'rgba(244,246,250,0.05)',
                border: `1px solid ${shuffle ? 'var(--accent-primary)' : 'rgba(244,246,250,0.18)'}`,
                color: shuffle ? 'var(--accent-primary)' : '#8ca0c4',
                display: 'grid',
                placeItems: 'center',
                clipPath:
                  'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)',
              }}
            >
              <GlyphShuffle size={12} />
            </button>
            <button
              type="button"
              onClick={() => void prev()}
              aria-label="Previous Track"
              style={{
                width: 30,
                height: 24,
                background: 'rgba(244,246,250,0.05)',
                border: '1px solid rgba(244,246,250,0.18)',
                color: 'var(--accent-quaternary)',
                display: 'grid',
                placeItems: 'center',
                clipPath:
                  'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)',
              }}
            >
              <GlyphPrev size={12} />
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
              className="font-pixel"
              style={{
                height: 28,
                padding: '0 14px',
                background: 'var(--accent-primary)',
                color: 'var(--ink-inverted)',
                fontSize: 9,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                clipPath:
                  'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)',
                opacity: isBuffering ? 0.72 : 1,
              }}
            >
              {isPlaying ? <GlyphPause size={12} color="var(--ink-inverted)" /> : <GlyphPlay size={12} color="var(--ink-inverted)" />}
              <span className="synapse-transport-label">{isPlaying ? 'PAUSE' : 'PLAY'}</span>
            </button>

            <button
              type="button"
              onClick={() => void next()}
              aria-label="Next Track"
              style={{
                width: 30,
                height: 24,
                background: 'rgba(244,246,250,0.05)',
                border: '1px solid rgba(244,246,250,0.18)',
                color: 'var(--accent-quaternary)',
                display: 'grid',
                placeItems: 'center',
                clipPath:
                  'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)',
              }}
            >
              <GlyphNext size={12} />
            </button>
            <button
              type="button"
              onClick={() => void cycleRepeat()}
              aria-label={`Repeat: ${repeatMode}`}
              aria-pressed={repeatMode !== 'off'}
              style={{
                width: 28,
                height: 24,
                background: 'rgba(244,246,250,0.05)',
                border: `1px solid ${repeatMode !== 'off' ? '#ccff00' : 'rgba(244,246,250,0.18)'}`,
                color: repeatMode !== 'off' ? '#ccff00' : '#8ca0c4',
                display: 'grid',
                placeItems: 'center',
                clipPath:
                  'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)',
              }}
            >
              <GlyphRepeat size={12} one={repeatMode === 'one'} />
            </button>
          </div>

          {/* Segmented Skewed Cyan/Lime Seek Meter */}
          <TdrScrubRow />
        </div>

        {/* Right: Stereo L/R VU Bars + Volume + QUEUE + STAGE [F] */}
        <div
          className="synapse-transport-right-cluster"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            paddingLeft: 12,
            borderLeft: '1px solid rgba(244,246,250,0.12)',
          }}
        >
          <span className="synapse-transport-aux" style={{ display: 'contents' }}>
            <TdrStereoVu isPlaying={isPlaying} />
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <button
              type="button"
              onClick={() => void toggleMute()}
              aria-label={muted ? 'Unmute' : 'Mute'}
              style={{ color: muted ? 'var(--accent-tertiary)' : '#8ca0c4', display: 'inline-flex' }}
            >
              {muted || effectiveVolume <= 0.001 ? <VolumeX size={13} /> : <Volume2 size={13} />}
            </button>
            <div
              ref={volRef}
              role="slider"
              tabIndex={0}
              aria-label="Volume"
              className="synapse-transport-vol"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(effectiveVolume * 100)}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setDraggingVol(true);
                applyLinearVolFromClientX(e.clientX);
              }}
              onPointerMove={(e) => {
                if (draggingVol) applyLinearVolFromClientX(e.clientX);
              }}
              onPointerUp={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
                setDraggingVol(false);
              }}
              style={{
                width: 56,
                height: 7,
                background: 'rgba(244,246,250,0.14)',
                cursor: 'pointer',
                touchAction: 'none',
              }}
            >
              <div style={{ width: `${effectiveVolume * 100}%`, height: '100%', background: 'var(--accent-primary)' }} />
            </div>
          </div>

          <button
            type="button"
            onClick={() => toggleQueueDrawer()}
            aria-label="Toggle Up Next Queue"
            aria-pressed={queueDrawerOpen}
            className="font-pixel synapse-transport-compact-btn"
            style={{
              height: 32,
              padding: '0 10px',
              fontSize: 8.5,
              background: queueDrawerOpen ? 'var(--accent-secondary)' : 'rgba(0,229,255,0.13)',
              color: queueDrawerOpen ? 'var(--bg-void)' : 'var(--accent-secondary)',
              boxShadow: 'inset 0 0 0 1px rgba(0,229,255,0.65)',
              clipPath:
                'polygon(6px 0, 100% 0, 100% calc(100% - 6px), calc(100% - 6px) 100%, 0 100%, 0 6px)',
            }}
          >
            Q<span className="synapse-transport-label">UEUE</span> [{queueLength}]
          </button>

          <button
            type="button"
            onClick={() => setFullscreen(true)}
            aria-label="Open Fullscreen Visualizer"
            className="font-pixel synapse-transport-compact-btn"
            style={{
              height: 32,
              padding: '0 11px',
              fontSize: 8.5,
              background: 'rgba(255,51,68,0.18)',
              color: 'var(--accent-tertiary)',
              boxShadow: 'inset 0 0 0 1px rgba(255,51,68,0.75)',
              clipPath:
                'polygon(6px 0, 100% 0, 100% calc(100% - 6px), calc(100% - 6px) 100%, 0 100%, 0 6px)',
            }}
          >
            STAGE<span className="synapse-transport-label"> [F]</span>
          </button>
        </div>
      </footer>
    );
  }

  /* ==========================================================================
     DECK 3: PRISMATIC DITHER (prismatic) — Full-Width Rainbow Bayer Scrubber
     ========================================================================== */
  if (theme === 'prismatic') {
    return (
      <footer
        className="synapse-transport"
        aria-label="Playback Controls"
        style={{
          background: 'rgba(11, 8, 22, 0.90)',
          backdropFilter: 'blur(14px)',
          WebkitBackdropFilter: 'blur(14px)',
          borderLeft: '2px solid var(--accent-primary)',
          borderRight: '2px solid var(--accent-secondary)',
          borderBottom: '2px solid var(--accent-quaternary)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'visible',
        }}
      >
        {/* Full-Width Pixelated Rainbow Bayer Progress Bar */}
        <PrismaticTopScrubber />

        {/* Main Deck Row */}
        <div
          className="synapse-transport-prismatic-grid"
          style={{
            flex: 1,
            display: 'grid',
            gridTemplateColumns: 'minmax(220px, 380px) 1fr auto',
            alignItems: 'center',
            padding: '0 16px 0 0',
            gap: 16,
          }}
        >
          {/* Flush-left cover + RGB-split title */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, height: '100%' }}>
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              title="Open Fullscreen Visualizer (F)"
              aria-label="Open Fullscreen Visualizer (F)"
              style={{
                width: 71,
                height: 71,
                flexShrink: 0,
                borderRight: '2px solid var(--accent-secondary)',
                background: '#0a0714',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 0,
                cursor: 'pointer',
              }}
            >
              {currentTrack ? (
                <ArtworkPlate
                  url={currentTrack.artworkUrl}
                  alt={currentTrack.title}
                  size={71}
                  eager
                  showRegistration={false}
                />
              ) : (
                <GlyphDisc size={22} color="var(--accent-quaternary)" />
              )}
            </button>

            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <button
                  type="button"
                  onClick={openTrackAlbum}
                  className="font-syne"
                  style={{
                    fontSize: 15,
                    fontWeight: 800,
                    color: 'var(--ink-on-primary)',
                    textShadow: '-1px 0 0 rgba(0,240,255,0.68), 1px 0 0 rgba(255,46,136,0.72)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    textAlign: 'left',
                  }}
                >
                  {currentTrack ? currentTrack.title : 'Deck Idle'}
                </button>
                {currentTrack && (
                  <>
                    <button
                      type="button"
                      onClick={() => void toggleFavoriteTrack(currentTrack)}
                      aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                      style={{ color: isFav ? 'var(--accent-primary)' : 'rgba(240,232,255,0.45)', display: 'inline-flex', flexShrink: 0 }}
                    >
                      <Heart size={13} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                    <AddToPlaylistButton
                      track={currentTrack}
                      compact
                      placement="up"
                      align="left"
                      buttonClassName=""
                      buttonStyle={PRISMATIC_ADD_PLAYLIST_STYLE}
                    />
                  </>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 12,
                    color: 'rgba(240,232,255,0.76)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {currentTrack ? currentTrack.artistName : 'Pick a record'}
                </span>
                {currentTrack && (
                  <QualityBadge
                    className="font-mono"
                    style={PRISMATIC_QUALITY_STYLE}
                    errorStyle={PRISMATIC_QUALITY_ERROR_STYLE}
                    placement="up"
                    align="left"
                  />
                )}
              </div>
            </div>
          </div>

          {/* Center Controls + Glowing Magenta/Cyan Play Key */}
          <div className="synapse-transport-center" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 11 }}>
            <span className="synapse-transport-aux" style={{ display: 'contents' }}>
              <PrismaticElapsedTime />
            </span>

            <button
              type="button"
              onClick={() => void toggleShuffle()}
              aria-label="Toggle Shuffle"
              aria-pressed={shuffle}
              style={{
                width: 32,
                height: 32,
                border: `1px solid ${shuffle ? 'var(--accent-tertiary)' : 'rgba(255,255,255,0.16)'}`,
                background: shuffle ? 'rgba(255,214,10,0.14)' : 'rgba(255,255,255,0.05)',
                color: shuffle ? 'var(--accent-tertiary)' : 'var(--ink-on-primary)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphShuffle size={13} />
            </button>

            <button
              type="button"
              onClick={() => void prev()}
              aria-label="Previous Track"
              style={{
                width: 32,
                height: 32,
                border: '1px solid rgba(255,255,255,0.16)',
                background: 'rgba(255,255,255,0.05)',
                color: 'var(--ink-on-primary)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphPrev size={13} />
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
              style={{
                width: 42,
                height: 42,
                background:
                  'linear-gradient(135deg, var(--accent-primary) 0%, var(--accent-quaternary) 55%, var(--accent-secondary) 100%)',
                border: '2px solid var(--ink-on-primary)',
                color: 'var(--ink-on-primary)',
                boxShadow: '0 0 16px rgba(255,46,136,0.58)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isBuffering ? 0.72 : 1,
              }}
            >
              {isPlaying ? <GlyphPause size={15} /> : <GlyphPlay size={15} />}
            </button>

            <button
              type="button"
              onClick={() => void next()}
              aria-label="Next Track"
              style={{
                width: 32,
                height: 32,
                border: '1px solid rgba(255,255,255,0.16)',
                background: 'rgba(255,255,255,0.05)',
                color: 'var(--ink-on-primary)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphNext size={13} />
            </button>

            <button
              type="button"
              onClick={() => void cycleRepeat()}
              aria-label={`Repeat: ${repeatMode}`}
              aria-pressed={repeatMode !== 'off'}
              style={{
                width: 32,
                height: 32,
                border: `1px solid ${repeatMode !== 'off' ? '#ffd60a' : 'rgba(255,255,255,0.16)'}`,
                background: repeatMode !== 'off' ? 'rgba(255,214,10,0.14)' : 'rgba(255,255,255,0.05)',
                color: repeatMode !== 'off' ? '#ffd60a' : '#ffffff',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphRepeat size={13} one={repeatMode === 'one'} />
            </button>

            <span className="synapse-transport-aux" style={{ display: 'contents' }}>
              <PrismaticDurationTime />
            </span>
          </div>

          {/* Right: Prismatic Volume + Queue + Glowing Stage [F] */}
          <div className="synapse-transport-right-cluster" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                onClick={() => void toggleMute()}
                aria-label={muted ? 'Unmute' : 'Mute'}
                style={{ color: muted ? 'var(--accent-primary)' : 'rgba(240,232,255,0.75)', display: 'inline-flex' }}
              >
                {muted || effectiveVolume <= 0.001 ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
              <div
                ref={volRef}
                role="slider"
                tabIndex={0}
                aria-label="Volume"
                className="synapse-transport-vol"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(effectiveVolume * 100)}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDraggingVol(true);
                  applyLinearVolFromClientX(e.clientX);
                }}
                onPointerMove={(e) => {
                  if (draggingVol) applyLinearVolFromClientX(e.clientX);
                }}
                onPointerUp={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setDraggingVol(false);
                }}
                style={{
                  width: 74,
                  height: 7,
                  background: 'rgba(255,255,255,0.12)',
                  border: '1px solid rgba(255,255,255,0.18)',
                  cursor: 'pointer',
                  touchAction: 'none',
                }}
              >
                <div
                  style={{
                    width: `${effectiveVolume * 100}%`,
                    height: '100%',
                    background: 'linear-gradient(90deg, var(--accent-secondary), var(--accent-primary))',
                  }}
                />
              </div>
            </div>

            <button
              type="button"
              onClick={() => toggleQueueDrawer()}
              aria-label="Toggle Up Next Queue"
              aria-pressed={queueDrawerOpen}
              className="synapse-transport-compact-btn"
              style={{
                height: 34,
                padding: '0 11px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                background: queueDrawerOpen ? 'rgba(0,240,255,0.22)' : 'rgba(255,255,255,0.06)',
                border: '1.5px solid var(--accent-secondary)',
                color: 'var(--ink-on-primary)',
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              <span>
                Q<span className="synapse-transport-label">ueue</span>
              </span>
              <span
                className="font-mono"
                style={{
                  padding: '1px 5px',
                  background: 'var(--accent-secondary)',
                  color: 'var(--ink-on-secondary)',
                  fontSize: 10,
                  fontWeight: 700,
                }}
              >
                {queueLength}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setFullscreen(true)}
              aria-label="Open Fullscreen Visualizer"
              className="font-syne synapse-transport-compact-btn"
              style={{
                height: 36,
                padding: '0 13px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                background:
                  'linear-gradient(95deg, rgba(255,46,136,0.92) 0%, rgba(139,61,255,0.92) 50%, rgba(0,240,255,0.92) 100%)',
                border: '2px solid var(--ink-on-primary)',
                color: 'var(--ink-on-primary)',
                fontSize: 12,
                fontWeight: 800,
                letterSpacing: '0.07em',
                boxShadow: '0 0 16px rgba(255,46,136,0.6), 0 0 22px rgba(0,240,255,0.4)',
              }}
            >
              <span>STAGE</span>
              <span
                className="font-mono synapse-transport-label"
                style={{
                  padding: '1px 5px',
                  background: 'rgba(11,8,22,0.85)',
                  border: '1px solid rgba(255,255,255,0.65)',
                  color: 'var(--accent-tertiary)',
                  fontSize: 10,
                }}
              >
                F
              </span>
            </button>
          </div>
        </div>
      </footer>
    );
  }

  /* ==========================================================================
     DECK 4: ACID RISOGRAPH (acid_riso) — Solid Carbon-Ink Deck, Pink & Yellow
     ========================================================================== */
  if (theme === 'acid_riso') {
    return (
      <footer
        className="synapse-transport synapse-transport--grid"
        aria-label="Playback Controls"
        style={{
          background: 'var(--accent-quaternary)',
          color: 'var(--bg-elevated)',
          borderTop: '3px solid var(--accent-quaternary)',
          boxShadow: 'inset 0 2px 0 rgba(243,237,224,0.12)',
          padding: '0 18px',
          display: 'grid',
          gridTemplateColumns: 'minmax(220px, 340px) 1fr auto',
          alignItems: 'center',
          gap: 18,
        }}
      >
        {/* Left: Cover with Pink Offset Shadow + Meta */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <button
            type="button"
            onClick={() => setFullscreen(true)}
            title="Open Fullscreen Visualizer (F)"
            aria-label="Open Fullscreen Visualizer (F)"
            style={{
              width: 50,
              height: 50,
              border: '2px solid var(--bg-elevated)',
              boxShadow: '3px 3px 0 var(--accent-primary)',
              flexShrink: 0,
              padding: 0,
              lineHeight: 0,
              background: '#1c1b22',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            {currentTrack ? (
              <ArtworkPlate
                url={currentTrack.artworkUrl}
                alt={currentTrack.title}
                size={46}
                eager
                showRegistration={false}
              />
            ) : (
              <GlyphDisc size={20} color="var(--accent-tertiary)" />
            )}
          </button>

          <div style={{ minWidth: 0, flex: 1 }}>
            <button
              type="button"
              onClick={openTrackAlbum}
              className="font-display"
              style={{
                fontSize: 15,
                fontWeight: 700,
                color: 'var(--bg-surface-solid)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                display: 'block',
                maxWidth: '100%',
                textAlign: 'left',
              }}
            >
              {currentTrack ? currentTrack.title : 'Deck Idle'}
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 2, minWidth: 0 }}>
              <span
                style={{
                  fontSize: 11.5,
                  color: 'rgba(243,237,224,0.74)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  minWidth: 0,
                }}
              >
                {currentTrack ? currentTrack.artistName : 'Drop a record'}
              </span>
              {currentTrack && (
                <span className="synapse-transport-aux" style={{ display: 'contents' }}>
                  <QualityBadge
                    className="font-pixel"
                    style={RISO_QUALITY_STYLE}
                    errorStyle={RISO_QUALITY_ERROR_STYLE}
                    placement="up"
                    align="left"
                  />
                </span>
              )}
            </div>
          </div>

          {currentTrack && (
            <div
              className="synapse-transport-label"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}
            >
              <button
                type="button"
                onClick={() => void toggleFavoriteTrack(currentTrack)}
                aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                style={{
                  width: 28,
                  height: 28,
                  border: '1.5px solid rgba(243,237,224,0.28)',
                  color: isFav ? 'var(--accent-primary)' : 'rgba(243,237,224,0.45)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Heart size={13} fill={isFav ? 'currentColor' : 'none'} />
              </button>
              <AddToPlaylistButton
                track={currentTrack}
                compact
                placement="up"
                align="left"
                buttonClassName=""
                buttonStyle={RISO_ADD_PLAYLIST_STYLE}
              />
            </div>
          )}
        </div>

        {/* Center: Bold Acid-Yellow Play Key + Fluorescent-Pink / Acid-Yellow Progress Track */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <div className="synapse-transport-center" style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <button
              type="button"
              onClick={() => void toggleShuffle()}
              aria-label="Toggle Shuffle"
              aria-pressed={shuffle}
              style={{
                width: 28,
                height: 28,
                border: `1.5px solid ${shuffle ? 'var(--accent-primary)' : 'rgba(243,237,224,0.3)'}`,
                color: shuffle ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphShuffle size={12} />
            </button>

            <button
              type="button"
              onClick={() => void prev()}
              aria-label="Previous Track"
              style={{
                width: 28,
                height: 28,
                border: '1.5px solid rgba(243,237,224,0.3)',
                color: 'var(--bg-elevated)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphPrev size={12} />
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
              style={{
                width: 44,
                height: 32,
                background: 'var(--accent-tertiary)',
                color: 'var(--accent-quaternary)',
                border: '2px solid var(--bg-surface-solid)',
                boxShadow: '3px 3px 0 var(--accent-primary)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isBuffering ? 0.72 : 1,
              }}
            >
              {isPlaying ? <GlyphPause size={14} color="var(--accent-quaternary)" /> : <GlyphPlay size={14} color="var(--accent-quaternary)" />}
            </button>

            <button
              type="button"
              onClick={() => void next()}
              aria-label="Next Track"
              style={{
                width: 28,
                height: 28,
                border: '1.5px solid rgba(243,237,224,0.3)',
                color: 'var(--bg-elevated)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphNext size={12} />
            </button>

            <button
              type="button"
              onClick={() => void cycleRepeat()}
              aria-label={`Repeat: ${repeatMode}`}
              aria-pressed={repeatMode !== 'off'}
              style={{
                width: 28,
                height: 28,
                border: `1.5px solid ${repeatMode !== 'off' ? '#ff2a85' : 'rgba(243,237,224,0.3)'}`,
                color: repeatMode !== 'off' ? '#ff2a85' : '#f3ede0',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GlyphRepeat size={12} one={repeatMode === 'one'} />
            </button>
          </div>

          <AcidRisoScrubRow />
        </div>

        {/* Right: Yellow Volume + Queue + Pink Stage [F] */}
        <div className="synapse-transport-right-cluster" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => void toggleMute()}
              aria-label={muted ? 'Unmute' : 'Mute'}
              style={{ color: muted ? 'var(--accent-primary)' : 'var(--bg-elevated)', display: 'inline-flex' }}
            >
              {muted || effectiveVolume <= 0.001 ? <VolumeX size={13} /> : <Volume2 size={13} />}
            </button>
            <div
              ref={volRef}
              role="slider"
              tabIndex={0}
              aria-label="Volume"
              className="synapse-transport-vol"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(effectiveVolume * 100)}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setDraggingVol(true);
                applyLinearVolFromClientX(e.clientX);
              }}
              onPointerMove={(e) => {
                if (draggingVol) applyLinearVolFromClientX(e.clientX);
              }}
              onPointerUp={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
                setDraggingVol(false);
              }}
              style={{
                width: 70,
                height: 8,
                background: '#23212a',
                border: '1.5px solid rgba(243,237,224,0.55)',
                cursor: 'pointer',
                touchAction: 'none',
              }}
            >
              <div style={{ width: `${effectiveVolume * 100}%`, height: '100%', background: 'var(--accent-tertiary)' }} />
            </div>
          </div>

          <button
            type="button"
            onClick={() => toggleQueueDrawer()}
            aria-label="Toggle Up Next Queue"
            aria-pressed={queueDrawerOpen}
            className="font-pixel synapse-transport-compact-btn"
            style={{
              fontSize: 8.5,
              padding: '6px 8px',
              border: `1.5px solid ${queueDrawerOpen ? 'var(--accent-tertiary)' : 'rgba(243,237,224,0.45)'}`,
              background: queueDrawerOpen ? 'var(--accent-tertiary)' : 'transparent',
              color: queueDrawerOpen ? 'var(--accent-quaternary)' : 'var(--bg-elevated)',
            }}
          >
            Q<span className="synapse-transport-label">UEUE</span> {queueLength}
          </button>

          <button
            type="button"
            onClick={() => setFullscreen(true)}
            aria-label="Open Fullscreen Visualizer"
            className="font-pixel synapse-transport-compact-btn"
            style={{
              fontSize: 9.5,
              padding: '7px 10px',
              background: 'var(--accent-primary)',
              color: 'var(--bg-surface-solid)',
              border: '2px solid var(--bg-surface-solid)',
              boxShadow: '3px 3px 0 var(--accent-tertiary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <span style={{ width: 6, height: 6, background: 'var(--accent-tertiary)', display: 'inline-block' }} />
            <span>
              STAGE<span className="synapse-transport-label"> [F]</span>
            </span>
          </button>
        </div>
      </footer>
    );
  }

  /* ==========================================================================
     DECK 5: ART-FLOOD TAPESTRY (art_flood) — Whisper-Clean Translucent Ink Wash
     ========================================================================== */
  return (
    <footer
      className="synapse-transport synapse-transport--artflood"
      aria-label="Playback Controls"
      style={{
        background: 'rgba(10, 9, 20, 0.80)',
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '3px 18px 0',
        gap: 16,
      }}
    >
      {/* Full-Bleed 2px Terracotta-to-Gold Hairline Scrubber */}
      <ArtFloodTopScrubber />

      {/* Left: Minimal Cover + Track */}
      <div
        className="synapse-transport-artflood-left"
        style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0, width: 320 }}
      >
        <button
          type="button"
          onClick={() => setFullscreen(true)}
          title="Open Fullscreen Visualizer (F)"
          aria-label="Open Fullscreen Visualizer (F)"
          style={{
            width: 44,
            height: 44,
            flexShrink: 0,
            padding: 0,
            lineHeight: 0,
            background: 'rgba(250,246,238,0.06)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          {currentTrack ? (
            <ArtworkPlate
              url={currentTrack.artworkUrl}
              alt={currentTrack.title}
              size={44}
              eager
              showRegistration={false}
            />
          ) : (
            <GlyphDisc size={18} color="rgba(250,246,238,0.45)" />
          )}
        </button>

        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <button
              type="button"
              onClick={openTrackAlbum}
              style={{
                fontSize: 13.5,
                fontWeight: 700,
                color: 'var(--ink-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                textAlign: 'left',
              }}
            >
              {currentTrack ? currentTrack.title : 'Deck Idle'}
            </button>
            {currentTrack && (
              <>
                <button
                  type="button"
                  onClick={() => void toggleFavoriteTrack(currentTrack)}
                  aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                  style={{
                    color: isFav ? 'var(--accent-secondary)' : 'rgba(250,246,238,0.4)',
                    display: 'inline-flex',
                    flexShrink: 0,
                  }}
                >
                  <Heart size={12} fill={isFav ? 'currentColor' : 'none'} />
                </button>
                <AddToPlaylistButton
                  track={currentTrack}
                  compact
                  placement="up"
                  align="left"
                  buttonClassName=""
                  buttonStyle={ART_FLOOD_ADD_PLAYLIST_STYLE}
                />
              </>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                fontSize: 11.5,
                color: 'rgba(250,246,238,0.62)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
              }}
            >
              {currentTrack ? currentTrack.artistName : 'Explore Discover'}
            </span>
            {currentTrack && (
              <QualityBadge
                className="font-mono"
                style={ART_FLOOD_QUALITY_STYLE}
                actionStyle={ART_FLOOD_QUALITY_ACTION_STYLE}
                placement="up"
                align="left"
              />
            )}
          </div>
        </div>
      </div>

      {/* Center: Clean Minimal Transport + Elapsed/Duration */}
      <div className="synapse-transport-center" style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
        <span className="synapse-transport-aux" style={{ display: 'contents' }}>
          <ArtFloodElapsedTime />
        </span>

        <button
          type="button"
          onClick={() => void toggleShuffle()}
          aria-label="Toggle Shuffle"
          aria-pressed={shuffle}
          style={{
            width: 30,
            height: 30,
            color: shuffle ? 'var(--accent-primary)' : 'rgba(250,246,238,0.75)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <GlyphShuffle size={13} />
        </button>

        <button
          type="button"
          onClick={() => void prev()}
          aria-label="Previous Track"
          style={{
            width: 30,
            height: 30,
            color: 'rgba(250,246,238,0.85)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <GlyphPrev size={13} />
        </button>

        <button
          type="button"
          onClick={() => void togglePlayPause()}
          aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
          style={{
            width: 36,
            height: 36,
            background: 'var(--ink-primary)',
            color: 'var(--bg-void)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            opacity: isBuffering ? 0.72 : 1,
          }}
        >
          {isPlaying ? <GlyphPause size={15} color="var(--bg-void)" /> : <GlyphPlay size={15} color="var(--bg-void)" />}
        </button>

        <button
          type="button"
          onClick={() => void next()}
          aria-label="Next Track"
          style={{
            width: 30,
            height: 30,
            color: 'rgba(250,246,238,0.85)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <GlyphNext size={13} />
        </button>

        <button
          type="button"
          onClick={() => void cycleRepeat()}
          aria-label={`Repeat: ${repeatMode}`}
          aria-pressed={repeatMode !== 'off'}
          style={{
            width: 30,
            height: 30,
            color: repeatMode !== 'off' ? '#e8a23c' : 'rgba(250,246,238,0.75)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <GlyphRepeat size={13} one={repeatMode === 'one'} />
        </button>

        <span className="synapse-transport-aux" style={{ display: 'contents' }}>
          <ArtFloodDurationTime />
        </span>
      </div>

      {/* Right: Stepped Minimal Volume + Hairline Queue + Pixelated Stage [F] */}
      <div
        className="synapse-transport-artflood-right"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12, width: 320 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => void toggleMute()}
            aria-label={muted ? 'Unmute' : 'Mute'}
            style={{ color: muted ? 'var(--accent-secondary)' : 'rgba(250,246,238,0.72)', display: 'inline-flex' }}
          >
            {muted || effectiveVolume <= 0.001 ? <VolumeX size={13} /> : <Volume2 size={13} />}
          </button>
          <div
            ref={volRef}
            role="slider"
            tabIndex={0}
            aria-label="Volume"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(effectiveVolume * 100)}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDraggingVol(true);
              applyLinearVolFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (draggingVol) applyLinearVolFromClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              setDraggingVol(false);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'flex-end',
              gap: 2,
              height: 15,
              cursor: 'pointer',
              touchAction: 'none',
            }}
          >
            {Array.from({ length: VOLUME_STEPS }, (_, idx) => (
              <span
                key={idx}
                style={{
                  width: 3,
                  height: 4 + idx * 1.1,
                  background: idx < litBars ? 'var(--ink-primary)' : 'rgba(250,246,238,0.22)',
                  display: 'block',
                }}
              />
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={() => toggleQueueDrawer()}
          aria-label="Toggle Up Next Queue"
          aria-pressed={queueDrawerOpen}
          className="synapse-transport-compact-btn"
          style={{
            height: 30,
            padding: '0 10px',
            border: `1px solid ${queueDrawerOpen ? 'var(--ink-primary)' : 'rgba(250,246,238,0.24)'}`,
            background: queueDrawerOpen ? 'rgba(250,246,238,0.12)' : 'transparent',
            color: 'var(--ink-primary)',
            fontSize: 12,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <ListOrdered size={13} />
          <span className="synapse-transport-label">Queue</span>
          {queueLength > 0 && (
            <span className="font-mono" style={{ fontSize: 10, color: 'var(--accent-primary)' }}>
              {queueLength}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setFullscreen(true)}
          aria-label="Open Fullscreen Visualizer"
          className="font-pixel synapse-transport-compact-btn"
          style={{
            height: 30,
            padding: '0 10px',
            background: 'linear-gradient(135deg, var(--accent-primary) 0%, var(--accent-secondary) 100%)',
            color: 'var(--bg-void)',
            fontSize: 9.5,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            outline: '1px solid rgba(250,246,238,0.45)',
            outlineOffset: -1,
          }}
        >
          <GlyphStage size={12} color="var(--bg-void)" />
          <span className="synapse-transport-label">STAGE</span>
          <span
            className="font-mono synapse-transport-label"
            style={{
              background: 'rgba(12,11,22,0.85)',
              color: '#f6e7c8',
              padding: '1px 4px',
              fontSize: 9.5,
            }}
          >
            F
          </span>
        </button>
      </div>
    </footer>
  );
});
