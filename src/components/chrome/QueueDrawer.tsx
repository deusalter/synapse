import { prefersReducedMotion, usePresence } from '../../hooks/usePresence';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  Disc3,
  ListEnd,
  ListStart,
  Pause,
  Play,
  Shuffle,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { Track } from '../../types/synapse';
import { ditherField } from '../../services/ditherField';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import {
  deriveSurfaceTint,
  hexLuminance,
  themeStops,
  useArtworkPalette,
  type SurfaceTint,
  type SurfaceTone,
} from '../../hooks/useArtworkPalette';
import { ArtworkPlate, resolveOptimizedArtUrl } from '../visual/ArtworkPlate';
import { hasPrimaryModifier, shortcutLabel } from '../../services/platform';
import './QueueDrawer.css';

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatSpan(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  if (totalMin < 1) return 'under a minute';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

interface Entry {
  track: Track;
  index: number;
}

// Whole seconds of playback position: enough for "starts in" times without re-rendering at 10Hz.
function usePositionSeconds(): number {
  return usePlayerStore((s) => Math.floor(s.positionMs / 1000));
}

/* ---------------------------------------------------------------------------
   Album ambience: what the drawer looks like for the music playing now
   --------------------------------------------------------------------------- */

const AMBIENCE_FADE_MS = 650;
// How long to wait for the new sleeve to decode before crossfading anyway.
const AMBIENCE_DECODE_WAIT_MS = 450;

interface AmbienceFrame {
  key: string;
  art: string | null;
  tint: SurfaceTint;
}

function readThemeSurface(): string {
  if (typeof document === 'undefined') return '#131222';
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--bg-surface-solid').trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw : '#131222';
}

/** Small, heavily blurred copy of the sleeve: the thumbnail is plenty and cheap to decode. */
function ambienceArtSrc(art: string): string {
  return resolveOptimizedArtUrl(art, 200, false);
}

/** The ambience to show: the current album's tint once it's known, the previous one until then. */
function useAmbience(): { frame: AmbienceFrame; tone: SurfaceTone } {
  const art = usePlayerStore((s) => s.currentTrack?.artworkUrl || null);
  const theme = useThemeStore((s) => s.theme);
  // With no album override these are the theme's own spot inks.
  const spotA = useThemeStore((s) => s.activeSpotA);
  const spotB = useThemeStore((s) => s.activeSpotB);
  const palette = useArtworkPalette(art);

  // Light themes (paper surfaces) get a light drawer; everything else stays dark.
  const surface = useMemo(() => readThemeSurface(), [theme]);
  const tone: SurfaceTone = hexLuminance(surface) > 0.45 ? 'light' : 'dark';

  const fallback = useMemo<AmbienceFrame>(
    () => ({
      key: `theme:${theme}:${tone}:${spotA}:${spotB}`,
      art: null,
      tint: deriveSurfaceTint(themeStops(surface, spotA, spotB), tone),
    }),
    [theme, tone, surface, spotA, spotB]
  );

  const target = useMemo<AmbienceFrame | null>(() => {
    if (!art) return fallback;
    if (!palette) return null; // still extracting: hold the current look
    return { key: `${art}|${tone}`, art, tint: deriveSurfaceTint(palette.stops, tone) };
  }, [art, palette, tone, fallback]);

  const [shown, setShown] = useState<AmbienceFrame>(() => target ?? fallback);

  useEffect(() => {
    if (!target || target.key === shown.key) return;
    let alive = true;
    const commit = () => {
      if (alive) setShown(target);
    };
    if (!target.art) {
      commit();
      return () => {
        alive = false;
      };
    }
    // Decode the new sleeve first so the crossfade never reveals an empty layer.
    const img = new Image();
    img.decoding = 'async';
    img.src = ambienceArtSrc(target.art);
    const timer = window.setTimeout(commit, AMBIENCE_DECODE_WAIT_MS);
    img.decode().then(commit, commit);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [target, shown.key]);

  return { frame: shown, tone };
}

interface AmbienceLayer extends AmbienceFrame {
  id: number;
  enter: boolean;
}

/** Stacked background layers: a new album fades in over the old one, then the old one is dropped. */
const Ambience: React.FC<{ frame: AmbienceFrame }> = React.memo(({ frame }) => {
  const [layers, setLayers] = useState<AmbienceLayer[]>(() => [{ ...frame, id: 0, enter: false }]);

  useEffect(() => {
    setLayers((prev) => {
      const top = prev[prev.length - 1];
      if (top && top.key === frame.key) return prev;
      const next: AmbienceLayer = { ...frame, id: (top?.id ?? 0) + 1, enter: !prefersReducedMotion() };
      return next.enter ? [...prev.slice(-2), next] : [next];
    });
  }, [frame]);

  useEffect(() => {
    if (layers.length < 2) return;
    const timer = window.setTimeout(() => setLayers((ls) => ls.slice(-1)), AMBIENCE_FADE_MS + 80);
    return () => window.clearTimeout(timer);
  }, [layers]);

  return (
    <div className="qd-amb" aria-hidden="true">
      {layers.map((layer) => (
        <div
          key={layer.id}
          className={`qd-amb-layer${layer.enter ? ' qd-amb-layer--enter' : ''}`}
          style={
            {
              '--l-base': layer.tint.base,
              '--l-base-deep': layer.tint.baseDeep,
              '--l-glow-a': layer.tint.glowA,
              '--l-glow-b': layer.tint.glowB,
              '--l-glow-c': layer.tint.glowC,
            } as React.CSSProperties
          }
        >
          {layer.art && (
            <img
              className="qd-amb-art"
              src={ambienceArtSrc(layer.art)}
              alt=""
              draggable={false}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          )}
          <div className="qd-amb-mesh" />
        </div>
      ))}
      <div className="qd-grain" />
      <div className="qd-vignette" />
    </div>
  );
});

/** Isolated 1Hz clock subscribers so QueueDrawerBody never re-renders every second. */
function useCurrentRemainingMs(): number {
  const positionSec = usePositionSeconds();
  const durationMs = usePlayerStore((s) => s.durationMs || s.currentTrack?.durationMs || 0);
  const hasTrack = usePlayerStore((s) => s.currentTrack !== null);
  return hasTrack ? Math.max(0, durationMs - positionSec * 1000) : 0;
}

const QueueSummaryLine: React.FC<{ upcomingCount: number; upcomingMs: number }> = React.memo(
  ({ upcomingCount, upcomingMs }) => {
    const remainingMs = useCurrentRemainingMs();
    if (upcomingCount === 0) return <>Nothing queued after this</>;
    const totalMs = upcomingMs + remainingMs;
    const endsAt = formatClock(new Date(Date.now() + totalMs));
    return (
      <>
        <b>
          {upcomingCount} {upcomingCount === 1 ? 'track' : 'tracks'}
        </b>
        {` · ${formatSpan(totalMs)} left · ends ${endsAt}`}
      </>
    );
  }
);

const QueueEndBadge: React.FC<{ upcomingMs: number }> = React.memo(({ upcomingMs }) => {
  const remainingMs = useCurrentRemainingMs();
  const endsAt = formatClock(new Date(Date.now() + upcomingMs + remainingMs));
  return (
    <div className="font-mono qd-end" aria-hidden="true">
      <span />
      End of queue · {endsAt}
      <span />
    </div>
  );
});

const RowStartsIn: React.FC<{ cumulativeOffsetMs: number; isNext: boolean }> = React.memo(
  ({ cumulativeOffsetMs, isNext }) => {
    const remainingMs = useCurrentRemainingMs();
    const startsInMs = cumulativeOffsetMs + remainingMs;
    const label = isNext && startsInMs < 1000 ? 'next' : `in ${formatDuration(startsInMs)}`;
    return <span className={`qd-starts${label === 'next' ? ' qd-starts--next' : ''}`}>{label}</span>;
  }
);

/* ---------------------------------------------------------------------------
   Drawer shell
   --------------------------------------------------------------------------- */

export const QueueDrawer: React.FC = () => {
  const queueDrawerOpen = useNavigationStore((s) => s.queueDrawerOpen);
  // Over the fullscreen stage the drawer spans the full height and sits above the HUD
  const overStage = useNavigationStore((s) => s.fullscreenOpen);
  const setQueueDrawer = useNavigationStore((s) => s.setQueueDrawer);

  useEffect(() => {
    if (queueDrawerOpen) ditherField.pulseUv(0.88, 0.5, 0.52);
  }, [queueDrawerOpen]);

  const presence = usePresence(queueDrawerOpen, 180);
  if (!presence.mounted) return null;

  return (
    <QueueDrawerPanel
      closing={presence.closing}
      overStage={overStage}
      onClose={() => setQueueDrawer(false)}
    />
  );
};

const QueueDrawerPanel: React.FC<{ closing: boolean; overStage: boolean; onClose: () => void }> = ({
  closing,
  overStage,
  onClose,
}) => {
  const { frame, tone } = useAmbience();
  const drawerTop = overStage ? 0 : 'var(--titlebar-h)';
  const drawerBottom = overStage ? 0 : 'var(--transport-h)';

  return (
    <>
      {/* Click-away scrim */}
      <div
        aria-hidden="true"
        className={closing ? 'synapse-fade-out' : 'synapse-fade-in'}
        onClick={onClose}
        style={{
          position: 'fixed',
          top: drawerTop,
          bottom: drawerBottom,
          left: 0,
          right: 0,
          background: overStage ? 'rgba(10, 9, 18, 0.28)' : 'rgba(10, 9, 18, 0.45)',
          backdropFilter: overStage ? undefined : 'blur(3px)',
          WebkitBackdropFilter: overStage ? undefined : 'blur(3px)',
          zIndex: overStage ? 300 : 79,
        }}
      />

      <aside
        role="dialog"
        aria-label="Up Next"
        data-tone={tone}
        className={`qd-drawer ${closing ? 'synapse-drawer-exit' : 'synapse-drawer-enter'}`}
        style={
          {
            top: drawerTop,
            bottom: drawerBottom,
            zIndex: overStage ? 301 : 80,
            '--qd-accent': frame.tint.accent,
            '--qd-accent-ink': frame.tint.accentInk,
            '--qd-base': frame.tint.base,
            '--qd-glow': frame.tint.glowA,
          } as React.CSSProperties
        }
      >
        <Ambience frame={frame} />
        <QueueDrawerBody />
      </aside>
    </>
  );
};

const QueueDrawerBody: React.FC = () => {
  const setQueueDrawer = useNavigationStore((s) => s.setQueueDrawer);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);

  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const priorityCount = usePlayerStore((s) => s.priorityCount);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const queueClear = usePlayerStore((s) => s.queueClear);
  const queueClearPriority = usePlayerStore((s) => s.queueClearPriority);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const shuffleMode = usePlayerStore((s) => s.shuffleMode);
  const queueHistory = usePlayerStore((s) => s.queueHistory);
  const queueUndoDepth = usePlayerStore((s) => s.queueUndoDepth);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const setShuffleMode = usePlayerStore((s) => s.setShuffleMode);
  const queueReshuffle = usePlayerStore((s) => s.queueReshuffle);
  const queueUndo = usePlayerStore((s) => s.queueUndo);
  const queueClearHistory = usePlayerStore((s) => s.queueClearHistory);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const addTrackToPlaylist = usePlayerStore((s) => s.addTrackToPlaylist);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const [savingMode, setSavingMode] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [savingBusy, setSavingBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), 3000);
    return () => clearTimeout(timer);
  }, [confirmClear]);

  // Ctrl+Z (Cmd+Z on macOS) while the drawer is open undoes the last queue edit (not while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!hasPrimaryModifier(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      void queueUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [queueUndo]);

  // The queue order is the play order (shuffle reorders it), so upcoming = after queueIndex.
  const { priorityEntries, laterEntries } = useMemo(() => {
    const upNext: Entry[] = [];
    queue.forEach((track, index) => {
      if (index > queueIndex) upNext.push({ track, index });
    });
    const clamped = Math.min(priorityCount, upNext.length);
    return {
      priorityEntries: upNext.slice(0, clamped),
      laterEntries: upNext.slice(clamped),
    };
  }, [queue, queueIndex, priorityCount]);
  // What actually played, most recent first (Previous goes back through it in this order).
  const playedEntries = useMemo(() => [...queueHistory].reverse(), [queueHistory]);

  // Cumulative duration BEFORE each upcoming track (independent of live playback position,
  // so QueueDrawerBody NEVER re-renders on 1Hz or 10Hz ticks!).
  const startOffsets = useMemo(() => {
    const map = new Map<number, number>();
    let acc = 0;
    for (const { track, index } of priorityEntries) {
      map.set(index, acc);
      acc += track.durationMs || 0;
    }
    for (const { track, index } of laterEntries) {
      map.set(index, acc);
      acc += track.durationMs || 0;
    }
    return { map, totalMs: acc };
  }, [priorityEntries, laterEntries]);

  const upcomingCount = priorityEntries.length + laterEntries.length;
  const sumMs = (entries: Entry[]) => entries.reduce((sum, e) => sum + (e.track.durationMs || 0), 0);

  const openSavePrompt = () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
    setPlaylistTitle(`Queue Mix · ${stamp}`);
    setSavingMode((v) => !v);
  };

  const handleSaveQueueAsPlaylist = async (e: React.FormEvent) => {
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
      setQueueDrawer(false);
      openPlaylist(created.id, created.name);
    } catch (err) {
      pushToast('error', `Failed to save queue: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingBusy(false);
    }
  };

  const handleClear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    void queueClear();
  };

  return (
    <>
      {/* Header */}
      <header className="qd-header">
        <div className="qd-header-row">
          <h2 className="font-display qd-title">Up Next</h2>
          <div style={{ flex: 1 }} />
          <button
            type="button"
            className={`qd-icon-btn${savingMode ? ' qd-icon-btn--active' : ''}`}
            onClick={openSavePrompt}
            disabled={queue.length === 0}
            title="Save queue as playlist"
            aria-label="Save queue as playlist"
            aria-expanded={savingMode}
          >
            <BookmarkPlus size={15} />
          </button>
          <button
            type="button"
            className="qd-icon-btn"
            onClick={() => void queueUndo()}
            disabled={queueUndoDepth === 0}
            title={queueUndoDepth > 0 ? `Undo last queue change (${shortcutLabel('Ctrl+Z', 'Mod+Z')})` : 'Nothing to undo'}
            aria-label="Undo last queue change"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className={`qd-icon-btn${confirmClear ? ' qd-clear-confirm' : ''}`}
            onClick={handleClear}
            disabled={queue.length === 0}
            title={confirmClear ? 'Click again to clear the queue' : 'Clear queue'}
            aria-label={confirmClear ? 'Confirm clear queue' : 'Clear queue'}
          >
            <Trash2 size={15} />
            {confirmClear && <span className="qd-clear-label">Clear all?</span>}
          </button>
          <span className="qd-header-rule" aria-hidden="true" />
          <button
            type="button"
            className="qd-icon-btn"
            onClick={() => setQueueDrawer(false)}
            title="Close (Q)"
            aria-label="Close Up Next"
          >
            <X size={16} />
          </button>
        </div>
        <div className="font-mono qd-summary">
          <QueueSummaryLine upcomingCount={upcomingCount} upcomingMs={startOffsets.totalMs} />
        </div>

        <div className="qd-shuffle-bar" role="group" aria-label="Shuffle">
          <button
            type="button"
            className={`qd-chip${shuffle ? ' qd-chip--on' : ''}`}
            onClick={() => void toggleShuffle()}
            aria-pressed={shuffle}
            title={shuffle ? 'Shuffle on: the list below is the play order. Click to restore the original order.' : 'Shuffle the queue'}
          >
            <Shuffle size={12} />
            <span>{shuffle ? 'Shuffled' : 'Shuffle'}</span>
          </button>
          <span className="qd-seg" role="radiogroup" aria-label="Shuffle by">
            {(['tracks', 'albums'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={shuffleMode === mode}
                className={`qd-seg-btn${shuffleMode === mode ? ' qd-seg-btn--on' : ''}`}
                onClick={() => void setShuffleMode(mode)}
                title={mode === 'albums' ? 'Shuffle whole albums, each kept in track order' : 'Shuffle single tracks'}
              >
                {mode === 'albums' ? 'Albums' : 'Tracks'}
              </button>
            ))}
          </span>
          {shuffle && upcomingCount > 1 && (
            <button type="button" className="qd-text-btn" onClick={() => void queueReshuffle()} title="New random order for everything after this track">
              Reshuffle
            </button>
          )}
        </div>

        {/* Save form slides open under the header */}
        <div className={`qd-collapse${savingMode ? ' qd-collapse--open' : ''}`}>
          <div>
            <form className="qd-save-form" onSubmit={handleSaveQueueAsPlaylist}>
              <input
                type="text"
                className="qd-input"
                value={playlistTitle}
                onChange={(e) => setPlaylistTitle(e.target.value)}
                placeholder="Playlist name…"
                aria-label="Playlist name"
                tabIndex={savingMode ? 0 : -1}
                ref={(el) => {
                  if (el && savingMode && document.activeElement !== el) el.focus({ preventScroll: true });
                }}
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
                className="qd-save-btn"
                tabIndex={savingMode ? 0 : -1}
              >
                <Check size={13} />
                <span>{savingBusy ? 'Saving…' : 'Save'}</span>
              </button>
            </form>
          </div>
        </div>
      </header>

      <div className="qd-scroll">
        <NowPlayingHero />

        {priorityEntries.length > 0 && (
          <section>
            <SectionHeading
              label="Queued by you"
              accent
              meta={`${priorityEntries.length} · ${formatDuration(sumMs(priorityEntries))}`}
              action={
                <button type="button" className="qd-text-btn" onClick={() => void queueClearPriority()}>
                  Clear
                </button>
              }
            />
            <ReorderableList
              entries={priorityEntries}
              numberFrom={1}
              queueIndex={queueIndex}
              startOffsets={startOffsets.map}
              priority
            />
          </section>
        )}

        <section>
          <SectionHeading
            label={priorityEntries.length > 0 ? 'Then' : 'Next up'}
            accent={priorityEntries.length === 0 && laterEntries.length > 0}
            meta={
              laterEntries.length > 0
                ? `${laterEntries.length} · ${formatDuration(sumMs(laterEntries))}`
                : undefined
            }
          />
          {laterEntries.length > 0 ? (
            <ReorderableList
              entries={laterEntries}
              numberFrom={priorityEntries.length + 1}
              queueIndex={queueIndex}
              startOffsets={startOffsets.map}
            />
          ) : upcomingCount === 0 ? (
            <div className="qd-empty">
              <span className="qd-empty-icon" aria-hidden="true">
                <ListEnd size={19} strokeWidth={1.7} />
              </span>
              <div className="font-display qd-empty-title">Nothing queued</div>
              <div className="qd-empty-hint">
                Use Play Next or Add to Queue on any track or album and it shows up here.
              </div>
            </div>
          ) : (
            <div className="qd-empty qd-empty--slim">Nothing after your queued tracks.</div>
          )}
        </section>

        {upcomingCount > 0 && <QueueEndBadge upcomingMs={startOffsets.totalMs} />}

        {playedEntries.length > 0 && (
          <section>
            <button
              type="button"
              className="qd-history-toggle"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              <span className="font-mono qd-eyebrow">Played earlier · {playedEntries.length}</span>
              <ChevronDown
                size={14}
                style={{
                  transform: historyOpen ? 'rotate(180deg)' : 'none',
                  transition: 'transform 200ms var(--ease-tactile)',
                }}
              />
            </button>
            <div className={`qd-collapse${historyOpen ? ' qd-collapse--open' : ''}`}>
              <div>
                {playedEntries.map((track, i) => (
                  <HistoryRow key={`${track.id}-played-${i}`} track={track} onPlay={() => void playTrack(track)} />
                ))}
                <div className="qd-history-foot">
                  <span className="font-mono qd-meta">Previous steps back through this list</span>
                  <button type="button" className="qd-text-btn" onClick={() => void queueClearHistory()}>
                    Clear
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    </>
  );
};

const SectionHeading: React.FC<{
  label: string;
  meta?: string;
  accent?: boolean;
  action?: React.ReactNode;
}> = ({ label, meta, accent, action }) => (
  <div className="qd-section-head">
    <span className={`font-mono qd-eyebrow${accent ? ' qd-eyebrow--accent' : ''}`}>{label}</span>
    {meta && <span className="font-mono qd-meta">{meta}</span>}
    <span className="qd-section-rule" aria-hidden="true" />
    {action}
  </div>
);

/* ---------------------------------------------------------------------------
   Now playing: large sleeve, title block and live progress
   --------------------------------------------------------------------------- */

const NowPlayingHero: React.FC = () => {
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);

  if (!currentTrack) {
    return (
      <div className="qd-now qd-now--idle">
        <span className="qd-now-idle-art" aria-hidden="true">
          <Disc3 size={26} strokeWidth={1.5} />
        </span>
        <div style={{ minWidth: 0 }}>
          <span className="font-mono qd-eyebrow">Now playing</span>
          <div className="qd-now-idle-hint">Nothing is playing right now. Pick an album and it'll show up here.</div>
        </div>
      </div>
    );
  }

  return (
    <div className="qd-now">
      <div className="qd-now-main">
        <button
          type="button"
          className="qd-now-art"
          onClick={() => void togglePlayPause()}
          title={isPlaying ? 'Pause' : 'Play'}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          <ArtworkPlate url={currentTrack.artworkUrl} alt={currentTrack.title} size={132} showRegistration={false} />
          <span className="qd-now-art-overlay">
            <span>{isPlaying ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}</span>
          </span>
        </button>
        <div className="qd-now-text">
          <span
            className="font-mono qd-eyebrow qd-eyebrow--accent"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
          >
            <span className={`qd-eq${isPlaying ? '' : ' qd-eq--paused'}`} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {isPlaying ? 'Now playing' : 'Paused'}
          </span>
          <div className="font-display qd-now-title" title={currentTrack.title}>
            {currentTrack.title}
          </div>
          <div className="font-editorial qd-now-artist" title={currentTrack.artistName}>
            {currentTrack.artistName}
          </div>
          {currentTrack.albumTitle ? (
            <div className="qd-now-album" title={currentTrack.albumTitle}>
              {currentTrack.albumTitle}
            </div>
          ) : null}
        </div>
      </div>
      <NowPlayingProgress fallbackDurationMs={currentTrack.durationMs} />
    </div>
  );
};

const NowPlayingProgress: React.FC<{ fallbackDurationMs: number }> = ({ fallbackDurationMs }) => {
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs) || fallbackDurationMs || 0;
  const pct = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0;
  return (
    <div className="qd-now-progress">
      <div
        className="qd-now-bar"
        role="progressbar"
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct * 100)}
      >
        <div className="qd-now-bar-fill" style={{ transform: `scaleX(${pct})` }} />
      </div>
      <div className="font-mono qd-now-times">
        <span>{formatDuration(positionMs)}</span>
        <span>-{formatDuration(Math.max(0, durationMs - positionMs))}</span>
      </div>
    </div>
  );
};

/* ---------------------------------------------------------------------------
   Reorderable list: press and drag a row to move it; click to play it
   --------------------------------------------------------------------------- */

interface DragState {
  from: number; // position within this list
  over: number;
  dy: number;
  released: boolean;
}

const DRAG_START_PX = 5;
const ROW_EXIT_MS = 200;
// .qd-row height (58px: 44px art + 14px vertical padding) + .qd-list gap (1px) = 59px exact stride
const VIRTUAL_ROW_H = 59;
const VIRTUAL_THRESHOLD = 36;
const VIRTUAL_OVERSCAN = 8;

const ReorderableList: React.FC<{
  entries: Entry[];
  numberFrom: number;
  queueIndex: number;
  startOffsets: Map<number, number>;
  priority?: boolean;
}> = React.memo(({ entries, numberFrom, queueIndex, startOffsets, priority = false }) => {
  const queueMove = usePlayerStore((s) => s.queueMove);
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement | null>>(new Map());
  const [drag, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = useCallback((next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  }, []);
  const [settling, setSettling] = useState(false);
  const geometryRef = useRef<{ tops: number[]; heights: number[] }>({ tops: [], heights: [] });

  const virtualized = entries.length > VIRTUAL_THRESHOLD;
  const [scrollWindow, setScrollWindow] = useState<{ scrollTop: number; viewportH: number; offsetTop: number }>({
    scrollTop: 0,
    viewportH: 760,
    offsetTop: 0,
  });

  useEffect(() => {
    if (!virtualized) return;
    const listEl = listRef.current;
    if (!listEl) return;
    const scroller = listEl.closest('.qd-scroll') as HTMLElement | null;
    if (!scroller) return;

    let rafId = 0;
    const measureOffset = () => {
      const lr = listEl.getBoundingClientRect();
      const sr = scroller.getBoundingClientRect();
      return lr.top - sr.top + scroller.scrollTop;
    };
    let lastOffset = measureOffset();

    const update = (recomputeOffset: boolean) => {
      if (recomputeOffset) lastOffset = measureOffset();
      const st = scroller.scrollTop;
      const vh = scroller.clientHeight || 760;
      setScrollWindow((prev) =>
        prev.scrollTop === st && prev.viewportH === vh && Math.abs(prev.offsetTop - lastOffset) < 1
          ? prev
          : { scrollTop: st, viewportH: vh, offsetTop: lastOffset }
      );
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update(false);
      });
    };

    update(true);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => update(true));
    ro.observe(scroller);
    if (scroller.firstElementChild) ro.observe(scroller.firstElementChild);
    if (listEl.parentElement && listEl.parentElement !== scroller) ro.observe(listEl.parentElement);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, [virtualized, entries.length, numberFrom]);

  const entriesKey = useMemo(() => {
    if (entries.length > 120) {
      // Full FNV-1a hash over every entry's index + complete track.id to avoid swap collisions
      let h = 2166136261 >>> 0;
      for (let i = 0; i < entries.length; i++) {
        h ^= entries[i].index;
        h = Math.imul(h, 16777619) >>> 0;
        const id = entries[i].track.id;
        for (let j = 0; j < id.length; j++) {
          h ^= id.charCodeAt(j);
          h = Math.imul(h, 16777619) >>> 0;
        }
      }
      return `${entries.length}:${h}`;
    }
    return entries.map((e) => `${e.track.id}:${e.index}`).join('|');
  }, [entries]);
  const lastKeyRef = useRef(entriesKey);
  useLayoutEffect(() => {
    if (lastKeyRef.current === entriesKey) return;
    lastKeyRef.current = entriesKey;
    if (drag?.released) {
      setSettling(true);
      setDrag(null);
    }
  }, [entriesKey, drag, setDrag]);
  useEffect(() => {
    if (!settling) return;
    const raf = requestAnimationFrame(() => setSettling(false));
    return () => cancelAnimationFrame(raf);
  }, [settling]);
  useEffect(() => {
    if (!drag?.released) return;
    const timer = setTimeout(() => setDrag(null), 1200);
    return () => clearTimeout(timer);
  }, [drag, setDrag]);

  const beginPress = useCallback(
    (pos: number, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || dragRef.current) return;
      const target = e.target as HTMLElement;
      if (target.closest('button[data-row-action]')) return;
      const startY = e.clientY;
      const scroller = listRef.current?.closest('.qd-scroll') as HTMLElement | null;
      const startScroll = scroller?.scrollTop ?? 0;
      let active = false;
      let autoScrollRaf = 0;
      let lastClientY = startY;

      const measure = () => {
        const tops = new Array<number>(entries.length);
        const heights = new Array<number>(entries.length);
        if (virtualized) {
          for (let i = 0; i < entries.length; i++) {
            tops[i] = i * VIRTUAL_ROW_H;
            heights[i] = VIRTUAL_ROW_H;
          }
        } else {
          for (let i = 0; i < entries.length; i++) {
            const r = rowRefs.current.get(i);
            tops[i] = r?.offsetTop ?? i * VIRTUAL_ROW_H;
            heights[i] = r?.offsetHeight ?? VIRTUAL_ROW_H;
          }
        }
        geometryRef.current = { tops, heights };
      };

      const update = () => {
        const scrollDelta = (scroller?.scrollTop ?? 0) - startScroll;
        const dy = lastClientY - startY + scrollDelta;
        const { tops, heights } = geometryRef.current;
        const center = tops[pos] + heights[pos] / 2 + dy;
        let over: number;
        if (virtualized) {
          over = Math.max(0, Math.min(entries.length - 1, Math.floor(center / VIRTUAL_ROW_H)));
        } else {
          over = 0;
          for (let i = 0; i < tops.length; i += 1) {
            if (center > tops[i] + heights[i] / 2) over = i;
          }
          if (center < tops[0] + heights[0] / 2) over = 0;
        }
        setDrag({ from: pos, over, dy, released: false });
      };

      const autoScroll = () => {
        if (!scroller) return;
        const rect = scroller.getBoundingClientRect();
        const edge = 48;
        let speed = 0;
        if (lastClientY < rect.top + edge) speed = -Math.ceil((rect.top + edge - lastClientY) / 6);
        else if (lastClientY > rect.bottom - edge) speed = Math.ceil((lastClientY - (rect.bottom - edge)) / 6);
        if (speed !== 0) {
          scroller.scrollTop += speed;
          update();
        }
        autoScrollRaf = requestAnimationFrame(autoScroll);
      };

      const onMove = (ev: PointerEvent) => {
        lastClientY = ev.clientY;
        if (!active) {
          if (Math.abs(ev.clientY - startY) < DRAG_START_PX) return;
          active = true;
          measure();
          document.body.classList.add('qd-dragging');
          autoScrollRaf = requestAnimationFrame(autoScroll);
        }
        update();
      };

      const finish = (commit: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        cancelAnimationFrame(autoScrollRaf);
        document.body.classList.remove('qd-dragging');
        if (!active) return;
        const swallow = (ce: MouseEvent) => {
          ce.stopPropagation();
          ce.preventDefault();
        };
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);

        const cur = dragRef.current;
        if (!cur || !commit || cur.over === cur.from) {
          setDrag(null);
          return;
        }
        setDrag({ ...cur, released: true });
        void queueMove(entries[cur.from].index, entries[cur.over].index);
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [entries, queueMove, setDrag, virtualized]
  );

  const registerRowRef = useCallback((pos: number, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(pos, el);
    else rowRefs.current.delete(pos);
  }, []);

  const offsetFor = (pos: number): number => {
    if (!drag) return 0;
    const { tops, heights } = geometryRef.current;
    const { from, over } = drag;
    if (pos === from) {
      if (drag.released) return tops[over] - tops[from] + (over > from ? heights[over] - heights[from] : 0);
      return drag.dy;
    }
    const h = heights[from] ?? 0;
    if (from < over && pos > from && pos <= over) return -h;
    if (from > over && pos >= over && pos < from) return h;
    return 0;
  };

  const slotFor = (pos: number): number => {
    if (!drag) return pos;
    const { from, over } = drag;
    if (pos === from) return over;
    if (from < over && pos > from && pos <= over) return pos - 1;
    if (from > over && pos >= over && pos < from) return pos + 1;
    return pos;
  };

  const keys = useMemo(() => {
    const seen = new Map<string, number>();
    return entries.map((e) => {
      const n = seen.get(e.track.id) ?? 0;
      seen.set(e.track.id, n + 1);
      return `${e.track.id}#${n}`;
    });
  }, [entries]);

  let startPos = 0;
  let endPos = entries.length;
  let padTop = 0;
  let padBottom = 0;
  if (virtualized) {
    const relScroll = Math.max(0, scrollWindow.scrollTop - scrollWindow.offsetTop);
    startPos = Math.max(0, Math.floor(relScroll / VIRTUAL_ROW_H) - VIRTUAL_OVERSCAN);
    const vis = Math.ceil(scrollWindow.viewportH / VIRTUAL_ROW_H) + VIRTUAL_OVERSCAN * 2;
    endPos = Math.min(entries.length, startPos + Math.max(vis, 14));
    padTop = startPos * VIRTUAL_ROW_H;
    padBottom = Math.max(0, (entries.length - endPos) * VIRTUAL_ROW_H);
  }

  const rows: React.ReactNode[] = [];
  for (let pos = startPos; pos < endPos; pos++) {
    const entry = entries[pos];
    const isDragged = drag?.from === pos;
    rows.push(
      <QueueRow
        key={keys[pos]}
        pos={pos}
        registerRowRef={registerRowRef}
        entry={entry}
        number={numberFrom + slotFor(pos)}
        isNext={entry.index === queueIndex + 1}
        queueIndex={queueIndex}
        cumulativeOffsetMs={startOffsets.get(entry.index) ?? 0}
        priority={priority}
        dragging={Boolean(isDragged && !drag?.released)}
        offsetY={offsetFor(pos)}
        animateOffset={!settling && !(isDragged && !drag?.released)}
        onRowPointerDown={beginPress}
      />
    );
  }

  // Keep an out-of-viewport dragged row mounted in an absolute overlay slot without expanding
  // [startPos, endPos) and de-virtualizing hundreds of intermediate rows during auto-scroll.
  const detachedDraggedRow =
    virtualized && drag && (drag.from < startPos || drag.from >= endPos) && drag.from < entries.length
      ? (() => {
          const pos = drag.from;
          const entry = entries[pos];
          return (
            <div
              key={`drag-ghost-${keys[pos]}`}
              style={{
                position: 'absolute',
                top: pos * VIRTUAL_ROW_H,
                left: 0,
                right: 0,
                pointerEvents: 'none',
              }}
            >
              <QueueRow
                pos={pos}
                registerRowRef={registerRowRef}
                entry={entry}
                number={numberFrom + slotFor(pos)}
                isNext={entry.index === queueIndex + 1}
                queueIndex={queueIndex}
                cumulativeOffsetMs={startOffsets.get(entry.index) ?? 0}
                priority={priority}
                dragging={!drag.released}
                offsetY={offsetFor(pos)}
                animateOffset={!settling && drag.released}
                onRowPointerDown={beginPress}
              />
            </div>
          );
        })()
      : null;

  return (
    <div
      ref={listRef}
      className="qd-list"
      style={virtualized ? { position: 'relative', paddingTop: padTop, paddingBottom: padBottom } : undefined}
    >
      {rows}
      {detachedDraggedRow}
    </div>
  );
});

const QueueRow: React.FC<{
  pos: number;
  registerRowRef: (pos: number, el: HTMLDivElement | null) => void;
  entry: Entry;
  number: number;
  isNext: boolean;
  queueIndex: number;
  cumulativeOffsetMs: number;
  priority: boolean;
  dragging: boolean;
  offsetY: number;
  animateOffset: boolean;
  onRowPointerDown: (pos: number, e: React.PointerEvent<HTMLDivElement>) => void;
}> = React.memo(
  ({
    pos,
    registerRowRef,
    entry,
    number,
    isNext,
    queueIndex,
    cumulativeOffsetMs,
    priority,
    dragging,
    offsetY,
    animateOffset,
    onRowPointerDown,
  }) => {
    const { track, index } = entry;
    const [leaving, setLeaving] = useState(false);

    const removeRow = () => {
      setLeaving(true);
      setTimeout(() => {
        const st = usePlayerStore.getState();
        const live = st.queue[index];
        if (live && live.id === track.id) void st.queueRemove(index);
        else setLeaving(false);
      }, ROW_EXIT_MS);
    };

    return (
      <div className={`qd-row-wrap${leaving ? ' qd-row-wrap--leaving' : ''}`}>
        <div>
          <div
            ref={(el) => registerRowRef(pos, el)}
            role="button"
            tabIndex={0}
            className={`qd-row${dragging ? ' qd-row--dragging' : ''}${priority ? ' qd-row--priority' : ''}${
              isNext && !dragging ? ' qd-row--next' : ''
            }`}
            onPointerDown={(e) => onRowPointerDown(pos, e)}
            onClick={() => void usePlayerStore.getState().queueJump(index)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void usePlayerStore.getState().queueJump(index);
              } else if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                removeRow();
              } else if (e.altKey && e.key === 'ArrowUp' && index > queueIndex + 1) {
                e.preventDefault();
                void usePlayerStore.getState().queueMove(index, index - 1);
              } else if (e.altKey && e.key === 'ArrowDown') {
                e.preventDefault();
                void usePlayerStore.getState().queueMove(index, index + 1);
              }
            }}
            title={`Play ${track.title} · drag to reorder`}
            style={{
              transform: offsetY ? `translate3d(0, ${offsetY}px, 0)` : undefined,
              transition: animateOffset
                ? 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), background 160ms ease'
                : 'none',
            }}
          >
            <span className="font-mono qd-num" aria-hidden="true">
              <span className="qd-num-label">{String(number).padStart(2, '0')}</span>
              <Play size={12} fill="currentColor" className="qd-num-play" />
            </span>
            <span className="qd-art">
              <ArtworkPlate url={track.artworkUrl} alt="" size={44} showRegistration={false} />
            </span>
            <span className="qd-text">
              <span className="qd-track-title">{track.title}</span>
              <span className="qd-track-artist">{track.artistName}</span>
            </span>
            <span className="qd-trail">
              <span className="qd-times font-mono">
                <span className="qd-dur">{formatDuration(track.durationMs)}</span>
                <RowStartsIn cumulativeOffsetMs={cumulativeOffsetMs} isNext={isNext} />
              </span>
              <span className="qd-actions">
                {!priority && (
                  <button
                    type="button"
                    data-row-action
                    className="qd-row-btn"
                    disabled={isNext}
                    onClick={(e) => {
                      e.stopPropagation();
                      void usePlayerStore.getState().queueMove(index, queueIndex + 1);
                    }}
                    title={isNext ? 'Already next' : 'Play next'}
                    aria-label={`Play ${track.title} next`}
                  >
                    <ListStart size={14} />
                  </button>
                )}
                <button
                  type="button"
                  data-row-action
                  className="qd-row-btn qd-row-btn--danger"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeRow();
                  }}
                  title="Remove from queue"
                  aria-label={`Remove ${track.title} from queue`}
                >
                  <X size={14} />
                </button>
              </span>
            </span>
          </div>
        </div>
      </div>
    );
  }
);

const HistoryRow: React.FC<{ track: Track; onPlay: () => void }> = ({ track, onPlay }) => {
  return (
    <button type="button" className="qd-history-row" onClick={onPlay} title={`Replay ${track.title}`}>
      <Play size={11} className="qd-history-play" />
      <span className="qd-history-title">{track.title}</span>
      <span className="qd-history-artist">{track.artistName}</span>
    </button>
  );
};
