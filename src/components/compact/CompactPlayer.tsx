import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  Frame,
  Maximize2,
  MicVocal,
  Pause,
  PictureInPicture2,
  Pin,
  PinOff,
  Play,
  RectangleHorizontal,
  SkipBack,
  SkipForward,
  Square,
} from 'lucide-react';
import { usePlayerStore } from '../../stores/playerStore';
import { useArtworkPalette } from '../../hooks/useArtworkPalette';
import { beginWindowDrag, isWindowDragTarget } from '../../services/windowDrag';
import { openExternalUrl } from '../../services/bridge';
import { AudioPulse } from './AudioPulse';
import { findActiveLineIndex, miniLyricPair } from './compactGeometry';
import { useCompactMode } from './compactMode';
import { formatClock, usePlaybackClock, useLyricTick } from './useCompactPlayback';
import { useEffectiveLyricOffset } from '../fullscreen/lyrics/lyricSync';
import { formatSourceName, isSafeAttributionUrl } from '../fullscreen/lyrics/lyricSource';
import './compact.css';

/* ------------------------------------------------------------------ shared */

const IconBtn: React.FC<{
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: React.ReactNode;
  className?: string;
}> = ({ label, onClick, pressed, children, className }) => (
  <button
    type="button"
    className={`cmp-btn ${className ?? ''}`}
    aria-label={label}
    title={label}
    aria-pressed={pressed}
    onClick={onClick}
  >
    {children}
  </button>
);

function useArtTint(url: string | null | undefined): React.CSSProperties {
  const palette = useArtworkPalette(url);
  return useMemo(
    () =>
      palette
        ? ({
            '--cmp-art-a': palette.spotA,
            '--cmp-art-b': palette.spotB,
            '--cmp-art-shadow': palette.hexStops[0],
          } as React.CSSProperties)
        : {},
    [palette]
  );
}

const Transport: React.FC<{ size?: number }> = ({ size = 16 }) => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const hasTrack = usePlayerStore((s) => Boolean(s.currentTrack));
  return (
    <div className="cmp-transport" role="group" aria-label="Playback">
      <IconBtn label="Previous track" onClick={() => void usePlayerStore.getState().prev()}>
        <SkipBack size={size - 2} />
      </IconBtn>
      <IconBtn
        className="cmp-btn--main"
        label={isPlaying ? 'Pause' : 'Play'}
        onClick={() => void usePlayerStore.getState().togglePlayPause()}
      >
        {isPlaying ? <Pause size={size} /> : <Play size={size} />}
      </IconBtn>
      <IconBtn label="Next track" onClick={() => void usePlayerStore.getState().next()}>
        <SkipForward size={size - 2} />
      </IconBtn>
      {!hasTrack && <span className="cmp-sr">Nothing is playing</span>}
    </div>
  );
};

/** Window controls shared by both modes. */
const WindowTools: React.FC = () => {
  const mode = useCompactMode((s) => s.mode);
  const layout = useCompactMode((s) => s.layout);
  const pinned = useCompactMode((s) => (s.mode === 'lyrics' ? s.lyricsPinned : s.pinned));
  const borderless = useCompactMode((s) => s.borderless);
  const api = useCompactMode.getState;
  return (
    <div className="cmp-tools" role="toolbar" aria-label="Window">
      <IconBtn
        label={pinned ? 'Stop keeping on top' : 'Keep on top'}
        pressed={pinned}
        onClick={() => void api().togglePinned()}
      >
        {pinned ? <Pin size={13} /> : <PinOff size={13} />}
      </IconBtn>
      {mode === 'mini' && (
        <>
          <IconBtn
            label={layout === 'horizontal' ? 'Square layout' : 'Horizontal layout'}
            onClick={() => void api().setLayout(layout === 'horizontal' ? 'square' : 'horizontal')}
          >
            {layout === 'horizontal' ? <Square size={13} /> : <RectangleHorizontal size={13} />}
          </IconBtn>
          <IconBtn
            label={borderless ? 'Show frame' : 'Borderless'}
            pressed={borderless}
            onClick={() => void api().toggleBorderless()}
          >
            <Frame size={13} />
          </IconBtn>
          <IconBtn label="Lyrics window (L)" onClick={() => void api().enter('lyrics')}>
            <MicVocal size={13} />
          </IconBtn>
        </>
      )}
      {mode === 'lyrics' && (
        <IconBtn label="Mini player (L)" onClick={() => void api().enter('mini')}>
          <PictureInPicture2 size={13} />
        </IconBtn>
      )}
      <IconBtn label="Back to full window (Esc)" onClick={() => void api().exit()}>
        <Maximize2 size={13} />
      </IconBtn>
    </div>
  );
};

function onDragSurface(e: React.MouseEvent) {
  if (isWindowDragTarget(e.target)) beginWindowDrag(e);
}

const Progress: React.FC = () => {
  const clock = usePlaybackClock();
  const duration = usePlayerStore((s) => s.durationMs || s.currentTrack?.durationMs || 0);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const el = ref.current;
      if (el) {
        const pct = duration > 0 ? Math.min(1, clock() / duration) : 0;
        el.style.setProperty('--cmp-progress', pct.toFixed(4));
        el.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
        el.setAttribute('aria-valuetext', `${formatClock(clock())} of ${formatClock(duration)}`);
      }
      raf = window.setTimeout(loop, 250) as unknown as number;
    };
    loop();
    return () => window.clearTimeout(raf);
  }, [clock, duration]);
  return (
    <div
      ref={ref}
      className="cmp-progress"
      role="progressbar"
      aria-label="Track position"
      aria-valuemin={0}
      aria-valuemax={100}
    />
  );
};

/* -------------------------------------------------------------- mini mode */

export const MiniPlayer: React.FC = () => {
  const track = usePlayerStore((s) => s.currentTrack);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const layout = useCompactMode((s) => s.layout);
  const borderless = useCompactMode((s) => s.borderless);
  const hostRef = useRef<HTMLElement | null>(null);
  const art = track?.artworkUrl ?? track?.publicArtworkUrl ?? null;
  const tint = useArtTint(art);

  const synced = Boolean(lyrics && (lyrics.hasLineSync || lyrics.hasWordSync) && lyrics.lines.length);
  const pair = useLyricTick(
    (ms) => (synced && lyrics ? miniLyricPair(lyrics.lines, ms) : null),
    [lyrics, synced],
    90,
    (ms) => {
      if (!synced || !lyrics) return null;
      const idx = findActiveLineIndex(lyrics.lines, ms);
      const cur = idx >= 0 ? lyrics.lines[idx] : null;
      const next = lyrics.lines[idx + 1] ?? null;
      const candidates: number[] = [];
      if (cur && cur.endMs > 0 && cur.endMs + 4000 > ms) {
        candidates.push(cur.endMs + 4000);
      }
      if (next && next.startMs > ms) {
        candidates.push(next.startMs);
      }
      return candidates.length > 0 ? Math.min(...candidates) : null;
    }
  );

  // Layout follows the window shape when the user drags an edge.
  useLayoutEffect(() => {
    const sync = () => useCompactMode.getState().syncLayoutToSize(window.innerWidth, window.innerHeight);
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  const lyricText = pair ? pair.current || '♪' : null;

  return (
    <section
      ref={hostRef}
      className={`cmp-mini cmp-mini--${layout} ${borderless ? 'cmp--borderless' : ''}`}
      style={tint}
      aria-label="Mini player"
      onMouseDown={onDragSurface}
    >
      <div className="cmp-mini__art">
        {art ? <img src={art} alt="" draggable={false} /> : <div className="cmp-mini__art-empty" />}
      </div>
      <AudioPulse className="cmp-pulse" hostRef={hostRef} />
      <div className="cmp-mini__body">
        <div className="cmp-mini__meta">
          <div className="cmp-mini__title" title={track?.title}>
            {track?.title ?? 'Nothing playing'}
          </div>
          <div className="cmp-mini__artist">{track?.artistName ?? 'SYNAPSE'}</div>
        </div>
        {lyricText !== null && (
          <div className="cmp-mini__lyrics" aria-live="off">
            <div key={pair?.index} className="cmp-mini__lyric-now">
              {lyricText}
            </div>
            {pair?.next && <div className="cmp-mini__lyric-next">{pair.next}</div>}
          </div>
        )}
        <div className="cmp-mini__controls">
          <Transport />
        </div>
      </div>
      <WindowTools />
      <Progress />
    </section>
  );
};

/* ------------------------------------------------------------ lyrics mode */

export const LyricsWindow: React.FC = () => {
  const track = usePlayerStore((s) => s.currentTrack);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const loading = usePlayerStore((s) => s.lyricsLoading);
  const art = track?.artworkUrl ?? track?.publicArtworkUrl ?? null;
  const tint = useArtTint(art);
  const listRef = useRef<HTMLOListElement | null>(null);
  const userScrollUntil = useRef(0);

  const synced = Boolean(lyrics && (lyrics.hasLineSync || lyrics.hasWordSync) && lyrics.lines.length);
  const syncOffset = useEffectiveLyricOffset(track?.id ?? null);
  const active = useLyricTick(
    (ms) => (synced && lyrics ? findActiveLineIndex(lyrics.lines, ms) : -1),
    [lyrics, synced],
    80,
    (ms) => {
      if (!synced || !lyrics) return null;
      const idx = findActiveLineIndex(lyrics.lines, ms);
      const cur = idx >= 0 ? lyrics.lines[idx] : null;
      const next = lyrics.lines[idx + 1] ?? null;
      const candidates: number[] = [];
      if (cur && cur.endMs > 0 && cur.endMs + 4000 > ms) {
        candidates.push(cur.endMs + 4000);
      }
      if (next && next.startMs > ms) {
        candidates.push(next.startMs);
      }
      return candidates.length > 0 ? Math.min(...candidates) : null;
    }
  );

  useEffect(() => {
    if (active < 0 || performance.now() < userScrollUntil.current) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (!row) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    row.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  }, [active]);

  const markUserScroll = () => {
    userScrollUntil.current = performance.now() + 3500;
  };

  let body: React.ReactNode;
  if (!track) {
    body = <p className="cmp-lyrics__state">Nothing is playing.</p>;
  } else if (loading && !lyrics) {
    body = <p className="cmp-lyrics__state">Finding lyrics…</p>;
  } else if (!lyrics || lyrics.isInstrumental) {
    body = <p className="cmp-lyrics__state">{lyrics?.isInstrumental ? 'Instrumental' : 'No lyrics for this track.'}</p>;
  } else if (synced) {
    body = (
      <ol
        ref={listRef}
        className="cmp-lyrics__list"
        onWheel={markUserScroll}
        onTouchMove={markUserScroll}
        onKeyDown={markUserScroll}
      >
        {lyrics.lines.map((line, i) => (
          <li
            key={`${line.startMs}-${i}`}
            data-line={i}
            className={`cmp-lyrics__line ${i === active ? 'is-active' : i < active ? 'is-past' : ''} ${
              line.isBackground ? 'is-bg' : ''
            }`}
            aria-current={i === active ? 'true' : undefined}
          >
            <button
              type="button"
              className="cmp-lyrics__seek"
              onClick={() => {
                userScrollUntil.current = 0;
                void usePlayerStore.getState().seek(Math.max(0, line.startMs - syncOffset));
              }}
            >
              {line.text || '♪'}
              {line.translation && <span className="cmp-lyrics__tr">{line.translation}</span>}
            </button>
          </li>
        ))}
      </ol>
    );
  } else {
    const text = lyrics.plainText?.trim() || lyrics.lines.map((l) => l.text).join('\n');
    body = <pre className="cmp-lyrics__plain">{text || 'No lyrics for this track.'}</pre>;
  }

  return (
    <section className="cmp-lyrics" style={tint} aria-label="Lyrics window">
      <header className="cmp-lyrics__head" onMouseDown={onDragSurface}>
        {art ? <img className="cmp-lyrics__art" src={art} alt="" draggable={false} /> : null}
        <div className="cmp-mini__meta">
          <div className="cmp-mini__title">{track?.title ?? 'Nothing playing'}</div>
          <div className="cmp-mini__artist">{track?.artistName ?? 'SYNAPSE'}</div>
        </div>
        <WindowTools />
      </header>
      <div className="cmp-lyrics__scroll" aria-live="off">
        {body}
      </div>
      <footer className="cmp-lyrics__foot" onMouseDown={onDragSurface}>
        <Transport size={15} />
        {lyrics && lyrics.source !== 'none' && (
          <span className="cmp-lyrics__source" data-no-drag="true" onMouseDown={(e) => e.stopPropagation()}>
            {lyrics.attribution ? (
              <>
                {isSafeAttributionUrl(lyrics.attribution.providerUrl) ? (
                  <button
                    type="button"
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      font: 'inherit',
                      color: 'inherit',
                      textDecoration: 'underline',
                      cursor: 'pointer',
                    }}
                    onClick={() => {
                      void openExternalUrl(lyrics.attribution!.providerUrl!);
                    }}
                  >
                    Lyrics from {lyrics.attribution.providerName}
                  </button>
                ) : (
                  <span>Lyrics from {lyrics.attribution.providerName}</span>
                )}
                {lyrics.attribution.submitterName && (
                  <>
                    {' · '}
                    {isSafeAttributionUrl(lyrics.attribution.submitterUrl) ? (
                      <button
                        type="button"
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          font: 'inherit',
                          color: 'inherit',
                          textDecoration: 'underline',
                          cursor: 'pointer',
                        }}
                        onClick={() => {
                          void openExternalUrl(lyrics.attribution!.submitterUrl!);
                        }}
                      >
                        {lyrics.attribution.submitterName}
                      </button>
                    ) : (
                      <span>{lyrics.attribution.submitterName}</span>
                    )}
                  </>
                )}
              </>
            ) : (
              formatSourceName(lyrics.source)
            )}
          </span>
        )}
      </footer>
      <Progress />
    </section>
  );
};

/* ------------------------------------------------------------- host + entry */

/** Renders the active compact mode; App shows it in place of the full shell. */
export const CompactHost: React.FC = () => {
  const mode = useCompactMode((s) => s.mode);
  useEffect(() => {
    if (mode === 'normal') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key.toLowerCase() === 'l') {
        e.preventDefault();
        void useCompactMode.getState().enter(mode === 'mini' ? 'lyrics' : 'mini');
      }
    };
    window.addEventListener('keydown', onKey);
    document.documentElement.dataset.compact = mode;
    return () => {
      window.removeEventListener('keydown', onKey);
      delete document.documentElement.dataset.compact;
    };
  }, [mode]);

  if (mode === 'mini') return <MiniPlayer />;
  if (mode === 'lyrics') return <LyricsWindow />;
  return null;
};

/** Title-bar buttons that open each mode; shown in every theme. */
export const CompactModeButtons: React.FC<{ height: number; ink: string; className?: string }> = ({
  height,
  ink,
  className,
}) => (
  <div className={`cmp-entry ${className ?? ''}`} data-no-drag="true" style={{ height }}>
    <button
      type="button"
      className="cmp-entry__btn"
      style={{ color: ink }}
      aria-label="Lyrics window"
      title="Lyrics window"
      onClick={() => void useCompactMode.getState().enter('lyrics')}
    >
      <MicVocal size={13} strokeWidth={2} />
    </button>
    <button
      type="button"
      className="cmp-entry__btn"
      style={{ color: ink }}
      aria-label="Mini player"
      title="Mini player (always on top)"
      onClick={() => void useCompactMode.getState().enter('mini')}
    >
      <PictureInPicture2 size={13} strokeWidth={2} />
    </button>
  </div>
);
