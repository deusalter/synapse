import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import { withWindowVeil } from './windowVeil';
import type {
  AlbumDetail,
  AlbumSummary,
  AppSettings,
  ArtistDetail,
  ArtistSummary,
  AudioCaptureMode,
  DetectedMusicFolder,
  DiscoverPayload,
  HistoryEntry,
  LastfmAuthInit,
  LastfmConnectStatus,
  LocalImportReport,
  LyricsDocument,
  NeteaseQrInit,
  NeteaseQrPoll,
  PlaybackPath,
  PlaybackSnapshot,
  PlaybackTick,
  Playlist,
  ProviderStatus,
  RepeatMode,
  ShuffleMode,
  ScanReport,
  SearchResults,
  SpotifyDiagnosticCheck,
  SpotifyDiagnosticId,
  SpotifyHomeItem,
  SpotifyHomePayload,
  SpotifySyncReport,
  Track,
  SaveAlbumOutcome,
} from '../types/synapse';

export interface ScanProgressEvent {
  scanned: number;
  total: number;
  currentFile: string;
}

export interface ToastEvent {
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'art_flood',
  sensoryLevel: 'standard',
  artworkMode: 'raw',
  visualizerFamily: 'synaptic_fluid',
  visualizerPalette: 'infrared_signal',
  pixelScale: 2,
  ditherMode: 'bayer8',
  motionIntensity: 1.0,
  visualDensity: 1.0,
  chromaticOffset: 0.65,
  audioCaptureMode: 'auto',
  discordRpcEnabled: true,
  lastfmEnabled: false,
  showTranslations: false,
  showRomanization: false,
  autoOpenVisualizer: true,
  spotifyWebApiClientId: null,
  lastfmApiKey: null,
  lastfmApiSecret: null,
  discordClientId: null,
  volume: 0.78,
  albumBackdrop: 'subtle',
  albumBackdropIntensity: 0.6,
  customPalettes: {},
  customFonts: {},
  playbackPreference: 'auto',
};


let previewModPromise: Promise<typeof import('./previewBackend')> | null = null;
function loadPreviewMod() {
  return (previewModPromise ??= import('./previewBackend'));
}
async function loadPreview() {
  return (await loadPreviewMod()).getPreview();
}
const DIAGNOSTIC_IDS: SpotifyDiagnosticId[] = ['session', 'search', 'stream'];
const DIAGNOSTIC_STATUSES = new Set(['ok', 'error', 'skipped']);

function normalizeDiagnostics(raw: unknown): SpotifyDiagnosticCheck[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: SpotifyDiagnosticCheck[] = [];
  for (const id of DIAGNOSTIC_IDS) {
    const hit = list.find(
      (c): c is SpotifyDiagnosticCheck =>
        Boolean(c) && typeof c === 'object' && (c as SpotifyDiagnosticCheck).id === id
    );
    if (!hit) continue;
    out.push({
      id,
      status: DIAGNOSTIC_STATUSES.has(hit.status) ? hit.status : 'error',
      detail: typeof hit.detail === 'string' ? hit.detail : '',
    });
  }
  return out;
}

// Local settings cache for clean partial patching across themeStore & visualizerStore
let cachedSettings: AppSettings | null = null;
const settingsSyncListeners = new Set<(settings: AppSettings) => void>();

export function onSettingsChanged(listener: (settings: AppSettings) => void): () => void {
  settingsSyncListeners.add(listener);
  return () => settingsSyncListeners.delete(listener);
}

function updateSettingsCache(settings: AppSettings): AppSettings {
  cachedSettings = { ...settings };
  settingsSyncListeners.forEach((fn) => fn(cachedSettings!));
  return cachedSettings;
}

// ============================================================================
// WINDOW & OS CONTROLS
// ============================================================================

export async function windowMinimize(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().minimize();
}

export async function windowToggleMaximize(): Promise<void> {
  if (!isTauriRuntime()) return;
  await withWindowVeil(() => getCurrentWindow().toggleMaximize());
}

export async function windowIsMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return getCurrentWindow().isMaximized();
}

export async function windowClose(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().close();
}

export async function windowStartDrag(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().startDragging();
}

export async function windowIsFullscreen(): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      return await getCurrentWindow().isFullscreen();
    } catch {
      return false;
    }
  }
  return typeof document !== 'undefined' && Boolean(document.fullscreenElement);
}

export async function windowSetFullscreen(fullscreen: boolean): Promise<void> {
  if (isTauriRuntime()) {
    const win = getCurrentWindow();
    if ((await win.isFullscreen().catch(() => !fullscreen)) === fullscreen) return;
    await withWindowVeil(() => win.setFullscreen(fullscreen));
    return;
  }
  if (typeof document !== 'undefined') {
    try {
      if (fullscreen && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.();
      } else if (!fullscreen && document.fullscreenElement) {
        await document.exitFullscreen?.();
      }
    } catch {
      // Headless / browser fullscreen permissions may deny silently
    }
  }
}

export async function windowToggleFullscreen(): Promise<boolean> {
  const cur = await windowIsFullscreen();
  const next = !cur;
  await windowSetFullscreen(next);
  return next;
}

export async function pickFolderDialog(): Promise<string | null> {
  if (isTauriRuntime()) {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: 'Select Local Music Folder — SYNAPSE',
    });
    return typeof selected === 'string' ? selected : null;
  }
  return 'D:\\Music\\New_Pressings';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await openUrl(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}


// ============================================================================
// UNIFIED IPC BRIDGE
// ============================================================================

export const bridge = {
  isTauriRuntime,

  // Discovery & Catalog
  async discoverHome(): Promise<DiscoverPayload> {
    if (isTauriRuntime()) return invoke<DiscoverPayload>('discover_home');
    return (await loadPreview()).discoverHome();
  },

  /**
   * Personalized Spotify Home shelves (Made For You, Recently played, ...). Resolves `null` when
   * Spotify isn't connected; rejects when the Pathfinder call fails (callers just hide the section).
   */
  async spotifyHome(refresh = false): Promise<SpotifyHomePayload | null> {
    let timeZone: string | null = null;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
    } catch {
      timeZone = null;
    }
    if (isTauriRuntime()) {
      return invoke<SpotifyHomePayload | null>('spotify_home', { timeZone, refresh });
    }
    await new Promise((r) => setTimeout(r, 900));
    const mod = await loadPreviewMod();
    return mod.previewSpotifyHome();
  },

  async searchCatalog(query: string, providerFilter?: string | null): Promise<SearchResults> {
    if (isTauriRuntime()) {
      return invoke<SearchResults>('search_catalog', {
        query,
        providerFilter: providerFilter ?? null,
      });
    }
    return (await loadPreview()).searchCatalog(query, providerFilter);
  },

  async getAlbumDetail(albumId: string): Promise<AlbumDetail> {
    if (isTauriRuntime()) return invoke<AlbumDetail>('get_album_detail', { albumId });
    return (await loadPreview()).getAlbumDetail(albumId);
  },

  async getArtistDetail(artistId: string): Promise<ArtistDetail> {
    if (isTauriRuntime()) return invoke<ArtistDetail>('get_artist_detail', { artistId });
    return (await loadPreview()).getArtistDetail(artistId);
  },

  // Playback & Queue
  async getPlaybackState(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('get_playback_state');
    return (await loadPreview()).getPlaybackState();
  },

  async playTrack(
    track: Track,
    queue?: Track[] | null,
    startIndex?: number | null,
    positionMs = 0
  ): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('play_track', {
        track,
        queue: queue ?? null,
        startIndex: startIndex ?? null,
        positionMs: Math.max(0, Math.round(positionMs)),
      });
    }
    const p = await loadPreview();
    const snap = p.playTrack(track, queue, startIndex);
    return positionMs > 0 ? p.seekTo(positionMs) : snap;
  },

  async playAlbum(albumId: string, startIndex?: number | null): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('play_album', {
        albumId,
        startIndex: startIndex ?? null,
      });
    }
    return (await loadPreview()).playAlbum(albumId, startIndex);
  },

  /** Explicitly play the current track's 30-second preview clip (after a full-track failure). */
  async playPreview(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('play_preview');
    return (await loadPreview()).playPreview();
  },

  async preloadTrack(trackUri: string): Promise<void> {
    if (!trackUri) return;
    if (isTauriRuntime()) {
      try {
        await invoke<void>('preload_track', { trackUri });
      } catch {
        // Speculative preload optimization — silently ignore errors
      }
      return;
    }
    return Promise.resolve();
  },

  async togglePlayPause(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_play_pause');
    return (await loadPreview()).togglePlayPause();
  },

  async nextTrack(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('next_track');
    return (await loadPreview()).nextTrack();
  },

  async prevTrack(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('prev_track');
    return (await loadPreview()).prevTrack();
  },

  async seekTo(positionMs: number): Promise<PlaybackSnapshot> {
    const pos = Math.max(0, Math.round(positionMs));
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('seek_to', { positionMs: pos });
    return (await loadPreview()).seekTo(pos);
  },

  async setVolume(volume: number): Promise<PlaybackSnapshot> {
    const vol = Math.max(0, Math.min(1, volume));
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('set_volume', { volume: vol });
    return (await loadPreview()).setVolume(vol);
  },

  async toggleMute(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_mute');
    return (await loadPreview()).toggleMute();
  },

  async toggleShuffle(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_shuffle');
    return (await loadPreview()).toggleShuffle();
  },

  async cycleRepeat(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('cycle_repeat');
    return (await loadPreview()).cycleRepeat();
  },

  async queueAddNext(track: Track): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_next', { track });
    return (await loadPreview()).queueAddNext(track);
  },

  async queueAddEnd(track: Track): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_end', { track });
    return (await loadPreview()).queueAddEnd(track);
  },

  async queueRemove(index: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_remove', { index });
    return (await loadPreview()).queueRemove(index);
  },

  async queueMove(fromIndex: number, toIndex: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('queue_move', { fromIndex, toIndex });
    }
    return (await loadPreview()).queueMove(fromIndex, toIndex);
  },

  async queueJump(index: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_jump', { index });
    return (await loadPreview()).queueJump(index);
  },

  async queueClear(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear');
    return (await loadPreview()).queueClear();
  },

  /** Play Next for several tracks (an album, a selection), kept in the given order. */
  async queueAddNextMany(tracks: Track[]): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_next_many', { tracks });
    return (await loadPreview()).queueAddNextMany(tracks);
  },

  async queueAddEndMany(tracks: Track[]): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_end_many', { tracks });
    return (await loadPreview()).queueAddEndMany(tracks);
  },

  /** Reverts the last queue edit (add, remove, move, clear, replace, shuffle). */
  async queueClearPriority(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear_priority');
    return (await loadPreview()).queueClearPriority();
  },

  async queueUndo(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_undo');
    return (await loadPreview()).queueUndo();
  },

  async setShuffleMode(mode: ShuffleMode): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('set_shuffle_mode', { mode });
    return (await loadPreview()).setShuffleMode(mode);
  },

  /** New random order for everything after the current track (shuffle on only). */
  async queueReshuffle(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_reshuffle');
    return (await loadPreview()).queueReshuffle();
  },

  async queueClearHistory(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear_history');
    return (await loadPreview()).queueClearHistory();
  },

  // Audio DSP Capture Mode
  async setAudioCaptureMode(mode: AudioCaptureMode): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('set_audio_capture_mode', { mode });
    return (await loadPreview()).setAudioCaptureMode(mode);
  },

  // Local Library, Favorites, Playlists & History
  async addLocalFolder(path: string): Promise<ScanReport> {
    if (isTauriRuntime()) return invoke<ScanReport>('add_local_folder', { path });
    return (await loadPreview()).addLocalFolder(path);
  },

  async removeLocalFolder(path: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('remove_local_folder', { path });
    return (await loadPreview()).removeLocalFolder(path);
  },

  async rescanLocalLibrary(): Promise<ScanReport> {
    if (isTauriRuntime()) return invoke<ScanReport>('rescan_local_library');
    return (await loadPreview()).rescanLocalLibrary();
  },

  async getLocalAlbums(): Promise<AlbumSummary[]> {
    if (isTauriRuntime()) return invoke<AlbumSummary[]>('get_local_albums');
    return (await loadPreview()).getLocalAlbums();
  },

  async getLocalTracks(): Promise<Track[]> {
    if (isTauriRuntime()) return invoke<Track[]>('get_local_tracks');
    return (await loadPreview()).getLocalTracks();
  },

  async pickLocalFiles(): Promise<string[]> {
    if (isTauriRuntime()) return invoke<string[]>('pick_local_files');
    return (await loadPreview()).pickLocalFiles();
  },

  async importLocalPaths(paths: string[], playFirst?: boolean): Promise<LocalImportReport> {
    const autoPlay = Boolean(playFirst);
    if (isTauriRuntime()) {
      return invoke<LocalImportReport>('import_local_paths', {
        paths,
        playFirst: autoPlay,
      });
    }
    return (await loadPreview()).importLocalPaths(paths, autoPlay);
  },

  async detectMusicFolders(): Promise<DetectedMusicFolder[]> {
    if (isTauriRuntime()) return invoke<DetectedMusicFolder[]>('detect_music_folders');
    return (await loadPreview()).detectMusicFolders();
  },

  async revealInExplorer(path: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('reveal_in_explorer', { path });
    return (await loadPreview()).revealInExplorer(path);
  },

  /** Saves or removes an album. Discover albums are saved as their Spotify album when matched. */
  async toggleSaveAlbum(album: AlbumSummary): Promise<SaveAlbumOutcome> {
    if (isTauriRuntime()) return invoke<SaveAlbumOutcome>('toggle_save_album', { album });
    return (await loadPreview()).toggleSaveAlbum(album);
  },

  /** Whether finished Spotify plays are reported to the account's listening history. */
  async getSpotifyReportPlays(): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('get_spotify_report_plays');
    return localStorage.getItem('synapse_preview_report_plays') !== '0';
  },

  async setSpotifyReportPlays(enabled: boolean): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('set_spotify_report_plays', { enabled });
    localStorage.setItem('synapse_preview_report_plays', enabled ? '1' : '0');
  },

  /** Discover album ids whose Spotify counterpart is saved (so their cards read as saved). */
  async getSavedAlbumAliasIds(): Promise<string[]> {
    if (isTauriRuntime()) return invoke<string[]>('get_saved_album_alias_ids');
    return (await loadPreview()).getSavedAlbumAliasIds();
  },

  async getSavedAlbums(): Promise<AlbumSummary[]> {
    if (isTauriRuntime()) return invoke<AlbumSummary[]>('get_saved_albums');
    return (await loadPreview()).getSavedAlbums();
  },

  async toggleFavoriteTrack(track: Track): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('toggle_favorite_track', { track });
    return (await loadPreview()).toggleFavoriteTrack(track);
  },

  async getFavoriteTracks(): Promise<Track[]> {
    if (isTauriRuntime()) return invoke<Track[]>('get_favorite_tracks');
    return (await loadPreview()).getFavoriteTracks();
  },

  async getPlaylists(): Promise<Playlist[]> {
    if (isTauriRuntime()) return invoke<Playlist[]>('get_playlists');
    return (await loadPreview()).getPlaylists();
  },

  async createPlaylist(name: string, description?: string | null): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('create_playlist', {
        name,
        description: description ?? null,
      });
    }
    return (await loadPreview()).createPlaylist(name, description);
  },

  async deletePlaylist(playlistId: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('delete_playlist', { playlistId });
    return (await loadPreview()).deletePlaylist(playlistId);
  },

  async addTrackToPlaylist(playlistId: string, track: Track): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('add_track_to_playlist', { playlistId, track });
    }
    return (await loadPreview()).addTrackToPlaylist(playlistId, track);
  },

  async removeTrackFromPlaylist(playlistId: string, trackId: string): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('remove_track_from_playlist', { playlistId, trackId });
    }
    return (await loadPreview()).removeTrackFromPlaylist(playlistId, trackId);
  },

  async renamePlaylist(
    playlistId: string,
    name: string,
    description?: string | null
  ): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('rename_playlist', {
        playlistId,
        name,
        description: description ?? null,
      });
    }
    return (await loadPreview()).renamePlaylist(playlistId, name, description);
  },

  async refreshPlaylist(playlistId: string): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('refresh_playlist', { playlistId });
    }
    return (await loadPreview()).refreshPlaylist(playlistId);
  },

  async getPlaylistDetail(playlistId: string): Promise<Playlist> {
    if (isTauriRuntime()) return invoke<Playlist>('get_playlist_detail', { playlistId });
    return (await loadPreview()).getPlaylistDetail(playlistId);
  },

  async getListeningHistory(limit?: number | null): Promise<HistoryEntry[]> {
    if (isTauriRuntime()) {
      return invoke<HistoryEntry[]>('get_listening_history', { limit: limit ?? null });
    }
    return (await loadPreview()).getListeningHistory(limit);
  },

  // Lyrics
  async getLyrics(track: Track): Promise<LyricsDocument> {
    if (isTauriRuntime()) return invoke<LyricsDocument>('get_lyrics', { track });
    return (await loadPreview()).getLyrics(track);
  },

  /** Machine-translates lyric lines into `target` (e.g. "en"); one entry per line, null where none. */
  async translateLyrics(
    trackId: string,
    lines: string[],
    target: string
  ): Promise<{ lines: (string | null)[]; sourceLanguage: string | null }> {
    if (isTauriRuntime()) return invoke('translate_lyrics', { trackId, lines, target });
    // Browser preview has no translator: tag non-Latin lines so the UI path is visible.
    return {
      lines: lines.map((l) => (/[^\u0000-\u024f\s\p{P}]/u.test(l) ? `[${target}] ${l}` : null)),
      sourceLanguage: null,
    };
  },

  // Settings & Provider Auth
  async getSettings(): Promise<AppSettings> {
    const res = isTauriRuntime()
      ? await invoke<AppSettings>('get_settings')
      : (await loadPreview()).getSettings();
    return updateSettingsCache({ ...DEFAULT_APP_SETTINGS, ...res });
  },

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const res = isTauriRuntime()
      ? await invoke<AppSettings>('save_settings', { settings })
      : (await loadPreview()).saveSettings(settings);
    return updateSettingsCache({ ...DEFAULT_APP_SETTINGS, ...res });
  },

  async patchSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const base = cachedSettings ?? (await this.getSettings());
    const merged: AppSettings = { ...base, ...patch };
    return this.saveSettings(merged);
  },

  async getProviderStatus(): Promise<ProviderStatus> {
    if (isTauriRuntime()) return invoke<ProviderStatus>('get_provider_status');
    return (await loadPreview()).getProviderStatus();
  },

  async spotifyStartOauth(): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('spotify_start_oauth');
    return (await loadPreview()).spotifyStartOauth();
  },

  async spotifyDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('spotify_disconnect');
    return (await loadPreview()).spotifyDisconnect();
  },

  async syncSpotifyLibrary(): Promise<SpotifySyncReport> {
    if (isTauriRuntime()) return invoke<SpotifySyncReport>('sync_spotify_library');
    return (await loadPreview()).syncSpotifyLibrary();
  },

  /** Checks Spotify sign-in, search and stream access. Plays nothing; returns no credentials. */
  async spotifyPlaybackDiagnostics(): Promise<SpotifyDiagnosticCheck[]> {
    const raw = isTauriRuntime()
      ? await invoke<unknown>('spotify_playback_diagnostics')
      : await (await loadPreview()).spotifyPlaybackDiagnostics();
    return normalizeDiagnostics(raw);
  },

  async neteaseQrInit(): Promise<NeteaseQrInit> {
    if (isTauriRuntime()) return invoke<NeteaseQrInit>('netease_qr_init');
    return (await loadPreview()).neteaseQrInit();
  },

  async neteaseQrPoll(key: string): Promise<NeteaseQrPoll> {
    if (isTauriRuntime()) return invoke<NeteaseQrPoll>('netease_qr_poll', { key });
    return (await loadPreview()).neteaseQrPoll(key);
  },

  async neteaseDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('netease_disconnect');
    return (await loadPreview()).neteaseDisconnect();
  },

  async lastfmStartAuth(apiKey: string, apiSecret: string): Promise<LastfmAuthInit> {
    if (isTauriRuntime()) {
      return invoke<LastfmAuthInit>('lastfm_start_auth', { apiKey, apiSecret });
    }
    return (await loadPreview()).lastfmStartAuth(apiKey, apiSecret);
  },

  async lastfmCompleteAuth(token: string): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('lastfm_complete_auth', { token });
    return (await loadPreview()).lastfmCompleteAuth(token);
  },

  /** One-click connect: opens last.fm in the browser and waits for approval in the background. */
  async lastfmConnectBrowser(apiKey?: string | null, apiSecret?: string | null): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) {
      return invoke<LastfmConnectStatus>('lastfm_connect_browser', {
        apiKey: apiKey ?? null,
        apiSecret: apiSecret ?? null,
      });
    }
    return (await loadPreview()).lastfmConnectBrowser(apiKey, apiSecret);
  },

  async lastfmCancelConnect(): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) return invoke<LastfmConnectStatus>('lastfm_cancel_connect');
    return (await loadPreview()).lastfmCancelConnect();
  },

  async lastfmConnectStatus(): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) return invoke<LastfmConnectStatus>('lastfm_connect_status');
    return (await loadPreview()).lastfmConnectStatus();
  },

  async onLastfmAuth(handler: (status: LastfmConnectStatus) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<LastfmConnectStatus>('synapse://lastfm-auth', (ev) => handler(ev.payload));
    }
    return (await loadPreview()).onLastfmAuth(handler);
  },

  async lastfmDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('lastfm_disconnect');
    return (await loadPreview()).lastfmDisconnect();
  },

  async lastfmFlushScrobbles(): Promise<number> {
    if (isTauriRuntime()) return invoke<number>('lastfm_flush_scrobbles');
    return (await loadPreview()).lastfmFlushScrobbles();
  },

  async discordSetEnabled(enabled: boolean): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('discord_set_enabled', { enabled });
    return (await loadPreview()).discordSetEnabled(enabled);
  },

  // Events (Backend -> Frontend)
  async onPlaybackState(handler: (snapshot: PlaybackSnapshot) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<PlaybackSnapshot>('synapse://playback-state', (ev) => handler(ev.payload));
    }
    return (await loadPreview()).onPlaybackState(handler);
  },

  async onPlaybackTick(handler: (tick: PlaybackTick) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<PlaybackTick>('synapse://playback-tick', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onScanProgress(handler: (progress: ScanProgressEvent) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ScanProgressEvent>('synapse://scan-progress', (ev) => handler(ev.payload));
    }
    return (await loadPreview()).onScanProgress(handler);
  },

  async onProviderStatus(handler: (status: ProviderStatus) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ProviderStatus>('synapse://provider-status', (ev) => handler(ev.payload));
    }
    return (await loadPreview()).onProviderStatus(handler);
  },

  async onToast(handler: (toast: ToastEvent) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ToastEvent>('synapse://toast', (ev) => handler(ev.payload));
    }
    return (await loadPreview()).onToast(handler);
  },

  async onLibraryUpdated(cb: () => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen('synapse://library-updated', () => cb());
    }
    return (await loadPreview()).onLibraryUpdated(cb);
  },

  async onLyricsUpdated(handler: (doc: LyricsDocument) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<LyricsDocument>('synapse://lyrics-updated', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onFileDrop(handlers: {
    onHover: (active: boolean) => void;
    onDrop: (paths: string[]) => void;
  }): Promise<() => void> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'enter' || payload.type === 'over') {
        handlers.onHover(true);
      } else if (payload.type === 'drop') {
        handlers.onHover(false);
        if (payload.paths && payload.paths.length > 0) {
          handlers.onDrop(payload.paths);
        }
      } else if (payload.type === 'leave') {
        handlers.onHover(false);
      }
    });
  },

  // Window & OS helpers
  windowMinimize,
  windowToggleMaximize,
  windowIsMaximized,
  windowClose,
  windowStartDrag,
  windowIsFullscreen,
  windowSetFullscreen,
  windowToggleFullscreen,
  pickFolderDialog,
  openExternalUrl,
};

