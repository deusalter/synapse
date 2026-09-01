import { usePresence } from '../../hooks/usePresence';
import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  ListStart,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import { ditherField } from '../../services/ditherField';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const QueueDrawer: React.FC = () => {
  const queueDrawerOpen = useNavigationStore((s) => s.queueDrawerOpen);
  // Over the fullscreen stage the drawer spans the full height and sits above the HUD
  const overStage = useNavigationStore((s) => s.fullscreenOpen);
  const drawerTop = overStage ? 0 : 'var(--titlebar-h)';
  const drawerBottom = overStage ? 0 : 'var(--transport-h)';
  const setQueueDrawer = useNavigationStore((s) => s.setQueueDrawer);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);

  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const priorityCount = usePlayerStore((s) => s.priorityCount);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const queueJump = usePlayerStore((s) => s.queueJump);
  const queueMove = usePlayerStore((s) => s.queueMove);
  const queueRemove = usePlayerStore((s) => s.queueRemove);
  const queueClear = usePlayerStore((s) => s.queueClear);
  const queueClearPriority = usePlayerStore((s) => s.queueClearPriority);
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const addTrackToPlaylist = usePlayerStore((s) => s.addTrackToPlaylist);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const [savingMode, setSavingMode] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [savingBusy, setSavingBusy] = useState(false);

  useEffect(() => {
    if (queueDrawerOpen) {
      ditherField.pulseUv(0.88, 0.5, 0.52);
    }
  }, [queueDrawerOpen]);

  const presence = usePresence(queueDrawerOpen, 180);
  if (!presence.mounted) return null;
  const closing = presence.closing;

  const upNextEntries = queue
    .map((track, index) => ({ track, index }))
    .filter(({ index }) => index > queueIndex);

  const clampedPriority = Math.min(priorityCount, upNextEntries.length);
  const priorityEntries = upNextEntries.slice(0, clampedPriority);
  const laterEntries = upNextEntries.slice(clampedPriority);

  const priorityTotalMs = priorityEntries.reduce((sum, { track }) => sum + (track.durationMs || 0), 0);
  const laterTotalMs = laterEntries.reduce((sum, { track }) => sum + (track.durationMs || 0), 0);

  const priorEntries = queue
    .map((track, index) => ({ track, index }))
    .filter(({ index }) => index < queueIndex);

  const openSavePrompt = () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
    setPlaylistTitle(`Queue Mix · ${stamp}`);
    setSavingMode(true);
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
      pushToast(
        'error',
        `Failed to save queue: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setSavingBusy(false);
    }
  };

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

      {/* Slide-over Translucent Editorial Queue Panel */}
      <aside
        role="dialog"
        aria-label="Up Next"
        className={`print-plate ${closing ? 'synapse-drawer-exit' : 'synapse-drawer-enter'}`}
        style={{
          position: 'fixed',
          top: drawerTop,
          bottom: drawerBottom,
          right: 0,
          width: 396,
          maxWidth: '92vw',
          zIndex: overStage ? 301 : 80,
          background: 'var(--bg-surface-solid)',
          color: 'var(--ink-primary)',
          border: 'none',
          borderLeft: '2px solid var(--border-strong)',
          boxShadow: '-8px 0 28px rgba(0, 0, 0, 0.32)',
          backdropFilter: 'blur(18px)',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '16px 20px 14px',
            borderBottom: '1px solid var(--border-hairline)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
            <h2
              className="font-display"
              style={{
                fontSize: 20,
                fontWeight: 800,
                lineHeight: 1.05,
                color: 'var(--ink-primary)',
              }}
            >
              Up Next
            </h2>
            <span
              className="stamp-tag stamp-tag--accent"
              style={{ fontSize: 10, padding: '3px 7px' }}
            >
              {queue.length}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setQueueDrawer(false)}
            aria-label="Close Up Next Drawer"
            className="btn btn--ghost"
            style={{ width: 30, height: 30, padding: 0 }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Action Strip */}
        <div
          style={{
            padding: '10px 20px',
            borderBottom: '1px solid var(--border-hairline)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <button
            type="button"
            onClick={openSavePrompt}
            disabled={queue.length === 0}
            className="btn"
            style={{
              flex: 1,
              padding: '7px 12px',
              fontSize: 12,
              opacity: queue.length === 0 ? 0.45 : 1,
            }}
          >
            <BookmarkPlus size={13} />
            <span>Save as Playlist</span>
          </button>

          <button
            type="button"
            onClick={() => void queueClear()}
            disabled={queue.length === 0}
            className="btn btn--ghost"
            style={{
              padding: '7px 12px',
              fontSize: 12,
              opacity: queue.length === 0 ? 0.45 : 1,
            }}
          >
            <Trash2 size={13} />
            <span>Clear</span>
          </button>
        </div>

        {/* Inline Save Queue Form */}
        {savingMode && (
          <form
            onSubmit={handleSaveQueueAsPlaylist}
            style={{
              padding: '12px 20px',
              borderBottom: '1px solid var(--border-hairline)',
              background: 'var(--bg-elevated)',
              display: 'flex',
              gap: 6,
            }}
          >
            <input
              type="text"
              className="synapse-input"
              value={playlistTitle}
              onChange={(e) => setPlaylistTitle(e.target.value)}
              placeholder="Playlist name…"
              autoFocus
              style={{ padding: '7px 10px', fontSize: 12.5, flex: 1 }}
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
              style={{ padding: '7px 11px', fontSize: 12 }}
            >
              <Check size={13} />
              <span>Save</span>
            </button>
            <button
              type="button"
              onClick={() => setSavingMode(false)}
              className="btn btn--ghost"
              style={{ padding: '7px 8px' }}
              aria-label="Cancel save"
            >
              <X size={13} />
            </button>
          </form>
        )}

        {/* Scrollable Content */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '16px 20px 24px',
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
          }}
        >
          {/* NOW PLAYING */}
          <section>
            <div
              className="font-display"
              style={{
                fontSize: 13.5,
                fontWeight: 700,
                color: 'var(--accent-primary)',
                marginBottom: 8,
              }}
            >
              Now Playing
            </div>

            {currentTrack ? (
              <div
                className="print-plate print-plate--offset"
                style={{
                  padding: 12,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-strong)',
                }}
              >
                <ArtworkPlate
                  url={currentTrack.artworkUrl}
                  alt={currentTrack.title}
                  size={50}
                  showRegistration={false}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    className="font-display"
                    style={{
                      fontSize: 13.5,
                      fontWeight: 700,
                      color: 'var(--ink-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {currentTrack.title}
                  </div>
                  <div
                    className="font-editorial"
                    style={{
                      fontSize: 15,
                      fontStyle: 'italic',
                      color: 'var(--ink-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {currentTrack.artistName}
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-end',
                    gap: 4,
                    flexShrink: 0,
                  }}
                >
                  <span
                    className={`stamp-tag ${isPlaying ? 'stamp-tag--accent' : ''}`}
                    style={{ fontSize: 9.5, padding: '2px 6px' }}
                  >
                    {isPlaying ? 'Playing' : 'Paused'}
                  </span>
                  <span
                    style={{
                      fontSize: 11,
                      color: 'var(--ink-muted)',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {formatDuration(currentTrack.durationMs)}
                  </span>
                </div>
              </div>
            ) : (
              <div
                style={{
                  padding: 14,
                  border: '1px solid var(--border-hairline)',
                  background: 'var(--bg-elevated)',
                  fontSize: 12.5,
                  fontStyle: 'italic',
                  color: 'var(--ink-muted)',
                }}
              >
                Nothing playing right now
              </div>
            )}
          </section>

          {/* QUEUED NEXT (Separate Priority Queue — Play Next) */}
          {priorityEntries.length > 0 && (
            <section>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginBottom: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span
                    className="font-display"
                    style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--accent-primary)' }}
                  >
                    Queued Next
                  </span>
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 11,
                      color: 'var(--ink-muted)',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {priorityEntries.length} · {formatDuration(priorityTotalMs)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void queueClearPriority()}
                  className="btn btn--ghost"
                  style={{ padding: '3px 8px', fontSize: 11 }}
                  title="Clear priority queue"
                >
                  Clear
                </button>
              </div>

              <div
                style={{
                  borderTop: '2px solid var(--accent-primary)',
                  background: 'color-mix(in srgb, var(--accent-primary) 5%, transparent)',
                }}
              >
                {priorityEntries.map(({ track, index }) => (
                  <div
                    key={`${track.id}-prio-${index}`}
                    className="ledger-row"
                    style={{
                      gridTemplateColumns: '34px 1fr auto',
                      gap: 10,
                      padding: '8px 6px',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      title={`Play ${track.title}`}
                      style={{ padding: 0, lineHeight: 0, flexShrink: 0 }}
                    >
                      <ArtworkPlate
                        url={track.artworkUrl}
                        alt={track.title}
                        size={34}
                        showRegistration={false}
                      />
                    </button>

                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      style={{
                        minWidth: 0,
                        textAlign: 'left',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: 'var(--ink-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {track.title}
                      </span>
                      <span
                        style={{
                          fontSize: 11.5,
                          color: 'var(--ink-secondary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {track.artistName} · {formatDuration(track.durationMs)}
                      </span>
                    </button>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <button
                        type="button"
                        onClick={() => void queueMove(index, Math.max(queueIndex + 1, index - 1))}
                        disabled={index <= queueIndex + 1}
                        title={index <= queueIndex + 1 ? 'Already next' : 'Move up'}
                        aria-label={`Move ${track.title} up`}
                        className="btn btn--icon"
                        style={{
                          width: 24,
                          height: 24,
                          opacity: index <= queueIndex + 1 ? 0.3 : 1,
                        }}
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void queueMove(index, Math.min(queue.length - 1, index + 1))
                        }
                        disabled={index >= queue.length - 1}
                        title="Move down"
                        aria-label={`Move ${track.title} down`}
                        className="btn btn--icon"
                        style={{
                          width: 24,
                          height: 24,
                          opacity: index >= queue.length - 1 ? 0.3 : 1,
                        }}
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void queueRemove(index)}
                        title="Remove from queue"
                        aria-label={`Remove ${track.title} from queue`}
                        className="btn btn--icon"
                        style={{ width: 24, height: 24 }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* UP NEXT / REST OF QUEUE */}
          <section>
            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                marginBottom: 8,
              }}
            >
              <span
                className="font-display"
                style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--ink-secondary)' }}
              >
                {priorityEntries.length > 0 ? 'Playing After' : 'Upcoming'}
              </span>
              <span
                style={{
                  fontSize: 11.5,
                  color: 'var(--ink-muted)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {laterEntries.length}{' '}
                {laterEntries.length === 1 ? 'track' : 'tracks'}
                {laterEntries.length > 0 ? ` · ${formatDuration(laterTotalMs)}` : ''}
              </span>
            </div>

            {laterEntries.length === 0 && priorityEntries.length === 0 ? (
              <div
                style={{
                  padding: '20px 14px',
                  border: '1px dashed var(--border-hairline)',
                  fontSize: 12.5,
                  color: 'var(--ink-muted)',
                  textAlign: 'center',
                }}
              >
                Queue is empty — use Play Next or Add to End on any track or album.
              </div>
            ) : laterEntries.length === 0 ? (
              <div
                style={{
                  padding: '12px 14px',
                  border: '1px dashed var(--border-hairline)',
                  fontSize: 12,
                  color: 'var(--ink-muted)',
                  textAlign: 'center',
                }}
              >
                Nothing else after your queued-next tracks.
              </div>
            ) : (
              <div style={{ borderTop: '1px solid var(--border-hairline)' }}>
                {laterEntries.map(({ track, index }) => (
                  <div
                    key={`${track.id}-${index}`}
                    className="ledger-row"
                    style={{
                      gridTemplateColumns: '34px 1fr auto',
                      gap: 10,
                      padding: '8px 4px',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      title={`Play ${track.title}`}
                      style={{
                        padding: 0,
                        lineHeight: 0,
                        flexShrink: 0,
                      }}
                    >
                      <ArtworkPlate
                        url={track.artworkUrl}
                        alt={track.title}
                        size={34}
                        showRegistration={false}
                      />
                    </button>

                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      style={{
                        minWidth: 0,
                        textAlign: 'left',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: 'var(--ink-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {track.title}
                      </span>
                      <span
                        style={{
                          fontSize: 11.5,
                          color: 'var(--ink-secondary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {track.artistName} · {formatDuration(track.durationMs)}
                      </span>
                    </button>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <button
                        type="button"
                        onClick={() => void queueMove(index, Math.max(0, queueIndex + 1))}
                        disabled={index <= queueIndex + 1}
                        title="Move to Play Next"
                        aria-label={`Play ${track.title} next`}
                        className="btn btn--icon"
                        style={{
                          width: 24,
                          height: 24,
                          opacity: index <= queueIndex + 1 ? 0.3 : 1,
                        }}
                      >
                        <ListStart size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void queueMove(index, Math.max(queueIndex + 1, index - 1))}
                        disabled={index <= queueIndex + 1}
                        title={index <= queueIndex + 1 ? 'Already next' : 'Move up'}
                        aria-label={`Move ${track.title} up`}
                        className="btn btn--icon"
                        style={{
                          width: 24,
                          height: 24,
                          opacity: index <= queueIndex + 1 ? 0.3 : 1,
                        }}
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void queueMove(index, Math.min(queue.length - 1, index + 1))
                        }
                        disabled={index >= queue.length - 1}
                        title="Move down"
                        aria-label={`Move ${track.title} down`}
                        className="btn btn--icon"
                        style={{
                          width: 24,
                          height: 24,
                          opacity: index >= queue.length - 1 ? 0.3 : 1,
                        }}
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void queueRemove(index)}
                        title="Remove from queue"
                        aria-label={`Remove ${track.title} from queue`}
                        className="btn btn--icon"
                        style={{ width: 24, height: 24 }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* PLAYED EARLIER (if queueIndex > 0) */}
          {priorEntries.length > 0 && (
            <section>
              <div
                className="font-display"
                style={{
                  fontSize: 13,
                  fontWeight: 700,
                  color: 'var(--ink-muted)',
                  marginBottom: 8,
                }}
              >
                Played Earlier ({priorEntries.length})
              </div>
              <div style={{ borderTop: '1px solid var(--border-hairline)', opacity: 0.78 }}>
                {priorEntries.map(({ track, index }) => (
                  <div
                    key={`${track.id}-prev-${index}`}
                    className="ledger-row"
                    style={{
                      gridTemplateColumns: '22px 1fr auto',
                      gap: 8,
                      padding: '6px 4px',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      title={`Replay ${track.title}`}
                      style={{
                        color: 'var(--ink-muted)',
                        display: 'inline-flex',
                        alignItems: 'center',
                      }}
                    >
                      <Play size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void queueJump(index)}
                      style={{ minWidth: 0, textAlign: 'left' }}
                    >
                      <div
                        style={{
                          fontSize: 12.5,
                          color: 'var(--ink-secondary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {track.title}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void queueRemove(index)}
                      aria-label={`Remove ${track.title}`}
                      className="btn btn--icon"
                      style={{ width: 22, height: 22 }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </aside>
    </>
  );
};
