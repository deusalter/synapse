import { usePresence } from '../../hooks/usePresence';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ListStart,
  ListEnd,
  ListPlus,
  Check,
  Plus,
  Bookmark,
  Play,
  Disc3,
  Trash2,
} from 'lucide-react';
import type { AlbumSummary, ProviderKind, ReleaseType, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import {
  cancelPrefetchAlbum,
  cancelPrefetchArtist,
  invalidatePlaylistDetail,
  rememberAlbumSummary,
  schedulePrefetchAlbum,
  schedulePrefetchArtist,
} from '../../services/detailCache';
import { ditherField } from '../../services/ditherField';
import { usePlayerStore } from '../../stores/playerStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';

export function formatDuration(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatTotalRuntime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '0 min';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

export function formatCompactNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatRelativeTime(timestampMs: number): string {
  const ts = timestampMs < 1e12 ? timestampMs * 1000 : timestampMs;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days}d ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function providerLabel(provider: ProviderKind): string {
  switch (provider) {
    case 'local':
      return 'Local';
    // Discover's public music catalog. Users don't need to know which service backs it,
    // and with Spotify connected these play (and save) through Spotify anyway.
    case 'deezer':
      return 'Catalog';
    case 'spotify':
      return 'Spotify';
    case 'netease':
      return 'NetEase';
    case 'musicbrainz':
      return 'Catalog';
    default:
      return String(provider);
  }
}

export function providerTagClass(provider: ProviderKind): string {
  switch (provider) {
    case 'local':
      return 'stamp-tag stamp-tag--accent';
    case 'spotify':
      return 'stamp-tag stamp-tag--ochre';
    case 'netease':
      return 'stamp-tag stamp-tag--cobalt';
    default:
      return 'stamp-tag';
  }
}

export function releaseTypeLabel(rt: ReleaseType): string {
  switch (rt) {
    case 'album':
      return 'Album';
    case 'ep':
      return 'EP';
    case 'single':
      return 'Single';
    case 'compilation':
      return 'Compilation';
    case 'live':
      return 'Live';
    default:
      return 'Release';
  }
}

export function shuffleArray<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const PlayingBars: React.FC = React.memo(() => (
  <span
    aria-label="Playing"
    style={{
      display: 'inline-flex',
      alignItems: 'flex-end',
      gap: 2,
      height: 12,
      width: 14,
      justifyContent: 'center',
    }}
  >
    <span
      className="led-live"
      style={{ width: 3, height: 9, background: 'var(--accent-primary)', display: 'block' }}
    />
    <span
      className="led-live"
      style={{
        width: 3,
        height: 5,
        background: 'var(--accent-primary)',
        display: 'block',
        animationDelay: '0.25s',
      }}
    />
    <span
      className="led-live"
      style={{
        width: 3,
        height: 12,
        background: 'var(--accent-primary)',
        display: 'block',
        animationDelay: '0.5s',
      }}
    />
  </span>
));

export interface AddToPlaylistButtonProps {
  track?: Track;
  tracks?: Track[];
  compact?: boolean;
  placement?: 'down' | 'up';
  align?: 'right' | 'left';
  label?: string;
  buttonClassName?: string;
  buttonStyle?: React.CSSProperties;
}

interface AddToPlaylistPopoverProps {
  track?: Track;
  tracks?: Track[];
  placement: 'down' | 'up';
  align: 'right' | 'left';
  wrapRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  closing?: boolean;
}

const AddToPlaylistPopover: React.FC<AddToPlaylistPopoverProps> = ({
  track,
  tracks,
  placement,
  align,
  wrapRef,
  onClose,
  closing = false,
}) => {
  const playlists = usePlayerStore((s) => s.playlists);
  const addTrackToPlaylist = usePlayerStore((s) => s.addTrackToPlaylist);
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const refreshLibrary = usePlayerStore((s) => s.refreshLibrary);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const [addedId, setAddedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const targetTracks = tracks ?? (track ? [track] : []);
  const singleTrack = track && !tracks ? track : undefined;
  const hasTargets = targetTracks.length > 0;

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [wrapRef, onClose]);

  const addTargetsToPlaylist = async (playlistId: string) => {
    if (!hasTargets) return;
    if (targetTracks.length === 1) {
      await addTrackToPlaylist(playlistId, targetTracks[0]);
      invalidatePlaylistDetail(playlistId);
      return;
    }
    let lastUpdated = playlists.find((p) => p.id === playlistId);
    for (const item of targetTracks) {
      lastUpdated = await bridge.addTrackToPlaylist(playlistId, item);
    }
    invalidatePlaylistDetail(playlistId);
    await refreshLibrary();
    pushToast(
      'success',
      `Added ${targetTracks.length} tracks to ${lastUpdated?.name ?? 'playlist'}`
    );
  };

  const handleAdd = async (e: React.MouseEvent, playlistId: string) => {
    e.stopPropagation();
    if (busy || !hasTargets) return;
    ditherField.pulseClient(e.clientX, e.clientY, 0.55);
    setBusy(true);
    // Tick the row and close right away; the write (a Spotify round trip for synced playlists)
    // finishes behind the scenes and reports through a toast.
    setAddedId(playlistId);
    setTimeout(onClose, 280);
    try {
      await addTargetsToPlaylist(playlistId);
    } catch (err) {
      // A single add already reports its own failure from the store.
      if (targetTracks.length > 1) {
        pushToast(
          'error',
          `Failed to add to playlist: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  };

  const handleQuickCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const trimmed = newName.trim();
    if (!trimmed || busy || !hasTargets) return;
    ditherField.pulseElement(wrapRef.current, 0.55);
    setBusy(true);
    try {
      const created = await createPlaylist(trimmed);
      await addTargetsToPlaylist(created.id);
      setNewName('');
      setCreating(false);
      onClose();
    } catch (err) {
      pushToast(
        'error',
        `Failed to create playlist: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`print-plate print-plate--offset ${closing ? 'synapse-popover-exit' : 'synapse-popover-enter'}`}
      style={{
        position: 'absolute',
        ...(placement === 'up'
          ? { bottom: 'calc(100% + 6px)', top: 'auto' }
          : { top: 'calc(100% + 6px)', bottom: 'auto' }),
        ...(align === 'left'
          ? { left: 0, right: 'auto' }
          : { right: 0, left: 'auto' }),
        width: 236,
        background: 'var(--bg-elevated)',
        color: 'var(--ink-primary)',
        zIndex: 450,
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div
        style={{
          fontSize: 11,
          color: 'var(--ink-muted)',
          paddingBottom: 6,
          borderBottom: '1px solid var(--border-hairline)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <span className="font-display" style={{ fontWeight: 700, color: 'var(--ink-primary)' }}>
          {targetTracks.length > 1 ? `Add ${targetTracks.length} Tracks` : 'Add to Playlist'}
        </span>
        <span className="font-mono" style={{ fontSize: 11 }}>
          {playlists.length}
        </span>
      </div>

      <div style={{ maxHeight: 176, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {playlists.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--ink-muted)', padding: '6px 4px' }}>
            No playlists yet
          </div>
        ) : (
          playlists.map((pl) => {
            const alreadyIn = Boolean(
              singleTrack && pl.tracks?.some((t) => t.id === singleTrack.id)
            );
            const isJustAdded = addedId === pl.id;
            return (
              <button
                key={pl.id}
                type="button"
                disabled={busy}
                onClick={(e) => void handleAdd(e, pl.id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  width: '100%',
                  textAlign: 'left',
                  padding: '6px 8px',
                  background: isJustAdded ? 'var(--accent-primary)' : 'transparent',
                  color: isJustAdded ? 'var(--ink-on-primary)' : 'var(--ink-primary)',
                  fontSize: 12.5,
                  fontWeight: 500,
                  transition: 'background 100ms ease',
                }}
                onMouseEnter={(e) => {
                  if (!isJustAdded) e.currentTarget.style.background = 'var(--bg-hover)';
                }}
                onMouseLeave={(e) => {
                  if (!isJustAdded) e.currentTarget.style.background = 'transparent';
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {pl.name}
                </span>
                {isJustAdded ? (
                  <Check size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    {alreadyIn && (
                      <Check
                        size={12}
                        style={{ color: 'var(--accent-primary)' }}
                        aria-label="In playlist"
                      />
                    )}
                    <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      {pl.trackCount}
                    </span>
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      <div style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 8, marginTop: 2 }}>
        {creating ? (
          <form onSubmit={(e) => void handleQuickCreate(e)} style={{ display: 'flex', gap: 5 }}>
            <input
              className="synapse-input"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder="Playlist title…"
              autoFocus
              disabled={busy}
              style={{ padding: '5px 8px', fontSize: 12 }}
            />
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy || !newName.trim()}
              style={{ padding: '5px 10px', fontSize: 11 }}
            >
              Add
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => setCreating(true)}
            style={{ width: '100%', padding: '6px 10px', fontSize: 11.5 }}
          >
            <Plus size={12} /> New Playlist
          </button>
        )}
      </div>
    </div>
  );
};

const AddToPlaylistButtonInner: React.FC<AddToPlaylistButtonProps> = ({
  track,
  tracks,
  compact,
  placement = 'down',
  align = 'right',
  label,
  buttonClassName,
  buttonStyle,
}) => {
  const [open, setOpen] = useState(false);
  const popoverPresence = usePresence(open, 120);
  const wrapRef = useRef<HTMLDivElement>(null);

  const targetCount = tracks ? tracks.length : track ? 1 : 0;
  const singleTrack = track && !tracks ? track : undefined;
  const hasTargets = targetCount > 0;

  const handleClose = useCallback(() => setOpen(false), []);

  const resolvedClassName =
    buttonClassName !== undefined ? buttonClassName : label ? 'btn' : 'btn--icon';
  const resolvedStyle: React.CSSProperties = label
    ? { ...buttonStyle }
    : {
        width: compact ? 26 : 28,
        height: compact ? 26 : 28,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        ...buttonStyle,
      };
  const ariaLabel = singleTrack
    ? `Add ${singleTrack.title} to playlist`
    : `Add ${targetCount} tracks to playlist`;

  return (
    <div
      ref={wrapRef}
      style={{ position: 'relative', display: 'inline-flex' }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={resolvedClassName || undefined}
        disabled={!hasTargets}
        title={label ? `Add ${targetCount} tracks to playlist` : 'Add to playlist'}
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          e.currentTarget.blur();
          setOpen((v) => !v);
        }}
        style={resolvedStyle}
      >
        <ListPlus size={compact && !label ? 12 : 13} />
        {label && <span>{label}</span>}
      </button>

      {popoverPresence.mounted && (
        <AddToPlaylistPopover
          track={track}
          tracks={tracks}
          placement={placement}
          align={align}
          wrapRef={wrapRef}
          onClose={handleClose}
          closing={popoverPresence.closing}
        />
      )}
    </div>
  );
};

export const AddToPlaylistButton = React.memo(AddToPlaylistButtonInner);

export interface AlbumSleeveCardProps {
  album: AlbumSummary;
  saved?: boolean;
  onOpen: (album: AlbumSummary) => void;
  onPlay: (album: AlbumSummary) => void;
  onArtistClick?: (album: AlbumSummary) => void;
  onToggleSave?: (album: AlbumSummary) => void;
  onRemoveSaved?: (album: AlbumSummary) => void;
  showDualActions?: boolean;
  hideArtist?: boolean;
  showProvider?: boolean;
}

const AlbumSleeveCardInner: React.FC<AlbumSleeveCardProps> = ({
  album,
  saved = false,
  onOpen,
  onPlay,
  onArtistClick,
  onToggleSave,
  onRemoveSaved,
  showDualActions = false,
  hideArtist = false,
  showProvider = false,
}) => {
  // O(1) registry write so AlbumDetailView always has Frame-0 summary metadata
  rememberAlbumSummary(album);

  const handleQuickPlay = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      ditherField.pulseClient(e.clientX, e.clientY, 0.80);
      onPlay(album);
    },
    [onPlay, album]
  );

  const handleCardEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      ditherField.focusElement(e.currentTarget, 0.62);
      schedulePrefetchAlbum(album.id);
    },
    [album.id]
  );

  const handleCardLeave = useCallback(() => {
    ditherField.releaseFocus();
    cancelPrefetchAlbum(album.id);
  }, [album.id]);

  const handleCardClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      ditherField.pulseClient(e.clientX, e.clientY, 0.80);
      onOpen(album);
    },
    [onOpen, album]
  );

  return (
    <article
      className="specimen-card"
      onMouseEnter={handleCardEnter}
      onMouseLeave={handleCardLeave}
      onClick={handleCardClick}
      style={{
        padding: 10,
        gap: 9,
      }}
    >
      <div style={{ position: 'relative' }}>
        <ArtworkPlate
          url={album.artworkUrl}
          alt={album.title}
          size="full"
          showRegistration={false}
          onQuickPlay={handleQuickPlay}
        />
        {onToggleSave && (
          <button
            type="button"
            title={saved ? 'Remove from saved albums' : 'Save album'}
            aria-label={saved ? `Unsave ${album.title}` : `Save ${album.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSave(album);
            }}
            style={{
              position: 'absolute',
              top: 7,
              right: 7,
              width: 26,
              height: 26,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: saved ? 'var(--accent-primary)' : 'var(--bg-elevated)',
              color: saved ? 'var(--ink-on-primary)' : 'var(--ink-primary)',
              border: '1px solid var(--border-strong)',
              zIndex: 4,
              transition: 'background 100ms ease, color 100ms ease',
            }}
          >
            <Bookmark size={12} fill={saved ? 'currentColor' : 'none'} />
          </button>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1, minWidth: 0 }}>
        <div
          className="font-display"
          style={{
            fontSize: 13.5,
            fontWeight: 700,
            lineHeight: 1.2,
            color: 'var(--ink-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={album.title}
        >
          {album.title}
        </div>

        {!hideArtist && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onArtistClick?.(album);
            }}
            style={{
              alignSelf: 'flex-start',
              textAlign: 'left',
              fontSize: 12,
              fontWeight: 500,
              lineHeight: 1.25,
              color: 'var(--ink-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: '100%',
              padding: 0,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = 'var(--accent-primary)';
              if (album.artistId) schedulePrefetchArtist(album.artistId);
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--ink-secondary)';
              if (album.artistId) cancelPrefetchArtist(album.artistId);
            }}
          >
            {album.artistName}
          </button>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            marginTop: 'auto',
            paddingTop: 5,
          }}
        >
          <span
            className="font-mono"
            style={{
              fontSize: 10.5,
              color: 'var(--ink-muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {[
              album.releaseYear ? String(album.releaseYear) : null,
              album.trackCount ? `${album.trackCount} trk` : releaseTypeLabel(album.releaseType),
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {showProvider && (
            <span
              className={providerTagClass(album.provider)}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 9.5,
                fontWeight: 600,
                padding: '2px 5px',
              }}
            >
              {providerLabel(album.provider)}
            </span>
          )}
        </div>
      </div>

      {showDualActions && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: onRemoveSaved ? '1fr auto' : '1fr 1fr',
            gap: 5,
            borderTop: '1px solid var(--border-hairline)',
            paddingTop: 8,
          }}
        >
          <button
            type="button"
            className="btn btn--primary"
            onClick={(e) => {
              e.stopPropagation();
              ditherField.pulseClient(e.clientX, e.clientY, 0.80);
              onPlay(album);
            }}
            style={{ padding: '5px 8px', fontSize: 11, boxShadow: 'none' }}
          >
            <Play size={10} fill="currentColor" /> Play
          </button>
          {onRemoveSaved ? (
            <button
              type="button"
              className="btn btn--ghost"
              title="Remove from saved albums"
              onClick={(e) => {
                e.stopPropagation();
                onRemoveSaved(album);
              }}
              style={{ padding: '5px 8px', color: 'var(--ink-secondary)' }}
            >
              <Trash2 size={12} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--ghost"
              onClick={(e) => {
                e.stopPropagation();
                ditherField.pulseClient(e.clientX, e.clientY, 0.80);
                onOpen(album);
              }}
              style={{ padding: '5px 8px', fontSize: 11 }}
            >
              <Disc3 size={11} /> Open
            </button>
          )}
        </div>
      )}
    </article>
  );
};

export const AlbumSleeveCard = React.memo(AlbumSleeveCardInner);

interface QueueButtonsProps {
  track: Track;
  size?: number;
  inverted?: boolean;
}

/** Dual queue action pair: Play Next (head of queue) + Add to End (after everything currently queued) */
const QueueButtonsInner: React.FC<QueueButtonsProps> = ({
  track,
  size = 26,
  inverted = false,
}) => {
  const queueAddNext = usePlayerStore((s) => s.queueAddNext);
  const queueAddEnd = usePlayerStore((s) => s.queueAddEnd);
  const iconSize = size >= 30 ? 14 : 13;

  const invertedStyle: React.CSSProperties = inverted
    ? {
        width: size,
        height: size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: '1px solid color-mix(in srgb, var(--ink-inverted) 24%, transparent)',
        color: 'var(--ink-inverted)',
      }
    : {
        width: size,
        height: size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      };

  return (
    <>
      <button
        type="button"
        className={inverted ? undefined : 'btn--icon'}
        title="Play next (right after current track)"
        aria-label={`Play ${track.title} next`}
        onClick={(e) => {
          ditherField.pulseClient(e.clientX, e.clientY, 0.50);
          void queueAddNext(track);
        }}
        style={invertedStyle}
      >
        <ListStart size={iconSize} />
      </button>
      <button
        type="button"
        className={inverted ? undefined : 'btn--icon'}
        title="Add to end of queue"
        aria-label={`Add ${track.title} to end of queue`}
        onClick={(e) => {
          ditherField.pulseClient(e.clientX, e.clientY, 0.50);
          void queueAddEnd(track);
        }}
        style={invertedStyle}
      >
        <ListEnd size={iconSize} />
      </button>
    </>
  );
};

export const QueueButtons = React.memo(QueueButtonsInner);
