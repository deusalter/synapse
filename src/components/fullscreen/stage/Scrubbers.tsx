import React, { useRef, useState } from 'react';
import type { ThemeId } from '../../../types/synapse';
import { formatSeekTime, hideSeekHover, showSeekHover, wheelSeek } from '../../chrome/SeekAssist';
import { commitScrub, previewScrub, useStageTime } from './stageShared';

/** Drag previews the position, release commits the seek, so playback never stutters mid-drag. */
function useSeekPointer(durationMs: number, onDragChange?: (dragging: boolean) => void) {
  const draggingRef = useRef(false);
  const lastMsRef = useRef(0);
  const canSeek = durationMs > 0;

  const msAt = (el: HTMLElement, clientX: number): number => {
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * durationMs);
  };
  const setDragging = (dragging: boolean) => {
    draggingRef.current = dragging;
    onDragChange?.(dragging);
  };
  const end = (e: React.PointerEvent<HTMLElement>, ms: number) => {
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    commitScrub(ms);
  };

  const handlers = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (!canSeek || e.button !== 0) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      const ms = msAt(e.currentTarget, e.clientX);
      lastMsRef.current = ms;
      previewScrub(ms);
      showSeekHover(e, ms, true);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      if (!canSeek) return;
      const ms = msAt(e.currentTarget, e.clientX);
      showSeekHover(e, ms, draggingRef.current);
      if (!draggingRef.current) return;
      lastMsRef.current = ms;
      previewScrub(ms);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      if (draggingRef.current) end(e, msAt(e.currentTarget, e.clientX));
    },
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => {
      if (!draggingRef.current) return;
      hideSeekHover();
      end(e, lastMsRef.current);
    },
  };
  return { canSeek, draggingRef, handlers };
}

export type ScrubberLook = Exclude<ThemeId, 'art_flood'> | 'hairline';

/** Each world's deck scrubber: LED segments (nous_os, tdr_y2k) or a rail with fill and head. */
export const StageScrubber: React.FC<{ look: ScrubberLook }> = ({ look }) => {
  const { displayPositionMs, effectiveDurationMs, progressPct } = useStageTime();
  const { canSeek, draggingRef, handlers } = useSeekPointer(effectiveDurationMs);
  const segments = look === 'tdr_y2k' ? 32 : look === 'nous_os' ? 28 : 0;

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    const target =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? Math.min(effectiveDurationMs, displayPositionMs + 5000)
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
          ? Math.max(0, displayPositionMs - 5000)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? effectiveDurationMs
              : null;
    if (target === null) return;
    e.preventDefault();
    commitScrub(target);
  };

  let body: React.ReactNode;
  if (segments) {
    const lit = Math.round((progressPct / 100) * segments);
    body = Array.from({ length: segments }, (_, i) => {
      const isHead = i === lit - 1;
      let fill = look === 'tdr_y2k' ? 'rgba(0, 229, 255, 0.14)' : '#262344';
      if (i < lit) {
        if (look === 'tdr_y2k') fill = isHead || i >= segments * 0.75 ? '#CCFF00' : '#00E5FF';
        else fill = isHead ? '#F4F1EA' : '#F2B84B';
      }
      return <span key={i} aria-hidden="true" style={{ height: isHead ? 10 : 7, background: fill }} />;
    });
  } else {
    const pct = Math.max(0, Math.min(100, progressPct));
    body = (
      <div className="fs-scrub-rail" aria-hidden="true">
        <div
          className="fs-scrub-fill"
          style={{ width: '100%', clipPath: `inset(0 ${(100 - pct).toFixed(2)}% 0 0)` }}
        />
        <div
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            transform: `translate3d(${pct.toFixed(2)}%, 0, 0)`,
          }}
        >
          <div className="fs-scrub-head" style={{ left: 0 }} />
        </div>
      </div>
    );
  }

  return (
    <div
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="Track progress"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDurationMs)}
      aria-valuenow={Math.round(displayPositionMs)}
      className={`fs-scrub fs-scrub--${look}`}
      {...handlers}
      onPointerLeave={() => {
        if (!draggingRef.current) hideSeekHover();
      }}
      onWheel={wheelSeek}
      onKeyDown={onKeyDown}
      style={{
        cursor: canSeek ? 'pointer' : 'default',
        gridTemplateColumns: segments ? `repeat(${segments}, 1fr)` : undefined,
      }}
    >
      {body}
    </div>
  );
};

/**
 * Bottom-edge seek strip: a tall invisible grab zone along the bottom edge with a hairline that
 * grows into a full scrubber on hover. Click anywhere to jump, drag to scrub, wheel to nudge,
 * with a hover bubble showing the time and lyric at that point.
 */
export const StageSeekStrip: React.FC<{ accent: string; awake: boolean; onActivity: () => void }> = ({
  accent,
  awake,
  onActivity,
}) => {
  const { displayPositionMs, effectiveDurationMs, progressPct } = useStageTime();
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const { canSeek, draggingRef, handlers } = useSeekPointer(effectiveDurationMs, setDragging);
  const active = hovered || dragging;

  return (
    <div
      role="slider"
      tabIndex={-1}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDurationMs)}
      aria-valuenow={Math.round(displayPositionMs)}
      className="fs-seek-strip"
      data-active={active || undefined}
      onPointerEnter={() => {
        setHovered(true);
        onActivity();
      }}
      onPointerLeave={() => {
        setHovered(false);
        if (!draggingRef.current) hideSeekHover();
      }}
      {...handlers}
      onWheel={(e) => {
        onActivity();
        wheelSeek(e);
      }}
      style={{ cursor: canSeek ? 'pointer' : 'default' }}
    >
      <div className="fs-seek-times">
        <span>{formatSeekTime(displayPositionMs)}</span>
        <span>-{formatSeekTime(Math.max(0, effectiveDurationMs - displayPositionMs))}</span>
      </div>
      <div className="fs-seek-rail" style={{ opacity: active ? 1 : awake ? 0.7 : 0.35 }}>
        <div
          className="fs-seek-fill"
          style={{
            width: '100%',
            transformOrigin: '0 50%',
            transform: `scaleX(${Math.max(0, Math.min(1, progressPct / 100))})`,
            background: accent,
            boxShadow: active ? `0 0 10px ${accent}` : 'none',
          }}
        />
      </div>
    </div>
  );
};
