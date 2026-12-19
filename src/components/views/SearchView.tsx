import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Heart,
  ArrowUpRight,
  ListMusic,
} from 'lucide-react';
import type {
  AlbumSummary,
  ArtistSummary,
  DiscoverPayload,
  Playlist,
  ProviderKind,
  SearchResults,
  Track,
} from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { GlyphPlay } from '../visual/SynapseIcons';
import { pathSourceTag, pathTagClass, rowAudioInfo, usePlaybackPath } from '../chrome/PlaybackPath';
import { UnifiedAlbumCard } from './editions/UnifiedAlbumCard';
import { useAlbumGroups } from './editions/useEditions';
import type { AlbumGroup } from './editions/editionModel';
import {
  AddToPlaylistButton,
  PlayingBars,
  QueueButtons,
  formatCompactNumber,
  formatDuration,
  providerLabel,
  providerTagClass,
} from './_shared';

type ProviderFilter = 'all' | 'local' | 'spotify' | 'netease' | 'deezer';

const SOURCE_FILTERS: Array<{ id: ProviderFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'local', label: 'Local' },
  { id: 'spotify', label: 'Spotify' },
  { id: 'netease', label: 'NetEase' },
  { id: 'deezer', label: 'Catalog' },
];

const QUICK_CHIPS = [
  'Aphex Twin',
  'Boards of Canada',
  'Nujabes',
  'Broadcast',
  'Autechre',
  'Burial',
  'Four Tet',
  'IDM',
  'Ambient',
  'Jazz',
];

export interface SearchViewProps {
  initialQuery?: string;
}

export const SearchView: React.FC<SearchViewProps> = ({ initialQuery = '' }) => {
  const [query, setQuery] = useState(initialQuery);
  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [results, setResults] = useState<SearchResults | null>(null);
  const [browseData, setBrowseData] = useState<DiscoverPayload | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recentQueries, setRecentQueries] = useState<string[]>([]);

  const reqSeqRef = useRef(0);
  const lastExecutedKeyRef = useRef<string | null>(null);
  const albumsSectionRef = useRef<HTMLElement | null>(null);
  const artistsSectionRef = useRef<HTMLElement | null>(null);
  const tracksSectionRef = useRef<HTMLElement | null>(null);
  const playlistsSectionRef = useRef<HTMLElement | null>(null);

  const scrollToSection = (ref: React.RefObject<HTMLElement | null>) => {
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const savedAlbumIds = usePlayerStore((s) => s.savedAlbumIds);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const activePath = usePlaybackPath();
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);
  const openSearch = useNavigationStore((s) => s.openSearch);

  useEffect(() => {
    setQuery(initialQuery ?? '');
  }, [initialQuery]);

  const hasQuery = query.trim().length > 0;
  // Only fetch idle browse data when query is empty and browseData isn't already loaded
  useEffect(() => {
    if (hasQuery || browseData) {
      setBrowseLoading(false);
      return;
    }
    let active = true;
    setBrowseLoading(true);
    void bridge
      .discoverHome()
      .then((payload) => {
        if (active) setBrowseData(payload);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setBrowseLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hasQuery, browseData]);

  const executeSearch = useCallback(async (q: string, prov: ProviderFilter) => {
    const trimmed = q.trim();
    if (!trimmed) {
      lastExecutedKeyRef.current = null;
      setResults(null);
      setError(null);
      setLoading(false);
      return;
    }

    lastExecutedKeyRef.current = `${prov}:${trimmed}`;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.searchCatalog(trimmed, prov === 'all' ? null : prov);
      if (seq !== reqSeqRef.current) return;
      setResults(res);
      setRecentQueries((prev) => [trimmed, ...prev.filter((item) => item !== trimmed)].slice(0, 5));
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      lastExecutedKeyRef.current = null;
      setResults(null);
      setLoading(false);
      return;
    }
    if (lastExecutedKeyRef.current === `${provider}:${trimmed}`) return;
    const timer = setTimeout(() => {
      void executeSearch(trimmed, provider);
    }, 240);
    return () => clearTimeout(timer);
  }, [query, provider, executeSearch]);

  const applyQuickQuery = (q: string) => {
    setQuery(q);
    openSearch(q);
    void executeSearch(q, provider);
  };

  const browseAlbums = useMemo<AlbumSummary[]>(() => {
    if (!browseData) return [];
    const seen = new Set<string>();
    const list: AlbumSummary[] = [];
    const add = (items: AlbumSummary[] | undefined) => {
      if (!items) return;
      for (const a of items) {
        if (!seen.has(a.id)) {
          seen.add(a.id);
          list.push(a);
        }
      }
    };
    add(browseData.featuredAlbums);
    add(browseData.chartAlbums);
    for (const shelf of browseData.editorialShelves ?? []) {
      add(shelf.albums);
    }
    add(browseData.recentLocalAlbums);
    if (provider === 'all') return list;
    return list.filter((a) => a.provider === (provider as ProviderKind));
  }, [browseData, provider]);

  const browseArtists = useMemo<
    Array<{
      id: string | null;
      name: string;
      imageUrl?: string | null;
      genre?: string | null;
      provider: ProviderKind;
      albumCount: number;
    }>
  >(() => {
    const map = new Map<
      string,
      {
        id: string | null;
        name: string;
        imageUrl?: string | null;
        genre?: string | null;
        provider: ProviderKind;
        albumCount: number;
      }
    >();
    for (const alb of browseAlbums) {
      const key = alb.artistId ?? alb.artistName.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.albumCount += 1;
      } else {
        map.set(key, {
          id: alb.artistId ?? null,
          name: alb.artistName,
          imageUrl: alb.artworkUrl,
          genre: alb.genre,
          provider: alb.provider,
          albumCount: 1,
        });
      }
    }
    return Array.from(map.values());
  }, [browseAlbums]);

  // Unified albums: one card per work across providers (editions picked on the album page).
  const browseGroups = useAlbumGroups(browseAlbums);
  const resultAlbums = useMemo(() => results?.albums ?? [], [results]);
  const resultGroups = useAlbumGroups(resultAlbums);

  const renderAlbumGroup = (group: AlbumGroup, dual: boolean) => {
    const album = group.primary.album;
    const saved = savedAlbumIds.has(album.id) || Boolean(album.isSaved);
    return (
      <UnifiedAlbumCard
        key={group.key + album.id}
        group={group}
        saved={saved}
        showDualActions={dual}
        showProvider
        onOpen={() => openAlbum(album.id, album.title)}
        onPlay={() => void playAlbum(album.id, 0)}
        onArtistClick={() => {
          if (album.artistId) openArtist(album.artistId, album.artistName);
          else applyQuickQuery(album.artistName);
        }}
        onToggleSave={() => void toggleSaveAlbum(album)}
      />
    );
  };

  const browseTracks = useMemo<Track[]>(() => {
    const list = browseData?.chartTracks ?? [];
    if (provider === 'all') return list;
    return list.filter((t) => t.provider === (provider as ProviderKind));
  }, [browseData, provider]);

  const chipsToShow = useMemo(() => {
    const merged = [...recentQueries, ...QUICK_CHIPS];
    return Array.from(new Set(merged)).slice(0, 10);
  }, [recentQueries]);

  const totalHits =
    (results?.albums.length ?? 0) +
    (results?.artists.length ?? 0) +
    (results?.tracks.length ?? 0) +
    (results?.playlists.length ?? 0);

  const renderTrackTable = (tracks: Track[]) => (
    <div
      className="print-plate"
      style={{ border: '1px solid var(--border-strong)', overflow: 'visible' }}
    >
      {tracks.map((track: Track, idx: number) => {
        const isCurrent = currentTrack?.id === track.id;
        const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
        const rowPath = isCurrent ? activePath : null;
        const audio = rowAudioInfo(track, rowPath);
        return (
          <div
            key={track.id}
            className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
            onClick={() => void playTrack(track, tracks, idx)}
            style={{
              gridTemplateColumns:
                '36px 38px minmax(150px, 1.35fr) minmax(110px, 1fr) minmax(110px, 1fr) 64px 54px 156px',
              gap: 10,
              padding: '8px 14px',
              minHeight: 48,
              cursor: 'pointer',
            }}
          >
            <div
              className="font-mono"
              style={{
                fontSize: 11.5,
                textAlign: 'center',
                color: isCurrent ? 'var(--accent-primary)' : 'var(--ink-muted)',
              }}
            >
              {isCurrent && isPlaying ? <PlayingBars /> : idx + 1}
            </div>

            <ArtworkPlate
              url={track.artworkUrl}
              alt={track.albumTitle}
              size={38}
              showRegistration={false}
            />

            <div style={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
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

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (track.artistId) openArtist(track.artistId, track.artistName);
                else applyQuickQuery(track.artistName);
              }}
              style={{
                textAlign: 'left',
                fontSize: 12.5,
                color: 'var(--ink-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--accent-primary)')}
              onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--ink-secondary)')}
            >
              {track.artistName}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (track.albumId) openAlbum(track.albumId, track.albumTitle);
                else applyQuickQuery(track.albumTitle);
              }}
              style={{
                textAlign: 'left',
                fontSize: 12.5,
                color: 'var(--ink-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--accent-primary)')}
              onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--ink-muted)')}
            >
              {track.albumTitle}
            </button>

            <div style={{ display: 'flex', justifyContent: 'center' }}>
              {rowPath ? (
                <span
                  className={pathTagClass(rowPath.source)}
                  title={`Playing via ${audio.format?.label ?? pathSourceTag(rowPath.source)}`}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, padding: '2px 5px' }}
                >
                  {pathSourceTag(rowPath.source)}
                </span>
              ) : (
                <span
                  className={providerTagClass(track.provider)}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, padding: '2px 5px' }}
                >
                  {providerLabel(track.provider)}
                </span>
              )}
            </div>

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
              <button
                type="button"
                className="btn--icon"
                title="Play track"
                aria-label={`Play ${track.title}`}
                onClick={() => void playTrack(track, tracks, idx)}
                style={{ width: 26, height: 26 }}
              >
                <GlyphPlay size={11} />
              </button>
              <QueueButtons track={track} size={26} />
              <button
                type="button"
                className="btn--icon"
                title={isFav ? 'Remove from liked tracks' : 'Like track'}
                aria-label={isFav ? `Unlike ${track.title}` : `Like ${track.title}`}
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
  );

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 22,
        maxWidth: 1560,
        margin: '0 auto',
      }}
    >
      {/* SOURCE FILTERS + QUICK CHIPS (Single Top-Bar Search Input — No Duplicate Bar!) */}
      <section
        className="print-plate"
        style={{
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
          {SOURCE_FILTERS.map((tab, idx) => (
            <button
              key={tab.id}
              type="button"
              className={provider === tab.id ? 'btn btn--active' : 'btn'}
              onClick={() => setProvider(tab.id)}
              style={{
                marginLeft: idx > 0 ? -1 : 0,
                padding: '5px 12px',
                fontSize: 11.5,
                boxShadow: 'none',
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
          {chipsToShow.map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => applyQuickQuery(chip)}
              className="btn btn--ghost"
              style={{
                padding: '4px 9px',
                fontSize: 11,
                fontFamily: 'var(--font-mono)',
                fontWeight: 500,
                border: '1px solid var(--border-hairline)',
                background: 'var(--bg-elevated)',
              }}
            >
              {chip}
            </button>
          ))}
        </div>
      </section>

      {/* ERROR STATE */}
      {error && (
        <div
          className="print-plate"
          style={{
            padding: 14,
            borderColor: 'var(--accent-danger)',
            color: 'var(--accent-danger)',
            fontSize: 13,
          }}
        >
          Search error: {error}
        </div>
      )}

      {/* IDLE CATALOG BROWSER: REAL MUSIC IMMEDIATELY FROM bridge.discoverHome() */}
      {!query.trim() && (
        <>
          {browseLoading && !browseData ? (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
                gap: 14,
              }}
            >
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="print-plate" style={{ height: 248, opacity: 0.45 }} />
              ))}
            </div>
          ) : (
            <>
              {/* Albums Grid */}
              <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                  Albums{' '}
                  <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                    ({browseGroups.length})
                  </span>
                </h2>

                {browseAlbums.length === 0 ? (
                  <div className="print-plate" style={{ padding: 22, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                      No albums in {SOURCE_FILTERS.find((s) => s.id === provider)?.label}.
                    </span>
                    <button type="button" className="btn" onClick={() => setProvider('all')}>
                      Show All
                    </button>
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
                      gap: 14,
                    }}
                  >
                    {browseGroups.map((group) => renderAlbumGroup(group, false))}
                  </div>
                )}
              </section>

              {/* Artists Row */}
              {browseArtists.length > 0 && (
                <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                    Artists{' '}
                    <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                      ({browseArtists.length})
                    </span>
                  </h2>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
                      gap: 10,
                    }}
                  >
                    {browseArtists.map((artist) => (
                      <div
                        key={artist.id ?? artist.name}
                        className="specimen-card"
                        onClick={() => {
                          if (artist.id) openArtist(artist.id, artist.name);
                          else applyQuickQuery(artist.name);
                        }}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 12,
                          padding: 10,
                        }}
                      >
                        <ArtworkPlate
                          url={artist.imageUrl}
                          alt={artist.name}
                          size={50}
                          showRegistration={false}
                        />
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
                            {artist.name}
                          </div>
                          <div
                            className="font-mono"
                            style={{
                              fontSize: 11,
                              color: 'var(--ink-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              marginTop: 2,
                            }}
                          >
                            {artist.genre ?? `${artist.albumCount} ${artist.albumCount === 1 ? 'album' : 'albums'}`}
                          </div>
                        </div>
                        <ArrowUpRight size={15} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Tracks Table */}
              {browseTracks.length > 0 && (
                <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                    Tracks{' '}
                    <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                      ({browseTracks.length})
                    </span>
                  </h2>
                  {renderTrackTable(browseTracks)}
                </section>
              )}
            </>
          )}
        </>
      )}

      {/* ACTIVE SEARCH RESULTS */}
      {query.trim() && results && (
        <>
          {/* Section Jump Strip */}
          <div
            className="print-plate"
            style={{
              border: '1px solid var(--border-strong)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 14px',
            }}
          >
            <div style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
              <strong style={{ color: 'var(--ink-primary)' }}>“{results.query}”</strong> ·{' '}
              <span className="font-mono" style={{ color: 'var(--accent-primary)' }}>
                {totalHits}
              </span>{' '}
              matches
            </div>

            <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
              {[
                { label: 'Albums', count: resultGroups.length, ref: albumsSectionRef },
                { label: 'Artists', count: results.artists.length, ref: artistsSectionRef },
                { label: 'Tracks', count: results.tracks.length, ref: tracksSectionRef },
                { label: 'Playlists', count: results.playlists.length, ref: playlistsSectionRef },
              ].map((sec, idx) => {
                const enabled = sec.count > 0;
                return (
                  <button
                    key={sec.label}
                    type="button"
                    disabled={!enabled}
                    onClick={() => scrollToSection(sec.ref)}
                    className="btn"
                    style={{
                      marginLeft: idx > 0 ? -1 : 0,
                      padding: '5px 11px',
                      fontSize: 11.5,
                      opacity: enabled ? 1 : 0.38,
                      cursor: enabled ? 'pointer' : 'default',
                      boxShadow: 'none',
                    }}
                  >
                    {sec.label} ({sec.count})
                  </button>
                );
              })}
            </div>
          </div>

          {totalHits === 0 && !loading && (
            <div
              className="print-plate"
              style={{
                padding: 36,
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <div className="font-display" style={{ fontSize: 20, fontWeight: 800 }}>
                No matches for “{results.query}”
              </div>
              {provider !== 'all' && (
                <button type="button" className="btn btn--primary" onClick={() => setProvider('all')}>
                  Search All Sources
                </button>
              )}
            </div>
          )}

          {/* 1. ALBUMS */}
          {results.albums.length > 0 && (
            <section
              ref={albumsSectionRef}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, scrollMarginTop: 18 }}
            >
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                Albums{' '}
                <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                  ({resultGroups.length})
                </span>
              </h2>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
                  gap: 14,
                }}
              >
                {resultGroups.map((group) => renderAlbumGroup(group, true))}
              </div>
            </section>
          )}

          {/* 2. ARTISTS */}
          {results.artists.length > 0 && (
            <section
              ref={artistsSectionRef}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, scrollMarginTop: 18 }}
            >
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                Artists{' '}
                <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                  ({results.artists.length})
                </span>
              </h2>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))',
                  gap: 10,
                }}
              >
                {results.artists.map((artist: ArtistSummary) => (
                  <div
                    key={artist.id}
                    className="specimen-card"
                    onClick={() => openArtist(artist.id, artist.name)}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 12,
                      padding: 10,
                    }}
                  >
                    <ArtworkPlate url={artist.imageUrl} alt={artist.name} size={60} showRegistration={false} />
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <div
                        className="font-display"
                        style={{
                          fontSize: 15,
                          fontWeight: 700,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {artist.name}
                      </div>
                      <div className="font-mono" style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                        {[
                          artist.followers != null ? `${formatCompactNumber(artist.followers)} followers` : null,
                          artist.albumCount != null ? `${artist.albumCount} releases` : null,
                          artist.genres.length > 0 ? artist.genres.slice(0, 2).join(', ') : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'Artist'}
                      </div>
                      <span
                        className={providerTagClass(artist.provider)}
                        style={{
                          alignSelf: 'flex-start',
                          fontFamily: 'var(--font-mono)',
                          fontSize: 9.5,
                          padding: '2px 5px',
                          marginTop: 2,
                        }}
                      >
                        {providerLabel(artist.provider)}
                      </span>
                    </div>
                    <ArrowUpRight size={15} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 3. TRACKS */}
          {results.tracks.length > 0 && (
            <section
              ref={tracksSectionRef}
              style={{ display: 'flex', flexDirection: 'column', gap: 10, scrollMarginTop: 18 }}
            >
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                Tracks{' '}
                <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                  ({results.tracks.length})
                </span>
              </h2>
              {renderTrackTable(results.tracks)}
            </section>
          )}

          {/* 4. PLAYLISTS */}
          {results.playlists.length > 0 && (
            <section
              ref={playlistsSectionRef}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, scrollMarginTop: 18 }}
            >
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                Playlists{' '}
                <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
                  ({results.playlists.length})
                </span>
              </h2>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
                  gap: 10,
                }}
              >
                {results.playlists.map((pl: Playlist) => (
                  <div
                    key={pl.id}
                    className="specimen-card"
                    onClick={() => openPlaylist(pl.id, pl.name)}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 12,
                      padding: 10,
                    }}
                  >
                    <div
                      style={{
                        width: 50,
                        height: 50,
                        border: '1px solid var(--border-hairline)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: 'var(--bg-elevated)',
                        flexShrink: 0,
                      }}
                    >
                      {pl.artworkUrl ? (
                        <ArtworkPlate url={pl.artworkUrl} alt={pl.name} size={50} showRegistration={false} />
                      ) : (
                        <ListMusic size={20} style={{ color: 'var(--accent-primary)' }} />
                      )}
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        className="font-display"
                        style={{
                          fontSize: 14.5,
                          fontWeight: 700,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {pl.name}
                      </div>
                      <div className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                        {pl.trackCount} tracks · {providerLabel(pl.provider)}
                      </div>
                    </div>
                    <ArrowUpRight size={15} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
