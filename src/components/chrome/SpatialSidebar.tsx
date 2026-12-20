import { hideSeekHover, showSeekHover, wheelSeek } from './SeekAssist';
import { volumeWheelStep } from '../../services/wheelSteps';
import { shortcutLabel } from '../../services/platform';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  Heart,
  ListStart,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { Track } from '../../types/synapse';
import { usePlayerStore } from '../../stores/playerStore';
import { useCompactMode } from '../compact/compactMode';
import { isLowPerf } from '../../services/perfTier';
import { useNavigationStore } from '../../stores/navigationStore';
import { useThemeStore } from '../../stores/themeStore';
import { audioStreamBridge } from '../../services/audioStream';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { VirtualList } from '../common/VirtualWindow';
import { AddToPlaylistButton } from '../views/_shared';
import { QualityBadge, usePlaybackStatus } from './PlaybackPath';
import {
  GlyphDisc,
  GlyphNext,
  GlyphPause,
  GlyphPlay,
  GlyphPrev,
  GlyphRepeat,
  GlyphShuffle,
} from '../visual/SynapseIcons';

const VOLUME_STEPS = 10;

const SIDEBAR_ADD_TO_PLAYLIST_STYLE: React.CSSProperties = {
  width: 22,
  height: 22,
  color: 'var(--ink-secondary)',
  background: '#252538',
};

/** Queue reference is structurally stabilized in playerStore.applySnapshot/applyTick */
function useStableQueue(): Track[] {
  return usePlayerStore((s) => s.queue);
}

const NOUS_QUALITY_STYLE: React.CSSProperties = {
  fontSize: 9.5,
  color: 'var(--ink-secondary)',
  background: '#11111d',
  border: '1px solid rgba(255,255,255,0.12)',
  padding: '1px 5px',
  height: 18,
};

const NOUS_QUALITY_ERROR_STYLE: React.CSSProperties = {
  color: 'var(--accent-danger)',
  borderColor: 'var(--accent-danger)',
};

function formatTimecode(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatTotalDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Real-time 16-band pixel LED spectrum canvas driven by audioStreamBridge */
const MiniPixelSpectrum: React.FC<{ isPlaying: boolean }> = React.memo(({ isPlaying }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const isCompact = useCompactMode((s) => s.mode !== 'normal');
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;

  useEffect(() => {
    if (fullscreenOpen) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 288;
    const H = 38;
    canvas.width = W;
    canvas.height = H;

    const BANDS = 16;
    const peaks = new Float32Array(BANDS);
    const levels = new Float32Array(BANDS);

    const drawResting = () => {
      ctx.fillStyle = '#090912';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
      for (let y = 2; y < H; y += 4) ctx.fillRect(0, y, W, 1);
      const gap = 4;
      const barW = Math.floor((W - (BANDS + 1) * gap) / BANDS);
      const totalUsed = BANDS * barW + (BANDS - 1) * gap;
      const startX = Math.floor((W - totalUsed) / 2);
      const segH = 3;
      const segGap = 1;
      for (let i = 0; i < BANDS; i++) {
        const x = startX + i * (barW + gap);
        ctx.fillStyle = '#415fd6';
        ctx.fillRect(x, H - 2 - (segH + segGap), barW, segH);
      }
    };

    // Dormant when paused, hidden, compact, calm/hyperfocus, or low-perf -> 0 rAF/sec idle!
    if (!isPlaying || isCompact || sensoryLevel === 'hyperfocus' || isLowPerf()) {
      drawResting();
      return;
    }

    let rafId = 0;
    let lastDraw = 0;

    const drawFrame = (now: number) => {
      if (document.hidden || !playingRef.current) {
        rafId = 0;
        drawResting();
        return;
      }
      rafId = requestAnimationFrame(drawFrame);
      if (now - lastDraw < 33) return; // ~30fps
      const dt = Math.min(0.1, (now - (lastDraw || now)) / 1000);
      lastDraw = now;

      const frame = audioStreamBridge.sampleFrame(dt);
      const energy = audioStreamBridge.getLatestEnergy();
      const t = now * 0.0022;

      ctx.fillStyle = '#090912';
      ctx.fillRect(0, 0, W, H);

      // Subtle horizontal scanlines inside CRT well
      ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
      for (let y = 2; y < H; y += 4) {
        ctx.fillRect(0, y, W, 1);
      }

      const gap = 4;
      const barW = Math.floor((W - (BANDS + 1) * gap) / BANDS);
      const totalUsed = BANDS * barW + (BANDS - 1) * gap;
      const startX = Math.floor((W - totalUsed) / 2);
      const segH = 3;
      const segGap = 1;
      const maxSegs = Math.floor((H - 4) / (segH + segGap));

      for (let i = 0; i < BANDS; i++) {
        // Pair 32 Bark bands (indices 32..63) into 16 visual bands
        const barkA = frame[32 + i * 2] ?? 0;
        const barkB = frame[32 + i * 2 + 1] ?? 0;
        const ripple = 0.04 * (0.5 + 0.5 * Math.sin(t * 3.1 + i * 0.7));
        const target = Math.min(1, Math.max(0.06, ((barkA + barkB) * 0.55 + energy * 0.16) * 1.15 + ripple));

        const smooth = target > levels[i] ? 0.45 : 0.22;
        levels[i] += (target - levels[i]) * smooth;

        if (levels[i] >= peaks[i]) {
          peaks[i] = levels[i];
        } else {
          peaks[i] = Math.max(levels[i], peaks[i] - dt * 0.55);
        }

        const x = startX + i * (barW + gap);
        const litSegs = Math.max(1, Math.round(levels[i] * maxSegs));

        for (let s = 0; s < litSegs; s++) {
          const frac = s / Math.max(1, maxSegs - 1);
          const y = H - 2 - (s + 1) * (segH + segGap);
          if (frac > 0.76) {
            ctx.fillStyle = '#e85838'; // Vermilion peak
          } else if (frac > 0.42) {
            ctx.fillStyle = '#f2b84b'; // Nous amber gold
          } else {
            ctx.fillStyle = '#415fd6'; // Royal cobalt base
          }
          ctx.fillRect(x, y, barW, segH);
        }

        // Crisp peak hold pixel
        const peakSeg = Math.min(maxSegs - 1, Math.max(litSegs, Math.round(peaks[i] * maxSegs)));
        const py = H - 2 - (peakSeg + 1) * (segH + segGap);
        ctx.fillStyle = '#f3f1ff';
        ctx.fillRect(x, py, barW, 2);
      }
    };

    const onVis = () => {
      if (!document.hidden && !rafId && playingRef.current) {
        lastDraw = 0;
        rafId = requestAnimationFrame(drawFrame);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) rafId = requestAnimationFrame(drawFrame);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [fullscreenOpen, isCompact, isPlaying, sensoryLevel]);

  return (
    <div
      style={{
        height: 44,
        width: '100%',
        background: '#090912',
        border: '1px solid #06060b',
        boxShadow:
          'inset 1px 1px 0 rgba(0, 0, 0, 0.9), inset -1px -1px 0 rgba(255, 255, 255, 0.14)',
        padding: 3,
      }}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pixelated"
        style={{ width: '100%', height: '100%', display: 'block' }}
      />
    </div>
  );
});

/** Isolated 10Hz scrubber + timecode readout — ONLY subscriber to positionMs / durationMs in SpatialSidebar */
const SidebarScrubber: React.FC = React.memo(() => {
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const hasTrack = usePlayerStore((s) => s.currentTrack !== null);
  const trackDurationMs = usePlayerStore((s) => s.currentTrack?.durationMs ?? 0);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const seek = usePlayerStore((s) => s.seek);

  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubPreviewRef = useRef(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPreviewMs, setScrubPreviewMs] = useState(0);
  const [showRemaining, setShowRemaining] = useState(false);

  const effectiveDuration = durationMs > 0 ? durationMs : trackDurationMs;
  const canSeek = hasTrack && effectiveDuration > 0;
  const displayPos = isScrubbing ? scrubPreviewMs : positionMs;
  const remainingMs = Math.max(0, effectiveDuration - displayPos);
  const progressPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (displayPos / effectiveDuration) * 100))
      : 0;

  const computeMsFromClientX = (clientX: number): number => {
    const el = scrubRef.current;
    if (!el || effectiveDuration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * effectiveDuration);
  };

  return (
    <div
      style={{
        background: '#1b1b2c',
        border: '1px solid #06060b',
        boxShadow:
          'inset 1px 1px 0 rgba(255,255,255,0.10), inset -1px -1px 0 rgba(0,0,0,0.55)',
        padding: '7px 8px 6px',
      }}
    >
      <div
        ref={scrubRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track seek position"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDuration)}
        aria-valuenow={Math.round(displayPos)}
        className="synapse-scrub-hit"
        onPointerDown={(e) => {
          if (!canSeek || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const ms = computeMsFromClientX(e.clientX);
          scrubPreviewRef.current = ms;
          setScrubPreviewMs(ms);
          setIsScrubbing(true);
          showSeekHover(e, ms, true);
        }}
        onPointerMove={(e) => {
          if (!canSeek) return;
          const ms = computeMsFromClientX(e.clientX);
          showSeekHover(e, ms, isScrubbing);
          if (!isScrubbing) return;
          scrubPreviewRef.current = ms;
          setScrubPreviewMs(ms);
        }}
        onPointerLeave={() => {
          if (!isScrubbing) hideSeekHover();
        }}
        onWheel={wheelSeek}
        onPointerUp={(e) => {
          if (!isScrubbing) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          const ms = computeMsFromClientX(e.clientX);
          scrubPreviewRef.current = ms;
          setIsScrubbing(false);
          void seek(ms);
        }}
        onPointerCancel={(e) => {
          if (!isScrubbing) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          setIsScrubbing(false);
          void seek(scrubPreviewRef.current);
        }}
        onKeyDown={(e) => {
          if (!canSeek) return;
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            void seek(Math.min(effectiveDuration, positionMs + 5000));
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            void seek(Math.max(0, positionMs - 5000));
          }
        }}
        style={{
          height: 11,
          width: '100%',
          background: '#0c0c14',
          border: '1px solid #06060b',
          boxShadow:
            'inset 1px 1px 0 rgba(0,0,0,0.85), inset -1px -1px 0 rgba(255,255,255,0.14)',
          position: 'relative',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${progressPct}%`,
            background:
              'repeating-linear-gradient(90deg, var(--accent-primary) 0px, var(--accent-primary) 4px, #d49428 4px, #d49428 5px)',
            position: 'relative',
            pointerEvents: 'none',
          }}
        >
          {canSeek && (
            <span
              style={{
                position: 'absolute',
                right: -1,
                top: 0,
                bottom: 0,
                width: 3,
                background: 'var(--ink-on-secondary)',
              }}
            />
          )}
        </div>
      </div>

      <div
        className="font-mono"
        style={{
          marginTop: 4,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontSize: 10.5,
        }}
      >
        <span style={{ color: 'var(--accent-primary)', fontWeight: 500 }}>
          {formatTimecode(displayPos)}
        </span>
        <span className="font-pixel" style={{ fontSize: 8, color: 'var(--ink-muted)' }}>
          {isPlaying ? 'PLAY' : 'PAUSE'}
        </span>
        <button
          type="button"
          onClick={() => setShowRemaining((v) => !v)}
          title="Toggle remaining time"
          className="font-mono"
          style={{ fontSize: 10.5, color: 'var(--ink-secondary)' }}
        >
          {showRemaining && effectiveDuration > 0
            ? `-${formatTimecode(remainingMs)}`
            : formatTimecode(effectiveDuration)}
        </button>
      </div>
    </div>
  );
});

/** Isolated volume slider so dragging volume never re-renders Now Playing or Up Next */
const SidebarVolumeBar: React.FC = React.memo(() => {
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);

  const volRef = useRef<HTMLDivElement | null>(null);
  const [draggingVol, setDraggingVol] = useState(false);

  const effectiveVolume = muted ? 0 : volume;
  const litBars =
    effectiveVolume <= 0.001
      ? 0
      : Math.min(VOLUME_STEPS, Math.max(1, Math.round(effectiveVolume * VOLUME_STEPS)));

  const applyVolumeFromClientX = (clientX: number) => {
    const el = volRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const rel = clientX - rect.left;
    if (rel <= 2) {
      void setVolume(0);
      return;
    }
    const step = Math.min(
      VOLUME_STEPS,
      Math.max(1, Math.ceil((rel / Math.max(1, rect.width)) * VOLUME_STEPS))
    );
    void setVolume(step / VOLUME_STEPS);
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <div
        title={`Volume ${Math.round(effectiveVolume * 100)}%`}
        onWheel={(e) => {
          const step = volumeWheelStep(e);
          if (step === 0) return;
          const delta = step * 0.05;
          const baseVol = muted ? 0 : volume;
          void setVolume(Math.max(0, Math.min(1, Math.round((baseVol + delta) * 100) / 100)));
        }}
        style={{
          flex: 1,
          height: 30,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '0 7px',
          background: '#0c0c14',
          border: '1px solid #06060b',
          boxShadow:
            'inset 1px 1px 0 rgba(0,0,0,0.85), inset -1px -1px 0 rgba(255,255,255,0.14)',
        }}
      >
        <button
          type="button"
          onClick={() => void toggleMute()}
          aria-label={muted ? 'Unmute' : 'Mute'}
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
          style={{
            color: muted || effectiveVolume <= 0.001 ? 'var(--accent-tertiary)' : 'var(--ink-secondary)',
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          {muted || effectiveVolume <= 0.001 ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>

        <div
          ref={volRef}
          role="slider"
          tabIndex={0}
          aria-label="Output volume"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(effectiveVolume * 100)}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDraggingVol(true);
            applyVolumeFromClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (!draggingVol) return;
            applyVolumeFromClientX(e.clientX);
          }}
          onPointerUp={(e) => {
            if (!draggingVol) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            setDraggingVol(false);
          }}
          onPointerCancel={(e) => {
            if (!draggingVol) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            setDraggingVol(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              void setVolume(Math.min(1, Math.round((effectiveVolume + 0.1) * 10) / 10));
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              void setVolume(Math.max(0, Math.round((effectiveVolume - 0.1) * 10) / 10));
            }
          }}
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'flex-end',
            gap: 2.5,
            height: 15,
            cursor: 'pointer',
            touchAction: 'none',
          }}
        >
          {Array.from({ length: VOLUME_STEPS }, (_, idx) => {
            const on = idx < litBars;
            const h = 5 + idx * 1.1;
            const color = !on
              ? '#222234'
              : idx >= 8
                ? 'var(--accent-tertiary)'
                : idx >= 5
                  ? 'var(--accent-primary)'
                  : 'var(--accent-secondary)';
            return (
              <span
                key={idx}
                style={{
                  flex: 1,
                  height: h,
                  background: color,
                  border: '1px solid #06060b',
                  display: 'block',
                }}
              />
            );
          })}
        </div>

        <span
          className="font-mono"
          style={{ fontSize: 10, color: 'var(--ink-secondary)', width: 26, textAlign: 'right' }}
        >
          {Math.round(effectiveVolume * 100)}
        </span>
      </div>
    </div>
  );
});

/** Isolated Up Next queue window — completely decoupled from 10Hz playback position & transport toggles */
const SidebarQueueSection: React.FC = React.memo(() => {
  const queue = useStableQueue();
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const priorityCount = usePlayerStore((s) => s.priorityCount);

  const queueJump = usePlayerStore((s) => s.queueJump);
  const queueMove = usePlayerStore((s) => s.queueMove);
  const queueRemove = usePlayerStore((s) => s.queueRemove);
  const queueClear = usePlayerStore((s) => s.queueClear);
  const queueClearPriority = usePlayerStore((s) => s.queueClearPriority);
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const addTrackToPlaylist = usePlayerStore((s) => s.addTrackToPlaylist);
  const pushToast = usePlayerStore((s) => s.pushToast);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);

  const [savingMode, setSavingMode] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [savingBusy, setSavingBusy] = useState(false);

  const { upNextCount, priorityEntries, laterEntries, priorityTotalMs, laterTotalMs } = useMemo(() => {
    const upNext = queue
      .map((track, index) => ({ track, index }))
      .filter(({ index }) => index > queueIndex);
    const clampedPriority = Math.min(priorityCount, upNext.length);
    const prio = upNext.slice(0, clampedPriority);
    const later = upNext.slice(clampedPriority);
    return {
      upNextCount: upNext.length,
      priorityEntries: prio,
      laterEntries: later,
      priorityTotalMs: prio.reduce((s, e) => s + (e.track.durationMs || 0), 0),
      laterTotalMs: later.reduce((s, e) => s + (e.track.durationMs || 0), 0),
    };
  }, [queue, queueIndex, priorityCount]);

  const openSavePrompt = () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
    setPlaylistTitle(`Queue Mix · ${stamp}`);
    setSavingMode(true);
  };

  const handleSaveQueue = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = playlistTitle.trim();
    if (!name || queue.length === 0 || savingBusy) return;
    setSavingBusy(true);
    try {
      const created = await createPlaylist(name, `Saved from Up Next (${queue.length} tracks)`);
      for (const track of queue) {
        await addTrackToPlaylist(created.id, track);
      }
      setSavingMode(false);
      setPlaylistTitle('');
      pushToast('success', `Saved ${queue.length} tracks to "${created.name}"`);
      openPlaylist(created.id, created.name);
    } catch (err) {
      pushToast('error', `Failed to save queue: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingBusy(false);
    }
  };

  return (
    <section
      className="print-plate nous-queue-window"
      aria-label="Up Next Queue"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <div className="os-titlebar">
        <div className="os-title-plaque">
          <span className="os-title-pip" />
          <span>UP NEXT</span>
          <span
            className="font-mono"
            style={{
              fontSize: 9.5,
              color: 'var(--accent-primary)',
              marginLeft: 2,
            }}
          >
            ({upNextCount})
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="os-gadget-btn"
            onClick={openSavePrompt}
            disabled={queue.length === 0}
            title="Save Queue as Playlist"
            style={{ opacity: queue.length === 0 ? 0.45 : 1 }}
          >
            <BookmarkPlus size={10} />
            <span>SAVE</span>
          </button>
          <button
            type="button"
            className="os-gadget-btn"
            onClick={() => void queueClear()}
            disabled={queue.length === 0}
            title="Clear Queue"
            style={{ opacity: queue.length === 0 ? 0.45 : 1 }}
          >
            <Trash2 size={10} />
            <span>CLR</span>
          </button>
        </div>
      </div>

      {/* Inline Save Playlist Bar */}
      {savingMode && (
        <form
          onSubmit={handleSaveQueue}
          style={{
            padding: '7px 8px',
            background: '#19192b',
            borderBottom: '1px solid #06060b',
            display: 'flex',
            gap: 5,
            flexShrink: 0,
          }}
        >
          <input
            type="text"
            className="synapse-input"
            value={playlistTitle}
            onChange={(e) => setPlaylistTitle(e.target.value)}
            placeholder="Playlist name…"
            autoFocus
            style={{ padding: '4px 7px', fontSize: 11.5, flex: 1 }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setSavingMode(false);
              }
            }}
          />
          <button
            type="submit"
            disabled={!playlistTitle.trim() || savingBusy}
            className="btn btn--primary"
            style={{ padding: '0 8px', height: 26, fontSize: 11 }}
            aria-label="Confirm save playlist"
          >
            <Check size={12} />
          </button>
          <button
            type="button"
            onClick={() => setSavingMode(false)}
            className="btn"
            style={{ padding: '0 6px', height: 26 }}
            aria-label="Cancel save"
          >
            <X size={12} />
          </button>
        </form>
      )}

      {/* Queue Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* QUEUED NEXT (Priority) */}
        {priorityEntries.length > 0 && (
          <div>
            <div
              style={{
                height: 24,
                padding: '0 9px',
                background: '#1e1d32',
                borderBottom: '1px solid #06060b',
                borderLeft: '3px solid var(--accent-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span
                className="font-pixel"
                style={{ fontSize: 8.5, color: 'var(--accent-primary)', letterSpacing: '0.05em' }}
              >
                QUEUED NEXT ({priorityEntries.length})
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="font-mono" style={{ fontSize: 9.5, color: 'var(--ink-muted)' }}>
                  {formatTotalDuration(priorityTotalMs)}
                </span>
                <button
                  type="button"
                  onClick={() => void queueClearPriority()}
                  className="os-gadget-btn"
                  style={{ height: 16, fontSize: 8 }}
                  title="Clear Queued Next"
                >
                  CLEAR
                </button>
              </div>
            </div>

            <VirtualList
              items={priorityEntries}
              itemHeight={42}
              overscan={6}
              threshold={30}
              getKey={({ track, index }) => `${track.id}-prio-${index}`}
              renderItem={({ track, index }) => (
              <div
                className="ledger-row"
                style={{
                  gridTemplateColumns: '28px 1fr auto',
                  gap: 8,
                  padding: '6px 8px',
                  height: 42,
                  boxSizing: 'border-box',
                  background: 'rgba(242, 184, 75, 0.06)',
                  borderBottom: '1px dashed rgba(255,255,255,0.08)',
                }}
              >
                <button
                  type="button"
                  onClick={() => void queueJump(index)}
                  title={`Play ${track.title}`}
                  style={{ padding: 0, lineHeight: 0 }}
                >
                  <ArtworkPlate
                    url={track.artworkUrl}
                    alt={track.title}
                    size={28}
                    showRegistration={false}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => void queueJump(index)}
                  style={{ minWidth: 0, textAlign: 'left' }}
                >
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: 'var(--ink-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {track.title}
                  </div>
                  <div
                    style={{
                      fontSize: 10.5,
                      color: 'var(--ink-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {track.artistName} · {formatTimecode(track.durationMs)}
                  </div>
                </button>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                  <button
                    type="button"
                    onClick={() => void queueMove(index, Math.max(queueIndex + 1, index - 1))}
                    disabled={index <= queueIndex + 1}
                    aria-label={`Move ${track.title} up`}
                    title="Move up"
                    className="os-gadget-btn"
                    style={{ opacity: index <= queueIndex + 1 ? 0.3 : 1 }}
                  >
                    <ArrowUp size={10} />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void queueMove(index, Math.min(queue.length - 1, index + 1))
                    }
                    disabled={index >= queue.length - 1}
                    aria-label={`Move ${track.title} down`}
                    title="Move down"
                    className="os-gadget-btn"
                    style={{ opacity: index >= queue.length - 1 ? 0.3 : 1 }}
                  >
                    <ArrowDown size={10} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void queueRemove(index)}
                    aria-label={`Remove ${track.title}`}
                    title="Remove"
                    className="os-gadget-btn"
                  >
                    <X size={10} />
                  </button>
                </div>
              </div>
              )}
            />
          </div>
        )}

        {/* PLAYING AFTER */}
        <div
          style={{
            height: 24,
            padding: '0 9px',
            background: '#19192a',
            borderBottom: '1px solid #06060b',
            borderTop: priorityEntries.length > 0 ? '1px solid rgba(255,255,255,0.08)' : undefined,
            borderLeft: '3px solid var(--accent-secondary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexShrink: 0,
          }}
        >
          <span
            className="font-pixel"
            style={{ fontSize: 8.5, color: 'var(--ink-secondary)', letterSpacing: '0.05em' }}
          >
            PLAYING AFTER ({laterEntries.length})
          </span>
          <span className="font-mono" style={{ fontSize: 9.5, color: 'var(--ink-muted)' }}>
            {laterEntries.length > 0 ? formatTotalDuration(laterTotalMs) : '00:00'}
          </span>
        </div>

        {laterEntries.length === 0 && priorityEntries.length === 0 ? (
          <div
            style={{
              padding: '22px 14px',
              textAlign: 'center',
              fontSize: 11.5,
              color: 'var(--ink-muted)',
              lineHeight: 1.5,
            }}
          >
            Queue is empty. Play an album or use Play Next on any track.
          </div>
        ) : laterEntries.length === 0 ? (
          <div
            style={{
              padding: '14px 12px',
              textAlign: 'center',
              fontSize: 11,
              color: 'var(--ink-muted)',
            }}
          >
            End of queue after priority tracks.
          </div>
        ) : (
          <VirtualList
            items={laterEntries}
            itemHeight={42}
            overscan={8}
            threshold={30}
            getKey={({ track, index }) => `${track.id}-${index}`}
            renderItem={({ track, index }) => (
            <div
              className="ledger-row"
              style={{
                gridTemplateColumns: '28px 1fr auto',
                gap: 8,
                padding: '6px 8px',
                height: 42,
                boxSizing: 'border-box',
                borderBottom: '1px dashed rgba(255,255,255,0.08)',
              }}
            >
              <button
                type="button"
                onClick={() => void queueJump(index)}
                title={`Play ${track.title}`}
                style={{ padding: 0, lineHeight: 0 }}
              >
                <ArtworkPlate
                  url={track.artworkUrl}
                  alt={track.title}
                  size={28}
                  showRegistration={false}
                />
              </button>
              <button
                type="button"
                onClick={() => void queueJump(index)}
                style={{ minWidth: 0, textAlign: 'left' }}
              >
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {track.title}
                </div>
                <div
                  style={{
                    fontSize: 10.5,
                    color: 'var(--ink-muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {track.artistName} · {formatTimecode(track.durationMs)}
                </div>
              </button>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <button
                  type="button"
                  onClick={() => void queueMove(index, Math.max(0, queueIndex + 1))}
                  disabled={index <= queueIndex + 1}
                  title="Move to Play Next"
                  aria-label={`Move ${track.title} to Play Next`}
                  className="os-gadget-btn"
                  style={{ opacity: index <= queueIndex + 1 ? 0.3 : 1 }}
                >
                  <ListStart size={10} />
                </button>
                <button
                  type="button"
                  onClick={() => void queueRemove(index)}
                  title="Remove from queue"
                  aria-label={`Remove ${track.title}`}
                  className="os-gadget-btn"
                >
                  <X size={10} />
                </button>
              </div>
            </div>
            )}
          />
        )}
      </div>
    </section>
  );
});

export const SpatialSidebar: React.FC = React.memo(() => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const isBuffering = usePlayerStore((s) => s.isBuffering);
  const currentTrack = usePlayerStore(useShallow((s) => s.currentTrack));
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const isFav = usePlayerStore((s) =>
    s.currentTrack
      ? s.favoriteTrackIds.has(s.currentTrack.id) || Boolean(s.currentTrack.isFavorite)
      : false
  );

  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const next = usePlayerStore((s) => s.next);
  const prev = usePlayerStore((s) => s.prev);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);

  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const setFullscreen = useNavigationStore((s) => s.setFullscreen);

  const playbackStatus = usePlaybackStatus();

  // Matches index.css portrait/narrow docked-bottom breakpoint so popovers open upward instead of clipping off-screen
  const [isDockedBottom, setIsDockedBottom] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-aspect-ratio: 10/11), (max-width: 960px)').matches
      : false
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-aspect-ratio: 10/11), (max-width: 960px)');
    const sync = () => setIsDockedBottom(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  const popoverPlacement = isDockedBottom ? 'up' : 'down';

  return (
    <aside className="nous-sidebar" aria-label="Now Playing and Up Next">
      {/* ==================== WINDOW 1: NOW PLAYING ==================== */}
      <section
        className="print-plate nous-now-playing"
        aria-label="Now Playing"
        style={{
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          overflow: 'visible',
          position: 'relative',
          zIndex: 5,
        }}
      >
        <div className="os-titlebar os-titlebar--active">
          <div className="os-title-plaque">
            <span className="os-title-pip" />
            <span>NOW PLAYING</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <button
              type="button"
              className="os-gadget-btn nous-narrow-queue-btn"
              onClick={() => useNavigationStore.getState().toggleQueueDrawer()}
              title="Open Up Next Queue (Q)"
            >
              <span>QUEUE</span>
            </button>
            <QualityBadge
              className="font-mono"
              style={NOUS_QUALITY_STYLE}
              errorStyle={NOUS_QUALITY_ERROR_STYLE}
              placement={popoverPlacement}
              align="right"
            />
          </div>
        </div>

        <div
          style={{
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 9,
          }}
        >
          {/* Cover + Track Metadata + Favorite */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              title="Open Fullscreen Visualizer (F)"
              aria-label="Open Fullscreen Visualizer (F)"
              style={{
                width: 74,
                height: 74,
                padding: 3,
                flexShrink: 0,
                background: '#0c0c14',
                border: '1px solid #06060b',
                boxShadow:
                  'inset 1px 1px 0 rgba(0,0,0,0.85), inset -1px -1px 0 rgba(255,255,255,0.16)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                lineHeight: 0,
                cursor: 'pointer',
              }}
            >
              {currentTrack ? (
                <ArtworkPlate
                  url={currentTrack.artworkUrl}
                  alt={currentTrack.albumTitle || currentTrack.title}
                  size={68}
                  eager
                  showRegistration={false}
                />
              ) : (
                <GlyphDisc size={26} color="#7f7a9e" />
              )}
            </button>

            <div
              style={{
                flex: 1,
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 4 }}>
                <button
                  type="button"
                  onClick={() => {
                    if (currentTrack?.albumId) {
                      openAlbum(currentTrack.albumId, currentTrack.albumTitle);
                    }
                  }}
                  title={currentTrack?.title ?? 'Deck Idle'}
                  className="font-display"
                  style={{
                    fontSize: 16,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    color: 'var(--ink-on-secondary)',
                    textAlign: 'left',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    flex: 1,
                    cursor: currentTrack?.albumId ? 'pointer' : 'default',
                  }}
                >
                  {currentTrack ? currentTrack.title : 'Deck Idle'}
                </button>

                {currentTrack && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      onClick={() => void toggleFavoriteTrack(currentTrack)}
                      aria-label={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
                      title={isFav ? 'Remove from Favorites' : 'Save to Favorites'}
                      className="os-gadget-btn"
                      style={{
                        width: 22,
                        height: 22,
                        flexShrink: 0,
                        color: isFav ? 'var(--accent-tertiary)' : 'var(--ink-secondary)',
                        background: isFav ? '#381a28' : '#252538',
                      }}
                    >
                      <Heart size={12} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                    <AddToPlaylistButton
                      track={currentTrack}
                      compact
                      align="right"
                      placement={popoverPlacement}
                      buttonClassName="os-gadget-btn"
                      buttonStyle={SIDEBAR_ADD_TO_PLAYLIST_STYLE}
                    />
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  if (currentTrack?.artistId) {
                    openArtist(currentTrack.artistId, currentTrack.artistName);
                  }
                }}
                title={currentTrack?.artistName ?? 'Select a record to play'}
                style={{
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: 'var(--ink-secondary)',
                  textAlign: 'left',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  cursor: currentTrack?.artistId ? 'pointer' : 'default',
                }}
              >
                {currentTrack ? currentTrack.artistName : 'Select a record from shelf'}
              </button>

              {currentTrack?.albumTitle && (
                <button
                  type="button"
                  onClick={() => {
                    if (currentTrack.albumId) {
                      openAlbum(currentTrack.albumId, currentTrack.albumTitle);
                    }
                  }}
                  title={currentTrack.albumTitle}
                  style={{
                    fontSize: 11,
                    color: 'var(--accent-primary)',
                    textAlign: 'left',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    cursor: currentTrack.albumId ? 'pointer' : 'default',
                  }}
                >
                  {currentTrack.albumTitle}
                </button>
              )}

              <div
                className="font-mono"
                style={{
                  marginTop: 4,
                  fontSize: 9.5,
                  color: 'var(--ink-muted)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span
                  style={{
                    width: 5,
                    height: 5,
                    background:
                      playbackStatus === 'error'
                        ? 'var(--accent-danger)'
                        : isPlaying
                          ? 'var(--accent-quaternary)'
                          : '#565272',
                    display: 'inline-block',
                  }}
                />
                <span style={playbackStatus === 'error' ? { color: 'var(--accent-danger)' } : undefined}>
                  {playbackStatus === 'error'
                    ? 'NO SIGNAL'
                    : playbackStatus === 'resolving'
                      ? 'TUNING'
                      : isBuffering
                        ? 'BUFFERING'
                        : isPlaying
                          ? 'ACTIVE SIGNAL'
                          : 'STANDBY'}
                </span>
              </div>
            </div>
          </div>

          {/* 16-Band Real-Time Pixel Spectrum */}
          <MiniPixelSpectrum isPlaying={isPlaying} />

          {/* Isolated 10Hz Scrubber + Tabular Timestamps */}
          <SidebarScrubber />

          {/* Crisp Beveled Transport Row */}
          <div
            role="group"
            aria-label="Playback Controls"
            style={{
              display: 'grid',
              gridTemplateColumns: '34px 40px 1fr 40px 34px',
              gap: 5,
            }}
          >
            <button
              type="button"
              onClick={() => void toggleShuffle()}
              aria-label="Toggle Shuffle"
              aria-pressed={shuffle}
              title={shuffle ? 'Shuffle On' : 'Shuffle Off'}
              className="btn"
              style={{
                height: 34,
                padding: 0,
                background: shuffle ? '#232a57' : undefined,
                color: shuffle ? 'var(--accent-primary)' : 'var(--ink-secondary)',
              }}
            >
              <GlyphShuffle size={13} />
            </button>

            <button
              type="button"
              onClick={() => void prev()}
              aria-label="Previous Track"
              title={`Previous (${shortcutLabel('Shift+Left', 'Shift+Left')})`}
              className="btn"
              style={{ height: 34, padding: 0 }}
            >
              <GlyphPrev size={13} />
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              aria-busy={isBuffering}
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              className="btn btn--primary font-pixel"
              style={{
                height: 34,
                padding: '0 8px',
                fontSize: 10,
                letterSpacing: '0.05em',
                opacity: isBuffering ? 0.72 : 1,
              }}
            >
              {isPlaying ? <GlyphPause size={13} /> : <GlyphPlay size={13} />}
              <span>{isPlaying ? 'PAUSE' : 'PLAY'}</span>
            </button>

            <button
              type="button"
              onClick={() => void next()}
              aria-label="Next Track"
              title={`Next (${shortcutLabel('Shift+Right', 'Shift+Right')})`}
              className="btn"
              style={{ height: 34, padding: 0 }}
            >
              <GlyphNext size={13} />
            </button>

            <button
              type="button"
              onClick={() => void cycleRepeat()}
              aria-label={`Repeat mode: ${repeatMode}`}
              aria-pressed={repeatMode !== 'off'}
              title={`Repeat: ${repeatMode}`}
              className="btn"
              style={{
                height: 34,
                padding: 0,
                background: repeatMode !== 'off' ? '#232a57' : undefined,
                color: repeatMode !== 'off' ? '#f2b84b' : '#b9b5d4',
              }}
            >
              <GlyphRepeat size={13} one={repeatMode === 'one'} />
            </button>
          </div>

          {/* Isolated Stepped 10-Bar LED Volume */}
          <SidebarVolumeBar />
        </div>
      </section>

      {/* ==================== WINDOW 2: UP NEXT ==================== */}
      <SidebarQueueSection />
    </aside>
  );
});
