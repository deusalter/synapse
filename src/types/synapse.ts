export type ProviderKind = 'local' | 'deezer' | 'spotify' | 'netease' | 'musicbrainz';

export type ReleaseType = 'album' | 'ep' | 'single' | 'compilation' | 'live' | 'other';

export interface Track {
  id: string;
  provider: ProviderKind;
  providerId: string;
  title: string;
  artistName: string;
  artistId?: string | null;
  albumTitle: string;
  albumId?: string | null;
  albumArtist?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  durationMs: number;
  artworkUrl?: string | null;
  publicArtworkUrl?: string | null;
  previewUrl?: string | null;
  streamUri?: string | null;
  isrc?: string | null;
  releaseYear?: number | null;
  explicit?: boolean;
  bitrateKbps?: number | null;
  format?: string | null;
  isFavorite?: boolean;
  isPreviewOnly?: boolean;
}

export interface AlbumSummary {
  id: string;
  provider: ProviderKind;
  providerId: string;
  title: string;
  artistName: string;
  artistId?: string | null;
  artworkUrl?: string | null;
  releaseDate?: string | null;
  releaseYear?: number | null;
  releaseType: ReleaseType;
  trackCount?: number | null;
  genre?: string | null;
  label?: string | null;
  catalogNumber?: string | null;
  isSaved?: boolean;
}

export interface AlbumDetail extends AlbumSummary {
  durationMs: number;
  tracks: Track[];
  copyright?: string | null;
  upc?: string | null;
  musicbrainzId?: string | null;
  description?: string | null;
  moreByArtist: AlbumSummary[];
}

export interface ArtistSummary {
  id: string;
  provider: ProviderKind;
  providerId: string;
  name: string;
  imageUrl?: string | null;
  followers?: number | null;
  albumCount?: number | null;
  genres: string[];
}

export interface ArtistDetail extends ArtistSummary {
  bio?: string | null;
  albums: AlbumSummary[];
  epsAndSingles: AlbumSummary[];
  compilations: AlbumSummary[];
  topTracks: Track[];
  relatedArtists: ArtistSummary[];
}

export interface Playlist {
  id: string;
  name: string;
  description?: string | null;
  artworkUrl?: string | null;
  provider: ProviderKind;
  trackCount: number;
  createdAt: number;
  updatedAt: number;
  tracks?: Track[];
}

export interface SearchResults {
  query: string;
  albums: AlbumSummary[];
  artists: ArtistSummary[];
  tracks: Track[];
  playlists: Playlist[];
}

export interface EditorialShelf {
  id: string;
  code: string;
  title: string;
  subtitle: string;
  albums: AlbumSummary[];
}

export interface DiscoverPayload {
  featuredAlbums: AlbumSummary[];
  chartAlbums: AlbumSummary[];
  chartTracks: Track[];
  editorialShelves: EditorialShelf[];
  recentLocalAlbums: AlbumSummary[];
}

export interface LyricSyllable {
  startMs: number;
  endMs: number;
  text: string;
}

export interface LyricLine {
  startMs: number;
  endMs: number;
  text: string;
  translation?: string | null;
  romanization?: string | null;
  syllables?: LyricSyllable[] | null;
  isBackground?: boolean;
}

export interface LyricsAttribution {
  providerName: string;
  providerUrl?: string | null;
  submitterName?: string | null;
  submitterUrl?: string | null;
}

export interface LyricsDocument {
  trackId: string;
  source: 'local' | 'betterlyrics' | 'unison' | 'netease' | 'lrclib' | 'none' | string;
  hasWordSync: boolean;
  hasLineSync: boolean;
  isInstrumental: boolean;
  language?: string | null;
  lines: LyricLine[];
  plainText?: string | null;
  attribution?: LyricsAttribution | null;
}

export type RepeatMode = 'off' | 'all' | 'one';
export type ShuffleMode = 'tracks' | 'albums';
export type AudioCaptureMode = 'auto' | 'direct_pcm' | 'wasapi_process' | 'wasapi_system';

/** Where the playing audio actually comes from. 'preview' is a 30-second clip. */
export type PlaybackSource = 'local' | 'spotify' | 'netease' | 'preview';

/** The resolved playback path for the current track, as reported by the engine. */
export interface PlaybackPath {
  source: PlaybackSource;
  format: string | null;
  bitrateKbps: number | null;
  outputDevice: string | null;
  outputSampleRate: number | null;
  sourceSampleRate: number | null;
  /** Plain-English reason this source was picked (or why it fell back). */
  reason: string;
}

/**
 * Source preference for catalog tracks (Deezer/MusicBrainz results that need a playable match).
 * auto: local lossless > Spotify > local lossy. Direct local/Spotify/NetEase picks keep their provider.
 */
export type PlaybackPreference = 'auto' | 'local' | 'spotify';

export interface PlaybackSnapshot {
  isPlaying: boolean;
  isBuffering: boolean;
  currentTrack: Track | null;
  positionMs: number;
  durationMs: number;
  /** Live measured OS/hardware output delivery latency in ms (already subtracted where applicable). */
  outputLatencyMs?: number;
  /** Backend monotonic clock (ms since process boot) when `positionMs` was sampled. */
  clockMonoMs?: number;
  /** Monotonic seek sequence incremented by backend on each seek acknowledgment. */
  seekSeq?: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  queue: Track[];
  queueIndex: number;
  /** 'albums' shuffles whole albums, each kept in track order. */
  shuffleMode?: ShuffleMode;
  /** While shuffled: each entry's place in the unshuffled order (parallel to `queue`). */
  queueOrigin?: number[];
  /** Entries right after `queueIndex` added with Play Next; they play first, in order. */
  playNextCount?: number;
  /** Tracks that played before the current one, oldest first (what Previous goes back to). */
  queueHistory?: Track[];
  /** Queue edits that `queueUndo` can still revert. */
  queueUndoDepth?: number;
  audioCaptureActive: string;
  error?: string | null;
  /** Resolved path for `currentTrack`; null/absent when nothing is loaded. */
  playbackPath?: PlaybackPath | null;
  /** A 30-second preview clip can be played for the current track (see `play_preview`). */
  previewAvailable?: boolean;
}

export interface PlaybackTick {
  isPlaying: boolean;
  isBuffering: boolean;
  positionMs: number;
  durationMs: number;
  outputLatencyMs?: number;
  clockMonoMs?: number;
  seekSeq?: number;
  audioCaptureActive?: string;
  playbackPath?: PlaybackPath | null;
}

export type SpotifyDiagnosticId = 'session' | 'search' | 'stream';
export type SpotifyDiagnosticStatus = 'ok' | 'error' | 'skipped';

/** One step of `spotify_playback_diagnostics` (never plays audio, never returns credentials). */
export interface SpotifyDiagnosticCheck {
  id: SpotifyDiagnosticId;
  status: SpotifyDiagnosticStatus;
  detail: string;
}

export interface ProviderStatus {
  spotifyConnected: boolean;
  spotifyUser?: string | null;
  spotifyHasWebApiKey: boolean;
  neteaseConnected: boolean;
  neteaseUser?: string | null;
  lastfmConnected: boolean;
  lastfmUser?: string | null;
  lastfmPendingScrobbles: number;
  discordConnected: boolean;
  smtcActive: boolean;
  localTrackCount: number;
  localAlbumCount: number;
  localFolders: string[];
}

export type ThemeId =
  | 'nous_os'
  | 'art_flood'
  | 'tdr_y2k'
  | 'te_deck'
  | 'acid_riso'
  | 'prismatic';
export type SensoryLevel = 'hyperfocus' | 'standard' | 'overdrive';
export type ArtworkMode = 'raw' | 'bayer' | 'xerox' | 'riso_2p';
export type VisualizerFamily =
  | 'synaptic_fluid'
  | 'event_horizon'
  | 'pulsar_ridge'
  | 'gate_run'
  | 'cover_relief';
export type VisualizerPalette =
  | 'album_auto'
  | 'nous_parchment'
  | 'acid_riso'
  | 'phosphor_crt'
  | 'cobalt_xerox'
  | 'infrared_signal'
  | 'monochrome_woodcut';
export type DitherMode = 'bayer8' | 'bluenoise' | 'atkinson' | 'none';

/** Album cover as a dithered backdrop behind the app and visualizer. */
export type AlbumBackdropMode = 'off' | 'subtle' | 'full';

/** The five seed colors of a custom palette; every other token is derived from them. */
export interface PaletteSeeds {
  background: string;
  surface: string;
  text: string;
  accent: string;
  accent2: string;
}

/** Per-theme color customization. 'album' follows the playing cover's colors. */
export interface ThemePaletteOverride {
  source: 'custom' | 'album';
  seeds: PaletteSeeds;
}

/** Per-theme font choice; ids refer to FONT_CATALOG entries. */
export interface ThemeFontOverride {
  display?: string;
  body?: string;
}

export interface AppSettings {
  theme: ThemeId;
  sensoryLevel: SensoryLevel;
  artworkMode: ArtworkMode;
  visualizerFamily: VisualizerFamily;
  visualizerPalette: VisualizerPalette;
  pixelScale: number;
  ditherMode: DitherMode;
  motionIntensity: number;
  visualDensity: number;
  chromaticOffset: number;
  audioCaptureMode: AudioCaptureMode;
  discordRpcEnabled: boolean;
  lastfmEnabled: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  autoOpenVisualizer?: boolean;
  spotifyWebApiClientId?: string | null;
  lastfmApiKey?: string | null;
  lastfmApiSecret?: string | null;
  discordClientId?: string | null;
  volume: number;
  albumBackdrop?: AlbumBackdropMode;
  albumBackdropIntensity?: number;
  customPalettes?: Partial<Record<ThemeId, ThemePaletteOverride>>;
  /** Per-theme typography: font ids from the font catalog (missing = theme default). */
  customFonts?: Partial<Record<ThemeId, ThemeFontOverride>>;
  /** Which source catalog tracks resolve to (default 'auto'). */
  playbackPreference?: PlaybackPreference;
}

export interface HistoryEntry {
  id: number;
  playedAt: number;
  track: Track;
}

export interface ScanReport {
  foldersScanned: number;
  tracksIndexed: number;
  albumsIndexed: number;
  durationMs: number;
}

export interface LocalImportReport {
  importedTracks: Track[];
  foldersAdded: string[];
  tracksAdded: number;
  albumsFound: number;
}

export interface DetectedMusicFolder {
  path: string;
  label: string;
  alreadyAdded: boolean;
}

export interface NeteaseQrInit {
  key: string;
  qrUrl: string;
  qrSvg: string;
}

export interface NeteaseQrPoll {
  code: number;
  status: string;
  user?: string | null;
}

export interface LastfmAuthInit {
  token: string;
  authUrl: string;
}

export type LastfmConnectPhase = 'idle' | 'waiting' | 'connected' | 'error';

/** One-click Last.fm browser connect flow (event `synapse://lastfm-auth`). */
export interface LastfmConnectStatus {
  phase: LastfmConnectPhase;
  /** Approval page on last.fm while waiting. */
  authUrl?: string | null;
  username?: string | null;
  error?: string | null;
  /** Unix ms when the app stops waiting for approval. */
  expiresAtMs?: number | null;
  /** Synapse ships its own Last.fm API key. */
  builtinKeyAvailable: boolean;
  /** The user saved their own API key + secret (they override the built-in one). */
  hasOwnKey: boolean;
}

export interface SpotifySyncReport {
  albumsSynced: number;
  tracksSynced: number;
  playlistsSynced: number;
}

export type NavRoute =
  | { view: 'discover' }
  | { view: 'search'; initialQuery?: string }
  | { view: 'album'; albumId: string; title?: string }
  | { view: 'artist'; artistId: string; name?: string }
  | { view: 'library'; tab?: 'albums' | 'tracks' | 'playlists' | 'local' | 'history' }
  | { view: 'playlist'; playlistId: string; name?: string }
  | { view: 'settings' };

/** Result of saving/removing an album; `album` is the record actually stored or removed. */
export interface SaveAlbumOutcome {
  saved: boolean;
  album: AlbumSummary;
}

// ---------------------------------------------------------------------------
// Spotify Home ("From your Spotify" shelves on Discover)
// ---------------------------------------------------------------------------

export type SpotifyHomeItem =
  | { kind: 'playlist'; playlist: Playlist }
  | { kind: 'album'; album: AlbumSummary }
  | { kind: 'artist'; artist: ArtistSummary };

export interface SpotifyHomeShelf {
  id: string;
  title: string;
  subtitle?: string | null;
  items: SpotifyHomeItem[];
}

export interface SpotifyHomePayload {
  greeting?: string | null;
  shelves: SpotifyHomeShelf[];
  fetchedAt: number;
}
