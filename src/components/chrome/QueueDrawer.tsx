import { usePresence } from '../../hooks/usePresence';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ListEnd,
  ListStart,
  Pause,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import type { Track } from '../../types/synapse';
import { ditherField } from '../../services/ditherField';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';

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

export const QueueDrawer: React.FC = () => {
  const queueDrawerOpen = useNavigationStore((s) => s.queueDrawerOpen);
  // Over the fullscreen stage the drawer spans the full height and sits above the HUD
  const overStage = useNavigationStore((s) => s.fullscreenOpen);
  const drawerTop = overStage ? 0 : 'var(--titlebar-h)';
  const drawerBottom = overStage ? 0 : 'var(--transport-h)';
  const setQueueDrawer = useNavigationStore((s) => s.setQueueDrawer);

  useEffect(() => {
    if (queueDrawerOpen) ditherField.pulseUv(0.88, 0.5, 0.52);
  }, [queueDrawerOpen]);

  const presence = usePresence(queueDrawerOpen, 180);
  if (!presence.mounted) return null;
  const closing = presence.closing;

  return (
    <>
      {/* Click-away scrim */}
      <div
        aria-hidden="true"
        className={closing ? 'synapse-fade-out' : 'synapse-fade-in'}
        onClick={() => setQueueDrawer(false)}
        style={{
          position: 'fixed',
          top: drawerTop,
          bottom: drawerBottom,
          left: 0,
          right: 0,
          background: overStage ? 'rgba(10, 9, 18, 0.28)' : 'rgba(10, 9, 18, 0.45)',
          backdropFilter: overStage ? undefined : 'blur(3px)',
          zIndex: overStage ? 300 : 79,
        }}
      />

      <aside
        role="dialog"
        aria-label="Up Next"
        className={`sq-drawer ${closing ? 'synapse-drawer-exit' : 'synapse-drawer-enter'}`}
        style={{
          top: drawerTop,
          bottom: drawerBottom,
          zIndex: overStage ? 301 : 80,
        }}
      >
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
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const addTrackToPlaylist = usePlayerStore((s) => s.addTrackToPlaylist);
  const pushToast = usePlayerStore((s) => s.pushToast);
  const positionSec = usePositionSeconds();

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

  const { priorityEntries, laterEntries, priorEntries } = useMemo(() => {
    const upNext: Entry[] = [];
    const prior: Entry[] = [];
    queue.forEach((track, index) => {
      if (index > queueIndex) upNext.push({ track, index });
      else if (index < queueIndex) prior.push({ track, index });
    });
    const clamped = Math.min(priorityCount, upNext.length);
    return {
      priorityEntries: upNext.slice(0, clamped),
      laterEntries: upNext.slice(clamped),
      priorEntries: prior.reverse(),
    };
  }, [queue, queueIndex, priorityCount]);

  // When each upcoming track starts, counted from now.
  const currentRemainingMs = currentTrack
    ? Math.max(0, (durationMs || currentTrack.durationMs || 0) - positionSec * 1000)
    : 0;
  const startOffsets = useMemo(() => {
    const map = new Map<number, number>();
    let acc = currentRemainingMs;
    for (const { track, index } of [...priorityEntries, ...laterEntries]) {
      map.set(index, acc);
      acc += track.durationMs || 0;
    }
    return { map, totalMs: acc };
  }, [currentRemainingMs, priorityEntries, laterEntries]);

  const upcomingCount = priorityEntries.length + laterEntries.length;
  const endsAt = formatClock(new Date(Date.now() + startOffsets.totalMs));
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
      <header className="sq-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <h2 className="font-display sq-title">Up Next</h2>
          <div style={{ flex: 1 }} />
          <button
            type="button"
            className={`sq-icon-btn${savingMode ? ' sq-icon-btn--active' : ''}`}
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
            className={`sq-icon-btn${confirmClear ? ' sq-clear-confirm' : ''}`}
            onClick={handleClear}
            disabled={queue.length === 0}
            title={confirmClear ? 'Click again to clear the queue' : 'Clear queue'}
            aria-label={confirmClear ? 'Confirm clear queue' : 'Clear queue'}
          >
            <Trash2 size={15} />
            {confirmClear && <span className="sq-clear-label">Clear all?</span>}
          </button>
          <span className="sq-header-rule" aria-hidden="true" />
          <button
            type="button"
            className="sq-icon-btn"
            onClick={() => setQueueDrawer(false)}
            title="Close (Q)"
            aria-label="Close Up Next"
          >
            <X size={16} />
          </button>
        </div>
        <div className="font-mono sq-summary">
          {upcomingCount === 0
            ? 'Nothing queued after this'
            : `${upcomingCount} ${upcomingCount === 1 ? 'track' : 'tracks'} · ${formatSpan(
                startOffsets.totalMs
              )} left · ends ${endsAt}`}
        </div>

        {/* Save form slides open under the header */}
        <div className={`sq-collapse${savingMode ? ' sq-collapse--open' : ''}`}>
          <div>
            <form className="sq-save-form" onSubmit={handleSaveQueueAsPlaylist}>
              <input
                type="text"
                className="synapse-input"
                value={playlistTitle}
                onChange={(e) => setPlaylistTitle(e.target.value)}
                placeholder="Playlist name…"
                tabIndex={savingMode ? 0 : -1}
                ref={(el) => {
                  if (el && savingMode && document.activeElement !== el) el.focus({ preventScroll: true });
                }}
                style={{ padding: '7px 10px', fontSize: 12.5, flex: 1, minWidth: 0 }}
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
                tabIndex={savingMode ? 0 : -1}
                style={{ padding: '7px 11px', fontSize: 12 }}
              >
                <Check size={13} />
                <span>{savingBusy ? 'Saving…' : 'Save'}</span>
              </button>
            </form>
          </div>
        </div>
      </header>

      <div className="sq-scroll">
        <NowPlayingCard />

        {priorityEntries.length > 0 && (
          <section className="sq-section">
            <SectionHeading
              label="Queued by you"
              accent
              meta={`${priorityEntries.length} · ${formatDuration(sumMs(priorityEntries))}`}
              action={
                <button type="button" className="sq-text-btn" onClick={() => void queueClearPriority()}>
                  Clear
                </button>
              }
            />
            <ReorderableList
              entries={priorityEntries}
              numberFrom={1}
              startOffsets={startOffsets.map}
              priority
            />
          </section>
        )}

        <section className="sq-section">
          <SectionHeading
            label={priorityEntries.length > 0 ? 'Then' : 'Next up'}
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
              startOffsets={startOffsets.map}
            />
          ) : upcomingCount === 0 ? (
            <div className="sq-empty">
              <ListEnd size={20} strokeWidth={1.6} />
              <div className="font-display sq-empty-title">Nothing queued</div>
              <div className="sq-empty-hint">
                Use Play Next or Add to Queue on any track or album and it shows up here.
              </div>
            </div>
          ) : (
            <div className="sq-empty sq-empty--slim">Nothing after your queued tracks.</div>
          )}
        </section>

        {upcomingCount > 0 && (
          <div className="font-mono sq-end" aria-hidden="true">
            <span />
            End of queue · {endsAt}
            <span />
          </div>
        )}

        {priorEntries.length > 0 && (
          <section className="sq-section">
            <button
              type="button"
              className="sq-history-toggle"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              <span className="font-mono sq-eyebrow">Played earlier · {priorEntries.length}</span>
              <ChevronDown
                size={14}
                style={{
                  transform: historyOpen ? 'rotate(180deg)' : 'none',
                  transition: 'transform 200ms var(--ease-tactile)',
                }}
              />
            </button>
            <div className={`sq-collapse${historyOpen ? ' sq-collapse--open' : ''}`}>
              <div>
                {priorEntries.map(({ track, index }) => (
                  <HistoryRow key={`${track.id}-prev-${index}`} track={track} index={index} />
                ))}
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
  <div className="sq-section-head">
    <span className={`font-mono sq-eyebrow${accent ? ' sq-eyebrow--accent' : ''}`}>{label}</span>
    {meta && <span className="font-mono sq-meta">{meta}</span>}
    <div style={{ flex: 1 }} />
    {action}
  </div>
);

/* ---------------------------------------------------------------------------
   Now playing: artwork-tinted card with live progress
   --------------------------------------------------------------------------- */

const NowPlayingCard: React.FC = () => {
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);

  if (!currentTrack) {
    return (
      <div className="sq-now sq-now--idle">
        <span className="font-mono sq-eyebrow">Now playing</span>
        <div className="sq-empty-hint">Nothing is playing right now.</div>
      </div>
    );
  }

  const art = currentTrack.publicArtworkUrl || currentTrack.artworkUrl;

  return (
    <div className="sq-now">
      {art && <img className="sq-now-backdrop" src={art} alt="" aria-hidden="true" draggable={false} />}
      <div className="sq-now-inner">
        <button
          type="button"
          className="sq-now-art"
          onClick={() => void togglePlayPause()}
          title={isPlaying ? 'Pause' : 'Play'}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          <ArtworkPlate url={currentTrack.artworkUrl} alt={currentTrack.title} size={76} showRegistration={false} />
          <span className="sq-now-art-overlay">{isPlaying ? <Pause size={20} /> : <Play size={20} />}</span>
        </button>
        <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <span className="font-mono sq-eyebrow sq-eyebrow--accent" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <span className={`sq-eq${isPlaying ? '' : ' sq-eq--paused'}`} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {isPlaying ? 'Now playing' : 'Paused'}
          </span>
          <div className="font-display sq-now-title" title={currentTrack.title}>
            {currentTrack.title}
          </div>
          <div className="font-editorial sq-now-artist">
            {currentTrack.artistName}
            {currentTrack.albumTitle ? <span className="sq-now-album"> — {currentTrack.albumTitle}</span> : null}
          </div>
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
    <div className="sq-now-progress">
      <div className="sq-now-bar">
        <div className="sq-now-bar-fill" style={{ transform: `scaleX(${pct})` }} />
      </div>
      <div className="font-mono sq-now-times">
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

const ReorderableList: React.FC<{
  entries: Entry[];
  numberFrom: number;
  startOffsets: Map<number, number>;
  priority?: boolean;
}> = ({ entries, numberFrom, startOffsets, priority = false }) => {
  const queueMove = usePlayerStore((s) => s.queueMove);
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [drag, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = useCallback((next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  }, []);
  const [settling, setSettling] = useState(false);
  const geometryRef = useRef<{ tops: number[]; heights: number[] }>({ tops: [], heights: [] });

  // When the store reorders the queue, drop the drag offsets without animating,
  // so the rows land in their new slots with no jump.
  const entriesKey = entries.map((e) => `${e.track.id}:${e.index}`).join('|');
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
  // Safety: never leave a released drag hanging if the move failed.
  useEffect(() => {
    if (!drag?.released) return;
    const timer = setTimeout(() => setDrag(null), 1200);
    return () => clearTimeout(timer);
  }, [drag, setDrag]);

  const beginPress = useCallback(
    (pos: number, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || drag) return;
      const target = e.target as HTMLElement;
      if (target.closest('button[data-row-action]')) return;
      const startY = e.clientY;
      const scroller = listRef.current?.closest('.sq-scroll') as HTMLElement | null;
      const startScroll = scroller?.scrollTop ?? 0;
      let active = false;
      let autoScrollRaf = 0;
      let lastClientY = startY;

      const measure = () => {
        const rows = rowRefs.current.slice(0, entries.length);
        geometryRef.current = {
          tops: rows.map((r) => r?.offsetTop ?? 0),
          heights: rows.map((r) => r?.offsetHeight ?? 56),
        };
      };

      const update = () => {
        const scrollDelta = (scroller?.scrollTop ?? 0) - startScroll;
        const dy = lastClientY - startY + scrollDelta;
        const { tops, heights } = geometryRef.current;
        const center = tops[pos] + heights[pos] / 2 + dy;
        let over = 0;
        for (let i = 0; i < tops.length; i += 1) {
          if (center > tops[i] + heights[i] / 2) over = i;
        }
        if (center < tops[0] + heights[0] / 2) over = 0;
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
          document.body.classList.add('sq-dragging');
          autoScrollRaf = requestAnimationFrame(autoScroll);
        }
        update();
      };

      const finish = (commit: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        cancelAnimationFrame(autoScrollRaf);
        document.body.classList.remove('sq-dragging');
        if (!active) return;
        // Swallow the click that follows a drag so it doesn't play the row.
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
    [drag, entries, queueMove, setDrag]
  );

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

  // Where each row will land if the drag ends now, so numbers renumber live.
  const slotFor = (pos: number): number => {
    if (!drag) return pos;
    const { from, over } = drag;
    if (pos === from) return over;
    if (from < over && pos > from && pos <= over) return pos - 1;
    if (from > over && pos >= over && pos < from) return pos + 1;
    return pos;
  };

  // Stable keys across reorders (a track can appear more than once), so rows move instead of remounting.
  const seen = new Map<string, number>();
  const keys = entries.map((e) => {
    const n = seen.get(e.track.id) ?? 0;
    seen.set(e.track.id, n + 1);
    return `${e.track.id}#${n}`;
  });

  return (
    <div ref={listRef} className="sq-list">
      {entries.map((entry, pos) => {
        const isDragged = drag?.from === pos;
        return (
          <QueueRow
            key={keys[pos]}
            rowRef={(el) => {
              rowRefs.current[pos] = el;
            }}
            entry={entry}
            number={numberFrom + slotFor(pos)}
            startsInMs={startOffsets.get(entry.index) ?? 0}
            priority={priority}
            dragging={Boolean(isDragged && !drag?.released)}
            offsetY={offsetFor(pos)}
            animateOffset={!settling && !(isDragged && !drag?.released)}
            onPointerDown={(e) => beginPress(pos, e)}
          />
        );
      })}
    </div>
  );
};

const QueueRow: React.FC<{
  rowRef: (el: HTMLDivElement | null) => void;
  entry: Entry;
  number: number;
  startsInMs: number;
  priority: boolean;
  dragging: boolean;
  offsetY: number;
  animateOffset: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
}> = ({ rowRef, entry, number, startsInMs, priority, dragging, offsetY, animateOffset, onPointerDown }) => {
  const { track, index } = entry;
  const queueJump = usePlayerStore((s) => s.queueJump);
  const queueMove = usePlayerStore((s) => s.queueMove);
  const queueRemove = usePlayerStore((s) => s.queueRemove);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const [leaving, setLeaving] = useState(false);

  const removeRow = () => {
    setLeaving(true);
    setTimeout(() => {
      // Only remove if the row is still where we think it is.
      const live = usePlayerStore.getState().queue[index];
      if (live && live.id === track.id) void queueRemove(index);
      else setLeaving(false);
    }, ROW_EXIT_MS);
  };

  const isNext = index === queueIndex + 1;

  return (
    <div className={`sq-row-wrap${leaving ? ' sq-row-wrap--leaving' : ''}`}>
      <div>
        <div
          ref={rowRef}
          role="button"
          tabIndex={0}
          className={`sq-row${dragging ? ' sq-row--dragging' : ''}${priority ? ' sq-row--priority' : ''}`}
          onPointerDown={onPointerDown}
          onClick={() => void queueJump(index)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              void queueJump(index);
            } else if (e.key === 'Delete' || e.key === 'Backspace') {
              e.preventDefault();
              removeRow();
            } else if (e.altKey && e.key === 'ArrowUp' && index > queueIndex + 1) {
              e.preventDefault();
              void queueMove(index, index - 1);
            } else if (e.altKey && e.key === 'ArrowDown') {
              e.preventDefault();
              void queueMove(index, index + 1);
            }
          }}
          title={`Play ${track.title} · drag to reorder`}
          style={{
            transform: offsetY ? `translate3d(0, ${offsetY}px, 0)` : undefined,
            transition: animateOffset ? 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none',
          }}
        >
          <span className="font-mono sq-num" aria-hidden="true">
            <span className="sq-num-label">{String(number).padStart(2, '0')}</span>
            <Play size={12} className="sq-num-play" />
          </span>
          <span className="sq-art">
            <ArtworkPlate url={track.artworkUrl} alt="" size={40} showRegistration={false} />
          </span>
          <span className="sq-text">
            <span className="sq-track-title">{track.title}</span>
            <span className="sq-track-artist">{track.artistName}</span>
          </span>
          <span className="sq-trail">
            <span className="sq-times font-mono">
              <span className="sq-dur">{formatDuration(track.durationMs)}</span>
              <span className="sq-starts">{isNext && startsInMs < 1000 ? 'next' : `in ${formatDuration(startsInMs)}`}</span>
            </span>
            <span className="sq-actions">
              {!priority && (
                <button
                  type="button"
                  data-row-action
                  className="sq-row-btn"
                  disabled={isNext}
                  onClick={(e) => {
                    e.stopPropagation();
                    void queueMove(index, queueIndex + 1);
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
                className="sq-row-btn sq-row-btn--danger"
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
};

const HistoryRow: React.FC<{ track: Track; index: number }> = ({ track, index }) => {
  const queueJump = usePlayerStore((s) => s.queueJump);
  return (
    <button type="button" className="sq-history-row" onClick={() => void queueJump(index)} title={`Replay ${track.title}`}>
      <Play size={11} className="sq-history-play" />
      <span className="sq-history-title">{track.title}</span>
      <span className="sq-history-artist">{track.artistName}</span>
    </button>
  );
};
