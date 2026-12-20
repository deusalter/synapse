import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Heart,
} from 'lucide-react';
import type { AlbumSummary, ArtistDetail, ArtistSummary, Track } from '../../types/synapse';
import {
  cancelPrefetchAlbum,
  cancelPrefetchArtist,
  fetchArtistDetailCached,
  getCachedAlbumDetail,
  getCachedArtistDetail,
  schedulePrefetchAlbum,
  schedulePrefetchArtist,
} from '../../services/detailCache';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { GlyphPlay, GlyphShuffle } from '../visual/SynapseIcons';
import {
  AddToPlaylistButton,
  AlbumSleeveCard,
  PlayingBars,
  QueueButtons,
  formatCompactNumber,
  formatDuration,
  providerLabel,
  providerTagClass,
  shuffleArray,
} from './_shared';

export interface ArtistViewProps {
  artistId: string;
}

type DiscogTab = 'albums' | 'eps' | 'compilations' | 'all';
type SortOrder = 'newest' | 'oldest' | 'alpha';

function defaultDiscogTab(detail: ArtistDetail | null): DiscogTab {
  if (!detail) return 'albums';
  if (detail.albums.length > 0) return 'albums';
  if (detail.epsAndSingles.length > 0) return 'eps';
  return 'all';
}

export const ArtistView: React.FC<ArtistViewProps> = ({ artistId }) => {
  const [artist, setArtist] = useState<ArtistDetail | null>(
    () => getCachedArtistDetail(artistId) ?? null
  );
  const [loading, setLoading] = useState<boolean>(() => !getCachedArtistDetail(artistId));
  const [errorState, setErrorState] = useState<{ artistId: string; message: string } | null>(null);
  const [activeTab, setActiveTab] = useState<DiscogTab>(() =>
    defaultDiscogTab(getCachedArtistDetail(artistId) ?? null)
  );
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest');
  const [expandTracks, setExpandTracks] = useState(false);

  // Synchronous Frame-0 cache resolution across artistId changes
  const cachedArtist = getCachedArtistDetail(artistId);
  const resolvedArtist = artist && artist.id === artistId ? artist : cachedArtist ?? null;
  const activeError = errorState && errorState.artistId === artistId ? errorState.message : null;
  const isLoading = !resolvedArtist && !activeError && (loading || !cachedArtist);

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const savedAlbumIds = usePlayerStore((s) => s.savedAlbumIds);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  const goBack = useNavigationStore((s) => s.goBack);
  const hasBackHistory = useNavigationStore((s) => s.backStack.length > 0);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);

  const handleOpenAlbumCard = useCallback(
    (album: AlbumSummary) => openAlbum(album.id, album.title),
    [openAlbum]
  );
  const handlePlayAlbumCard = useCallback(
    (album: AlbumSummary) => {
      const cached = getCachedAlbumDetail(album.id);
      if (cached && cached.tracks.length > 0) {
        void playTrack(cached.tracks[0], cached.tracks, 0);
      } else {
        void playAlbum(album.id, 0);
      }
    },
    [playAlbum, playTrack]
  );
  const handleToggleSaveCard = useCallback(
    (album: AlbumSummary) => {
      void toggleSaveAlbum(album);
    },
    [toggleSaveAlbum]
  );

  useEffect(() => {
    setExpandTracks(false);
    const cached = getCachedArtistDetail(artistId);
    if (cached) {
      setArtist(cached);
      setActiveTab(defaultDiscogTab(cached));
      setLoading(false);
      setErrorState(null);
      return;
    }

    let active = true;
    setArtist(null);
    setLoading(true);
    setErrorState(null);
    void fetchArtistDetailCached(artistId)
      .then((detail) => {
        if (!active) return;
        setArtist(detail);
        setActiveTab(defaultDiscogTab(detail));
      })
      .catch((err) => {
        if (!active) return;
        setErrorState({
          artistId,
          message: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [artistId]);

  const allReleases = useMemo(() => {
    if (!resolvedArtist) return [];
    const seen = new Set<string>();
    const combined: AlbumSummary[] = [];
    for (const item of [
      ...resolvedArtist.albums,
      ...resolvedArtist.epsAndSingles,
      ...resolvedArtist.compilations,
    ]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    return combined;
  }, [resolvedArtist]);

  const displayedReleases = useMemo(() => {
    if (!resolvedArtist) return [];
    let list: AlbumSummary[];
    switch (activeTab) {
      case 'albums':
        list = [...resolvedArtist.albums];
        break;
      case 'eps':
        list = [...resolvedArtist.epsAndSingles];
        break;
      case 'compilations':
        list = [...resolvedArtist.compilations];
        break;
      default:
        list = [...allReleases];
    }

    const yearOf = (a: AlbumSummary) => {
      if (a.releaseYear) return a.releaseYear;
      if (a.releaseDate) {
        const parsed = parseInt(a.releaseDate.slice(0, 4), 10);
        if (!Number.isNaN(parsed)) return parsed;
      }
      return 0;
    };

    if (sortOrder === 'newest') {
      list.sort((a, b) => yearOf(b) - yearOf(a) || a.title.localeCompare(b.title));
    } else if (sortOrder === 'oldest') {
      list.sort((a, b) => (yearOf(a) || 9999) - (yearOf(b) || 9999) || a.title.localeCompare(b.title));
    } else {
      list.sort((a, b) => a.title.localeCompare(b.title));
    }
    return list;
  }, [resolvedArtist, activeTab, sortOrder, allReleases]);

  if (isLoading) {
    return (
      <div
        style={{
          padding: '20px 28px 64px',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          maxWidth: 1520,
          margin: '0 auto',
        }}
      >
        <div className="print-plate" style={{ height: 210, opacity: 0.55 }} />
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
            gap: 14,
          }}
        >
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="print-plate" style={{ height: 256, opacity: 0.45 }} />
          ))}
        </div>
      </div>
    );
  }

  if (activeError || !resolvedArtist) {
    return (
      <div style={{ padding: '44px 28px', maxWidth: 520, margin: '0 auto' }}>
        <div
          className="print-plate print-plate--offset"
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <h2 className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
            Artist unavailable
          </h2>
          <p style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
            {activeError ?? 'Artist not found.'}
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

  const artistData = resolvedArtist;
  const visibleTopTracks = expandTracks ? artistData.topTracks : artistData.topTracks.slice(0, 6);

  const handlePlayTop = () => {
    if (artistData.topTracks.length > 0) {
      void playTrack(artistData.topTracks[0], artistData.topTracks, 0);
    } else if (allReleases.length > 0) {
      void playAlbum(allReleases[0].id, 0);
    }
  };

  const handleShuffleTop = () => {
    if (artistData.topTracks.length > 0) {
      const shuf = shuffleArray(artistData.topTracks);
      void playTrack(shuf[0], shuf, 0);
    }
  };

  const summaryBits = [
    artistData.followers != null ? `${formatCompactNumber(artistData.followers)} followers` : null,
    `${allReleases.length || artistData.albumCount || 0} releases`,
    artistData.albums.length > 0
      ? `${artistData.albums.length} ${artistData.albums.length === 1 ? 'album' : 'albums'}`
      : null,
  ].filter(Boolean);

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 26,
        maxWidth: 1520,
        margin: '0 auto',
      }}
    >
      {/* ARTIST HEADER */}
      <section
        className="print-plate print-plate--offset synapse-artist-hero"
        style={{
          padding: 22,
          display: 'grid',
          gridTemplateColumns: '176px minmax(0, 1fr)',
          gap: 24,
          alignItems: 'center',
        }}
      >
        <div className="synapse-artist-hero-art" style={{ width: 176, height: 176, flexShrink: 0 }}>
          <ArtworkPlate
            url={artistData.imageUrl}
            alt={artistData.name}
            size={176}
            eager
            showRegistration={false}
            onQuickPlay={(e) => {
              e.stopPropagation();
              handlePlayTop();
            }}
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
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
              {artistData.genres.slice(0, 5).map((g) => (
                <span key={g} className="stamp-tag" style={{ fontSize: 10, padding: '2px 7px' }}>
                  {g}
                </span>
              ))}
            </div>
            <span className={providerTagClass(artistData.provider)} style={{ fontSize: 10, padding: '3px 8px' }}>
              {providerLabel(artistData.provider)}
            </span>
          </div>

          <h1
            className="font-display"
            style={{
              fontSize: 'clamp(28px, 3.6vw, 48px)',
              fontWeight: 800,
              lineHeight: 1.0,
              wordBreak: 'break-word',
            }}
          >
            {artistData.name}
          </h1>

          <div className="font-mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {summaryBits.join(' · ')}
          </div>

          {artistData.bio && (
            <p style={{ fontSize: 13, color: 'var(--ink-secondary)', maxWidth: 740, lineHeight: 1.55 }}>
              {artistData.bio}
            </p>
          )}

          <div style={{ display: 'inline-flex', alignItems: 'stretch', paddingTop: 2 }}>
            <button
              type="button"
              className="btn btn--primary"
              onClick={handlePlayTop}
              disabled={artistData.topTracks.length === 0 && allReleases.length === 0}
              style={{ padding: '8px 16px', fontSize: 12.5, boxShadow: 'none' }}
            >
              <GlyphPlay size={12} /> Play Top Tracks
            </button>
            {artistData.topTracks.length > 1 && (
              <button
                type="button"
                className="btn"
                onClick={handleShuffleTop}
                style={{ marginLeft: -1, padding: '8px 14px', fontSize: 12.5, boxShadow: 'none' }}
              >
                <GlyphShuffle size={13} /> Shuffle
              </button>
            )}
          </div>
        </div>
      </section>

      {/* POPULAR / TOP TRACKS (directly below Artist Header, before Discography) */}
      {artistData.topTracks.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
              Popular Tracks{' '}
              <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                ({artistData.topTracks.length})
              </span>
            </h2>
            {artistData.topTracks.length > 6 && (
              <button
                type="button"
                className="btn"
                onClick={() => setExpandTracks((v) => !v)}
                style={{ padding: '5px 10px', fontSize: 11.5, boxShadow: 'none' }}
              >
                {expandTracks ? 'Show less' : `Show all (${artistData.topTracks.length})`}
              </button>
            )}
          </div>

          <div
            className="print-plate"
            style={{ border: '1px solid var(--border-strong)', overflow: 'visible' }}
          >
            {visibleTopTracks.map((track: Track, idx: number) => {
              const isCurrent = currentTrackId === track.id;
              const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
              return (
                <div
                  key={track.id}
                  className={`ledger-row synapse-artist-track-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                  onClick={() => void playTrack(track, artistData.topTracks, idx)}
                  style={{
                    gridTemplateColumns: '36px 38px minmax(0, 1.35fr) minmax(0, 1fr) 54px 132px',
                    gap: 10,
                    padding: '8px 14px',
                    minHeight: 48,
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

                  <ArtworkPlate
                    url={track.artworkUrl}
                    alt={track.albumTitle}
                    size={38}
                    eager={idx < 10}
                    showRegistration={false}
                  />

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
                    className="synapse-artist-track-album"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (track.albumId) openAlbum(track.albumId, track.albumTitle);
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
                      if (track.albumId) schedulePrefetchAlbum(track.albumId);
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = 'var(--ink-secondary)';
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
                    <AddToPlaylistButton track={track} compact />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* DISCOGRAPHY */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
            <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
              Discography
            </h2>

            <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
              {(
                [
                  { id: 'albums', label: `Albums (${artistData.albums.length})` },
                  { id: 'eps', label: `EPs & Singles (${artistData.epsAndSingles.length})` },
                  { id: 'compilations', label: `Compilations (${artistData.compilations.length})` },
                  { id: 'all', label: `All (${allReleases.length})` },
                ] as Array<{ id: DiscogTab; label: string }>
              ).map((tab, idx) => (
                <button
                  key={tab.id}
                  type="button"
                  className={activeTab === tab.id ? 'btn btn--active' : 'btn'}
                  onClick={() => setActiveTab(tab.id)}
                  style={{
                    marginLeft: idx > 0 ? -1 : 0,
                    padding: '6px 12px',
                    fontSize: 11.5,
                    boxShadow: 'none',
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center' }}>
            {(
              [
                { id: 'newest', label: 'Newest' },
                { id: 'oldest', label: 'Oldest' },
                { id: 'alpha', label: 'A–Z' },
              ] as Array<{ id: SortOrder; label: string }>
            ).map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className={sortOrder === s.id ? 'btn btn--active' : 'btn'}
                onClick={() => setSortOrder(s.id)}
                style={{
                  marginLeft: idx > 0 ? -1 : 0,
                  padding: '6px 11px',
                  fontSize: 11.5,
                  boxShadow: 'none',
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        {displayedReleases.length === 0 ? (
          <div className="print-plate" style={{ padding: 26, textAlign: 'center' }}>
            <span style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
              No releases in this category.{' '}
              <button
                type="button"
                onClick={() => setActiveTab('all')}
                style={{ color: 'var(--accent-primary)', textDecoration: 'underline', fontWeight: 700 }}
              >
                Show All ({allReleases.length})
              </button>
            </span>
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
              gap: 14,
            }}
          >
            {displayedReleases.map((album) => {
              const saved = savedAlbumIds.has(album.id) || Boolean(album.isSaved);
              return (
                <AlbumSleeveCard
                  key={album.id}
                  album={album}
                  saved={saved}
                  hideArtist
                  showDualActions
                  onOpen={handleOpenAlbumCard}
                  onPlay={handlePlayAlbumCard}
                  onToggleSave={handleToggleSaveCard}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* RELATED ARTISTS (clean responsive grid below Discography) */}
      {artistData.relatedArtists.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
            Related Artists
          </h2>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
              gap: 10,
            }}
          >
            {artistData.relatedArtists.map((rel: ArtistSummary) => (
              <div
                key={rel.id}
                className="specimen-card"
                onClick={() => openArtist(rel.id, rel.name)}
                onMouseEnter={() => schedulePrefetchArtist(rel.id)}
                onMouseLeave={() => cancelPrefetchArtist(rel.id)}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  padding: 10,
                }}
              >
                <ArtworkPlate url={rel.imageUrl} alt={rel.name} size={48} showRegistration={false} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    className="font-display"
                    style={{
                      fontSize: 14,
                      fontWeight: 700,
                      color: 'var(--ink-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {rel.name}
                  </div>
                  <div className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                    {rel.genres.length > 0
                      ? rel.genres.slice(0, 2).join(' · ')
                      : rel.albumCount != null
                        ? `${rel.albumCount} releases`
                        : providerLabel(rel.provider)}
                  </div>
                </div>
                <ArrowUpRight size={15} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
