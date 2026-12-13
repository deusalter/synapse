# SYNAPSE — Integration Contracts & Design Tokens

This document is the **single source of truth** shared by all Rust backend modules, TypeScript stores/services, WebGL2 shaders, and UI views. Any change to an IPC command, data model, or CSS token MUST be updated here.

---

## 1. Canonical Domain Models (Rust `src-tauri/src/models.rs` ↔ TS `src/types/synapse.ts`)

All Rust structs use `#[serde(rename_all = "camelCase")]`.

### `ProviderKind`
`"local" | "deezer" | "spotify" | "netease" | "musicbrainz"`

### `Track`
```ts
export interface Track {
  id: string;                  // Canonical URI e.g. "local:sha256", "deezer:12345", "spotify:track:...", "netease:12345"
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
  artworkUrl?: string | null;  // Resolved URL or synapse://art/...
  publicArtworkUrl?: string | null; // Public HTTPS URL for Discord RPC
  previewUrl?: string | null;  // Playable HTTP preview (Deezer/iTunes)
  streamUri?: string | null;   // Local file path, spotify URI, or NetEase ID
  isrc?: string | null;
  releaseYear?: number | null;
  explicit?: boolean;
  bitrateKbps?: number | null;
  format?: string | null;      // "FLAC", "MP3", "OGG", "AAC", "WAV"
  isFavorite?: boolean;
  isPreviewOnly?: boolean;
}
```

### `AlbumSummary` & `AlbumDetail`
```ts
export type ReleaseType = 'album' | 'ep' | 'single' | 'compilation' | 'live' | 'other';

export interface AlbumSummary {
  id: string;                  // e.g. "deezer:album:302127", "local:album:...", "netease:album:..."
  provider: ProviderKind;
  providerId: string;
  title: string;
  artistName: string;
  artistId?: string | null;
  artworkUrl?: string | null;
  releaseDate?: string | null; // YYYY-MM-DD or YYYY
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
```

### `ArtistSummary` & `ArtistDetail`
```ts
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
  albums: AlbumSummary[];        // Studio albums
  epsAndSingles: AlbumSummary[]; // EPs & Singles
  compilations: AlbumSummary[];  // Compilations & Live
  topTracks: Track[];
  relatedArtists: ArtistSummary[];
}
```

### `Playlist`
```ts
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
```

### `SearchResults`
```ts
export interface SearchResults {
  query: string;
  albums: AlbumSummary[];
  artists: ArtistSummary[];
  tracks: Track[];
  playlists: Playlist[];
}
```

### `LyricsDocument` (Unified AST)
```ts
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

export interface LyricsDocument {
  trackId: string;
  source: 'local' | 'netease' | 'lrclib' | 'none';
  hasWordSync: boolean;
  hasLineSync: boolean;
  isInstrumental: boolean;
  language?: string | null;
  lines: LyricLine[];
  plainText?: string | null;
}
```

### `PlaybackSnapshot` (Emitted on `synapse://playback-state` and returned by `get_playback_state`)
```ts
export type RepeatMode = 'off' | 'all' | 'one';
export type PlaybackPreference = 'auto' | 'local' | 'spotify';

export interface PlaybackPath {
  source: 'local' | 'spotify' | 'netease' | 'preview';
  format: string | null;
  bitrateKbps: number | null;
  outputDevice: string | null;
  outputSampleRate: number | null;
  sourceSampleRate: number | null;
  reason: string;
}

export interface SpotifyDiagnosticCheck {
  id: 'session' | 'search' | 'stream';
  status: 'ok' | 'error' | 'skipped';
  detail: string;
}
export type AudioCaptureMode = 'auto' | 'direct_pcm' | 'wasapi_process' | 'wasapi_system';

export interface PlaybackSnapshot {
  isPlaying: boolean;
  isBuffering: boolean;
  currentTrack: Track | null;
  positionMs: number;
  durationMs: number;
  volume: number;              // 0.0 .. 1.0
  muted: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  queue: Track[];
  queueIndex: number;
  shuffleMode?: 'tracks' | 'albums';
  queueOrigin?: number[];
  playNextCount?: number;
  queueHistory?: Track[];
  queueUndoDepth?: number;
  audioCaptureActive: string;  // "Direct PCM Tap" | "WASAPI Process Loopback" | "WASAPI System Loopback" | "Idle"
  playbackPath?: PlaybackPath | null; // Live source, cleared on track change and session restore
  previewAvailable?: boolean;
  error?: string | null;
}
```

### `ProviderStatus` & `AppSettings`
```ts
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

export interface AppSettings {
  playbackPreference?: PlaybackPreference; // Catalog tracks only. Defaults to auto.
  theme: 'nous_codex' | 'riso_press' | 'hyper_grid';
  sensoryLevel: 'hyperfocus' | 'standard' | 'overdrive';
  artworkMode: 'raw' | 'bayer' | 'xerox' | 'riso_2p';
  visualizerFamily: 'morphogenesis' | 'topography' | 'synaptic_fluid' | 'hyperbolic_lattice' | 'cellular_strata';
  visualizerPalette: 'album_auto' | 'nous_parchment' | 'acid_riso' | 'phosphor_crt' | 'cobalt_xerox' | 'infrared_signal' | 'monochrome_woodcut';
  pixelScale: number;          // 1..6
  ditherMode: 'bayer8' | 'bluenoise' | 'atkinson' | 'none';
  motionIntensity: number;     // 0.2..2.0
  visualDensity: number;       // 0.3..1.8
  chromaticOffset: number;     // 0.0..2.0
  audioCaptureMode: AudioCaptureMode;
  discordRpcEnabled: boolean;
  lastfmEnabled: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  spotifyWebApiClientId?: string | null;
  lastfmApiKey?: string | null;
  lastfmApiSecret?: string | null;
  volume: number;
}
```

---

## 2. Binary 256-Byte `AudioAnalysisFrame` Contract (`64 × f32` little-endian)

Matches `AudioUniforms` `std140` WebGL2 UBO byte-for-byte:
| Float Index | UBO Member | Description |
|---|---|---|
| `0..3` | `u_time` | `time_sec`, `dt_sec`, `track_progress (0..1)`, `track_seed (0..1000)` |
| `4..7` | `u_env` | `env_fast`, `env_med`, `section_energy`, `crest_factor` |
| `8..11` | `u_bands0` | `band_sub`, `band_bass`, `band_low_mid`, `band_mid` |
| `12..15` | `u_bands1` | `band_upper_mid`, `band_brilliance`, `harmonic_sustain`, `percussive_energy` |
| `16..19` | `u_onsets` | `onset_global`, `onset_low (kick)`, `onset_mid (snare)`, `onset_high (hat)` |
| `20..23` | `u_timbre` | `spectral_centroid`, `spectral_rolloff`, `spectral_flatness`, `stereo_width` |
| `24..27` | `u_rhythm` | `bpm`, `beat_phase (0..1)`, `bar_phase (0..1)`, `beat_confidence (0..1)` |
| `28..31` | `u_macro` | `macro_a`, `macro_b`, `macro_c`, `energy_odometer` |
| `32..63` | `u_bark32[8]` | 32 Bark-spaced spectral profile bands |

---

## 3. Tauri IPC Command Contract (`src-tauri/src/commands/mod.rs`)

### Discovery & Catalog
- `discover_home() -> DiscoverPayload` (`featuredAlbums`, `chartAlbums`, `chartTracks`, `editorialShelves`, `recentLocalAlbums`)
- `search_catalog(query: String, providerFilter: Option<String>) -> SearchResults`
- `get_album_detail(albumId: String) -> AlbumDetail`
- `get_artist_detail(artistId: String) -> ArtistDetail`

### Playback & Queue
- `get_playback_state() -> PlaybackSnapshot`
- `play_preview() -> PlaybackSnapshot` starts an available clip on explicit request after a full recording fails.
- `spotify_playback_diagnostics() -> SpotifyDiagnosticCheck[]` checks session, search and stream access in order without starting playback.
- `play_track(track: Track, queue: Option<Vec<Track>>, startIndex: Option<usize>, positionMs?: number) -> PlaybackSnapshot`
- `play_album(albumId: String, startIndex: Option<usize>) -> PlaybackSnapshot`
- `toggle_play_pause() -> PlaybackSnapshot`
- `next_track() -> PlaybackSnapshot`
- `prev_track() -> PlaybackSnapshot`
- `seek_to(positionMs: u64) -> PlaybackSnapshot`
- `set_volume(volume: f32) -> PlaybackSnapshot`
- `toggle_mute() -> PlaybackSnapshot`
- `toggle_shuffle() -> PlaybackSnapshot`
- `cycle_repeat() -> PlaybackSnapshot`
- `queue_add_next(track: Track) -> PlaybackSnapshot`
- `queue_add_end(track: Track) -> PlaybackSnapshot`
- `queue_remove(index: usize) -> PlaybackSnapshot`
- `queue_move(fromIndex: usize, toIndex: usize) -> PlaybackSnapshot`
- `queue_jump(index: usize) -> PlaybackSnapshot`
- `queue_clear() -> PlaybackSnapshot`
- `queue_add_next_many(tracks)`, `queue_add_end_many(tracks)`, `queue_clear_priority()`, `queue_undo()`, `queue_reshuffle()`, `queue_clear_history()` and `set_shuffle_mode(mode)` all return the resulting snapshot. Queue order is playback order even in shuffle mode.
- `sleep_timer(minutes)` returns the expiry time in Unix milliseconds. Zero cancels it.
- `set_private_listening(enabled)` controls local measurement, session persistence and social reporting.
- `desktop_status()` returns timer, privacy, folder, local track, device and session information along with up to 40 sanitized playback errors. `clear_playback_errors()` clears the log.
- `listening_history()` returns measured plays newest first, including brief plays, with `{track, startedAt, playedMs, positionMs, completed}`. The first timestamp uses Unix milliseconds.

### Collection and audio
- The booklet opens with local track metadata. `liner_notes_quick({query})` returns a cached booklet, exact-match Wikipedia album notes, or null. It runs alongside `liner_notes_get({query, refresh})` and uses a separate lock from MusicBrainz. A nonempty `release.mbid` identifies edition-specific notes. Late album results and failed refreshes must preserve those notes.
- `liner_notes_contributor`, `liner_notes_resolve_album` and `liner_notes_shared_credits` provide contributor records, playable albums and related releases.
- `acoustic_index_library`, `acoustic_index_status` and `acoustic_similar_tracks` work on the local library.
- `library_import_playlist` and `library_export_playlist` use native file dialogs. `library_monitor_status`, `library_monitor_configure` and `library_monitor_check_now` control folder checks.
- `audio_get_settings`, `audio_set_settings`, `audio_list_output_devices`, `audio_get_status` and `audio_{save,load,delete}_eq_profile` manage the native audio engine independently of appearance settings.
- `check_release()` returns the available version or null. `install_release(version)` rechecks the version, verifies the signed installer and requires paused playback.

### Real-Time Audio DSP Channel
- `subscribe_audio_analysis(channel: Channel<tauri::ipc::Response>) -> ()`
- `set_audio_capture_mode(mode: AudioCaptureMode) -> String`

### Local Library, Favorites, Playlists & History
- `add_local_folder(path: String) -> ScanReport`
- `remove_local_folder(path: String) -> ()`
- `rescan_local_library() -> ScanReport`
- `get_local_albums() -> Vec<AlbumSummary>`
- `get_local_tracks() -> Vec<Track>`
- `toggle_save_album(album: AlbumSummary) -> bool`
- `get_saved_albums() -> Vec<AlbumSummary>`
- `toggle_favorite_track(track: Track) -> bool`
- `get_favorite_tracks() -> Vec<Track>`
- `get_playlists() -> Vec<Playlist>`
- `create_playlist(name: String, description: Option<String>) -> Playlist`
- `delete_playlist(playlistId: String) -> ()`
- `add_track_to_playlist(playlistId: String, track: Track) -> Playlist`
- `remove_track_from_playlist(playlistId: String, trackId: String) -> Playlist`
- `get_playlist_detail(playlistId: String) -> Playlist`
- `get_listening_history(limit: Option<usize>) -> Vec<HistoryEntry>`

### Lyrics
- `get_lyrics(track: Track) -> LyricsDocument`

### Settings & Provider Auth
- `get_settings() -> AppSettings`
- `save_settings(settings: AppSettings) -> AppSettings`
- `get_provider_status() -> ProviderStatus`
- `spotify_start_oauth() -> String` (opens OAuth PKCE flow on `127.0.0.1:8898`, returns status/message)
- `spotify_disconnect() -> ()`
- `netease_qr_init() -> NeteaseQrInit` (`key`, `qrUrl`, `qrSvgOrData`)
- `netease_qr_poll(key: String) -> NeteaseQrPoll` (`code`, `status`, `user`)
- `netease_disconnect() -> ()`
- `lastfm_start_auth(apiKey: String, apiSecret: String) -> LastfmAuthInit` (`token`, `authUrl`)
- `lastfm_complete_auth(token: String) -> String` (returns username)
- `lastfm_disconnect() -> ()`
- `lastfm_flush_scrobbles() -> usize`
- `discord_set_enabled(enabled: bool) -> bool`

### Tauri Events (Backend → Frontend)
- `synapse://playback-state` (`PlaybackSnapshot`)
- `synapse://scan-progress` (`{ scanned: number, total: number, currentFile: string }`)
- `synapse://provider-status` (`ProviderStatus`)
- `synapse://toast` (`{ level: 'info' | 'warn' | 'error' | 'success', message: string }`)

---

## 4. Cognitive Maximalism CSS Design Tokens (`src/index.css`)

All themes use `0px` sharp architectural radii by default (with optional 2px machined notches), `1px` crisp structural borders, and zero generic glassmorphism blurs.

```css
/* Theme 1: NOUS CODEX (Default) */
[data-theme="nous_codex"] {
  --bg-void: #0D0F0C;
  --bg-surface: #141712;
  --bg-elevated: #1C2019;
  --bg-inverted: #EAE4D3;
  --ink-primary: #EAE4D3;
  --ink-secondary: #9CA690;
  --ink-muted: #66705D;
  --ink-inverted: #0D0F0C;
  --border-hairline: #2C3327;
  --border-strong: #535E4B;
  --accent-primary: #C8FF00;    /* Acid telemetry signal */
  --accent-secondary: #0053FD;  /* Nous Psyche electric cobalt */
  --accent-tertiary: #E2A84B;   /* Alchemical ochre */
  --accent-danger: #FF3B1F;     /* Hazard vermilion */
  --spot-a: #0053FD;            /* Overridden dynamically by active album OKLab ink A */
  --spot-b: #E2A84B;            /* Overridden dynamically by active album OKLab ink B */
}

/* Theme 2: RISO PRESS (Warm Uncoated Paper & Fluorescent Overprint) */
[data-theme="riso_press"] {
  --bg-void: #E8E1D1;
  --bg-surface: #F1ECE1;
  --bg-elevated: #F8F4EC;
  --bg-inverted: #141312;
  --ink-primary: #141312;
  --ink-secondary: #4B463F;
  --ink-muted: #7C756A;
  --ink-inverted: #F1ECE1;
  --border-hairline: #C8BFA9;
  --border-strong: #141312;
  --accent-primary: #FF48B0;    /* Riso Fluorescent Pink */
  --accent-secondary: #3255A4;  /* Riso Medium Blue */
  --accent-tertiary: #FFB511;   /* Riso Sunflower */
  --accent-danger: #F15060;     /* Riso Bright Red */
  --spot-a: #FF48B0;
  --spot-b: #3255A4;
}

/* Theme 3: HYPER-GRID (tDR Telemetry Console) */
[data-theme="hyper_grid"] {
  --bg-void: #08090C;
  --bg-surface: #101218;
  --bg-elevated: #171B24;
  --bg-inverted: #ECEAE2;
  --ink-primary: #ECEAE2;
  --ink-secondary: #98A0B3;
  --ink-muted: #586073;
  --ink-inverted: #08090C;
  --border-hairline: #232838;
  --border-strong: #464F6B;
  --accent-primary: #C8FF00;    /* Acid Telemetry Lime */
  --accent-secondary: #00F0FF;  /* CRT Cyan */
  --accent-tertiary: #FF3B1F;   /* Hazard Vermilion */
  --accent-danger: #FF3B1F;
  --spot-a: #C8FF00;
  --spot-b: #00F0FF;
}
```

### Font Stack (Bundled locally via `@fontsource` — Zero External Font Dependency!)
- `--font-display`: `'Syne', 'Space Grotesk', sans-serif` (Monumental wide headlines)
- `--font-editorial`: `'Instrument Serif', Georgia, serif` (Archival album & lyric serif)
- `--font-pixel`: `'Silkscreen', 'JetBrains Mono', monospace` (Nous / bitmap stamps, indices, HUD)
- `--font-mono`: `'JetBrains Mono', 'IBM Plex Mono', monospace` (Catalog IDs, timecodes, BPM, technical specs)
- `--font-body`: `'Space Grotesk', sans-serif` (Clean, crisp readable track titles & controls)
