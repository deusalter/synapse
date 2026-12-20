import React, { useEffect, useMemo, useState } from 'react';
import {
  Play,
  Shuffle,
  Trash2,
  ArrowLeft,
  Heart,
  X,
  ListMusic,
  Pencil,
  Check,
  RefreshCw,
} from 'lucide-react';
import type { Playlist, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import {
  cancelPrefetchAlbum,
  cancelPrefetchArtist,
  fetchPlaylistDetailCached,
  getCachedPlaylistDetail,
  invalidatePlaylistDetail,
  schedulePrefetchAlbum,
  schedulePrefetchArtist,
  setCachedPlaylistDetail,
} from '../../services/detailCache';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { VirtualList } from '../common/VirtualWindow';
import {
  PlayingBars,
  QueueButtons,
  formatDuration,
  formatTotalRuntime,
  providerLabel,
  providerTagClass,
  shuffleArray,
} from './_shared';
import { PlaylistExportControl } from './PlaylistExportControl';

export interface PlaylistDetailViewProps {
  playlistId: string;
}

export const PlaylistDetailView: React.FC<PlaylistDetailViewProps> = ({ playlistId }) => {
  const [playlist, setPlaylist] = useState<Playlist | null>(
    () => getCachedPlaylistDetail(playlistId) ?? null
  );
  const [loading, setLoading] = useState<boolean>(() => !getCachedPlaylistDetail(playlistId));
  const [errorState, setErrorState] = useState<{ playlistId: string; message: string } | null>(
    null
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Synchronous Frame-0 cache resolution across playlistId changes
  const cachedPlaylist = getCachedPlaylistDetail(playlistId);
  const resolvedPlaylist =
    playlist && playlist.id === playlistId ? playlist : cachedPlaylist ?? null;
  const activeError =
    errorState && errorState.playlistId === playlistId ? errorState.message : null;
  const isLoading = !resolvedPlaylist && !activeError && (loading || !cachedPlaylist);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const renamePlaylist = usePlayerStore((s) => s.renamePlaylist);
  const removeTrackFromPlaylist = usePlayerStore((s) => s.removeTrackFromPlaylist);
  const deletePlaylist = usePlayerStore((s) => s.deletePlaylist);
  const pushToast = usePlayerStore((s) => s.pushToast);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  const goBack = useNavigationStore((s) => s.goBack);
  const hasBackHistory = useNavigationStore((s) => s.backStack.length > 0);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openLibrary = useNavigationStore((s) => s.openLibrary);
  const openSearch = useNavigationStore((s) => s.openSearch);

  useEffect(() => {
    setConfirmDelete(false);
    setRenaming(false);
    setRenameDraft('');

    const cached = getCachedPlaylistDetail(playlistId);
    if (cached) {
      setPlaylist(cached);
      setLoading(false);
      setErrorState(null);
      return;
    }

    let active = true;
    setPlaylist(null);
    setLoading(true);
    setErrorState(null);
    void fetchPlaylistDetailCached(playlistId)
      .then((pl) => {
        if (!active) return;
        setPlaylist(pl);
      })
      .catch((err) => {
        if (!active) return;
        setErrorState({
          playlistId,
          message: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [playlistId]);

  const handleRemoveTrack = async (e: React.MouseEvent, trackId: string) => {
    e.stopPropagation();
    if (!resolvedPlaylist) return;
    try {
      const updated = await removeTrackFromPlaylist(resolvedPlaylist.id, trackId);
      setPlaylist(updated);
      setCachedPlaylistDetail(updated);
    } catch {
      // Backend error already surfaced via playerStore toast
    }
  };

  const handleDeletePlaylist = async () => {
    if (!resolvedPlaylist) return;
    try {
      await deletePlaylist(resolvedPlaylist.id);
      invalidatePlaylistDetail(resolvedPlaylist.id);
      openLibrary('playlists');
    } catch {
      setConfirmDelete(false);
    }
  };

  const handleStartRename = () => {
    if (!resolvedPlaylist) return;
    setRenameDraft(resolvedPlaylist.name);
    setRenaming(true);
  };

  const handleCancelRename = () => {
    setRenaming(false);
    setRenameDraft('');
  };

  const handleSaveRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolvedPlaylist || savingRename) return;
    const nextName = renameDraft.trim();
    if (!nextName) return;
    if (nextName === resolvedPlaylist.name) {
      setRenaming(false);
      return;
    }
    setSavingRename(true);
    try {
      const updated = await renamePlaylist(
        resolvedPlaylist.id,
        nextName,
        resolvedPlaylist.description ?? undefined
      );
      const merged: Playlist = {
        ...updated,
        tracks: updated.tracks ?? resolvedPlaylist.tracks,
      };
      setPlaylist(merged);
      setCachedPlaylistDetail(merged);
      setRenaming(false);
    } catch {
      // Backend error already surfaced via playerStore toast
    } finally {
      setSavingRename(false);
    }
  };

  const handleRefreshPlaylist = async () => {
    if (!resolvedPlaylist || refreshing) return;
    setRefreshing(true);
    try {
      const refreshed = await bridge.refreshPlaylist(resolvedPlaylist.id);
      setPlaylist(refreshed);
      setCachedPlaylistDetail(refreshed);
      usePlayerStore.setState((s) => ({
        playlists: s.playlists.map((p) => (p.id === refreshed.id ? refreshed : p)),
      }));
      pushToast('success', `Refreshed "${refreshed.name}" from Spotify`);
    } catch (err) {
      pushToast(
        'error',
        `Could not refresh playlist: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setRefreshing(false);
    }
  };

  const tracks: Track[] = resolvedPlaylist?.tracks ?? [];
  const totalMs = useMemo(
    () => tracks.reduce((sum, t) => sum + (t.durationMs || 0), 0),
    [tracks]
  );

  if (isLoading) {
    return (
      <div
        style={{
          padding: '20px 28px 64px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
          maxWidth: 1460,
          margin: '0 auto',
        }}
      >
        <div className="print-plate" style={{ height: 224, opacity: 0.55 }} />
        <div className="print-plate" style={{ height: 320, opacity: 0.45 }} />
      </div>
    );
  }

  if (activeError || !resolvedPlaylist) {
    return (
      <div style={{ padding: '44px 28px', maxWidth: 520, margin: '0 auto' }}>
        <div
          className="print-plate print-plate--offset"
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <h2 className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
            Playlist unavailable
          </h2>
          <p style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
            {activeError ?? 'This playlist may have been deleted.'}
          </p>
          <div>
            <button type="button" className="btn" onClick={() => openLibrary('playlists')}>
              <ArrowLeft size={13} /> Back to Playlists
            </button>
          </div>
        </div>
      </div>
    );
  }

  const playlistData = resolvedPlaylist;
  const coverUrl = playlistData.artworkUrl ?? tracks[0]?.artworkUrl ?? null;
  const isSpotifyPlaylist =
    playlistData.provider === 'spotify' || playlistData.id.startsWith('spotify:playlist:');

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 22,
        maxWidth: 1480,
        margin: '0 auto',
      }}
    >
      {/* PLAYLIST HEADER */}
      <section
        className="print-plate print-plate--offset synapse-playlist-hero"
        style={{
          padding: 22,
          display: 'grid',
          gridTemplateColumns: '196px minmax(0, 1fr)',
          gap: 24,
          alignItems: 'center',
        }}
      >
        <div className="synapse-playlist-hero-art" style={{ width: 196, height: 196, flexShrink: 0 }}>
          {coverUrl ? (
            <ArtworkPlate
              url={coverUrl}
              alt={playlistData.name}
              size={196}
              eager
              showRegistration={false}
              onQuickPlay={(e) => {
                e.stopPropagation();
                if (tracks.length > 0) void playTrack(tracks[0], tracks, 0);
              }}
            />
          ) : (
            <div
              style={{
                width: 196,
                height: 196,
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-elevated)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <ListMusic size={36} style={{ color: 'var(--accent-primary)' }} />
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn"
                onClick={() => (hasBackHistory ? goBack() : openLibrary('playlists'))}
                style={{ padding: '4px 10px', fontSize: 11.5, boxShadow: 'none' }}
              >
                <ArrowLeft size={12} /> Back
              </button>
              <span className="stamp-tag" style={{ fontSize: 10, padding: '2px 7px' }}>
                Playlist
              </span>
              {isSpotifyPlaylist && (
                <span
                  className="stamp-tag stamp-tag--ochre"
                  title="Changes to this playlist sync two-way with Spotify"
                  style={{
                    fontSize: 10,
                    padding: '2px 8px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'currentColor',
                      display: 'inline-block',
                    }}
                  />
                  Synced with Spotify
                </span>
              )}
            </div>
            <span className={providerTagClass(playlistData.provider)} style={{ fontSize: 10, padding: '3px 8px' }}>
              {providerLabel(playlistData.provider)}
            </span>
          </div>

          {renaming ? (
            <form
              onSubmit={(e) => void handleSaveRename(e)}
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
            >
              <input
                className="synapse-input font-display"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    handleCancelRename();
                  }
                }}
                autoFocus
                disabled={savingRename}
                aria-label="Playlist title"
                placeholder="Playlist title…"
                style={{
                  flex: '1 1 240px',
                  maxWidth: 460,
                  fontSize: 20,
                  fontWeight: 700,
                  padding: '6px 12px',
                }}
              />
              <button
                type="submit"
                className="btn btn--primary"
                disabled={savingRename || !renameDraft.trim()}
                style={{ padding: '7px 12px', fontSize: 12, boxShadow: 'none' }}
              >
                <Check size={13} /> {savingRename ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={savingRename}
                onClick={handleCancelRename}
                style={{ padding: '7px 10px', fontSize: 12 }}
              >
                Cancel
              </button>
            </form>
          ) : (
            <h1
              className="font-display"
              style={{
                fontSize: 'clamp(26px, 3vw, 40px)',
                fontWeight: 800,
                lineHeight: 1.04,
                wordBreak: 'break-word',
              }}
            >
              {playlistData.name}
            </h1>
          )}

          {playlistData.description && (
            <p style={{ fontSize: 13.5, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
              {playlistData.description}
            </p>
          )}

          <div className="font-mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
            {totalMs > 0 ? ` · ${formatTotalRuntime(totalMs)}` : ''}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingTop: 4 }}>
            <div style={{ display: 'inline-flex', alignItems: 'stretch' }}>
              <button
                type="button"
                className="btn btn--primary"
                disabled={tracks.length === 0}
                onClick={() => void playTrack(tracks[0], tracks, 0)}
                style={{ padding: '8px 16px', fontSize: 12.5, boxShadow: 'none' }}
              >
                <Play size={12} fill="currentColor" /> Play All
              </button>
              <button
                type="button"
                className="btn"
                disabled={tracks.length < 2}
                onClick={() => {
                  const shuf = shuffleArray(tracks);
                  void playTrack(shuf[0], shuf, 0);
                }}
                style={{ marginLeft: -1, padding: '8px 14px', fontSize: 12.5, boxShadow: 'none' }}
              >
                <Shuffle size={12} /> Shuffle
              </button>
            </div>

            {!renaming && (
              <button
                type="button"
                className="btn"
                onClick={handleStartRename}
                title="Rename playlist"
                style={{ padding: '8px 12px', fontSize: 12, boxShadow: 'none' }}
              >
                <Pencil size={12} /> Rename
              </button>
            )}

            <PlaylistExportControl playlistId={playlistId} disabled={tracks.length === 0} />

            {isSpotifyPlaylist && (
              <button
                type="button"
                className="btn"
                onClick={() => void handleRefreshPlaylist()}
                disabled={refreshing}
                title="Pull latest tracks from Spotify"
                style={{ padding: '8px 12px', fontSize: 12, boxShadow: 'none' }}
              >
                {refreshing ? (
                  <svg
                    width={12}
                    height={12}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56">
                      <animateTransform
                        attributeName="transform"
                        type="rotate"
                        from="0 12 12"
                        to="360 12 12"
                        dur="0.85s"
                        repeatCount="indefinite"
                      />
                    </path>
                  </svg>
                ) : (
                  <RefreshCw size={12} />
                )}
                <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            )}

            {!confirmDelete ? (
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setConfirmDelete(true)}
                style={{ padding: '8px 12px', fontSize: 12, color: 'var(--accent-danger)' }}
              >
                <Trash2 size={13} /> Delete
              </button>
            ) : (
              <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleDeletePlaylist()}
                  style={{
                    padding: '7px 12px',
                    fontSize: 12,
                    background: 'var(--accent-danger)',
                    borderColor: 'var(--accent-danger)',
                    color: 'var(--ink-on-secondary)',
                    boxShadow: 'none',
                  }}
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => setConfirmDelete(false)}
                  style={{ padding: '7px 10px', fontSize: 12 }}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* TRACK LIST */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {tracks.length === 0 ? (
          <div
            className="print-plate"
            style={{
              padding: 36,
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <div className="font-display" style={{ fontSize: 18, fontWeight: 800 }}>
              No tracks in this playlist
            </div>
            <button type="button" className="btn btn--primary" onClick={() => openSearch('')}>
              Browse Music
            </button>
          </div>
        ) : (
          <VirtualList
            className="print-plate"
            style={{ border: '1px solid var(--border-strong)', overflow: 'visible' }}
            items={tracks}
            itemHeight={54}
            overscan={10}
            getKey={(track, idx) => `${track.id}-${idx}`}
            renderItem={(track, idx) => {
              const isCurrent = currentTrackId === track.id;
              const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
              return (
                <div
                  className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                  onClick={() => void playTrack(track, tracks, idx)}
                  style={{
                    gridTemplateColumns:
                      '36px 38px minmax(0, 1.35fr) minmax(0, 1fr) minmax(0, 1fr) 54px 132px',
                    gap: 10,
                    padding: '8px 14px',
                    minHeight: 54,
                    height: 54,
                    boxSizing: 'border-box',
                    cursor: 'pointer',
                  }}
                >
                  <div
                    className="font-mono"
                    style={{
                      textAlign: 'center',
                      fontSize: 11.5,
                      color: isCurrent ? 'var(--accent-primary)' : 'var(--ink-muted)',
                    }}
                  >
                    {isCurrent && isPlaying ? <PlayingBars /> : idx + 1}
                  </div>

                  <ArtworkPlate url={track.artworkUrl} alt={track.albumTitle} size={38} showRegistration={false} />

                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: 13.5,
                      color: isCurrent ? 'var(--accent-primary)' : 'var(--ink-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {track.title}
                  </div>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (track.artistId) openArtist(track.artistId, track.artistName);
                      else openSearch(track.artistName);
                    }}
                    style={{
                      textAlign: 'left',
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--accent-primary)';
                      if (track.artistId) schedulePrefetchArtist(track.artistId);
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = 'var(--ink-secondary)';
                      if (track.artistId) cancelPrefetchArtist(track.artistId);
                    }}
                  >
                    {track.artistName}
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (track.albumId) openAlbum(track.albumId, track.albumTitle);
                      else openSearch(track.albumTitle);
                    }}
                    style={{
                      textAlign: 'left',
                      fontSize: 12.5,
                      color: 'var(--ink-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--accent-primary)';
                      if (track.albumId) schedulePrefetchAlbum(track.albumId);
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = 'var(--ink-muted)';
                      if (track.albumId) cancelPrefetchAlbum(track.albumId);
                    }}
                  >
                    {track.albumTitle}
                  </button>

                  <span
                    className="font-mono"
                    style={{ fontSize: 11.5, color: 'var(--ink-muted)', textAlign: 'right' }}
                  >
                    {formatDuration(track.durationMs)}
                  </span>

                  <div
                    style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <QueueButtons track={track} size={26} />
                    <button
                      type="button"
                      className="btn--icon"
                      title={isFav ? 'Remove from liked tracks' : 'Like track'}
                      onClick={() => void toggleFavoriteTrack(track)}
                      style={{
                        width: 26,
                        height: 26,
                        color: isFav ? 'var(--accent-primary)' : undefined,
                        borderColor: isFav ? 'var(--accent-primary)' : undefined,
                      }}
                    >
                      <Heart size={12} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                    <button
                      type="button"
                      className="btn--icon"
                      title="Remove from playlist"
                      onClick={(e) => void handleRemoveTrack(e, track.id)}
                      style={{ width: 26, height: 26, color: 'var(--accent-danger)' }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              );
            }}
          />
        )}
      </section>
    </div>
  );
};
