import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RefreshCw,
  FolderPlus,
  FileAudio,
  Heart,
  Bookmark,
  Check,
  ListStart,
  ListEnd,
  ArrowUpRight,
} from 'lucide-react';
import type { AlbumSummary, DiscoverPayload, ProviderKind, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate, prewarmArtworkUrls } from '../visual/ArtworkPlate';
import { GlyphDisc, GlyphPlay } from '../visual/SynapseIcons';
import {
  AddToPlaylistButton,
  AlbumSleeveCard,
  PlayingBars,
  QueueButtons,
  formatDuration,
  providerLabel,
  providerTagClass,
  releaseTypeLabel,
} from './_shared';
import { SpotifyHomeShelves } from './SpotifyHomeShelves';
import { PersonalShelves } from './PersonalShelves';
import { ListeningStats } from './ListeningStats';
import { isPrivateMode } from '../../services/personalData';
import { useDesktop } from '../../services/desktop';

type SourceFilter = 'all' | 'local' | 'spotify' | 'netease' | 'deezer';

const SOURCE_FILTERS: Array<{ id: SourceFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'local', label: 'Local' },
  { id: 'spotify', label: 'Spotify' },
  { id: 'netease', label: 'NetEase' },
  { id: 'deezer', label: 'Catalog' },
];

const DISCOVER_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedDiscoverPayload: DiscoverPayload | null = null;
let cachedDiscoverAt = 0;

export const DiscoverView: React.FC = () => {
  const [data, setData] = useState<DiscoverPayload | null>(() => cachedDiscoverPayload);
  const [loading, setLoading] = useState(() => !cachedDiscoverPayload);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [featuredIdx, setFeaturedIdx] = useState(0);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [importingFiles, setImportingFiles] = useState(false);
  const [queueingFeatured, setQueueingFeatured] = useState(false);
  const privateMode = useDesktop(s => s.status?.private ?? isPrivateMode());

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const queueAddTracksNext = usePlayerStore((s) => s.queueAddTracksNext);
  const queueAddTracksEnd = usePlayerStore((s) => s.queueAddTracksEnd);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const savedAlbumIds = usePlayerStore((s) => s.savedAlbumIds);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const refreshLibrary = usePlayerStore((s) => s.refreshLibrary);
  const refreshProviderStatus = usePlayerStore((s) => s.refreshProviderStatus);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openSearch = useNavigationStore((s) => s.openSearch);

  const loadDiscover = useCallback(async (isRefresh = false) => {
    if (isRefresh || cachedDiscoverPayload) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const payload = await bridge.discoverHome();
      cachedDiscoverPayload = payload;
      cachedDiscoverAt = Date.now();
      setData(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!cachedDiscoverPayload) {
      void loadDiscover(false);
    } else if (Date.now() - cachedDiscoverAt > DISCOVER_CACHE_TTL_MS) {
      void loadDiscover(true);
    }
  }, [loadDiscover]);

  const handleQuickAddLocalFolder = async () => {
    try {
      const folder = await bridge.pickFolderDialog();
      if (!folder) return;
      setScanningLocal(true);
      const report = await bridge.addLocalFolder(folder);
      await refreshProviderStatus();
      pushToast(
        'success',
        `Indexed ${report.tracksIndexed} tracks across ${report.albumsIndexed} albums`
      );
      await loadDiscover(true);
    } catch (err) {
      pushToast('error', `Folder scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanningLocal(false);
    }
  };

  const handleQuickAddLocalFiles = async () => {
    try {
      const paths = await bridge.pickLocalFiles();
      if (!paths || paths.length === 0) return;
      setImportingFiles(true);
      const report = await bridge.importLocalPaths(paths, true);
      await Promise.all([refreshProviderStatus(), refreshLibrary()]);
      const count = report.tracksAdded || report.importedTracks.length;
      pushToast(
        'success',
        count > 0
          ? `Imported ${count} ${count === 1 ? 'track' : 'tracks'}`
          : 'Audio files imported'
      );
      await loadDiscover(true);
    } catch (err) {
      pushToast('error', `File import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportingFiles(false);
    }
  };

  const navigateArtist = useCallback(
    (artistId?: string | null, artistName?: string) => {
      if (artistId && artistName) openArtist(artistId, artistName);
      else if (artistName) openSearch(artistName);
    },
    [openArtist, openSearch]
  );

  const handleOpenAlbumCard = useCallback(
    (album: AlbumSummary) => openAlbum(album.id, album.title),
    [openAlbum]
  );
  const handlePlayAlbumCard = useCallback(
    (album: AlbumSummary) => {
      void playAlbum(album.id, 0);
    },
    [playAlbum]
  );
  const handleArtistCardClick = useCallback(
    (album: AlbumSummary) => navigateArtist(album.artistId, album.artistName),
    [navigateArtist]
  );
  const handleToggleSaveCard = useCallback(
    (album: AlbumSummary) => {
      void toggleSaveAlbum(album);
    },
    [toggleSaveAlbum]
  );

  const allAlbums = useMemo<AlbumSummary[]>(() => {
    if (!data) return [];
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
    add(data.featuredAlbums);
    add(data.chartAlbums);
    for (const shelf of data.editorialShelves ?? []) {
      add(shelf.albums);
    }
    add(data.recentLocalAlbums);
    return list;
  }, [data]);

  useEffect(() => {
    if (allAlbums.length === 0) return;
    prewarmArtworkUrls(
      allAlbums.map((a) => a.artworkUrl),
      200,
      16
    );
  }, [allAlbums]);

  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilter, number> = {
      all: allAlbums.length,
      local: 0,
      spotify: 0,
      netease: 0,
      deezer: 0,
    };
    for (const a of allAlbums) {
      if (a.provider in counts) {
        counts[a.provider as Exclude<SourceFilter, 'all'>] += 1;
      }
    }
    return counts;
  }, [allAlbums]);

  const filteredAlbums = useMemo(() => {
    if (sourceFilter === 'all') return allAlbums;
    return allAlbums.filter((a) => a.provider === (sourceFilter as ProviderKind));
  }, [allAlbums, sourceFilter]);

  const filteredTracks = useMemo<Track[]>(() => {
    const tracks = data?.chartTracks ?? [];
    if (sourceFilter === 'all') return tracks;
    return tracks.filter((t) => t.provider === (sourceFilter as ProviderKind));
  }, [data, sourceFilter]);

  const featuredPool = useMemo(() => {
    const pool =
      sourceFilter === 'all'
        ? (data?.featuredAlbums?.length ? data.featuredAlbums : allAlbums)
        : filteredAlbums;
    return pool.slice(0, 4);
  }, [data, sourceFilter, allAlbums, filteredAlbums]);

  useEffect(() => {
    if (featuredIdx >= featuredPool.length) {
      setFeaturedIdx(0);
    }
  }, [featuredIdx, featuredPool.length]);

  const activeFeatured = featuredPool[featuredIdx] ?? featuredPool[0];
  const alternateFeatured = useMemo(
    () =>
      featuredPool
        .map((album, index) => ({ album, index }))
        .filter((entry) => entry.index !== featuredIdx)
        .slice(0, 3),
    [featuredPool, featuredIdx]
  );

  const handleQueueFeatured = async (mode: 'next' | 'end') => {
    if (!activeFeatured || queueingFeatured) return;
    setQueueingFeatured(true);
    try {
      const detail = await bridge.getAlbumDetail(activeFeatured.id);
      if (detail.tracks.length === 0) {
        pushToast('info', `No tracks found for ${activeFeatured.title}`);
        return;
      }
      if (mode === 'next') {
        await queueAddTracksNext(detail.tracks, detail.title);
      } else {
        await queueAddTracksEnd(detail.tracks, detail.title);
      }
    } catch (err) {
      pushToast('error', `Could not queue album: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQueueingFeatured(false);
    }
  };

  if (loading && !data) {
    return (
      <div
        style={{
          padding: '20px 28px 56px',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          maxWidth: 1520,
          margin: '0 auto',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
            Discover
          </div>
          <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            Loading…
          </span>
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1.55fr) minmax(280px, 0.85fr)',
            gap: 16,
          }}
        >
          <div className="print-plate" style={{ height: 232, opacity: 0.55 }} />
          <div className="print-plate" style={{ height: 232, opacity: 0.45 }} />
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
            gap: 14,
          }}
        >
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="print-plate" style={{ height: 256, opacity: 0.45 }} />
          ))}
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div style={{ padding: '44px 28px', maxWidth: 520, margin: '0 auto' }}>
        <div
          className="print-plate print-plate--offset"
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <h2 className="font-display" style={{ fontSize: 22, fontWeight: 800 }}>
            Unable to load Discover
          </h2>
          <p style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>{error}</p>
          <div>
            <button type="button" className="btn btn--primary" onClick={() => void loadDiscover(true)}>
              <RefreshCw size={13} /> Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const featuredSaved = activeFeatured
    ? savedAlbumIds.has(activeFeatured.id) || Boolean(activeFeatured.isSaved)
    : false;

  return (
    <div
      style={{
        padding: '18px 28px 64px',
        display: 'flex',
        flexDirection: 'column',
        gap: 24,
        maxWidth: 1560,
        margin: '0 auto',
      }}
    >
      {/* COMPACT TOP SOURCE FILTER STRIP */}
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          paddingBottom: 12,
          borderBottom: '1px solid var(--border-strong)',
        }}
      >
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
          {SOURCE_FILTERS.map((src, idx) => {
            const active = sourceFilter === src.id;
            const count = sourceCounts[src.id];
            return (
              <button
                key={src.id}
                type="button"
                className={active ? 'btn btn--active' : 'btn'}
                onClick={() => setSourceFilter(src.id)}
                style={{
                  marginLeft: idx > 0 ? -1 : 0,
                  padding: '6px 13px',
                  fontSize: 12,
                  boxShadow: 'none',
                }}
              >
                <span>{src.label}</span>
                <span
                  className="font-mono"
                  style={{
                    fontSize: 10.5,
                    opacity: active ? 0.9 : 0.65,
                  }}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'stretch' }}>
          <button
            type="button"
            className="btn"
            onClick={() => void handleQuickAddLocalFolder()}
            disabled={scanningLocal || importingFiles}
            style={{ padding: '6px 12px', fontSize: 12, borderRight: 'none', boxShadow: 'none' }}
          >
            <FolderPlus size={13} />
            {scanningLocal ? 'Scanning…' : 'Add Folder'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleQuickAddLocalFiles()}
            disabled={scanningLocal || importingFiles}
            style={{ padding: '6px 12px', fontSize: 12, borderRight: 'none', boxShadow: 'none' }}
          >
            <FileAudio size={13} />
            {importingFiles ? 'Importing…' : 'Add Files'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void loadDiscover(true)}
            disabled={refreshing}
            style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none' }}
          >
            <RefreshCw size={13} className={refreshing ? 'led-live' : undefined} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {/* FROM YOUR SPOTIFY: personalized Spotify Home shelves (loads independently).
          Private listening keeps personalized requests on this machine, so it's skipped. */}
      {!privateMode && <SpotifyHomeShelves gap={24} />}

      {/* FROM YOUR OWN SHELVES: local history, saved albums, on-device acoustic index */}
      <PersonalShelves />

      {/* FEATURED ALBUM ROW + 3-ITEM SWITCHER */}
      {activeFeatured && (
        <section
          className={alternateFeatured.length > 0 ? 'synapse-featured-split' : undefined}
          style={{
            display: 'grid',
            gridTemplateColumns:
              alternateFeatured.length > 0
                ? 'minmax(0, 1.55fr) minmax(270px, 0.85fr)'
                : 'minmax(0, 1fr)',
            gap: 16,
            alignItems: 'stretch',
          }}
        >
          {/* Lead Featured Album */}
          <div
            className="print-plate print-plate--offset synapse-featured-card"
            style={{
              padding: 18,
              display: 'grid',
              gridTemplateColumns: '200px minmax(0, 1fr)',
              gap: 22,
              alignItems: 'center',
            }}
          >
            <div
              className="synapse-featured-art"
              onClick={() => openAlbum(activeFeatured.id, activeFeatured.title)}
              style={{ width: 200, height: 200, cursor: 'pointer', flexShrink: 0 }}
            >
              <ArtworkPlate
                url={activeFeatured.artworkUrl}
                alt={activeFeatured.title}
                size={200}
                eager
                showRegistration={false}
                onQuickPlay={(e) => {
                  e.stopPropagation();
                  void playAlbum(activeFeatured.id, 0);
                }}
              />
            </div>

            <div
              key={activeFeatured.id}
              className="synapse-rise-in"
              style={{
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 12,
                minWidth: 0,
                height: '100%',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className={providerTagClass(activeFeatured.provider)} style={{ fontSize: 10, padding: '2px 7px' }}>
                    {providerLabel(activeFeatured.provider)}
                  </span>
                  {activeFeatured.genre && (
                    <span className="stamp-tag" style={{ fontSize: 10, padding: '2px 7px' }}>
                      {activeFeatured.genre}
                    </span>
                  )}
                </div>

                <h1
                  className="font-display"
                  onClick={() => openAlbum(activeFeatured.id, activeFeatured.title)}
                  style={{
                    fontSize: 'clamp(24px, 2.5vw, 34px)',
                    fontWeight: 800,
                    lineHeight: 1.04,
                    color: 'var(--ink-primary)',
                    cursor: 'pointer',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                  }}
                >
                  {activeFeatured.title}
                </h1>

                <button
                  type="button"
                  onClick={() => navigateArtist(activeFeatured.artistId, activeFeatured.artistName)}
                  style={{
                    alignSelf: 'flex-start',
                    fontSize: 15.5,
                    fontWeight: 600,
                    color: 'var(--ink-secondary)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--accent-primary)')}
                  onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--ink-secondary)')}
                >
                  {activeFeatured.artistName}
                  <ArrowUpRight size={14} />
                </button>

                <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }}>
                  {[
                    activeFeatured.releaseYear ? String(activeFeatured.releaseYear) : null,
                    activeFeatured.trackCount ? `${activeFeatured.trackCount} tracks` : releaseTypeLabel(activeFeatured.releaseType),
                    activeFeatured.label ?? null,
                    providerLabel(activeFeatured.provider),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void playAlbum(activeFeatured.id, 0)}
                  style={{ padding: '8px 15px', fontSize: 12, boxShadow: 'none' }}
                >
                  <GlyphPlay size={12} /> Play Album
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={queueingFeatured}
                  onClick={() => void handleQueueFeatured('next')}
                  style={{ marginLeft: -1, padding: '8px 11px', fontSize: 12, boxShadow: 'none' }}
                >
                  <ListStart size={13} /> Play Next
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={queueingFeatured}
                  onClick={() => void handleQueueFeatured('end')}
                  style={{ marginLeft: -1, padding: '8px 11px', fontSize: 12, boxShadow: 'none' }}
                >
                  <ListEnd size={13} /> Queue After
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => openAlbum(activeFeatured.id, activeFeatured.title)}
                  style={{ marginLeft: -1, padding: '8px 11px', fontSize: 12, boxShadow: 'none' }}
                >
                  <GlyphDisc size={13} /> Open Album
                </button>
                <button
                  type="button"
                  className={featuredSaved ? 'btn btn--active' : 'btn'}
                  onClick={() => void toggleSaveAlbum(activeFeatured)}
                  title={featuredSaved ? 'Remove from saved albums' : 'Save album'}
                  style={{ marginLeft: -1, padding: '8px 11px', fontSize: 12, boxShadow: 'none' }}
                >
                  {featuredSaved ? <Check size={13} /> : <Bookmark size={13} />}
                  {featuredSaved ? 'Saved' : 'Save'}
                </button>
              </div>
            </div>
          </div>

          {/* 3-Item Alternate Featured Switcher */}
          {alternateFeatured.length > 0 && (
            <div
              className="print-plate synapse-featured-alternates"
              style={{
                border: '1px solid var(--border-strong)',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              {alternateFeatured.map(({ album, index }, rowIdx) => (
                <div
                  key={album.id}
                  onClick={() => setFeaturedIdx(index)}
                  style={{
                    flex: 1,
                    display: 'grid',
                    gridTemplateColumns: '52px minmax(0, 1fr) auto',
                    alignItems: 'center',
                    gap: 12,
                    padding: '10px 12px',
                    cursor: 'pointer',
                    borderBottom:
                      rowIdx < alternateFeatured.length - 1
                        ? '1px solid var(--border-hairline)'
                        : 'none',
                    transition: 'background 100ms ease',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                >
                  <ArtworkPlate
                    url={album.artworkUrl}
                    alt={album.title}
                    size={52}
                    eager
                    showRegistration={false}
                  />
                  <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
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
                      {album.title}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--ink-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {album.artistName}
                    </div>
                    <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                      {[album.releaseYear ? String(album.releaseYear) : null, providerLabel(album.provider)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 4 }} onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="btn--icon"
                      title={`Play ${album.title}`}
                      aria-label={`Play ${album.title}`}
                      onClick={() => void playAlbum(album.id, 0)}
                      style={{ width: 28, height: 28 }}
                    >
                      <GlyphPlay size={11} />
                    </button>
                    <button
                      type="button"
                      className="btn--icon"
                      title={`Open ${album.title}`}
                      aria-label={`Open ${album.title}`}
                      onClick={() => openAlbum(album.id, album.title)}
                      style={{ width: 28, height: 28 }}
                    >
                      <ArrowUpRight size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* DENSE ALBUM WALL / RECORD SHELF */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
          <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
            Albums{' '}
            <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
              ({filteredAlbums.length})
            </span>
          </h2>
        </div>

        {filteredAlbums.length === 0 ? (
          <div
            className="print-plate"
            style={{
              padding: 28,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 12,
            }}
          >
            <span style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
              No albums available for {SOURCE_FILTERS.find((s) => s.id === sourceFilter)?.label}.
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              {sourceFilter === 'local' && (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void handleQuickAddLocalFolder()}
                  disabled={scanningLocal}
                >
                  <FolderPlus size={13} /> Add Local Folder
                </button>
              )}
              <button type="button" className="btn" onClick={() => setSourceFilter('all')}>
                Show All
              </button>
            </div>
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
              gap: 14,
            }}
          >
            {filteredAlbums.map((album) => {
              const saved = savedAlbumIds.has(album.id) || Boolean(album.isSaved);
              return (
                <AlbumSleeveCard
                  key={album.id}
                  album={album}
                  saved={saved}
                  showProvider
                  onOpen={handleOpenAlbumCard}
                  onPlay={handlePlayAlbumCard}
                  onArtistClick={handleArtistCardClick}
                  onToggleSave={handleToggleSaveCard}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* COMPACT TRACKS SECTION */}
      {filteredTracks.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
            Tracks{' '}
            <span className="font-mono" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink-muted)' }}>
              ({filteredTracks.length})
            </span>
          </h2>

          <div
            className="print-plate"
            style={{
              border: '1px solid var(--border-strong)',
              overflow: 'visible',
            }}
          >
            {filteredTracks.map((track: Track, idx: number) => {
              const isCurrent = currentTrackId === track.id;
              const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
              return (
                <div
                  key={track.id}
                  className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                  onClick={() => void playTrack(track, filteredTracks, idx)}
                  style={{
                    gridTemplateColumns:
                      '36px 38px minmax(140px, 1.35fr) minmax(110px, 1fr) minmax(110px, 1fr) 64px 54px 156px',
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
                    onClick={(e) => {
                      e.stopPropagation();
                      navigateArtist(track.artistId, track.artistName);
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
                    onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--accent-primary)')}
                    onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--ink-muted)')}
                  >
                    {track.albumTitle}
                  </button>

                  <div style={{ display: 'flex', justifyContent: 'center' }}>
                    <span
                      className={providerTagClass(track.provider)}
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, padding: '2px 5px' }}
                    >
                      {providerLabel(track.provider)}
                    </span>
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
                      onClick={() => void playTrack(track, filteredTracks, idx)}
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
        </section>
      )}

      {/* LISTENING LEDGER: stats, monthly recap, classified play history */}
      <ListeningStats />
    </div>
  );
};
