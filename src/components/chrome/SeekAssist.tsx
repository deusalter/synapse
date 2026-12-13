import React, { useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';
import { usePlayerStore } from '../../stores/playerStore';
import { isMac } from '../../services/platform';
import { createWheelStepper } from '../../services/wheelSteps';

/* ============================================================================
   SEEK ASSIST
   Shared helpers every progress scrubber uses: a hover bubble that shows the
   time (and the lyric sung there) under the pointer, and wheel-to-seek.
   ============================================================================ */

interface SeekHoverState {
  anchorX: number;
  anchorTop: number;
  ms: number;
  scrubbing: boolean;
  visible: boolean;
}

const useSeekHoverStore = create<SeekHoverState>(() => ({
  anchorX: 0,
  anchorTop: 0,
  ms: 0,
  scrubbing: false,
  visible: false,
}));

/** Show the hover bubble above the scrubber element at the pointer's x. */
export function showSeekHover(
  e: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>,
  ms: number,
  scrubbing = false
): void {
  const rect = e.currentTarget.getBoundingClientRect();
  useSeekHoverStore.setState({
    anchorX: Math.min(rect.right, Math.max(rect.left, e.clientX)),
    anchorTop: rect.top,
    ms,
    scrubbing,
    visible: true,
  });
}

export function hideSeekHover(): void {
  if (useSeekHoverStore.getState().visible) {
    useSeekHoverStore.setState({ visible: false, scrubbing: false });
  }
}

const WHEEL_STEP_PX = 100;
const WHEEL_SEEK_MS = 5000;
let wheelAccum = 0;
let wheelResetTimer: ReturnType<typeof setTimeout> | null = null;
const macSeekWheel = createWheelStepper(80, 160);

/** Wheel over any scrubber: up / right = forward 5s per notch, down / left = back. */
export function wheelSeek(e: React.WheelEvent<HTMLElement>): void {
  const player = usePlayerStore.getState();
  const durationMs = player.durationMs || player.currentTrack?.durationMs || 0;
  if (!player.currentTrack || durationMs <= 0) return;

  const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
  const raw = horizontal ? e.deltaX : -e.deltaY;
  const px = e.deltaMode === 1 ? raw * 40 : e.deltaMode === 2 ? raw * 400 : raw;
  if (isMac) {
    // Trackpad swipes + momentum: a few 5 s steps per flick, never a full-track scrub.
    const step = macSeekWheel(px, e.ctrlKey);
    if (step === 0) return;
    const target = Math.max(0, Math.min(durationMs - 250, player.positionMs + step * WHEEL_SEEK_MS));
    void player.seek(target);
    useSeekHoverStore.setState((s) => (s.visible ? { ms: target } : s));
    return;
  }
  wheelAccum += px;
  if (wheelResetTimer) clearTimeout(wheelResetTimer);
  wheelResetTimer = setTimeout(() => {
    wheelAccum = 0;
  }, 250);

  const steps = Math.trunc(wheelAccum / WHEEL_STEP_PX);
  if (steps === 0) return;
  wheelAccum -= steps * WHEEL_STEP_PX;
  const target = Math.max(0, Math.min(durationMs - 250, player.positionMs + steps * WHEEL_SEEK_MS));
  void player.seek(target);
  useSeekHoverStore.setState((s) => (s.visible ? { ms: target } : s));
}

export function formatSeekTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function lyricAt(ms: number): string | null {
  const { lyrics, currentTrack } = usePlayerStore.getState();
  if (!lyrics || !currentTrack || lyrics.trackId !== currentTrack.id || !lyrics.hasLineSync) {
    return null;
  }
  let found: string | null = null;
  for (const line of lyrics.lines) {
    if (line.startMs > ms) break;
    found = line.text;
  }
  return found;
}

/** Single global bubble (mounted once in App, above every layer including the stage). */
export const SeekHoverBubble: React.FC = () => {
  const visible = useSeekHoverStore((s) => s.visible);
  const anchorX = useSeekHoverStore((s) => s.anchorX);
  const anchorTop = useSeekHoverStore((s) => s.anchorTop);
  const ms = useSeekHoverStore((s) => s.ms);
  const scrubbing = useSeekHoverStore((s) => s.scrubbing);
  const ref = useRef<HTMLDivElement | null>(null);

  // Keep the bubble fully on-screen near the window edges
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !visible) return;
    const w = el.offsetWidth;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, anchorX - w / 2));
    el.style.left = `${left}px`;
  }, [anchorX, ms, visible]);

  if (!visible) return null;
  const lyric = lyricAt(ms);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      style={{
        position: 'fixed',
        left: anchorX,
        top: Math.max(4, anchorTop - 10),
        transform: 'translateY(-100%)',
        zIndex: 400,
        pointerEvents: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        maxWidth: 300,
        padding: '5px 9px',
        background: 'rgba(12, 11, 22, 0.94)',
        color: '#F4F1EA',
        border: `1px solid ${scrubbing ? 'rgba(255, 163, 42, 0.7)' : 'rgba(244, 241, 234, 0.22)'}`,
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.5)',
      }}
    >
      <span
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 11,
          fontWeight: 700,
          fontVariantNumeric: 'tabular-nums',
          letterSpacing: '0.02em',
        }}
      >
        {formatSeekTime(ms)}
      </span>
      {lyric && (
        <span
          style={{
            fontFamily: 'var(--font-editorial)',
            fontStyle: 'italic',
            fontSize: 12.5,
            lineHeight: 1.25,
            opacity: 0.82,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {lyric}
        </span>
      )}
    </div>
  );
};
