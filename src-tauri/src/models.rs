use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Local,
    Deezer,
    Spotify,
    Netease,
    Musicbrainz,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseType {
    Album,
    Ep,
    Single,
    Compilation,
    Live,
    Other,
}

impl Default for ReleaseType {
    fn default() -> Self {
        Self::Album
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub provider: ProviderKind,
    pub provider_id: String,
    pub title: String,
    pub artist_name: String,
    pub artist_id: Option<String>,
    pub album_title: String,
    pub album_id: Option<String>,
    pub album_artist: Option<String>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub duration_ms: u64,
    pub artwork_url: Option<String>,
    pub public_artwork_url: Option<String>,
    pub preview_url: Option<String>,
    pub stream_uri: Option<String>,
    pub isrc: Option<String>,
    pub release_year: Option<i32>,
    #[serde(default)]
    pub explicit: bool,
    pub bitrate_kbps: Option<u32>,
    pub format: Option<String>,
    #[serde(default)]
    pub is_favorite: bool,
    #[serde(default)]
    pub is_preview_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSummary {
    pub id: String,
    pub provider: ProviderKind,
    pub provider_id: String,
    pub title: String,
    pub artist_name: String,
    pub artist_id: Option<String>,
    pub artwork_url: Option<String>,
    pub release_date: Option<String>,
    pub release_year: Option<i32>,
    #[serde(default)]
    pub release_type: ReleaseType,
    pub track_count: Option<u32>,
    pub genre: Option<String>,
    pub label: Option<String>,
    pub catalog_number: Option<String>,
    #[serde(default)]
    pub is_saved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumDetail {
    #[serde(flatten)]
    pub summary: AlbumSummary,
    pub duration_ms: u64,
    pub tracks: Vec<Track>,
    pub copyright: Option<String>,
    pub upc: Option<String>,
    pub musicbrainz_id: Option<String>,
    pub description: Option<String>,
    pub more_by_artist: Vec<AlbumSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistSummary {
    pub id: String,
    pub provider: ProviderKind,
    pub provider_id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub followers: Option<u64>,
    pub album_count: Option<u32>,
    #[serde(default)]
    pub genres: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistDetail {
    #[serde(flatten)]
    pub summary: ArtistSummary,
    pub bio: Option<String>,
    pub albums: Vec<AlbumSummary>,
    pub eps_and_singles: Vec<AlbumSummary>,
    pub compilations: Vec<AlbumSummary>,
    pub top_tracks: Vec<Track>,
    pub related_artists: Vec<ArtistSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub artwork_url: Option<String>,
    pub provider: ProviderKind,
    pub track_count: usize,
    pub created_at: i64,
    pub updated_at: i64,
    pub tracks: Option<Vec<Track>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    pub query: String,
    pub albums: Vec<AlbumSummary>,
    pub artists: Vec<ArtistSummary>,
    pub tracks: Vec<Track>,
    pub playlists: Vec<Playlist>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorialShelf {
    pub id: String,
    pub code: String,
    pub title: String,
    pub subtitle: String,
    pub albums: Vec<AlbumSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverPayload {
    pub featured_albums: Vec<AlbumSummary>,
    pub chart_albums: Vec<AlbumSummary>,
    pub chart_tracks: Vec<Track>,
    pub editorial_shelves: Vec<EditorialShelf>,
    pub recent_local_albums: Vec<AlbumSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricSyllable {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub translation: Option<String>,
    pub romanization: Option<String>,
    pub syllables: Option<Vec<LyricSyllable>>,
    #[serde(default)]
    pub is_background: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsAttribution {
    pub provider_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitter_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitter_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsDocument {
    pub track_id: String,
    pub source: String, // "local" | "betterlyrics" | "unison" | "netease" | "lrclib" | "none"
    pub has_word_sync: bool,
    pub has_line_sync: bool,
    pub is_instrumental: bool,
    pub language: Option<String>,
    pub lines: Vec<LyricLine>,
    pub plain_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<LyricsAttribution>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RepeatMode {
    Off,
    All,
    One,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ShuffleMode {
    #[default]
    Tracks,
    Albums,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioCaptureMode {
    Auto,
    DirectPcm,
    WasapiProcess,
    WasapiSystem,
}

impl Default for AudioCaptureMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackSource {
    Local,
    Spotify,
    Netease,
    Preview,
}

/// The selected recording and actual audio endpoint are independent of the
/// catalog entry that owns the artwork, queue position and favorite state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackPath {
    pub source: PlaybackSource,
    pub format: Option<String>,
    pub bitrate_kbps: Option<u32>,
    pub output_device: Option<String>,
    pub output_sample_rate: Option<u32>,
    pub source_sample_rate: Option<u32>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSnapshot {
    pub is_playing: bool,
    pub is_buffering: bool,
    pub current_track: Option<Track>,
    pub position_ms: u64,
    pub duration_ms: u64,
    /// Live measured OS/hardware output delivery latency (ms) already subtracted from `position_ms`
    /// where applicable, exposed for diagnostics and calibration.
    #[serde(default, skip_deserializing)]
    pub output_latency_ms: u32,
    /// Backend monotonic timestamp (ms since process boot) captured alongside `position_ms`,
    /// enabling NTP-style IPC transport delay removal in the frontend clock.
    #[serde(default, skip_deserializing)]
    pub clock_mono_ms: u64,
    /// Monotonic seek generation incremented when the backend accepts/completes a seek,
    /// allowing frontend seek guards to settle immediately even on coarse seeks.
    #[serde(default, skip_deserializing)]
    pub seek_seq: u64,
    pub volume: f32,
    pub muted: bool,
    pub shuffle: bool,
    pub repeat_mode: RepeatMode,
    pub queue: Vec<Track>,
    pub queue_index: usize,
    /// How shuffle orders the queue: single tracks, or whole albums kept in track order.
    #[serde(default)]
    pub shuffle_mode: ShuffleMode,
    /// While shuffled: each entry's place in the unshuffled order (parallel to `queue`).
    #[serde(default)]
    pub queue_origin: Vec<f64>,
    /// Entries right after the current one that were added with Play Next.
    #[serde(default)]
    pub play_next_count: usize,
    /// Tracks played before the current one, oldest first; Previous walks back through it.
    #[serde(default)]
    pub queue_history: Vec<Track>,
    /// Queue edits `queue_undo` can still revert (the stack itself lives in memory).
    #[serde(default, skip_deserializing)]
    pub queue_undo_depth: usize,
    pub audio_capture_active: String,
    // Never restore a previous process's live device or preview permission.
    #[serde(skip_deserializing)]
    pub playback_path: Option<PlaybackPath>,
    #[serde(skip_deserializing)]
    pub preview_available: bool,
    pub error: Option<String>,
}

/// Lightweight high-frequency playback progress payload emitted at ~10 Hz on
/// `synapse://playback-tick` so active playback never serializes or clones the
/// full `queue` / `queue_history` arrays.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackTick {
    pub is_playing: bool,
    pub is_buffering: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
    #[serde(default)]
    pub output_latency_ms: u32,
    #[serde(default)]
    pub clock_mono_ms: u64,
    #[serde(default)]
    pub seek_seq: u64,
    pub audio_capture_active: String,
    pub playback_path: Option<PlaybackPath>,
}

impl PlaybackSnapshot {
    pub fn to_tick(&self) -> PlaybackTick {
        PlaybackTick {
            is_playing: self.is_playing,
            is_buffering: self.is_buffering,
            position_ms: self.position_ms,
            duration_ms: self.duration_ms,
            output_latency_ms: self.output_latency_ms,
            clock_mono_ms: self.clock_mono_ms,
            seek_seq: self.seek_seq,
            audio_capture_active: self.audio_capture_active.clone(),
            playback_path: self.playback_path.clone(),
        }
    }

    /// Lightweight clone for integrations (Discord RPC, SMTC, Last.fm) that only inspect
    /// current-track and timing state, avoiding multi-megabyte `queue` / `queue_history` clones.
    pub fn shallow_without_queue(&self) -> Self {
        Self {
            is_playing: self.is_playing,
            is_buffering: self.is_buffering,
            current_track: self.current_track.clone(),
            position_ms: self.position_ms,
            duration_ms: self.duration_ms,
            output_latency_ms: self.output_latency_ms,
            clock_mono_ms: self.clock_mono_ms,
            seek_seq: self.seek_seq,
            volume: self.volume,
            muted: self.muted,
            shuffle: self.shuffle,
            repeat_mode: self.repeat_mode,
            queue: Vec::new(),
            queue_index: self.queue_index,
            shuffle_mode: self.shuffle_mode,
            queue_origin: Vec::new(),
            play_next_count: self.play_next_count,
            queue_history: Vec::new(),
            queue_undo_depth: self.queue_undo_depth,
            audio_capture_active: self.audio_capture_active.clone(),
            playback_path: self.playback_path.clone(),
            preview_available: self.preview_available,
            error: self.error.clone(),
        }
    }
}

impl Default for PlaybackSnapshot {
    fn default() -> Self {
        Self {
            is_playing: false,
            is_buffering: false,
            current_track: None,
            position_ms: 0,
            duration_ms: 0,
            output_latency_ms: 0,
            clock_mono_ms: 0,
            seek_seq: 0,
            volume: 0.8,
            muted: false,
            shuffle: false,
            repeat_mode: RepeatMode::Off,
            queue: Vec::new(),
            queue_index: 0,
            shuffle_mode: ShuffleMode::Tracks,
            queue_origin: Vec::new(),
            play_next_count: 0,
            queue_history: Vec::new(),
            queue_undo_depth: 0,
            audio_capture_active: "Idle".to_string(),
            playback_path: None,
            preview_available: false,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub spotify_connected: bool,
    pub spotify_user: Option<String>,
    pub spotify_has_web_api_key: bool,
    pub netease_connected: bool,
    pub netease_user: Option<String>,
    pub lastfm_connected: bool,
    pub lastfm_user: Option<String>,
    pub lastfm_pending_scrobbles: usize,
    pub discord_connected: bool,
    pub smtc_active: bool,
    pub local_track_count: usize,
    pub local_album_count: usize,
    pub local_folders: Vec<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_playback_preference")]
    pub playback_preference: String,
    pub theme: String,
    pub sensory_level: String,
    pub artwork_mode: String,
    pub visualizer_family: String,
    pub visualizer_palette: String,
    pub pixel_scale: f32,
    pub dither_mode: String,
    pub motion_intensity: f32,
    pub visual_density: f32,
    pub chromatic_offset: f32,
    pub audio_capture_mode: AudioCaptureMode,
    pub discord_rpc_enabled: bool,
    pub lastfm_enabled: bool,
    pub show_translations: bool,
    pub show_romanization: bool,
    #[serde(default = "default_true")]
    pub auto_open_visualizer: bool,
    pub spotify_web_api_client_id: Option<String>,
    pub lastfm_api_key: Option<String>,
    pub lastfm_api_secret: Option<String>,
    #[serde(default)]
    pub discord_client_id: Option<String>,
    pub volume: f32,
    #[serde(default = "default_album_backdrop")]
    pub album_backdrop: String,
    #[serde(default = "default_album_backdrop_intensity")]
    pub album_backdrop_intensity: f32,
    /// Per-theme palette overrides, owned by the frontend (shape: ThemePaletteOverride).
    #[serde(default = "default_custom_palettes")]
    pub custom_palettes: serde_json::Value,
    /// Per-theme font overrides, owned by the frontend (shape: ThemeFontOverride).
    #[serde(default = "default_custom_fonts")]
    pub custom_fonts: serde_json::Value,
}

fn default_playback_preference() -> String {
    "auto".into()
}

fn default_album_backdrop() -> String {
    "subtle".to_string()
}

fn default_album_backdrop_intensity() -> f32 {
    0.6
}

fn default_custom_palettes() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

fn default_custom_fonts() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            playback_preference: default_playback_preference(),
            theme: "art_flood".to_string(),
            sensory_level: "standard".to_string(),
            artwork_mode: "raw".to_string(),
            visualizer_family: "synaptic_fluid".to_string(),
            visualizer_palette: "infrared_signal".to_string(),
            pixel_scale: 2.0,
            dither_mode: "bayer8".to_string(),
            motion_intensity: 1.0,
            visual_density: 1.0,
            chromatic_offset: 0.65,
            audio_capture_mode: AudioCaptureMode::Auto,
            discord_rpc_enabled: true,
            lastfm_enabled: true,
            show_translations: false,
            show_romanization: false,
            auto_open_visualizer: true,
            spotify_web_api_client_id: None,
            lastfm_api_key: None,
            lastfm_api_secret: None,
            discord_client_id: None,
            volume: 0.8,
            album_backdrop: default_album_backdrop(),
            album_backdrop_intensity: default_album_backdrop_intensity(),
            custom_palettes: default_custom_palettes(),
            custom_fonts: default_custom_fonts(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub played_at: i64,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub folders_scanned: usize,
    pub tracks_indexed: usize,
    pub albums_indexed: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportReport {
    pub imported_tracks: Vec<Track>,
    pub folders_added: Vec<String>,
    pub tracks_added: usize,
    pub albums_found: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedMusicFolder {
    pub path: String,
    pub label: String,
    pub already_added: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifySyncReport {
    pub albums_synced: usize,
    pub tracks_synced: usize,
    pub playlists_synced: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseQrInit {
    pub key: String,
    pub qr_url: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseQrPoll {
    pub code: i32,
    pub status: String,
    pub user: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastfmAuthInit {
    pub token: String,
    pub auth_url: String,
}

/// Phase of the one-click Last.fm browser connect flow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LastfmConnectPhase {
    Idle,
    Waiting,
    Connected,
    Error,
}

/// Snapshot of the one-click Last.fm connect flow, emitted on `synapse://lastfm-auth`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastfmConnectStatus {
    pub phase: LastfmConnectPhase,
    /// Approval page on last.fm while waiting (for "Open again").
    pub auth_url: Option<String>,
    pub username: Option<String>,
    pub error: Option<String>,
    /// Unix ms when the app stops waiting for approval.
    pub expires_at_ms: Option<i64>,
    /// Synapse was built (or launched) with its own Last.fm API key.
    pub builtin_key_available: bool,
    /// The user has saved their own API key + secret, which take precedence.
    pub has_own_key: bool,
}

/// Fixed 256-byte (64 x f32) binary frame streamed at 60Hz over Tauri v2 Channel
/// Byte-for-byte identical to WebGL2 `std140` uniform block `AudioUniforms`
#[repr(C)]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct AudioAnalysisFrame {
    // vec4 0: Timing & Global State
    pub time_sec: f32,
    pub dt_sec: f32,
    pub track_progress: f32,
    pub track_seed: f32,

    // vec4 1: Envelopes & Dynamics
    pub env_fast: f32,
    pub env_med: f32,
    pub section_energy: f32,
    pub crest_factor: f32,

    // vec4 2: Perceptual Bands 0..3
    pub band_sub: f32,
    pub band_bass: f32,
    pub band_low_mid: f32,
    pub band_mid: f32,

    // vec4 3: Perceptual Bands 4..5 + HPSS Separation
    pub band_upper_mid: f32,
    pub band_brilliance: f32,
    pub harmonic_sustain: f32,
    pub percussive_energy: f32,

    // vec4 4: SuperFlux Onsets
    pub onset_global: f32,
    pub onset_low: f32,
    pub onset_mid: f32,
    pub onset_high: f32,

    // vec4 5: Timbre & Spatial
    pub spectral_centroid: f32,
    pub spectral_rolloff: f32,
    pub spectral_flatness: f32,
    pub stereo_width: f32,

    // vec4 6: Rhythm & Tempo
    pub bpm: f32,
    pub beat_phase: f32,
    pub bar_phase: f32,
    pub beat_confidence: f32,

    // vec4 7: Macro Evolution Coordinates
    pub macro_a: f32,
    pub macro_b: f32,
    pub macro_c: f32,
    pub energy_odometer: f32,

    // vec4 8..15: 32-Band Bark/Mel Harmonic Texture
    pub bark32: [f32; 32],
}

const _: () = assert!(std::mem::size_of::<AudioAnalysisFrame>() == 256);

// ---------------------------------------------------------------------------
// Spotify Home (personalized "From your Spotify" shelves on Discover)
// ---------------------------------------------------------------------------

/// One entry on a Spotify Home shelf. Serialized as `{ "kind": "playlist", "playlist": {...} }`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpotifyHomeItem {
    Playlist { playlist: Playlist },
    Album { album: AlbumSummary },
    Artist { artist: ArtistSummary },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyHomeShelf {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub items: Vec<SpotifyHomeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyHomePayload {
    pub greeting: Option<String>,
    pub shelves: Vec<SpotifyHomeShelf>,
    pub fetched_at: i64,
}
