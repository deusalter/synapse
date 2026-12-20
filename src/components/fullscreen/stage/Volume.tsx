import React, { useEffect, useRef, useState } from 'react';
import { usePlayerStore } from '../../../stores/playerStore';
import { player, speakerIcon, useEffectivelyMuted, type StageWorld } from './stageShared';
import { volumeWheelStep } from '../../../services/wheelSteps';

interface VolumeSkin {
  /** line: continuous track · segments: LED blocks · fader: recessed groove with a cap */
  kind: 'line' | 'segments' | 'fader';
  trackH: number;
  trackHActive: number;
  radius: number;
  /** tick: print registration mark · block: square cap */
  thumb: 'tick' | 'block' | 'none';
  thumbColor?: string;
  thumbBorder?: string;
  /** Overrides the flat fill (e.g. a gradient). */
  fill?: string;
  glow?: string;
  trackInset?: string;
  segments?: number;
  active: string;
  inactive: string;
  /** Speaker glyph colour. */
  icon: string;
  readoutBg: string;
  readoutInk: string;
  readoutBorder?: string;
  readoutShadow?: string;
  readoutRadius: number;
  readoutFont: string;
}

/** The volume track drawn in each world's own deck language. */
const VOLUME_SKINS: Record<StageWorld, VolumeSkin> = {
  // Editorial print: a hairline rule with a registration tick.
  art_flood: {
    kind: 'line',
    trackH: 2,
    trackHActive: 3,
    radius: 0,
    thumb: 'tick',
    thumbColor: '#FAF5EC',
    active: '#D64C34',
    inactive: 'rgba(250, 245, 236, 0.22)',
    icon: 'rgba(250, 245, 236, 0.72)',
    readoutBg: '#FAF5EC',
    readoutInk: '#120F0D',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Retro OS: a sunken LED meter.
  nous_os: {
    kind: 'segments',
    trackH: 7,
    trackHActive: 9,
    radius: 0,
    thumb: 'none',
    segments: 10,
    trackInset: 'inset 1px 1px 0 #07060F, inset -1px -1px 0 rgba(244, 241, 234, 0.18)',
    active: '#F2B84B',
    inactive: '#2C294A',
    icon: '#C8C4DC',
    readoutBg: '#F2B84B',
    readoutInk: '#121122',
    readoutBorder: '1px solid #FFE09E',
    readoutRadius: 0,
    readoutFont: 'var(--font-pixel-micro)',
  },
  // Wipeout telemetry: thin lime bars.
  tdr_y2k: {
    kind: 'segments',
    trackH: 6,
    trackHActive: 9,
    radius: 0,
    thumb: 'none',
    segments: 12,
    active: '#CCFF00',
    inactive: 'rgba(0, 229, 255, 0.18)',
    icon: '#00E5FF',
    readoutBg: '#CCFF00',
    readoutInk: '#08090E',
    readoutRadius: 0,
    readoutFont: 'var(--font-pixel-micro)',
  },
  // Hardware: a recessed fader groove with a machined cap.
  te_deck: {
    kind: 'fader',
    trackH: 4,
    trackHActive: 4,
    radius: 1,
    thumb: 'block',
    thumbColor: '#D4D0C5',
    trackInset: 'inset 0 1px 1px rgba(0, 0, 0, 0.7), 0 1px 0 rgba(255, 255, 255, 0.08)',
    active: '#FF4F17',
    inactive: '#141412',
    icon: '#D4D0C5',
    readoutBg: '#121210',
    readoutInk: '#FF4F17',
    readoutBorder: '1px solid #42403B',
    readoutRadius: 2,
    readoutFont: 'var(--font-mono)',
  },
  // Riso print: a thick flat ink bar with a square, outlined cap.
  acid_riso: {
    kind: 'line',
    trackH: 5,
    trackHActive: 7,
    radius: 0,
    thumb: 'block',
    thumbColor: '#F5E628',
    thumbBorder: '1px solid #111014',
    active: '#FF2A85',
    inactive: 'rgba(247, 244, 236, 0.18)',
    icon: '#F5E628',
    readoutBg: '#F5E628',
    readoutInk: '#111014',
    readoutShadow: '2px 2px 0 #FF2A85',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Prismatic: a neon spectrum line.
  prismatic: {
    kind: 'line',
    trackH: 3,
    trackHActive: 4,
    radius: 0,
    thumb: 'block',
    thumbColor: '#FAF7FF',
    fill: 'linear-gradient(90deg, #00F0FF 0%, #9B5CFF 55%, #FF2E88 100%)',
    glow: '0 0 8px rgba(0, 240, 255, 0.45)',
    active: '#00F0FF',
    inactive: 'rgba(255, 255, 255, 0.16)',
    icon: '#FF2E88',
    readoutBg: 'rgba(10, 6, 22, 0.94)',
    readoutInk: '#00F0FF',
    readoutBorder: '1px solid #00F0FF',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Editorial matte plaque: hairline rule, accent tick.
  plaque: {
    kind: 'line',
    trackH: 2,
    trackHActive: 3,
    radius: 0,
    thumb: 'tick',
    thumbColor: '#F2ECE0',
    active: '#FF4D2A',
    inactive: 'rgba(245, 239, 228, 0.2)',
    icon: 'rgba(242, 236, 224, 0.86)',
    readoutBg: '#F2ECE0',
    readoutInk: '#12101A',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
};

const VOLUME_KEY_STEP = 0.05;
const VOLUME_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const roundLevel = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;

/**
 * Volume: speaker (mute toggle, glyph follows the level) + a level track drawn in the world's
 * deck language. The track thickens on hover, shows the level while dragging, and follows the
 * scroll wheel and arrow keys.
 */
export const SteppedVolumeControl: React.FC<{
  world: StageWorld;
  width?: number;
  /** Slider only (the caller already shows a speaker button). */
  hideIcon?: boolean;
}> = ({ world, width = 92, hideIcon = false }) => {
  const skin = VOLUME_SKINS[world];
  const volume = usePlayerStore((s) => s.volume);
  const muted = useEffectivelyMuted();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const level = muted ? 0 : Math.min(1, Math.max(0, volume));
  const levelRef = useRef(level);
  levelRef.current = level;
  const active = hovered || dragging;
  const SpeakerIcon = speakerIcon(level);

  const applyFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    player.setVolume(roundLevel((clientX - rect.left) / Math.max(1, rect.width)));
  };
  const endDrag = () => {
    draggingRef.current = false;
    setDragging(false);
  };

  // Native non-passive wheel listener so the page (lyrics, stage) doesn't scroll too.
  useEffect(() => {
    const el = trackRef.current?.parentElement;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = volumeWheelStep(e);
      if (step !== 0) player.setVolume(roundLevel(levelRef.current + step * VOLUME_KEY_STEP));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const trackH = active ? skin.trackHActive : skin.trackH;
  const pct = level * 100;
  const trackStyle: React.CSSProperties = { height: trackH, boxShadow: skin.trackInset };

  let track: React.ReactNode;
  if (skin.kind === 'segments') {
    const count = skin.segments ?? 10;
    track = (
      <div
        aria-hidden="true"
        className="fs-vol-track fs-vol-track--segments"
        style={{ ...trackStyle, padding: skin.trackInset ? 1 : 0 }}
      >
        {Array.from({ length: count }, (_, i) => {
          // The block the level ends in lights partially, so the meter still reads 1% steps.
          const lit = Math.min(1, Math.max(0, level * count - i));
          return (
            <span key={i} className="fs-vol-seg" style={{ background: skin.inactive }}>
              <span
                style={{
                  background: skin.active,
                  opacity: lit,
                  boxShadow: lit > 0.5 && active ? `0 0 6px ${skin.active}` : undefined,
                  transition: dragging ? 'none' : 'opacity 90ms linear',
                }}
              />
            </span>
          );
        })}
      </div>
    );
  } else {
    track = (
      <div
        aria-hidden="true"
        className="fs-vol-track"
        style={{ ...trackStyle, borderRadius: skin.radius, background: skin.inactive, overflow: 'hidden' }}
      >
        <div
          className="fs-vol-fill"
          style={{
            width: `${pct}%`,
            background: skin.fill ?? skin.active,
            backgroundSize: skin.fill ? `${width}px 100%` : undefined,
            boxShadow: skin.glow,
            transition: dragging ? 'none' : 'width 90ms linear',
          }}
        />
      </div>
    );
  }

  let thumb: React.ReactNode = null;
  const leftTransition = dragging ? '' : ', left 90ms linear';
  if (skin.thumb === 'tick') {
    // Always present: a thin upright mark, like a print registration tick.
    const h = active ? 14 : 10;
    thumb = (
      <div
        aria-hidden="true"
        className="fs-vol-thumb"
        style={{
          left: `${pct}%`,
          width: 2,
          height: h,
          marginLeft: -1,
          marginTop: -h / 2,
          background: skin.thumbColor,
          boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.35)',
          transition: `height 160ms ${VOLUME_EASE}, margin-top 160ms ${VOLUME_EASE}${leftTransition}`,
        }}
      />
    );
  } else if (skin.thumb === 'block') {
    // Square cap (riso / prism) or a fader cap (hardware): always present.
    const fader = skin.kind === 'fader';
    const w = fader ? 8 : active ? 10 : 8;
    const h = fader ? 14 : active ? 10 : 8;
    thumb = (
      <div
        aria-hidden="true"
        className="fs-vol-thumb"
        style={{
          left: `${pct}%`,
          width: w,
          height: h,
          marginLeft: -w / 2,
          marginTop: -h / 2,
          borderRadius: fader ? 1 : 0,
          background: fader
            ? `linear-gradient(180deg, ${skin.thumbColor} 0%, ${skin.thumbColor} 44%, `
              + `#8E8A80 46%, #8E8A80 54%, ${skin.thumbColor} 56%)`
            : skin.thumbColor,
          border: skin.thumbBorder,
          boxShadow: fader
            ? 'inset 0 1px 0 rgba(255, 255, 255, 0.5), 0 2px 0 #141412, 0 2px 4px rgba(0, 0, 0, 0.5)'
            : (skin.glow ?? '1px 1px 0 rgba(0, 0, 0, 0.45)'),
          transition:
            `width 160ms ${VOLUME_EASE}, height 160ms ${VOLUME_EASE}, margin 160ms ${VOLUME_EASE}${leftTransition}`,
        }}
      />
    );
  }

  return (
    <div className="fs-vol" onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      {!hideIcon && (
        <button
          type="button"
          className="fs-vol-mute"
          onClick={(e) => {
            e.currentTarget.blur();
            player.toggleMute();
          }}
          aria-label={muted ? 'Unmute (M)' : 'Mute (M)'}
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
          style={{ color: muted ? skin.active : skin.icon, borderRadius: skin.radius }}
        >
          <SpeakerIcon size={15} />
        </button>
      )}

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Volume"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-valuetext={`${Math.round(pct)}%`}
        className="fs-vol-slider"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          draggingRef.current = true;
          setDragging(true);
          applyFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) applyFromClientX(e.clientX);
        }}
        onPointerUp={(e) => {
          if (!draggingRef.current) return;
          endDrag();
          if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={endDrag}
        onKeyDown={(e) => {
          const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp'
            ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
          if (!dir) return;
          e.preventDefault();
          e.stopPropagation();
          player.setVolume(roundLevel(level + dir * VOLUME_KEY_STEP));
        }}
        style={{ width }}
      >
        {track}
        {thumb}
        <div
          aria-hidden="true"
          className="fs-vol-readout"
          style={{
            left: `${pct}%`,
            transform: `translate(-50%, ${dragging ? -2 : 2}px)`,
            fontFamily: skin.readoutFont,
            fontSize: skin.readoutFont === 'var(--font-pixel-micro)' ? 9 : 10,
            color: skin.readoutInk,
            background: skin.readoutBg,
            border: skin.readoutBorder,
            boxShadow: skin.readoutShadow,
            borderRadius: skin.readoutRadius,
            opacity: dragging ? 1 : 0,
          }}
        >
          {Math.round(pct)}%
        </div>
      </div>
    </div>
  );
};

/**
 * Plaque speaker button that opens a volume slider above it on hover (the plaque is too tight
 * for an inline slider). Click still mutes; the wheel still nudges.
 */
export const PopoverVolumeButton: React.FC<{
  buttonStyle: React.CSSProperties;
  align?: 'center' | 'right';
}> = ({ buttonStyle, align = 'center' }) => {
  const volume = usePlayerStore((s) => s.volume);
  const muted = useEffectivelyMuted();
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const level = muted ? 0 : volume;
  const SpeakerIcon = speakerIcon(level);
  const openNow = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    setOpen(true);
  };
  const closeSoon = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), 260);
  };
  useEffect(
    () => () => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
    },
    []
  );
  return (
    <div
      style={{ position: 'relative', display: 'inline-flex' }}
      onPointerEnter={openNow}
      onPointerLeave={closeSoon}
      onFocus={openNow}
      onBlur={closeSoon}
    >
      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          player.toggleMute();
        }}
        aria-label={muted ? 'Unmute' : 'Mute'}
        title={muted ? 'Unmute (M)' : 'Mute (M)'}
        onWheel={(e) => {
          const step = volumeWheelStep(e);
          if (step !== 0) player.setVolume(roundLevel(level + step * 0.05));
        }}
        style={buttonStyle}
      >
        <SpeakerIcon size={12} />
      </button>
      <div
        className="fs-vol-popover"
        style={{
          left: align === 'right' ? 'auto' : undefined,
          right: align === 'right' ? 0 : undefined,
          transform: `translate3d(${align === 'right' ? '0' : '-50%'}, ${open ? 0 : 6}px, 0)`,
          opacity: open ? 1 : 0,
          visibility: open ? 'visible' : 'hidden',
          pointerEvents: open ? 'auto' : 'none',
          transition: `opacity 160ms ease, transform 200ms cubic-bezier(0.16, 1, 0.3, 1), `
            + `visibility 0s linear ${open ? 0 : 200}ms`,
        }}
      >
        <div className="fs-vol-popover-card">
          <SteppedVolumeControl world="plaque" width={120} hideIcon />
          <span className="fs-vol-popover-pct">{Math.round(level * 100)}%</span>
        </div>
      </div>
    </div>
  );
};
