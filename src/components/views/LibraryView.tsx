import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Shuffle,
  Trash2,
  FolderPlus,
  FolderOpen,
  FileAudio,
  RefreshCw,
  Folder,
  Heart,
  ListMusic,
  Plus,
  Clock,
  Disc3,
  BookmarkCheck,
  Search,
  HardDrive,
} from 'lucide-react';
import type {
  AlbumSummary,
  DetectedMusicFolder,
  HistoryEntry,
  Playlist,
  ScanReport,
  Track,
} from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { isMac } from '../../services/platform';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate, prewarmArtworkUrls } from '../visual/ArtworkPlate';
import {
  AddToPlaylistButton,
  PlayingBars,
  QueueButtons,
  formatDuration,
  formatRelativeTime,
  shuffleArray,
} from './_shared';
import { UnifiedAlbumCard } from './editions/UnifiedAlbumCard';
import type { AlbumGroup } from './editions/editionModel';
import { LibraryTools } from './LibraryTools';
import { useAlbumGroups } from './editions/useEditions';
import { VirtualGrid, VirtualList } from '../common/VirtualWindow';

export type LibraryTab = 'albums' | 'tracks' | 'playlists' | 'local' | 'history';

export interface LibraryViewProps {
  initialTab?: LibraryTab;
  isActive?: boolean;
  onTabChange?: (tab: LibraryTab) => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  initialTab = 'albums',
  isActive = true,
  onTabChange,
}) => {
  const [tab, setTab] = useState<LibraryTab>(initialTab);
  const [albumFilter, setAlbumFilter] = useState('');
  const [trackFilter, setTrackFilter] = useState('');
  const [localFilter, setLocalFilter] = useState('');

  const [localAlbums, setLocalAlbums] = useState<AlbumSummary[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [detectedFolders, setDetectedFolders] = useState<DetectedMusicFolder[]>([]);
  const [importingFiles, setImportingFiles] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [syncingSpotify, setSyncingSpotify] = useState(false);
  const [lastScanReport, setLastScanReport] = useState<ScanReport | null>(null);

  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [plName, setPlName] = useState('');
  const [plDesc, setPlDesc] = useState('');
  const [creatingPl, setCreatingPl] = useState(false);

  const [confirmDeletePlId, setConfirmDeletePlId] = useState<string | null>(null);
  const [confirmRemoveFolder, setConfirmRemoveFolder] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmDeletePlId) return;
    const t = window.setTimeout(() => setConfirmDeletePlId(null), 4000);
    return () => window.clearTimeout(t);
  }, [confirmDeletePlId]);

  useEffect(() => {
    if (!confirmRemoveFolder) return;
    const t = window.setTimeout(() => setConfirmRemoveFolder(null), 4000);
    return () => window.clearTimeout(t);
  }, [confirmRemoveFolder]);

  const savedAlbums = usePlayerStore((s) => s.savedAlbums);
  const favoriteTracks = usePlayerStore((s) => s.favoriteTracks);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const playlists = usePlayerStore((s) => s.playlists);
  const providerStatus = usePlayerStore((s) => s.providerStatus);
  // Guard high-frequency live state while LibraryView is hidden via display:none in App.tsx
  const scanProgress = usePlayerStore((s) => (isActive ? s.scanProgress : null));
  const currentTrackId = usePlayerStore((s) => (isActive ? (s.currentTrack?.id ?? null) : null));
  const isPlaying = usePlayerStore((s) => (isActive ? s.isPlaying : false));

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);
  const createPlaylist = usePlayerStore((s) => s.createPlaylist);
  const deletePlaylist = usePlayerStore((s) => s.deletePlaylist);
  const refreshLibrary = usePlayerStore((s) => s.refreshLibrary);
  const refreshProviderStatus = usePlayerStore((s) => s.refreshProviderStatus);
  const syncSpotifyLibrary = usePlayerStore((s) => s.syncSpotifyLibrary);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);
  const openSearch = useNavigationStore((s) => s.openSearch);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const state = usePlayerStore.getState();
    if (state.savedAlbums.length === 0 && state.playlists.length === 0) {
      void refreshLibrary();
    }
    if (!state.providerStatus) {
      void refreshProviderStatus();
    }
  }, [refreshLibrary, refreshProviderStatus]);

  useEffect(() => {
    if (savedAlbums.length === 0) return;
    prewarmArtworkUrls(
      savedAlbums.map((a) => a.artworkUrl),
      200,
      48
    );
  }, [savedAlbums]);

  useEffect(() => {
    if (playlists.length === 0) return;
    prewarmArtworkUrls(
      playlists.map((p) => p.artworkUrl),
      200,
      16
    );
  }, [playlists]);

  const handleSelectTab = useCallback(
    (nextTab: LibraryTab) => {
      setTab(nextTab);
      onTabChange?.(nextTab);
    },
    [onTabChange]
  );

  const loadLocalAlbums = useCallback(async () => {
    setLocalLoading(true);
    try {
      const list = await bridge.getLocalAlbums();
      setLocalAlbums(list);
    } catch (err) {
      pushToast('error', `Failed to load local albums: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLocalLoading(false);
    }
  }, [pushToast]);

  const loadDetectedFolders = useCallback(async () => {
    try {
      const detected = await bridge.detectMusicFolders();
      setDetectedFolders(detected);
    } catch {
      // Ignore if auto-detection is unavailable
    }
  }, []);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const entries = await bridge.getListeningHistory(120);
      setHistory(entries);
    } catch (err) {
      pushToast('error', `Failed to load history: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setHistoryLoading(false);
    }
  }, [pushToast]);

  const localTrackCount = providerStatus?.localTrackCount;
  const localFoldersLen = providerStatus?.localFolders.length;
  useEffect(() => {
    if (!isActive) return;
    if (tab === 'local') {
      void loadLocalAlbums();
      void loadDetectedFolders();
    } else if (tab === 'history') {
      void loadHistory();
    }
  }, [isActive, tab, localTrackCount, localFoldersLen, loadLocalAlbums, loadDetectedFolders, loadHistory]);

  const deferredAlbumFilter = useDeferredValue(albumFilter);
  const deferredTrackFilter = useDeferredValue(trackFilter);
  const deferredLocalFilter = useDeferredValue(localFilter);

  const filteredSavedAlbums = useMemo(() => {
    const q = deferredAlbumFilter.trim().toLowerCase();
    if (!q) return savedAlbums;
    return savedAlbums.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.artistName.toLowerCase().includes(q) ||
        (a.genre ?? '').toLowerCase().includes(q) ||
        (a.label ?? '').toLowerCase().includes(q)
    );
  }, [savedAlbums, deferredAlbumFilter]);

  const filteredLikedTracks = useMemo(() => {
    const q = deferredTrackFilter.trim().toLowerCase();
    if (!q) return favoriteTracks;
    return favoriteTracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.artistName.toLowerCase().includes(q) ||
        t.albumTitle.toLowerCase().includes(q)
    );
  }, [favoriteTracks, deferredTrackFilter]);

  const filteredLocalAlbums = useMemo(() => {
    const q = deferredLocalFilter.trim().toLowerCase();
    if (!q) return localAlbums;
    return localAlbums.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.artistName.toLowerCase().includes(q) ||
        (a.genre ?? '').toLowerCase().includes(q)
    );
  }, [localAlbums, deferredLocalFilter]);

  const historyTracks = useMemo(() => history.map((h) => h.track), [history]);

  // Unified albums: local copies join saved works as editions (never as extra cards).
  const localPeekedRef = useRef(false);
  useEffect(() => {
    if (!isActive || tab !== 'albums' || localPeekedRef.current || savedAlbums.length === 0) return;
    localPeekedRef.current = true;
    void bridge
      .getLocalAlbums()
      .then((list) => setLocalAlbums((prev) => (prev.length ? prev : list)))
      .catch(() => {
        /* local index unavailable: saved works just show catalog editions */
      });
  }, [isActive, tab, savedAlbums.length]);
  const savedGroups = useAlbumGroups(filteredSavedAlbums, localAlbums);
  const localGroups = useAlbumGroups(filteredLocalAlbums);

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
    (album: AlbumSummary) => {
      if (album.artistId) openArtist(album.artistId, album.artistName);
      else openSearch(album.artistName);
    },
    [openArtist, openSearch]
  );
  const savedAlbumIdSet = usePlayerStore((s) => s.savedAlbumIds);
  const handleRemoveSavedCard = useCallback(
    (album: AlbumSummary) => {
      void toggleSaveAlbum(album);
    },
    [toggleSaveAlbum]
  );
  const handleRemoveSavedGroup = useCallback(
    (group: AlbumGroup) => {
      // A grouped card may display a local copy. Only remove a single saved edition.
      const saved = group.editions.filter((e) => savedAlbumIdSet.has(e.album.id));
      const selected = saved.find((e) => e.album.id === group.primary.album.id);
      if (selected) handleRemoveSavedCard(selected.album);
      else if (saved.length === 1) handleRemoveSavedCard(saved[0].album);
      else handleOpenAlbumCard(group.primary.album);
    },
    [savedAlbumIdSet, handleRemoveSavedCard, handleOpenAlbumCard]
  );

  const handleAddMusicFolder = async () => {
    try {
      const path = await bridge.pickFolderDialog();
      if (!path) return;
      setScanning(true);
      const report = await bridge.addLocalFolder(path);
      setLastScanReport(report);
      await Promise.all([refreshProviderStatus(), loadLocalAlbums(), loadDetectedFolders()]);
      pushToast(
        'success',
        `Indexed ${report.tracksIndexed} tracks across ${report.albumsIndexed} albums (${(report.durationMs / 1000).toFixed(1)}s)`
      );
    } catch (err) {
      pushToast('error', `Folder scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const handleAddAudioFiles = async () => {
    try {
      const paths = await bridge.pickLocalFiles();
      if (!paths || paths.length === 0) return;
      setImportingFiles(true);
      const report = await bridge.importLocalPaths(paths, true);
      await Promise.all([
        refreshProviderStatus(),
        refreshLibrary(),
        loadLocalAlbums(),
        loadDetectedFolders(),
      ]);
      const count = report.tracksAdded || report.importedTracks.length;
      pushToast(
        'success',
        count > 0
          ? `Imported ${count} ${count === 1 ? 'track' : 'tracks'}`
          : 'Audio files imported'
      );
    } catch (err) {
      pushToast('error', `File import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportingFiles(false);
    }
  };

  const handleScanDetectedFolder = async (folder: DetectedMusicFolder) => {
    setScanning(true);
    try {
      const report = await bridge.addLocalFolder(folder.path);
      setLastScanReport(report);
      await Promise.all([refreshProviderStatus(), loadLocalAlbums(), loadDetectedFolders()]);
      pushToast(
        'success',
        `Indexed ${report.tracksIndexed} tracks from ${folder.label} (${(report.durationMs / 1000).toFixed(1)}s)`
      );
    } catch (err) {
      pushToast('error', `Folder scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const handleRevealFolder = async (folderPath: string) => {
    try {
      await bridge.revealInExplorer(folderPath);
    } catch (err) {
      pushToast('error', `Could not open folder: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRescanAll = async () => {
    setScanning(true);
    try {
      const report = await bridge.rescanLocalLibrary();
      setLastScanReport(report);
      await Promise.all([refreshProviderStatus(), loadLocalAlbums(), loadDetectedFolders()]);
      pushToast(
        'success',
        `Rescan complete: ${report.tracksIndexed} tracks · ${report.albumsIndexed} albums`
      );
    } catch (err) {
      pushToast('error', `Rescan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const handleRemoveFolder = async (folderPath: string) => {
    try {
      await bridge.removeLocalFolder(folderPath);
      await Promise.all([refreshProviderStatus(), loadLocalAlbums(), loadDetectedFolders()]);
      pushToast('info', `Removed folder: ${folderPath}`);
    } catch (err) {
      pushToast('error', `Remove failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = plName.trim();
    if (!name) return;
    setCreatingPl(true);
    try {
      await createPlaylist(name, plDesc.trim() || undefined);
      setPlName('');
      setPlDesc('');
    } finally {
      setCreatingPl(false);
    }
  };

  const handleSyncSpotify = async () => {
    if (syncingSpotify) return;
    setSyncingSpotify(true);
    try {
      await syncSpotifyLibrary();
    } finally {
      setSyncingSpotify(false);
    }
  };

  const handlePlayPlaylist = async (e: React.MouseEvent, pl: Playlist) => {
    e.stopPropagation();
    try {
      const detail = await bridge.getPlaylistDetail(pl.id);
      const tracks = detail.tracks ?? [];
      if (tracks.length === 0) {
        pushToast('info', `Playlist "${pl.name}" has no tracks yet`);
        return;
      }
      await playTrack(tracks[0], tracks, 0);
    } catch (err) {
      pushToast('error', `Could not play playlist: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const localFolders = providerStatus?.localFolders ?? [];
  const suggestedFolders = detectedFolders.filter((f) => !f.alreadyAdded);
  const scanPct =
    scanProgress && scanProgress.total > 0
      ? Math.min(100, Math.round((scanProgress.scanned / scanProgress.total) * 100))
      : 0;

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
        maxWidth: 1520,
        margin: '0 auto',
      }}
    >
      {/* HEADER + STATS */}
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
          paddingBottom: 12,
          borderBottom: '1px solid var(--border-strong)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <h1 className="font-display" style={{ fontSize: 24, fontWeight: 800, textTransform: 'uppercase' }}>
            Library
          </h1>

          <nav style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
            {(
              [
                { id: 'albums', label: `Albums (${savedAlbums.length})` },
                { id: 'tracks', label: `Liked (${favoriteTracks.length})` },
                { id: 'playlists', label: `Playlists (${playlists.length})` },
                { id: 'local', label: `Local (${localFolders.length})` },
                { id: 'history', label: 'History' },
              ] as Array<{ id: LibraryTab; label: string }>
            ).map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={tab === item.id ? 'btn btn--active' : 'btn'}
                onClick={() => handleSelectTab(item.id)}
                style={{
                  marginLeft: idx > 0 ? -1 : 0,
                  padding: '6px 13px',
                  fontSize: 12,
                  boxShadow: 'none',
                }}
              >
                {item.label}
              </button>
            ))}
          </nav>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          {providerStatus?.spotifyConnected && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleSyncSpotify()}
              disabled={syncingSpotify}
              title="Sync Saved Albums, Liked Tracks & Playlists from Spotify"
              style={{
                padding: '6px 12px',
                fontSize: 12,
                boxShadow: 'none',
                borderColor: 'var(--accent-primary)',
                color: 'var(--ink-primary)',
              }}
            >
              {syncingSpotify ? (
                <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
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
                <RefreshCw size={13} />
              )}
              <span>{syncingSpotify ? 'Syncing Spotify…' : 'Sync Spotify Library'}</span>
            </button>
          )}
          <div className="font-mono" style={{ display: 'flex', gap: 14, fontSize: 11.5, color: 'var(--ink-muted)' }}>
            <span>{savedAlbums.length} albums</span>
            <span>{favoriteTracks.length} liked</span>
            <span>{providerStatus?.localTrackCount ?? 0} local tracks</span>
          </div>
        </div>
      </header>

      {/* TAB 1: SAVED ALBUMS */}
      {tab === 'albums' && (
        <section className="synapse-view-enter" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ position: 'relative', width: '100%', maxWidth: 340 }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--ink-muted)',
                }}
              />
              <input
                className="synapse-input"
                value={albumFilter}
                onChange={(e) => setAlbumFilter(e.target.value)}
                placeholder="Filter albums…"
                style={{ paddingLeft: 32, paddingTop: 7, paddingBottom: 7, fontSize: 13 }}
              />
            </div>
            <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              {filteredSavedAlbums.length} / {savedAlbums.length}
            </span>
          </div>

          {filteredSavedAlbums.length === 0 ? (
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
              <BookmarkCheck size={24} style={{ color: 'var(--accent-primary)' }} />
              <div className="font-display" style={{ fontSize: 18, fontWeight: 800 }}>
                {savedAlbums.length === 0 ? 'No saved albums' : 'No matching albums'}
              </div>
              {savedAlbums.length === 0 && (
                <button type="button" className="btn btn--primary" onClick={() => openSearch('')}>
                  Browse Catalog
                </button>
              )}
            </div>
          ) : (
            <VirtualGrid
              items={savedGroups}
              minColumnWidth={195}
              gap={14}
              footerHeightEstimate={92}
              overscanRows={3}
              getKey={(group) => group.key + group.primary.album.id}
              renderItem={(group) => (
                <UnifiedAlbumCard
                  group={group}
                  saved
                  showDualActions
                  showProvider
                  onOpen={handleOpenAlbumCard}
                  onPlay={handlePlayAlbumCard}
                  onArtistClick={handleArtistCardClick}
                  onRemoveSaved={() => handleRemoveSavedGroup(group)}
                />
              )}
            />
          )}
        </section>
      )}

      {/* TAB 2: LIKED TRACKS */}
      {tab === 'tracks' && (
        <section className="synapse-view-enter" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'inline-flex', alignItems: 'stretch' }}>
              <button
                type="button"
                className="btn btn--primary"
                disabled={filteredLikedTracks.length === 0}
                onClick={() => void playTrack(filteredLikedTracks[0], filteredLikedTracks, 0)}
                style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
              >
                <Play size={12} fill="currentColor" /> Play All ({filteredLikedTracks.length})
              </button>
              <button
                type="button"
                className="btn"
                disabled={filteredLikedTracks.length < 2}
                onClick={() => {
                  const shuf = shuffleArray(filteredLikedTracks);
                  void playTrack(shuf[0], shuf, 0);
                }}
                style={{ marginLeft: -1, padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
              >
                <Shuffle size={12} /> Shuffle
              </button>
            </div>

            <div style={{ position: 'relative', width: '100%', maxWidth: 300 }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--ink-muted)',
                }}
              />
              <input
                className="synapse-input"
                value={trackFilter}
                onChange={(e) => setTrackFilter(e.target.value)}
                placeholder="Filter liked tracks…"
                style={{ paddingLeft: 32, paddingTop: 7, paddingBottom: 7, fontSize: 13 }}
              />
            </div>
          </div>

          {filteredLikedTracks.length === 0 ? (
            <div className="print-plate" style={{ padding: 36, textAlign: 'center' }}>
              <div className="font-display" style={{ fontSize: 18, fontWeight: 800 }}>
                {favoriteTracks.length === 0 ? 'No liked tracks' : 'No matching tracks'}
              </div>
            </div>
          ) : (
            <VirtualList
              className="print-plate"
              style={{ border: '1px solid var(--border-strong)', overflow: 'visible' }}
              items={filteredLikedTracks}
              itemHeight={54}
              overscan={10}
              getKey={(track) => track.id}
              renderItem={(track: Track, idx: number) => {
                const isCurrent = currentTrackId === track.id;
                return (
                  <div
                    className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                    onClick={() => void playTrack(track, filteredLikedTracks, idx)}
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

                    <ArtworkPlate
                      url={track.artworkUrl}
                      alt={track.albumTitle}
                      size={38}
                      eager={idx < 24}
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
                        title="Remove from liked tracks"
                        onClick={() => void toggleFavoriteTrack(track)}
                        style={{
                          width: 26,
                          height: 26,
                          color: 'var(--accent-primary)',
                          borderColor: 'var(--accent-primary)',
                        }}
                      >
                        <Heart size={12} fill="currentColor" />
                      </button>
                      <AddToPlaylistButton track={track} compact />
                    </div>
                  </div>
                );
              }}
            />
          )}
        </section>
      )}

      {/* TAB 3: PLAYLISTS */}
      {tab === 'playlists' && (
        <section className="synapse-view-enter" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <LibraryTools tab="playlists" />
          <form
            onSubmit={handleCreatePlaylist}
            className="print-plate print-plate--offset"
            style={{
              padding: 16,
              display: 'grid',
              gridTemplateColumns: 'minmax(180px, 1fr) minmax(200px, 1.5fr) auto',
              gap: 12,
              alignItems: 'end',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                Playlist Title
              </label>
              <input
                className="synapse-input"
                value={plName}
                onChange={(e) => setPlName(e.target.value)}
                placeholder="Late Night Ambient"
                style={{ padding: '7px 11px', fontSize: 13 }}
                required
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                Description
              </label>
              <input
                className="synapse-input"
                value={plDesc}
                onChange={(e) => setPlDesc(e.target.value)}
                placeholder="Optional notes…"
                style={{ padding: '7px 11px', fontSize: 13 }}
              />
            </div>

            <button
              type="submit"
              className="btn btn--primary"
              disabled={creatingPl || !plName.trim()}
              style={{ height: 36, padding: '0 14px', fontSize: 12, whiteSpace: 'nowrap', boxShadow: 'none' }}
            >
              <Plus size={14} /> Create
            </button>
          </form>

          {playlists.length === 0 ? (
            <div className="print-plate" style={{ padding: 36, textAlign: 'center' }}>
              <div className="font-display" style={{ fontSize: 18, fontWeight: 800 }}>
                No playlists yet
              </div>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                gap: 14,
              }}
            >
              {playlists.map((pl) => (
                <div
                  key={pl.id}
                  className="specimen-card"
                  onClick={() => openPlaylist(pl.id, pl.name)}
                  style={{ padding: 12, gap: 10 }}
                >
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                    <div
                      style={{
                        width: 60,
                        height: 60,
                        border: '1px solid var(--border-hairline)',
                        background: 'var(--bg-elevated)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {pl.artworkUrl ? (
                        <ArtworkPlate url={pl.artworkUrl} alt={pl.name} size={60} showRegistration={false} />
                      ) : (
                        <ListMusic size={22} style={{ color: 'var(--accent-primary)' }} />
                      )}
                    </div>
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
                        {pl.name}
                      </div>
                      {pl.description && (
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--ink-secondary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {pl.description}
                        </div>
                      )}
                      <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      gap: 6,
                      borderTop: '1px solid var(--border-hairline)',
                      paddingTop: 10,
                      marginTop: 'auto',
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={(e) => void handlePlayPlaylist(e, pl)}
                      style={{ flex: 1, padding: '6px 10px', fontSize: 11.5, boxShadow: 'none' }}
                    >
                      <Play size={11} fill="currentColor" /> Play
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        openPlaylist(pl.id, pl.name);
                      }}
                      style={{ padding: '6px 10px', fontSize: 11.5 }}
                    >
                      Open
                    </button>
                    {confirmDeletePlId === pl.id ? (
                      <button
                        type="button"
                        className="btn"
                        title="Click again to delete playlist"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeletePlId(null);
                          void deletePlaylist(pl.id);
                        }}
                        style={{
                          padding: '6px 10px',
                          fontSize: 11,
                          background: 'var(--accent-danger)',
                          borderColor: 'var(--accent-danger)',
                          color: 'var(--ink-on-secondary)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        Confirm?
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--ghost"
                        title="Delete playlist"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeletePlId(pl.id);
                        }}
                        style={{ padding: '6px 8px', color: 'var(--accent-danger)' }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* TAB 4: LOCAL FOLDERS & ALBUMS */}
      {tab === 'local' && (
        <section className="synapse-view-enter" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <LibraryTools tab="local" />
          <div className="print-plate print-plate--offset" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <HardDrive size={16} style={{ color: 'var(--accent-primary)' }} />
                <h2 className="font-display" style={{ fontSize: 17, fontWeight: 800 }}>
                  Local Folders
                </h2>
                <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  FLAC · MP3 · WAV · OGG · M4A · Opus
                </span>
              </div>

              <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void handleAddMusicFolder()}
                  disabled={scanning || importingFiles}
                  style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
                >
                  <FolderPlus size={13} /> + Add Music Folder
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleAddAudioFiles()}
                  disabled={scanning || importingFiles}
                  style={{ marginLeft: -1, padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
                >
                  <FileAudio size={13} /> {importingFiles ? 'Importing…' : '+ Add Audio Files'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleRescanAll()}
                  disabled={scanning || importingFiles || localFolders.length === 0}
                  style={{ marginLeft: -1, padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
                >
                  <RefreshCw size={13} className={scanning ? 'led-live' : undefined} />
                  {scanning ? 'Scanning…' : 'Rescan All'}
                </button>
              </div>
            </div>

            {suggestedFolders.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 8,
                  padding: '10px 12px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <span
                  className="font-mono"
                  style={{
                    fontSize: 10.5,
                    color: 'var(--ink-muted)',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                  }}
                >
                  Detected:
                </span>
                {suggestedFolders.map((folder) => (
                  <button
                    key={folder.path}
                    type="button"
                    className="btn"
                    disabled={scanning || importingFiles}
                    onClick={() => void handleScanDetectedFolder(folder)}
                    title={`Scan ${folder.path}`}
                    style={{ padding: '5px 10px', fontSize: 11.5, boxShadow: 'none' }}
                  >
                    <Plus size={12} />
                    <span>Scan {folder.label}</span>
                    <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                      ({folder.path})
                    </span>
                  </button>
                ))}
              </div>
            )}

            {(scanning || scanProgress) && (
              <div
                style={{
                  padding: 12,
                  border: '1px solid var(--accent-primary)',
                  background: 'var(--bg-elevated)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="font-mono led-live" style={{ fontSize: 11, color: 'var(--accent-primary)' }}>
                    Scanning…
                  </span>
                  <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-primary)' }}>
                    {scanProgress ? `${scanProgress.scanned} / ${scanProgress.total} (${scanPct}%)` : 'Indexing…'}
                  </span>
                </div>
                <div style={{ height: 6, width: '100%', background: 'var(--bg-void)', border: '1px solid var(--border-strong)' }}>
                  <div
                    style={{
                      height: '100%',
                      width: `${scanProgress ? scanPct : 35}%`,
                      background: 'var(--accent-primary)',
                      transition: 'width 120ms linear',
                    }}
                  />
                </div>
                {scanProgress?.currentFile && (
                  <div
                    className="font-mono"
                    style={{
                      fontSize: 11,
                      color: 'var(--ink-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {scanProgress.currentFile}
                  </div>
                )}
              </div>
            )}

            {lastScanReport && !scanning && (
              <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--accent-primary)' }}>
                {lastScanReport.foldersScanned} folders · {lastScanReport.tracksIndexed} tracks ·{' '}
                {lastScanReport.albumsIndexed} albums ({(lastScanReport.durationMs / 1000).toFixed(1)}s)
              </div>
            )}

            <div style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 12 }}>
              {localFolders.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>No folders connected.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {localFolders.map((folder) => (
                    <div
                      key={folder}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        padding: '8px 12px',
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <Folder size={14} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                        <span
                          className="font-mono"
                          style={{
                            fontSize: 12,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {folder}
                        </span>
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn btn--ghost"
                          title={isMac ? 'Show in Finder' : 'Open in Explorer'}
                          onClick={() => void handleRevealFolder(folder)}
                          style={{
                            padding: '4px 10px',
                            fontSize: 11.5,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <FolderOpen size={12} /> Open
                        </button>
                        {confirmRemoveFolder === folder ? (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => {
                              setConfirmRemoveFolder(null);
                              void handleRemoveFolder(folder);
                            }}
                            style={{
                              padding: '4px 10px',
                              fontSize: 11,
                              background: 'var(--accent-danger)',
                              borderColor: 'var(--accent-danger)',
                              color: 'var(--ink-on-secondary)',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            Confirm?
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn--ghost"
                            onClick={() => setConfirmRemoveFolder(folder)}
                            style={{
                              padding: '4px 10px',
                              fontSize: 11.5,
                              color: 'var(--accent-danger)',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            <Trash2 size={12} /> Remove
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
              Tip: drag any audio file or folder onto SYNAPSE anytime to play or import
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                Local Albums{' '}
                <span className="font-mono" style={{ color: 'var(--ink-muted)', fontSize: 12.5, fontWeight: 500 }}>
                  ({localAlbums.length})
                </span>
              </h2>

              <div style={{ position: 'relative', width: 260 }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: 11,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--ink-muted)',
                  }}
                />
                <input
                  className="synapse-input"
                  value={localFilter}
                  onChange={(e) => setLocalFilter(e.target.value)}
                  placeholder="Filter local albums…"
                  style={{ paddingLeft: 32, paddingTop: 6, paddingBottom: 6, fontSize: 12.5 }}
                />
              </div>
            </div>

            {localLoading && localAlbums.length === 0 ? (
              <div className="font-mono" style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                Loading…
              </div>
            ) : filteredLocalAlbums.length === 0 ? (
              <div className="print-plate" style={{ padding: 28, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                <Disc3 size={22} style={{ color: 'var(--ink-muted)' }} />
                <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                  {localAlbums.length === 0 ? 'No local albums indexed.' : 'No matching local albums.'}
                </div>
              </div>
            ) : (
              <VirtualGrid
                items={localGroups}
                minColumnWidth={195}
                gap={14}
                footerHeightEstimate={92}
                overscanRows={3}
                getKey={(group) => group.key + group.primary.album.id}
                renderItem={(group) => (
                  <UnifiedAlbumCard
                    group={group}
                    showProvider
                    onOpen={handleOpenAlbumCard}
                    onPlay={handlePlayAlbumCard}
                    onArtistClick={handleArtistCardClick}
                  />
                )}
              />
            )}
          </div>
        </section>
      )}

      {/* TAB 5: LISTENING HISTORY */}
      {tab === 'history' && (
        <section className="synapse-view-enter" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Clock size={16} style={{ color: 'var(--accent-primary)' }} />
              <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
                History{' '}
                <span className="font-mono" style={{ color: 'var(--ink-muted)', fontSize: 12.5, fontWeight: 500 }}>
                  ({history.length})
                </span>
              </h2>
            </div>
            <button type="button" className="btn" onClick={() => void loadHistory()} style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none' }}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>

          {historyLoading && history.length === 0 ? (
            <div className="font-mono" style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
              Loading…
            </div>
          ) : history.length === 0 ? (
            <div className="print-plate" style={{ padding: 32, textAlign: 'center' }}>
              <div style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>No playback history yet.</div>
            </div>
          ) : (
            <VirtualList
              className="print-plate"
              style={{ border: '1px solid var(--border-strong)', overflow: 'visible' }}
              items={history}
              itemHeight={54}
              overscan={10}
              getKey={(entry, idx) => `${entry.id}-${idx}`}
              renderItem={(entry, idx) => {
                const track = entry.track;
                const isCurrent = currentTrackId === track.id;
                const isFav = favoriteTrackIds.has(track.id) || Boolean(track.isFavorite);
                return (
                  <div
                    className={`ledger-row ${isCurrent ? 'ledger-row--playing' : ''}`}
                    onClick={() => void playTrack(track, historyTracks, idx)}
                    style={{
                      gridTemplateColumns:
                        '88px 38px minmax(0, 1.35fr) minmax(0, 1fr) minmax(0, 1fr) 54px 132px',
                      gap: 10,
                      padding: '8px 14px',
                      minHeight: 54,
                      height: 54,
                      boxSizing: 'border-box',
                      cursor: 'pointer',
                    }}
                  >
                    <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      {formatRelativeTime(entry.playedAt)}
                    </span>

                    <ArtworkPlate
                      url={track.artworkUrl}
                      alt={track.albumTitle}
                      size={38}
                      eager={idx < 24}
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
              }}
            />
          )}
        </section>
      )}
    </div>
  );
};
