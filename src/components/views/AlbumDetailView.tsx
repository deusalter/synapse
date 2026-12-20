import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  Check,
  ListStart,
  ListEnd,
  Heart,
  ArrowLeft,
  ArrowUpRight,
} from 'lucide-react';
import type { AlbumDetail, AlbumSummary, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import {
  cancelPrefetchArtist,
  fetchAlbumDetailCached,
  getCachedAlbumDetail,
  getRememberedAlbumSummary,
  rememberAlbumSummary,
  schedulePrefetchArtist,
} from '../../services/detailCache';
import { LinerNotes } from './LinerNotes';
import { EditionSelector } from './editions/EditionSelector';
import { groupKeyFor } from './editions/editionModel';
import { editionPrefs } from './editions/editionPrefs';
import {
  consumeEditionPanelRequest,
  useAlbumEditions,
  useEditionPrefsState,
} from './editions/useEditions';
import './editions/editions.css';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { GlyphDisc, GlyphPlay, GlyphShuffle } from '../visual/SynapseIcons';
import { rowAudioInfo, usePlaybackPath } from '../chrome/PlaybackPath';
import {
  AddToPlaylistButton,
  AlbumSleeveCard,
  PlayingBars,
  QueueButtons,
  formatDuration,
  formatTotalRuntime,
  providerLabel,
  providerTagClass,
  releaseTypeLabel,
  shuffleArray,
} from './_shared';

export interface AlbumDetailViewProps {
  albumId: string;
}

const ALBUM_PLAYLIST_BTN_STYLE: React.CSSProperties = {
  marginLeft: -1,
  padding: '9px 13px',
  fontSize: 12,
  boxShadow: 'none',
};

const COMPACT_TRACK_PLACEHOLDERS = [0, 1, 2, 3, 4];

/** Window event the LinerNotes panel listens for. */
export const LINER_NOTES_EVENT = 'synapse:liner-notes';

function openLinerNotes(albumId: string) {
  window.dispatchEvent(new CustomEvent(LINER_NOTES_EVENT, { detail: { albumId } }));
}

/** Strip a split suffix so preferences are stored under the work's base key. */
function prefKeyOf(key: string): string {
  return key.split('::split:')[0];
}

/**
 * Route-level wrapper: resolves which edition to show. A stored preference for the
 * work wins (even after reopen/restart) unless the user asked to see the exact edition
 * they clicked, split it from the group, or the preferred edition fails to load.
 */
export const AlbumDetailView: React.FC<AlbumDetailViewProps> = ({ albumId }) => {
  const prefs = useEditionPrefsState();
  const [bypassFor, setBypassFor] = useState<string | null>(null);
  const [routeSummary, setRouteSummary] = useState<AlbumSummary | null>(null);
  const [openPanel] = useState(() => consumeEditionPanelRequest(albumId));

  const summary =
    getRememberedAlbumSummary(albumId) ??
    getCachedAlbumDetail(albumId) ??
    editionPrefs.summary(albumId) ??
    (routeSummary?.id === albumId ? routeSummary : null);
  const key = summary ? groupKeyFor(summary) : null;
  const preferredId =
    key && bypassFor !== albumId && !(prefs.splits[key] ?? []).includes(albumId)
      ? prefs.preferred[key] ?? null
      : null;
  const effectiveId = preferredId ?? albumId;

  const handleSelect = useCallback(
    (album: AlbumSummary, groupKey: string) => {
      rememberAlbumSummary(album);
      editionPrefs.setPreferred(prefKeyOf(groupKey), album);
      setBypassFor(null);
    },
    [albumId]
  );

  return (
    <AlbumDetailBody
      albumId={effectiveId}
      routeAlbumId={albumId}
      openEditions={openPanel}
      onSelectEdition={handleSelect}
      onShowRouteEdition={() => setBypassFor(albumId)}
      onRouteResolved={(d) => {
        if (!summary) setRouteSummary(d);
      }}
      onLoadError={() => {
        if (effectiveId !== albumId) setBypassFor(albumId);
      }}
    />
  );
};

interface AlbumDetailBodyProps {
  albumId: string;
  routeAlbumId: string;
  openEditions: boolean;
  onSelectEdition: (album: AlbumSummary, groupKey: string) => void;
  onShowRouteEdition: () => void;
  onRouteResolved: (detail: AlbumDetail) => void;
  onLoadError: () => void;
}

const AlbumDetailBody: React.FC<AlbumDetailBodyProps> = ({
  albumId,
  routeAlbumId,
  openEditions,
  onSelectEdition,
  onShowRouteEdition,
  onRouteResolved,
  onLoadError,
}) => {
  const [album, setAlbum] = useState<AlbumDetail | null>(
    () => getCachedAlbumDetail(albumId) ?? null
  );
  const [loading, setLoading] = useState<boolean>(() => !getCachedAlbumDetail(albumId));
  const [errorState, setErrorState] = useState<{ albumId: string; message: string } | null>(null);

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const queueAddTracksNext = usePlayerStore((s) => s.queueAddTracksNext);
  const queueAddTracksEnd = usePlayerStore((s) => s.queueAddTracksEnd);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const savedAlbumIds = usePlayerStore((s) => s.savedAlbumIds);
  const savedAlbums = usePlayerStore((s) => s.savedAlbums);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const activePath = usePlaybackPath();

  const goBack = useNavigationStore((s) => s.goBack);
  const hasBackHistory = useNavigationStore((s) => s.backStack.length > 0);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openSearch = useNavigationStore((s) => s.openSearch);

  const previewSummary = useMemo(
    () =>
      getRememberedAlbumSummary(albumId) ??
      savedAlbums.find((a) => a.id === albumId) ??
      editionPrefs.summary(albumId) ??
      null,
    [albumId, savedAlbums]
  );

  // Synchronous Frame-0 cache resolution even when albumId changes without unmounting
  const cachedAlbum = getCachedAlbumDetail(albumId);
  const resolvedAlbum = album && album.id === albumId ? album : cachedAlbum ?? null;
  const activeError = errorState && errorState.albumId === albumId ? errorState.message : null;
  const isTracksLoading = !resolvedAlbum && !activeError && (loading || !cachedAlbum);

  const handleOpenAlbumCard = useCallback(
    (rel: AlbumSummary) => openAlbum(rel.id, rel.title),
    [openAlbum]
  );
  const handlePlayAlbumCard = useCallback(
    (rel: AlbumSummary) => {
      const cached = getCachedAlbumDetail(rel.id);
      if (cached && cached.tracks.length > 0) {
        void playTrack(cached.tracks[0], cached.tracks, 0);
      } else {
        void playAlbum(rel.id, 0);
      }
    },
    [playAlbum, playTrack]
  );
  const handleToggleSaveCard = useCallback(
    (rel: AlbumSummary) => {
      void toggleSaveAlbum(rel);
    },
    [toggleSaveAlbum]
  );

  useEffect(() => {
    const cached = getCachedAlbumDetail(albumId);
    if (cached) {
      setAlbum(cached);
      setLoading(false);
      setErrorState(null);
      return;
    }

    let active = true;
    setAlbum(null);
    setLoading(true);
    setErrorState(null);
    void fetchAlbumDetailCached(albumId)
      .then((detail) => {
        if (!active) return;
        setAlbum(detail);
      })
      .catch((err) => {
        if (!active) return;
        if (albumId !== routeAlbumId) {
          // Preferred edition unavailable (e.g. provider disconnected): fall back to the one opened.
          onLoadError();
          return;
        }
        setErrorState({
          albumId,
          message: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [albumId]);

  useEffect(() => {
    if (resolvedAlbum && resolvedAlbum.id === routeAlbumId) onRouteResolved(resolvedAlbum);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedAlbum?.id, routeAlbumId]);

  const editionSubject: AlbumSummary | null = resolvedAlbum ?? previewSummary;
  const editions = useAlbumEditions(editionSubject, resolvedAlbum);

  // Speculative Track 1 audio preload for Spotify tracks as soon as tracklist arrives
  const firstTrack = resolvedAlbum?.tracks?.[0] ?? null;
  useEffect(() => {
    if (!firstTrack) return;
    if (
      firstTrack.streamUri?.startsWith('spotify:track:') ||
      firstTrack.id.startsWith('spotify:track:')
    ) {
      const uri = firstTrack.streamUri?.startsWith('spotify:track:')
        ? firstTrack.streamUri
        : firstTrack.id;
      void bridge.preloadTrack(uri);
    }
  }, [firstTrack]);

  const discGroups = useMemo(() => {
    if (!resolvedAlbum) return [];
    const map = new Map<number, Array<{ track: Track; flatIndex: number }>>();
    resolvedAlbum.tracks.forEach((track, flatIndex) => {
      const disc = track.discNumber && track.discNumber > 0 ? track.discNumber : 1;
      const list = map.get(disc) ?? [];
      list.push({ track, flatIndex });
      map.set(disc, list);
    });
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([discNumber, entries]) => ({
        discNumber,
        entries,
        durationMs: entries.reduce((acc, e) => acc + (e.track.durationMs || 0), 0),
      }));
  }, [resolvedAlbum]);

  // Eliminate redundant playAlbum IPC round-trip once album tracks are loaded
  const handlePlayCurrentAlbum = useCallback(() => {
    if (resolvedAlbum && resolvedAlbum.tracks.length > 0) {
      void playTrack(resolvedAlbum.tracks[0], resolvedAlbum.tracks, 0);
      return;
    }
    const targetId = resolvedAlbum?.id ?? previewSummary?.id ?? albumId;
    void playAlbum(targetId, 0);
  }, [resolvedAlbum, previewSummary, albumId, playTrack, playAlbum]);

  const handleQueueAlbumNext = async () => {
    if (!resolvedAlbum || resolvedAlbum.tracks.length === 0) return;
    await queueAddTracksNext(resolvedAlbum.tracks, resolvedAlbum.title);
  };

  const handleQueueAlbumEnd = async () => {
    if (!resolvedAlbum || resolvedAlbum.tracks.length === 0) return;
    await queueAddTracksEnd(resolvedAlbum.tracks, resolvedAlbum.title);
  };

  const handleShuffleAlbum = async () => {
    if (!resolvedAlbum || resolvedAlbum.tracks.length === 0) return;
    const shuffled = shuffleArray(resolvedAlbum.tracks);
    await playTrack(shuffled[0], shuffled, 0);
  };

  if (activeError && !resolvedAlbum) {
    return (
      <div style={{ padding: '44px 28px', maxWidth: 520, margin: '0 auto' }}>
        <div
          className="print-plate print-plate--offset"
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <h2 className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
            Album unavailable
          </h2>
          <p style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
            {activeError}
          </p>
          <div>
            <button type="button" className="btn" onClick={goBack}>
              <ArrowLeft size={13} /> Back
            </button>
          </div>
        </div>
      </div>
    );
  }

  const headerAlbum: AlbumSummary | null = resolvedAlbum ?? previewSummary;

  if (!headerAlbum) {
    if (!isTracksLoading) {
      return (
        <div style={{ padding: '44px 28px', maxWidth: 520, margin: '0 auto' }}>
          <div
            className="print-plate print-plate--offset"
            style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <h2 className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
              Album unavailable
            </h2>
            <p style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
              This album could not be found.
            </p>
            <div>
              <button type="button" className="btn" onClick={goBack}>
                <ArrowLeft size={13} /> Back
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        style={{
          padding: '20px 28px 64px',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          maxWidth: 1460,
          margin: '0 auto',
        }}
      >
        <div className="print-plate" style={{ height: 268, opacity: 0.55 }} />
        <div className="print-plate" style={{ height: 260, opacity: 0.45 }} />
      </div>
    );
  }

  const isSaved = savedAlbumIds.has(headerAlbum.id) || Boolean(headerAlbum.isSaved);
  const totalMs = resolvedAlbum
    ? resolvedAlbum.durationMs > 0
      ? resolvedAlbum.durationMs
      : resolvedAlbum.tracks.reduce((sum, t) => sum + (t.durationMs || 0), 0)
    : 0;
  const isMultiDisc = discGroups.length > 1;
  const trackCount = resolvedAlbum
    ? resolvedAlbum.tracks.length || resolvedAlbum.trackCount || 0
    : headerAlbum.trackCount ?? 0;

  const metaParts = [
    headerAlbum.releaseYear ? String(headerAlbum.releaseYear) : headerAlbum.releaseDate ?? null,
    headerAlbum.label ?? null,
    trackCount > 0 ? `${trackCount} ${trackCount === 1 ? 'track' : 'tracks'}` : null,
    totalMs > 0 ? formatTotalRuntime(totalMs) : null,
    providerLabel(headerAlbum.provider),
  ].filter(Boolean);

  const hasLoadedTracks = Boolean(resolvedAlbum && resolvedAlbum.tracks.length > 0);

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 24,
        maxWidth: 1480,
        margin: '0 auto',
      }}
    >
      {/* ALBUM HEADER (renders at Frame 0 from cache OR remembered summary) */}
      <section
        className="print-plate print-plate--offset synapse-detail-hero"
        style={{
          padding: 22,
          display: 'grid',
          gridTemplateColumns: '248px minmax(0, 1fr)',
          gap: 28,
          alignItems: 'center',
        }}
      >
        <div
          className="synapse-detail-hero-art"
          style={{ width: 248, height: 248, flexShrink: 0, cursor: resolvedAlbum ? 'zoom-in' : 'default' }}
          title={resolvedAlbum ? 'Open liner notes' : undefined}
          onClick={() => resolvedAlbum && openLinerNotes(resolvedAlbum.id)}
        >
          <ArtworkPlate
            url={headerAlbum.artworkUrl}
            alt={headerAlbum.title}
            size={248}
            eager
            showRegistration={false}
            onQuickPlay={(e) => {
              e.stopPropagation();
              handlePlayCurrentAlbum();
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 14,
            minWidth: 0,
            height: '100%',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {hasBackHistory && (
                  <button
                    type="button"
                    className="btn"
                    onClick={goBack}
                    style={{ padding: '4px 10px', fontSize: 11.5, boxShadow: 'none' }}
                  >
                    <ArrowLeft size={12} /> Back
                  </button>
                )}
                <span className="stamp-tag stamp-tag--accent" style={{ fontSize: 10, padding: '3px 7px' }}>
                  {releaseTypeLabel(headerAlbum.releaseType)}
                </span>
                {headerAlbum.genre && (
                  <span className="stamp-tag" style={{ fontSize: 10, padding: '3px 7px' }}>
                    {headerAlbum.genre}
                  </span>
                )}
                {isMultiDisc && (
                  <span className="stamp-tag stamp-tag--ochre font-mono" style={{ fontSize: 10, padding: '3px 7px' }}>
                    {discGroups.length} Discs
                  </span>
                )}
              </div>

              <span className={providerTagClass(headerAlbum.provider)} style={{ fontSize: 10, padding: '3px 8px' }}>
                {providerLabel(headerAlbum.provider)}
              </span>
            </div>

            <h1
              className="font-display"
              style={{
                fontSize: 'clamp(28px, 3.2vw, 44px)',
                fontWeight: 800,
                lineHeight: 1.02,
                color: 'var(--ink-primary)',
                wordBreak: 'break-word',
              }}
            >
              {headerAlbum.title}
            </h1>

            <button
              type="button"
              onClick={() => {
                if (headerAlbum.artistId) openArtist(headerAlbum.artistId, headerAlbum.artistName);
                else openSearch(headerAlbum.artistName);
              }}
              style={{
                alignSelf: 'flex-start',
                fontSize: 17,
                fontWeight: 600,
                color: 'var(--ink-secondary)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = 'var(--accent-primary)';
                if (headerAlbum.artistId) schedulePrefetchArtist(headerAlbum.artistId);
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--ink-secondary)';
                if (headerAlbum.artistId) cancelPrefetchArtist(headerAlbum.artistId);
              }}
            >
              {headerAlbum.artistName}
              <ArrowUpRight size={16} />
            </button>

            <div className="font-mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {metaParts.join(' · ')}
              {headerAlbum.catalogNumber ? ` · ${headerAlbum.catalogNumber}` : ''}
            </div>

            {albumId !== routeAlbumId && (
              <div className="edition-redirect font-mono">
                <span>Showing your preferred edition.</span>
                <button type="button" className="edition-link" onClick={onShowRouteEdition}>
                  Show the edition you opened
                </button>
              </div>
            )}

            <EditionSelector
              current={headerAlbum}
              editions={editions}
              defaultOpen={openEditions}
              onSelect={(a) =>
                onSelectEdition(a, editions.group?.key ?? groupKeyFor(headerAlbum))
              }
            />

            {resolvedAlbum?.description && (
              <p
                style={{
                  fontSize: 13,
                  color: 'var(--ink-secondary)',
                  lineHeight: 1.55,
                  maxWidth: 740,
                  marginTop: 2,
                }}
              >
                {resolvedAlbum.description}
              </p>
            )}
          </div>

          {/* JOINED ALBUM ACTIONS */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
            <button
              type="button"
              className="btn btn--primary"
              onClick={handlePlayCurrentAlbum}
              style={{ padding: '9px 18px', fontSize: 12.5, boxShadow: 'none' }}
            >
              <GlyphPlay size={12} /> Play Album
            </button>
            <button
              type="button"
              className="btn"
              title="Play album right after current track"
              disabled={!hasLoadedTracks}
              onClick={() => void handleQueueAlbumNext()}
              style={{ marginLeft: -1, padding: '9px 13px', fontSize: 12, boxShadow: 'none' }}
            >
              <ListStart size={13} /> Play Next
            </button>
            <button
              type="button"
              className="btn"
              title="Add album to end of queue"
              disabled={!hasLoadedTracks}
              onClick={() => void handleQueueAlbumEnd()}
              style={{ marginLeft: -1, padding: '9px 13px', fontSize: 12, boxShadow: 'none' }}
            >
              <ListEnd size={13} /> Queue After
            </button>
            <button
              type="button"
              className={isSaved ? 'btn btn--active' : 'btn'}
              onClick={() => void toggleSaveAlbum(headerAlbum)}
              style={{ marginLeft: -1, padding: '9px 13px', fontSize: 12, boxShadow: 'none' }}
            >
              {isSaved ? <Check size={13} /> : <Bookmark size={13} />}
              {isSaved ? 'Saved' : 'Save'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!hasLoadedTracks}
              onClick={() => void handleShuffleAlbum()}
              style={{ marginLeft: -1, padding: '9px 13px', fontSize: 12, boxShadow: 'none' }}
            >
              <GlyphShuffle size={13} /> Shuffle
            </button>
            <AddToPlaylistButton
              tracks={resolvedAlbum?.tracks ?? []}
              label="Playlist"
              placement="down"
              align="left"
              buttonClassName="btn"
              buttonStyle={ALBUM_PLAYLIST_BTN_STYLE}
            />
            {resolvedAlbum && <LinerNotes album={resolvedAlbum} tracks={resolvedAlbum.tracks} />}
          </div>
        </div>
      </section>


      {/* FULL TRACKLIST OR COMPACT LOADING BLOCK */}
      {resolvedAlbum ? (
        <>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              className="print-plate"
              style={{
                border: '1px solid var(--border-strong)',
                overflow: 'visible',
              }}
            >
              {/* Column Header */}
              <div
                className="font-mono"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '44px minmax(0, 1fr) auto 60px 140px',
                  gap: 12,
                  padding: '8px 16px',
                  borderBottom: '1px solid var(--border-strong)',
                  background: 'var(--bg-elevated)',
                  fontSize: 10.5,
                  color: 'var(--ink-muted)',
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                }}
              >
                <span style={{ textAlign: 'center' }}>#</span>
                <span>Title</span>
                <span>Format</span>
                <span style={{ textAlign: 'right' }}>Time</span>
                <span style={{ textAlign: 'right' }}>Actions</span>
              </div>

              {discGroups.map((group, gIdx) => (
                <React.Fragment key={group.discNumber}>
                  {isMultiDisc && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '9px 16px',
                        background: 'var(--bg-elevated)',
                        borderBottom: '1px solid var(--border-strong)',
                        borderTop: gIdx > 0 ? '1px solid var(--border-strong)' : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <GlyphDisc size={13} color="var(--accent-primary)" />
                        <span className="font-display" style={{ fontSize: 13.5, fontWeight: 800 }}>
                          Disc {group.discNumber}
                        </span>
                      </div>
                      <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        {group.entries.length} tracks · {formatDuration(group.durationMs)}
                      </span>
                    </div>
                  )}

                  {group.entries.map(({ track, flatIndex }) => {
                    const isCurrent = currentTrackId === track.id;
                    const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
                    const trackNum = track.trackNumber ?? flatIndex + 1;
                    const audio = rowAudioInfo(track, isCurrent ? activePath : null);

                    return (
                      <div
                        key={track.id}
                        className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                        onClick={() => void playTrack(track, resolvedAlbum.tracks, flatIndex)}
                        style={{
                          gridTemplateColumns: '44px minmax(0, 1fr) auto 60px 140px',
                          gap: 12,
                          padding: '9px 16px',
                          minHeight: 46,
                          cursor: 'pointer',
                        }}
                      >
                        <div
                          className="font-mono"
                          style={{
                            textAlign: 'center',
                            fontSize: 12,
                            fontWeight: isCurrent ? 700 : 500,
                            color: isCurrent ? 'var(--accent-primary)' : 'var(--ink-muted)',
                          }}
                        >
                          {isCurrent && isPlaying ? <PlayingBars /> : trackNum}
                        </div>

                        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                            <span
                              style={{
                                fontWeight: 600,
                                fontSize: 14,
                                color: isCurrent ? 'var(--accent-primary)' : 'var(--ink-primary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {track.title}
                            </span>
                            {track.explicit && (
                              <span className="stamp-tag font-mono" style={{ fontSize: 9.5, padding: '1px 5px' }}>
                                E
                              </span>
                            )}
                            {audio.showPreviewStamp && (
                              <span className="stamp-tag font-mono" style={{ fontSize: 9.5, padding: '1px 5px' }}>
                                Preview
                              </span>
                            )}
                          </div>
                          {track.artistName !== resolvedAlbum.artistName && (
                            <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                              {track.artistName}
                            </span>
                          )}
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                          {audio.format && (
                            <span
                              className={`${audio.format.className} font-mono`}
                              title={isCurrent && activePath ? 'Active playback path' : undefined}
                              style={{ fontFamily: 'var(--font-mono)', fontSize: 10, padding: '2px 6px', whiteSpace: 'nowrap' }}
                            >
                              {audio.format.label}
                            </span>
                          )}
                        </div>

                        <span
                          className="font-mono"
                          style={{ fontSize: 12, color: 'var(--ink-secondary)', textAlign: 'right' }}
                        >
                          {formatDuration(track.durationMs)}
                        </span>

                        <div
                          style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="btn--icon"
                            title={isFav ? 'Remove from liked tracks' : 'Like track'}
                            aria-label={isFav ? `Unlike ${track.title}` : `Like ${track.title}`}
                            onClick={() => void toggleFavoriteTrack(track)}
                            style={{
                              width: 28,
                              height: 28,
                              color: isFav ? 'var(--accent-primary)' : undefined,
                              borderColor: isFav ? 'var(--accent-primary)' : undefined,
                            }}
                          >
                            <Heart size={13} fill={isFav ? 'currentColor' : 'none'} />
                          </button>
                          <QueueButtons track={track} size={28} />
                          <AddToPlaylistButton track={track} />
                        </div>
                      </div>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>

            {(resolvedAlbum.copyright || resolvedAlbum.upc) && (
              <div
                className="font-mono"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                  gap: 10,
                  fontSize: 11,
                  color: 'var(--ink-muted)',
                  paddingTop: 2,
                }}
              >
                {resolvedAlbum.copyright ? <span>{resolvedAlbum.copyright}</span> : <span />}
                {resolvedAlbum.upc && <span>UPC {resolvedAlbum.upc}</span>}
              </div>
            )}
          </section>

          {/* MORE BY ARTIST */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                More by {resolvedAlbum.artistName}
              </h2>
              <button
                type="button"
                className="btn"
                style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none' }}
                onClick={() => {
                  if (resolvedAlbum.artistId) openArtist(resolvedAlbum.artistId, resolvedAlbum.artistName);
                  else openSearch(resolvedAlbum.artistName);
                }}
                onMouseEnter={() => {
                  if (resolvedAlbum.artistId) schedulePrefetchArtist(resolvedAlbum.artistId);
                }}
                onMouseLeave={() => {
                  if (resolvedAlbum.artistId) cancelPrefetchArtist(resolvedAlbum.artistId);
                }}
              >
                Full Discography <ArrowUpRight size={13} />
              </button>
            </div>

            {resolvedAlbum.moreByArtist.length > 0 ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
                  gap: 14,
                }}
              >
                {resolvedAlbum.moreByArtist.map((rel: AlbumSummary) => (
                  <AlbumSleeveCard
                    key={rel.id}
                    album={rel}
                    saved={savedAlbumIds.has(rel.id) || Boolean(rel.isSaved)}
                    hideArtist
                    onOpen={handleOpenAlbumCard}
                    onPlay={handlePlayAlbumCard}
                    onToggleSave={handleToggleSaveCard}
                  />
                ))}
              </div>
            ) : (
              <div
                className="print-plate"
                style={{
                  padding: '16px 20px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                  View all releases by {resolvedAlbum.artistName}.
                </span>
                <button
                  type="button"
                  className="btn btn--primary"
                  style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
                  onClick={() => {
                    if (resolvedAlbum.artistId) openArtist(resolvedAlbum.artistId, resolvedAlbum.artistName);
                    else openSearch(resolvedAlbum.artistName);
                  }}
                  onMouseEnter={() => {
                    if (resolvedAlbum.artistId) schedulePrefetchArtist(resolvedAlbum.artistId);
                  }}
                  onMouseLeave={() => {
                    if (resolvedAlbum.artistId) cancelPrefetchArtist(resolvedAlbum.artistId);
                  }}
                >
                  Open Artist <ArrowUpRight size={13} />
                </button>
              </div>
            )}
          </section>
        </>
      ) : (
        /* COMPACT TRACKLIST LOADING BLOCK (while real Album Header is already interactive above) */
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="print-plate"
            style={{
              border: '1px solid var(--border-strong)',
              overflow: 'hidden',
            }}
          >
            <div
              className="font-mono"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 16px',
                borderBottom: '1px solid var(--border-strong)',
                background: 'var(--bg-elevated)',
                fontSize: 10.5,
                color: 'var(--ink-muted)',
                textTransform: 'uppercase',
                letterSpacing: '0.06em',
              }}
            >
              <span>Tracklist</span>
              <span>Loading tracks…</span>
            </div>

            {COMPACT_TRACK_PLACEHOLDERS.map((idx) => (
              <div
                key={idx}
                className="ledger-row"
                style={{
                  gridTemplateColumns: '44px minmax(0, 1fr) 60px',
                  gap: 12,
                  padding: '11px 16px',
                  minHeight: 44,
                  opacity: Math.max(0.24, 0.56 - idx * 0.08),
                  pointerEvents: 'none',
                }}
              >
                <span className="font-mono" style={{ textAlign: 'center', fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  {idx + 1}
                </span>
                <div
                  style={{
                    height: 11,
                    width: `${44 + ((idx * 17) % 30)}%`,
                    background: 'var(--border-strong)',
                  }}
                />
                <div
                  style={{
                    height: 10,
                    width: 34,
                    marginLeft: 'auto',
                    background: 'var(--border-hairline)',
                  }}
                />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
