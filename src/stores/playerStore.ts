import { create } from 'zustand';
import type {
  AlbumSummary,
  AppSettings,
  LyricsDocument,
  PlaybackPath,
  PlaybackSnapshot,
  PlaybackTick,
  Playlist,
  ProviderStatus,
  RepeatMode,
  ShuffleMode,
  SpotifySyncReport,
  Track,
} from '../types/synapse';
import {
  bridge,
  onSettingsChanged,
  type ScanProgressEvent,
  type ToastEvent,
} from '../services/bridge';
import { extractAlbumPalette } from '../services/artPipeline';
import { audioStreamBridge } from '../services/audioStream';
import { SeekReconciler } from '../services/seekReconcile';
import { useThemeStore } from './themeStore';
import { useVisualizerStore } from './visualizerStore';
import { useNavigationStore } from './navigationStore';

export const TOAST_EXIT_MS = 260;

export interface ToastItem extends ToastEvent {
  /** Set while the toast plays its exit animation, just before removal. */
  leaving?: boolean;
  id: string;
  createdAt: number;
}

const EMPTY_SNAPSHOT: PlaybackSnapshot = {
  isPlaying: false,
  isBuffering: false,
  currentTrack: null,
  positionMs: 0,
  durationMs: 0,
  volume: 0.78,
  muted: false,
  shuffle: false,
  repeatMode: 'off',
  queue: [],
  queueIndex: -1,
  audioCaptureActive: 'Idle',
  error: null,
  playbackPath: null,
  previewAvailable: false,
};

let initPromise: Promise<void> | null = null;
let previewInFlight: Promise<void> | null = null;
let libraryRefreshInFlight: Promise<void> | null = null;
let providerStatusInFlight: Promise<void> | null = null;
let pendingVolumeTimer: ReturnType<typeof setTimeout> | null = null;
let pendingVolumeValue: number | null = null;
let volumeRequestSeq = 0;
let lastSetVolumeSeq = 0;
let volumeInFlightCount = 0;
let libraryRefreshQueued = false;
let providerStatusQueued = false;

function sameTrack(a: Track | null, b: Track | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artistName === b.artistName &&
    a.albumTitle === b.albumTitle &&
    a.artworkUrl === b.artworkUrl &&
    a.durationMs === b.durationMs &&
    a.isFavorite === b.isFavorite &&
    a.isPreviewOnly === b.isPreviewOnly &&
    a.format === b.format &&
    a.bitrateKbps === b.bitrateKbps
  );
}

function sameTrackList(prev: Track[], next: Track[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.isFavorite !== b.isFavorite ||
      a.artworkUrl !== b.artworkUrl ||
      a.title !== b.title ||
      a.durationMs !== b.durationMs
    ) {
      return false;
    }
  }
  return true;
}

function samePlaybackPath(a: PlaybackPath | null, b: PlaybackPath | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.source === b.source &&
    a.format === b.format &&
    a.bitrateKbps === b.bitrateKbps &&
    a.outputDevice === b.outputDevice &&
    a.outputSampleRate === b.outputSampleRate &&
    a.sourceSampleRate === b.sourceSampleRate &&
    a.reason === b.reason
  );
}

/** Coerces a backend path into the exact contract shape (missing fields become null). */
function normalizePlaybackPath(raw: PlaybackPath | null | undefined): PlaybackPath | null {
  if (!raw || typeof raw !== 'object' || !raw.source) return null;
  return {
    source: raw.source,
    format: raw.format ?? null,
    bitrateKbps: raw.bitrateKbps ?? null,
    outputDevice: raw.outputDevice ?? null,
    outputSampleRate: raw.outputSampleRate ?? null,
    sourceSampleRate: raw.sourceSampleRate ?? null,
    reason: raw.reason ?? '',
  };
}
let unsubscribers: Array<() => void> = [];
let trackChangeSeq = 0;
let skipSeq = 0;
let lastResolvedTrackId: string | null = null;
let toastSeq = 0;

function sameIdSequence<T extends { id: string }>(prev: T[], next: T[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i].id !== next[i].id) return false;
  }
  return true;
}

function samePlaylists(prev: Playlist[], next: Playlist[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.trackCount !== b.trackCount ||
      a.name !== b.name ||
      a.updatedAt !== b.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

export interface PlayerStoreState {
  // Full PlaybackSnapshot + top-level flat accessors kept in atomic sync
  snapshot: PlaybackSnapshot;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTrack: Track | null;
  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  queue: Track[];
  queueIndex: number;
  /** Play Next entries right after the current one (from the engine's `playNextCount`). */
  priorityCount: number;
  shuffleMode: ShuffleMode;
  /** What played before the current track, oldest first (Previous walks back through it). */
  queueHistory: Track[];
  /** Queue edits Undo can still revert. */
  queueUndoDepth: number;
  audioCaptureActive: string;
  error: string | null;
  /** Resolved source/format/output of the current track; null when nothing is loaded. */
  playbackPath: PlaybackPath | null;
  /** A 30-second preview clip can be played for the current track via `playPreview()`. */
  previewAvailable: boolean;

  // Lyrics, providers, library, settings, toasts
  lyrics: LyricsDocument | null;
  lyricsLoading: boolean;
  providerStatus: ProviderStatus | null;
  settings: AppSettings | null;
  savedAlbumIds: Set<string>;
  savedAlbums: AlbumSummary[];
  favoriteTrackIds: Set<string>;
  favoriteTracks: Track[];
  playlists: Playlist[];
  scanProgress: ScanProgressEvent | null;
  toasts: ToastItem[];
  initialized: boolean;

  // Lifecycle
  init: () => Promise<void>;
  dispose: () => void;

  // Playback & Queue actions
  playTrack: (track: Track, queue?: Track[], startIndex?: number, positionMs?: number) => Promise<void>;
  playAlbum: (albumId: string, startIndex?: number) => Promise<void>;
  /** Explicitly play the current track's 30-second preview (never automatic). */
  playPreview: () => Promise<void>;
  togglePlayPause: () => Promise<void>;
  next: () => Promise<void>;
  prev: () => Promise<void>;
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  toggleMute: () => Promise<void>;
  toggleShuffle: () => Promise<void>;
  cycleRepeat: () => Promise<void>;
  queueAddNext: (track: Track) => Promise<void>;
  queueAddEnd: (track: Track) => Promise<void>;
  queueAddTracksNext: (tracks: Track[], label?: string) => Promise<void>;
  queueAddTracksEnd: (tracks: Track[], label?: string) => Promise<void>;
  queueClearPriority: () => Promise<void>;
  queueRemove: (index: number) => Promise<void>;
  queueMove: (fromIndex: number, toIndex: number) => Promise<void>;
  queueJump: (index: number) => Promise<void>;
  queueClear: () => Promise<void>;
  queueUndo: () => Promise<void>;
  setShuffleMode: (mode: ShuffleMode) => Promise<void>;
  queueReshuffle: () => Promise<void>;
  queueClearHistory: () => Promise<void>;

  // Library & Playlist actions
  toggleSaveAlbum: (album: AlbumSummary) => Promise<boolean>;
  toggleFavoriteTrack: (track: Track) => Promise<boolean>;
  createPlaylist: (name: string, description?: string) => Promise<Playlist>;
  renamePlaylist: (playlistId: string, name: string, description?: string) => Promise<Playlist>;
  deletePlaylist: (playlistId: string) => Promise<void>;
  addTrackToPlaylist: (playlistId: string, track: Track) => Promise<Playlist>;
  removeTrackFromPlaylist: (playlistId: string, trackId: string) => Promise<Playlist>;
  refreshLibrary: () => Promise<void>;
  refreshProviderStatus: () => Promise<void>;
  syncSpotifyLibrary: () => Promise<SpotifySyncReport | null>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;

  // Notifications
  pushToast: (level: ToastEvent['level'], message: string) => void;
  dismissToast: (id: string) => void;
}

/** Rapid seeks (held arrow key, wheel) are coalesced into one backend call. */
const SEEK_COALESCE_MS = 55;

const seekReconciler = new SeekReconciler();
let pendingSeekTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSeekResolvers: (() => void)[] = [];

export const usePlayerStore = create<PlayerStoreState>((set, get) => {
  const handleTrackChanged = (track: Track | null) => {
    const nextId = track?.id ?? null;
    if (nextId === lastResolvedTrackId) return;
    lastResolvedTrackId = nextId;

    const seq = ++trackChangeSeq;

    if (!track) {
      set({ lyrics: null, lyricsLoading: false });
      useThemeStore.getState().resetSpotInks();
      return;
    }

    // 1. Extract OKLab album spot inks & 5-tone palette
    if (track.artworkUrl) {
      void extractAlbumPalette(track.artworkUrl)
        .then((palette) => {
          if (seq !== trackChangeSeq) return;
          useThemeStore.getState().setAlbumPalette(palette);
        })
        .catch(() => {});
    } else {
      useThemeStore.getState().resetSpotInks();
    }

    // 2. Immediately clear previous track's lyrics so stale lyrics NEVER flash or overlay!
    set({ lyrics: null, lyricsLoading: true });
    void bridge
      .getLyrics(track)
      .then((doc) => {
        if (seq !== trackChangeSeq) return;
        set({ lyrics: doc, lyricsLoading: false });
      })
      .catch(() => {
        if (seq !== trackChangeSeq) return;
        set({
          lyrics: {
            trackId: track.id,
            source: 'none',
            hasWordSync: false,
            hasLineSync: false,
            isInstrumental: false,
            language: null,
            lines: [],
            plainText: null,
          },
          lyricsLoading: false,
        });
      });
  };

  const applySnapshot = (snap: PlaybackSnapshot, nextPriorityOverride?: number) => {
    const prevState = get();

    const rawQueue = Array.isArray(snap.queue) ? snap.queue : [];
    const rawHistory = Array.isArray(snap.queueHistory) ? snap.queueHistory : [];

    // Preserve object/array references when structurally identical so 10Hz ticks or
    // redundant full snapshots never trigger cascading re-renders across TitleBar,
    // SearchView, QueueDrawer, and SpatialSidebar.
    const currentTrack = sameTrack(prevState.currentTrack, snap.currentTrack ?? null)
      ? prevState.currentTrack
      : (snap.currentTrack ?? null);
    const queue = sameTrackList(prevState.queue, rawQueue) ? prevState.queue : rawQueue;
    const queueHistory = sameTrackList(prevState.queueHistory, rawHistory)
      ? prevState.queueHistory
      : rawHistory;

    const normalized: PlaybackSnapshot = {
      ...EMPTY_SNAPSHOT,
      ...snap,
      currentTrack,
      queue,
      queueHistory,
      error: snap.error ?? null,
    };
    seekReconciler.reconcile(normalized, performance.now());

    // A path only ever describes the snapshot's own track: no track (or an omitted path) clears
    // it so a stale source never lingers. Structurally equal paths keep their reference, so
    // subscribers don't re-render on every position tick.
    const incomingPath = normalized.currentTrack ? normalizePlaybackPath(normalized.playbackPath) : null;
    const playbackPath = samePlaybackPath(prevState.playbackPath, incomingPath)
      ? prevState.playbackPath
      : incomingPath;
    const previewAvailable = Boolean(normalized.currentTrack && normalized.previewAvailable);
    normalized.playbackPath = playbackPath;
    normalized.previewAvailable = previewAvailable;

    const maxRemaining = Math.max(
      0,
      normalized.queue.length - (normalized.queueIndex >= 0 ? normalized.queueIndex + 1 : 0)
    );
    let nextPriority =
      nextPriorityOverride !== undefined ? nextPriorityOverride : prevState.priorityCount;
    if (nextPriorityOverride === undefined) {
      if (normalized.queue.length === 0) {
        nextPriority = 0;
      } else if (
        prevState.queueIndex >= 0 &&
        normalized.queueIndex > prevState.queueIndex &&
        prevState.queue.length === normalized.queue.length
      ) {
        nextPriority = Math.max(0, nextPriority - (normalized.queueIndex - prevState.queueIndex));
      }
    }
    // The engine tracks Play Next itself; the local estimate is only for older backends.
    if (typeof normalized.playNextCount === 'number') nextPriority = normalized.playNextCount;
    nextPriority = Math.max(0, Math.min(nextPriority, maxRemaining));

    // Guard optimistic volume/mute against stale backend broadcasts while a drag is pending or in flight
    const volumeDragActive =
      pendingVolumeTimer !== null ||
      pendingVolumeValue !== null ||
      (volumeInFlightCount > 0 && lastSetVolumeSeq === volumeRequestSeq);
    const effectiveVolume = volumeDragActive ? prevState.volume : normalized.volume;
    const effectiveMuted = volumeDragActive ? prevState.muted : normalized.muted;
    normalized.volume = effectiveVolume;
    normalized.muted = effectiveMuted;

    set({
      snapshot: normalized,
      isPlaying: normalized.isPlaying,
      isBuffering: normalized.isBuffering,
      currentTrack,
      positionMs: normalized.positionMs,
      durationMs: normalized.durationMs,
      volume: effectiveVolume,
      muted: effectiveMuted,
      shuffle: normalized.shuffle,
      repeatMode: normalized.repeatMode,
      queue,
      queueIndex: normalized.queueIndex,
      priorityCount: nextPriority,
      shuffleMode: normalized.shuffleMode ?? 'tracks',
      queueHistory,
      queueUndoDepth: normalized.queueUndoDepth ?? 0,
      audioCaptureActive: normalized.audioCaptureActive,
      error: normalized.error ?? null,
      playbackPath,
      previewAvailable,
    });

    audioStreamBridge.setPreviewPlaybackState({
      isPlaying: normalized.isPlaying,
      trackId: currentTrack?.id ?? null,
      positionMs: normalized.positionMs,
      durationMs: normalized.durationMs,
      captureModeLabel: normalized.audioCaptureActive,
    });

    handleTrackChanged(currentTrack);
  };

  const applyTick = (tick: PlaybackTick) => {
    const prev = get();
    const nextDur = tick.durationMs > 0 ? tick.durationMs : prev.durationMs;
    const nextCapture = tick.audioCaptureActive ?? prev.audioCaptureActive;
    const incomingPath =
      tick.playbackPath !== undefined
        ? prev.currentTrack
          ? normalizePlaybackPath(tick.playbackPath)
          : null
        : prev.playbackPath;
    const playbackPath = samePlaybackPath(prev.playbackPath, incomingPath)
      ? prev.playbackPath
      : incomingPath;

    const probe: PlaybackSnapshot = {
      ...prev.snapshot,
      isPlaying: tick.isPlaying,
      isBuffering: tick.isBuffering,
      positionMs: tick.positionMs,
      durationMs: nextDur,
      outputLatencyMs: tick.outputLatencyMs ?? prev.snapshot.outputLatencyMs,
      clockMonoMs: tick.clockMonoMs ?? prev.snapshot.clockMonoMs,
      seekSeq: tick.seekSeq ?? prev.snapshot.seekSeq,
      audioCaptureActive: nextCapture,
      playbackPath,
    };
    seekReconciler.reconcile(probe, performance.now());
    const nextPos = probe.positionMs;

    if (
      nextPos === prev.positionMs &&
      nextDur === prev.durationMs &&
      tick.isPlaying === prev.isPlaying &&
      tick.isBuffering === prev.isBuffering &&
      nextCapture === prev.audioCaptureActive &&
      playbackPath === prev.playbackPath &&
      probe.clockMonoMs === prev.snapshot.clockMonoMs &&
      probe.outputLatencyMs === prev.snapshot.outputLatencyMs &&
      probe.seekSeq === prev.snapshot.seekSeq
    ) {
      return;
    }

    set({
      snapshot: probe,
      isPlaying: tick.isPlaying,
      isBuffering: tick.isBuffering,
      positionMs: nextPos,
      durationMs: nextDur,
      audioCaptureActive: nextCapture,
      playbackPath,
    });

    audioStreamBridge.setPreviewPlaybackState({
      isPlaying: tick.isPlaying,
      trackId: prev.currentTrack?.id ?? null,
      positionMs: nextPos,
      durationMs: nextDur,
      captureModeLabel: nextCapture,
    });
  };

  return {
    snapshot: EMPTY_SNAPSHOT,
    isPlaying: EMPTY_SNAPSHOT.isPlaying,
    isBuffering: EMPTY_SNAPSHOT.isBuffering,
    currentTrack: EMPTY_SNAPSHOT.currentTrack,
    positionMs: EMPTY_SNAPSHOT.positionMs,
    durationMs: EMPTY_SNAPSHOT.durationMs,
    volume: EMPTY_SNAPSHOT.volume,
    muted: EMPTY_SNAPSHOT.muted,
    shuffle: EMPTY_SNAPSHOT.shuffle,
    repeatMode: EMPTY_SNAPSHOT.repeatMode,
    queue: EMPTY_SNAPSHOT.queue,
    queueIndex: EMPTY_SNAPSHOT.queueIndex,
    priorityCount: 0,
    shuffleMode: 'tracks',
    queueHistory: [],
    queueUndoDepth: 0,
    audioCaptureActive: EMPTY_SNAPSHOT.audioCaptureActive,
    error: null,
    playbackPath: null,
    previewAvailable: false,

    lyrics: null,
    lyricsLoading: false,
    providerStatus: null,
    settings: null,
    savedAlbumIds: new Set<string>(),
    savedAlbums: [],
    favoriteTrackIds: new Set<string>(),
    favoriteTracks: [],
    playlists: [],
    scanProgress: null,
    toasts: [],
    initialized: false,

    init: async () => {
      if (get().initialized) return;
      if (initPromise) return initPromise;

      initPromise = (async () => {
        const registeredUnsubs: Array<() => void> = [];
        let receivedLiveSnapshot = false;
        const trackUnsub = (p: Promise<() => void>) =>
          p.then((fn) => {
            registeredUnsubs.push(fn);
            return fn;
          });
        try {
          // Parallelize independent boot IPCs instead of a serial waterfall.
          const unsubSettings = onSettingsChanged((nextSettings) => {
            set({ settings: nextSettings });
          });
          registeredUnsubs.push(unsubSettings);

          await Promise.all([
            bridge.getSettings().then((s) => {
              set({ settings: s });
              useThemeStore.getState().hydrateFromSettings(s);
              useVisualizerStore.getState().hydrateFromSettings(s);
              return s;
            }),
            trackUnsub(
              bridge.onPlaybackState((snap) => {
                receivedLiveSnapshot = true;
                applySnapshot(snap);
              })
            ),
            trackUnsub(bridge.onPlaybackTick((tick) => applyTick(tick))),
            trackUnsub(bridge.onProviderStatus((status) => set({ providerStatus: status }))),
            trackUnsub(
              bridge.onScanProgress((progress) => {
                set({ scanProgress: progress });
                if (progress.total > 0 && progress.scanned >= progress.total) {
                  setTimeout(() => {
                    const cur = get().scanProgress;
                    if (cur && cur.scanned >= cur.total) {
                      set({ scanProgress: null });
                    }
                  }, 2200);
                }
              })
            ),
            trackUnsub(bridge.onToast((toast) => get().pushToast(toast.level, toast.message))),
            trackUnsub(bridge.onLibraryUpdated(() => void get().refreshLibrary())),
            trackUnsub(
              bridge.onLyricsUpdated((doc) => {
                const activeId = get().snapshot.currentTrack?.id;
                if (activeId && doc.trackId === activeId) {
                  set({ lyrics: doc, lyricsLoading: false });
                }
              })
            ),
            bridge.getPlaybackState().then((snapshot) => {
              if (!receivedLiveSnapshot) {
                applySnapshot(snapshot);
              }
            }),
            audioStreamBridge.start(),
            get().refreshLibrary(),
            get().refreshProviderStatus(),
          ]);

          unsubscribers = registeredUnsubs;
          set({ initialized: true });
        } catch (err) {
          for (const fn of registeredUnsubs) {
            try {
              fn();
            } catch {
              // ignore
            }
          }
          console.error('[SYNAPSE playerStore] Initialization error:', err);
          set({ initialized: true });
        } finally {
          initPromise = null;
        }
      })();

      return initPromise;
    },

    dispose: () => {
      for (const fn of unsubscribers) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      unsubscribers = [];
      if (pendingVolumeTimer) {
        clearTimeout(pendingVolumeTimer);
        pendingVolumeTimer = null;
      }
      pendingVolumeValue = null;
      volumeInFlightCount = 0;
      lastSetVolumeSeq = 0;
      audioStreamBridge.stop();
      set({ initialized: false });
    },

    playTrack: async (track, queue, startIndex, positionMs) => {
      try {
        const autoOpen = get().settings?.autoOpenVisualizer ?? true;
        if (autoOpen) {
          useNavigationStore.getState().setFullscreen(true);
        }
        const snap = await bridge.playTrack(track, queue ?? null, startIndex ?? null, positionMs);
        applySnapshot(snap, 0);
      } catch (err) {
        get().pushToast('error', `Playback failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    playAlbum: async (albumId, startIndex) => {
      try {
        const autoOpen = get().settings?.autoOpenVisualizer ?? true;
        if (autoOpen) {
          useNavigationStore.getState().setFullscreen(true);
        }
        const snap = await bridge.playAlbum(albumId, startIndex ?? 0);
        applySnapshot(snap, 0);
      } catch (err) {
        get().pushToast('error', `Failed to play album: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    playPreview: () => {
      // One request at a time: a double click must not restart the clip twice.
      if (previewInFlight) return previewInFlight;
      previewInFlight = (async () => {
        try {
          const snap = await bridge.playPreview();
          applySnapshot(snap);
        } catch (err) {
          get().pushToast(
            'error',
            `Preview failed: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          previewInFlight = null;
        }
      })();
      return previewInFlight;
    },

    togglePlayPause: async () => {
      try {
        const snap = await bridge.togglePlayPause();
        applySnapshot(snap);
      } catch (err) {
        get().pushToast('error', `Toggle play failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    next: async () => {
      // Several skips in a row: only the last answer counts, so an earlier one arriving late
      // can't flip the display back to a song already skipped.
      const seq = ++skipSeq;
      try {
        const snap = await bridge.nextTrack();
        if (seq === skipSeq) applySnapshot(snap);
      } catch (err) {
        get().pushToast('error', `Next track failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    prev: async () => {
      const seq = ++skipSeq;
      try {
        const snap = await bridge.prevTrack();
        if (seq === skipSeq) applySnapshot(snap);
      } catch (err) {
        get().pushToast('error', `Previous track failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    seek: (positionMs) => {
      const state = get();
      const durationMs = state.durationMs || state.currentTrack?.durationMs || 0;
      const target = Math.round(
        Math.max(0, durationMs > 0 ? Math.min(durationMs, positionMs) : positionMs)
      );

      // Optimistically update every position consumer immediately for zero-lag scrubbing.
      // Clear `clockMonoMs` so PlaybackClock never adds old IPC transit delay onto `target`.
      seekReconciler.arm(
        state.currentTrack?.id ?? null,
        target,
        performance.now(),
        state.snapshot.seekSeq
      );
      set((s) => ({
        positionMs: target,
        snapshot: { ...s.snapshot, positionMs: target, clockMonoMs: undefined },
      }));

      if (pendingSeekTimer) clearTimeout(pendingSeekTimer);
      return new Promise<void>((resolve) => {
        pendingSeekResolvers.push(resolve);
        pendingSeekTimer = setTimeout(() => {
          pendingSeekTimer = null;
          const resolvers = pendingSeekResolvers;
          pendingSeekResolvers = [];
          bridge
            .seekTo(target)
            .then((snap) => applySnapshot(snap))
            .catch(() => {
              // a corrective snapshot arrives with the next playback tick
              seekReconciler.clear();
            })
            .finally(() => resolvers.forEach((fn) => fn()));
        }, SEEK_COALESCE_MS);
      });
    },

    setVolume: async (volume) => {
      const clamped = Math.max(0, Math.min(1, volume));
      lastSetVolumeSeq = ++volumeRequestSeq;
      set((s) => ({
        volume: clamped,
        muted: clamped > 0 ? false : s.muted,
        snapshot: { ...s.snapshot, volume: clamped, muted: clamped > 0 ? false : s.muted },
      }));
      // Coalesce high-frequency slider drags so pointermove never floods 120 IPCs/sec
      pendingVolumeValue = clamped;
      if (pendingVolumeTimer) return;
      pendingVolumeTimer = setTimeout(() => {
        pendingVolumeTimer = null;
        const v = pendingVolumeValue;
        pendingVolumeValue = null;
        if (v === null) return;
        const sentSeq = volumeRequestSeq;
        volumeInFlightCount += 1;
        void bridge
          .setVolume(v)
          .then((snap) => {
            volumeInFlightCount = Math.max(0, volumeInFlightCount - 1);
            if (sentSeq !== volumeRequestSeq || pendingVolumeValue !== null) {
              const cur = get();
              applySnapshot({ ...snap, volume: cur.volume, muted: cur.muted });
            } else {
              applySnapshot(snap);
            }
          })
          .catch(() => {
            volumeInFlightCount = Math.max(0, volumeInFlightCount - 1);
            // ignore transient errors while dragging volume slider
          });
      }, 45);
    },

    toggleMute: async () => {
      if (pendingVolumeTimer) {
        clearTimeout(pendingVolumeTimer);
        pendingVolumeTimer = null;
      }
      pendingVolumeValue = null;
      const reqSeq = ++volumeRequestSeq;
      try {
        const snap = await bridge.toggleMute();
        if (reqSeq !== volumeRequestSeq || pendingVolumeValue !== null) {
          const cur = get();
          applySnapshot({ ...snap, volume: cur.volume, muted: cur.muted });
        } else {
          applySnapshot(snap);
        }
      } catch {
        // ignore
      }
    },

    toggleShuffle: async () => {
      try {
        const snap = await bridge.toggleShuffle();
        applySnapshot(snap);
      } catch {
        // ignore
      }
    },

    cycleRepeat: async () => {
      try {
        const snap = await bridge.cycleRepeat();
        applySnapshot(snap);
      } catch {
        // ignore
      }
    },

    queueAddNext: async (track) => {
      try {
        const prevPriority = get().priorityCount;
        const snap = await bridge.queueAddNext(track);
        applySnapshot(snap, prevPriority + 1);
        get().pushToast('info', `Playing next: ${track.title}`);
      } catch (err) {
        get().pushToast('error', `Queue error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    queueAddEnd: async (track) => {
      try {
        const prevPriority = get().priorityCount;
        const snap = await bridge.queueAddEnd(track);
        applySnapshot(snap, prevPriority);
        get().pushToast('info', `Queued at end: ${track.title}`);
      } catch (err) {
        get().pushToast('error', `Queue error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    queueAddTracksNext: async (tracks, label) => {
      if (tracks.length === 0) return;
      try {
        const prevPriority = get().priorityCount;
        // One edit (one undo step); the engine keeps them in order after earlier Play Next picks.
        const snap = await bridge.queueAddNextMany(tracks);
        applySnapshot(snap, prevPriority + tracks.length);
        get().pushToast(
          'success',
          label
            ? `Playing next: ${label} (${tracks.length} tracks)`
            : `Playing next: ${tracks.length} tracks`
        );
      } catch (err) {
        get().pushToast('error', `Queue error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    queueAddTracksEnd: async (tracks, label) => {
      if (tracks.length === 0) return;
      try {
        const prevPriority = get().priorityCount;
        const snap = await bridge.queueAddEndMany(tracks);
        applySnapshot(snap, prevPriority);
        get().pushToast(
          'success',
          label
            ? `Queued after current: ${label} (${tracks.length} tracks)`
            : `Added ${tracks.length} tracks to end of queue`
        );
      } catch (err) {
        get().pushToast('error', `Queue error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    queueClearPriority: async () => {
      try {
        if (get().priorityCount > 0) applySnapshot(await bridge.queueClearPriority());
      } catch {
        get().pushToast('error', 'Could not clear Play Next.');
      }
    },

    queueRemove: async (index) => {
      try {
        const { queueIndex, priorityCount } = get();
        const inPriority = index > queueIndex && index <= queueIndex + priorityCount;
        const snap = await bridge.queueRemove(index);
        applySnapshot(snap, inPriority ? Math.max(0, priorityCount - 1) : priorityCount);
      } catch {
        // ignore
      }
    },

    queueMove: async (fromIndex, toIndex) => {
      try {
        const { queueIndex, priorityCount } = get();
        const priorityEnd = queueIndex + priorityCount;
        let nextPriority = priorityCount;
        if (fromIndex > priorityEnd && toIndex > queueIndex && toIndex <= priorityEnd) {
          nextPriority = priorityCount + 1;
        } else if (fromIndex > queueIndex && fromIndex <= priorityEnd && toIndex > priorityEnd) {
          nextPriority = Math.max(0, priorityCount - 1);
        }
        const snap = await bridge.queueMove(fromIndex, toIndex);
        applySnapshot(snap, nextPriority);
      } catch {
        // ignore
      }
    },

    queueJump: async (index) => {
      try {
        const snap = await bridge.queueJump(index);
        applySnapshot(snap);
      } catch {
        // ignore
      }
    },

    queueClear: async () => {
      try {
        const snap = await bridge.queueClear();
        applySnapshot(snap, 0);
      } catch {
        // ignore
      }
    },

    queueUndo: async () => {
      try {
        if (get().queueUndoDepth <= 0) return;
        applySnapshot(await bridge.queueUndo());
        get().pushToast('info', 'Queue change undone');
      } catch (err) {
        get().pushToast('error', `Queue error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    setShuffleMode: async (mode) => {
      try {
        applySnapshot(await bridge.setShuffleMode(mode));
      } catch {
        // ignore
      }
    },

    queueReshuffle: async () => {
      try {
        applySnapshot(await bridge.queueReshuffle());
      } catch {
        // ignore
      }
    },

    queueClearHistory: async () => {
      try {
        applySnapshot(await bridge.queueClearHistory());
      } catch {
        // ignore
      }
    },

    toggleSaveAlbum: async (album) => {
      // The stored record can differ from the card: Discover albums are saved as their Spotify album.
      const { saved, album: stored } = await bridge.toggleSaveAlbum(album);
      set((s) => {
        const nextIds = new Set(s.savedAlbumIds);
        let nextAlbums = [...s.savedAlbums];
        if (saved) {
          nextIds.add(album.id);
          nextIds.add(stored.id);
          if (!nextAlbums.some((a) => a.id === stored.id)) {
            nextAlbums = [{ ...stored, isSaved: true }, ...nextAlbums];
          }
        } else {
          nextIds.delete(album.id);
          nextIds.delete(stored.id);
          nextAlbums = nextAlbums.filter((a) => a.id !== album.id && a.id !== stored.id);
        }
        return { savedAlbumIds: nextIds, savedAlbums: nextAlbums };
      });
      get().pushToast(
        'success',
        saved
          ? stored.provider === 'spotify' && album.provider !== 'spotify'
            ? `Saved from Spotify: ${stored.title}`
            : `Saved to library: ${stored.title}`
          : `Removed: ${album.title}`
      );
      return saved;
    },

    toggleFavoriteTrack: async (track) => {
      const isFav = await bridge.toggleFavoriteTrack(track);
      set((s) => {
        const nextIds = new Set(s.favoriteTrackIds);
        let nextTracks = [...s.favoriteTracks];
        if (isFav) {
          nextIds.add(track.id);
          if (!nextTracks.some((t) => t.id === track.id)) {
            nextTracks = [{ ...track, isFavorite: true }, ...nextTracks];
          }
        } else {
          nextIds.delete(track.id);
          nextTracks = nextTracks.filter((t) => t.id !== track.id);
        }
        return { favoriteTrackIds: nextIds, favoriteTracks: nextTracks };
      });
      return isFav;
    },

    createPlaylist: async (name, description) => {
      try {
        const playlist = await bridge.createPlaylist(name, description ?? null);
        set((s) => ({ playlists: [playlist, ...s.playlists] }));
        get().pushToast('success', `Created "${playlist.name}"`);
        return playlist;
      } catch (err) {
        get().pushToast(
          'error',
          `Could not create playlist: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },

    renamePlaylist: async (playlistId, name, description) => {
      try {
        const updated = await bridge.renamePlaylist(playlistId, name, description ?? null);
        set((s) => ({
          playlists: s.playlists.map((p) =>
            p.id === playlistId
              ? { ...updated, tracks: updated.tracks ?? p.tracks }
              : p
          ),
        }));
        get().pushToast('success', `Renamed to "${updated.name}"`);
        return updated;
      } catch (err) {
        get().pushToast(
          'error',
          `Could not rename playlist: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },

    deletePlaylist: async (playlistId) => {
      try {
        const existing = get().playlists.find((p) => p.id === playlistId);
        await bridge.deletePlaylist(playlistId);
        set((s) => ({ playlists: s.playlists.filter((p) => p.id !== playlistId) }));
        get().pushToast('info', existing ? `Deleted "${existing.name}"` : 'Playlist deleted');
      } catch (err) {
        get().pushToast(
          'error',
          `Could not delete playlist: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },

    addTrackToPlaylist: async (playlistId, track) => {
      try {
        const updated = await bridge.addTrackToPlaylist(playlistId, track);
        set((s) => ({
          playlists: s.playlists.map((p) => (p.id === playlistId ? updated : p)),
        }));
        // Worth a word only when it differs from what you'd assume: the track isn't on Spotify,
        // so it sits in this playlist inside Synapse and not in the Spotify app.
        const onSpotify = (t: Track) =>
          t.id.startsWith('spotify:track:') || Boolean(t.streamUri?.startsWith('spotify:track:'));
        const stored = updated.tracks?.find((t) => t.id === track.id);
        const synapseOnly =
          playlistId.startsWith('spotify:playlist:') && Boolean(stored) && !onSpotify(stored as Track);
        get().pushToast(
          'success',
          synapseOnly
            ? `Added to "${updated.name}" · not on Spotify, kept in Synapse`
            : `Added to "${updated.name}"`
        );
        return updated;
      } catch (err) {
        get().pushToast(
          'error',
          `Could not add track to playlist: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },

    removeTrackFromPlaylist: async (playlistId, trackId) => {
      try {
        const updated = await bridge.removeTrackFromPlaylist(playlistId, trackId);
        set((s) => ({
          playlists: s.playlists.map((p) => (p.id === playlistId ? updated : p)),
        }));
        get().pushToast('info', `Removed from "${updated.name}"`);
        return updated;
      } catch (err) {
        get().pushToast(
          'error',
          `Could not remove track from playlist: ${err instanceof Error ? err.message : String(err)}`
        );
        throw err;
      }
    },

    refreshLibrary: async () => {
      if (libraryRefreshInFlight) {
        libraryRefreshQueued = true;
        return libraryRefreshInFlight;
      }
      libraryRefreshInFlight = (async () => {
        try {
          do {
            libraryRefreshQueued = false;
            const [savedAlbums, favoriteTracks, playlists, aliasIds] = await Promise.all([
              bridge.getSavedAlbums(),
              bridge.getFavoriteTracks(),
              bridge.getPlaylists(),
              bridge.getSavedAlbumAliasIds().catch(() => [] as string[]),
            ]);
            const current = get();
            const patch: Partial<PlayerStoreState> = {};

            if (!sameIdSequence(current.savedAlbums, savedAlbums)) {
              patch.savedAlbums = savedAlbums;
              patch.savedAlbumIds = new Set([...savedAlbums.map((a) => a.id), ...aliasIds]);
            }
            if (!sameIdSequence(current.favoriteTracks, favoriteTracks)) {
              patch.favoriteTracks = favoriteTracks;
              patch.favoriteTrackIds = new Set(favoriteTracks.map((t) => t.id));
            }
            if (!samePlaylists(current.playlists, playlists)) {
              patch.playlists = playlists;
            }

            if (Object.keys(patch).length > 0) {
              set(patch);
            }
          } while (libraryRefreshQueued);
        } catch (err) {
          console.warn('[SYNAPSE playerStore] Failed to refresh library:', err);
        } finally {
          libraryRefreshInFlight = null;
        }
      })();
      return libraryRefreshInFlight;
    },

    refreshProviderStatus: async () => {
      if (providerStatusInFlight) {
        providerStatusQueued = true;
        return providerStatusInFlight;
      }
      providerStatusInFlight = (async () => {
        try {
          do {
            providerStatusQueued = false;
            const providerStatus = await bridge.getProviderStatus();
            set({ providerStatus });
          } while (providerStatusQueued);
        } catch (err) {
          console.warn('[SYNAPSE playerStore] Failed to refresh provider status:', err);
        } finally {
          providerStatusInFlight = null;
        }
      })();
      return providerStatusInFlight;
    },

    syncSpotifyLibrary: async () => {
      try {
        const report = await bridge.syncSpotifyLibrary();
        await Promise.all([get().refreshLibrary(), get().refreshProviderStatus()]);
        get().pushToast(
          'success',
          `Synced ${report.albumsSynced} albums, ${report.tracksSynced} liked tracks, ${report.playlistsSynced} playlists from Spotify`
        );
        return report;
      } catch (err) {
        get().pushToast(
          'error',
          `Spotify sync failed: ${err instanceof Error ? err.message : String(err)}`
        );
        return null;
      }
    },

    updateSettings: async (patch) => {
      const saved = await bridge.patchSettings(patch);
      set({ settings: saved });
      useThemeStore.getState().hydrateFromSettings(saved);
      useVisualizerStore.getState().hydrateFromSettings(saved);
      return saved;
    },

    pushToast: (level, message) => {
      const id = `toast-${++toastSeq}-${Date.now()}`;
      const item: ToastItem = { id, level, message, createdAt: Date.now() };
      set((s) => ({ toasts: [...s.toasts.slice(-4), item] }));
      // Confirmations are a glance; problems stay long enough to read.
      setTimeout(() => {
        get().dismissToast(id);
      }, level === 'error' || level === 'warn' ? 5000 : 2200);
    },

    dismissToast: (id) => {
      const target = get().toasts.find((t) => t.id === id);
      if (!target || target.leaving) return;
      // Play the exit (slide out, then collapse) before removing it.
      set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }));
      setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      }, TOAST_EXIT_MS);
    },
  };
});
