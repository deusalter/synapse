use crate::db::Database;
use crate::models::{
    AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Playlist, ProviderKind, ReleaseType,
    SearchResults, SpotifyHomeItem, SpotifyHomePayload, SpotifyHomeShelf, SpotifySyncReport, Track,
};
use serde_json::Value;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(feature = "spotify-native")]
use std::sync::RwLock;
#[cfg(feature = "spotify-native")]
use tracing::{debug, info};
use tracing::warn;

/// Callback receiving raw interleaved stereo f32 PCM samples from Spotify playback:
/// `(samples, sample_rate_hz, channels)`.
pub type PcmTapCallback = Arc<dyn Fn(&[f32], u32, u16) + Send + Sync>;

pub const SPOTIFY_DESKTOP_CLIENT_ID: &str = "65b708073fc0480ea92a077233ca87bd";
pub const SPOTIFY_OAUTH_REDIRECT_URI: &str = "http://127.0.0.1:8898/login";

const KEYRING_SERVICE: &str = "synapse-spotify";
const KEYRING_CREDS_USER: &str = "credentials";
const KV_CREDS_KEY: &str = "spotify_credentials_json";
const KV_WEB_API_TOKEN_KEY: &str = "spotify_web_api_token";
pub const KV_SPOTIFY_LAST_SYNC_KEY: &str = "spotify_last_sync_ts";

pub use crate::providers::spotify_report::PlayReport;

mod health;
mod stream;
use stream::StartedStream;
use health::{check, CheckStatus};
#[cfg(feature = "spotify-native")]
use health::{describe_search_error, retry_once, SearchError, SEARCH_BUDGET, TOKEN_TIMEOUT};

/// Result of [`SpotifyManager::ensure_session`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionHealth {
    /// The existing session is alive.
    Connected,
    /// The session had died and a fresh one was opened: its player event channel is new.
    Reconnected,
    /// No usable session (never connected, no credentials, or reconnect failed).
    Unavailable,
}

#[cfg(feature = "spotify-native")]
const RECONNECT_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(20);
#[cfg(feature = "spotify-native")]
const RECONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// Minimum gap between forced reconnects of a session that is alive but failing searches.
#[cfg(feature = "spotify-native")]
const FORCED_RECOVERY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(60);
/// Fixed, well-known query used by `playback_diagnostics`.
#[cfg(feature = "spotify-native")]
const DIAGNOSTIC_SEARCH_QUERY: &str = "Bohemian Rhapsody Queen";
#[cfg(feature = "spotify-native")]
const DIAGNOSTIC_STEP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

#[cfg(feature = "spotify-native")]
const PATHFINDER_URL: &str = "https://api-partner.spotify.com/pathfinder/v1/query";
#[cfg(feature = "spotify-native")]
const PATHFINDER_SEARCH_HASH: &str =
    "fcad5a3e0d5af727fb76966f06971c19cfa2275e6ff7671196753e008611873c";
#[cfg(feature = "spotify-native")]
const PATHFINDER_V2_URL: &str = "https://api-partner.spotify.com/pathfinder/v2/query";
/// Persisted-query sha256 hashes for the web player's `home` operation (open.spotify.com Home page).
/// Spotify rotates these with web-player deploys; a retired hash answers HTTP 412 /
/// PersistedQueryNotFound, so each is tried in order. To refresh: fetch open.spotify.com, open the
/// `web-player.<hash>.js` bundle it links and search for `"home","query","<sha256>"`.
/// b1580163... is from the live bundle (web-player.630c22ed.js, 2026-12-11); the two older ones
/// (Spotifly PR #234, 2026-11) were still accepted on 2026-12-11.
#[cfg(feature = "spotify-native")]
const PATHFINDER_HOME_HASHES: [&str; 3] = [
    "b15801631eddd11480e2ffff75f2e7e68678c3f2fa4e9893829ee6b7dff1ff0b",
    "5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1",
    "76243c78b0e20ecdbe41b794dec8cbe73f75e585b0a7201b8d2e84578412847a",
];
/// Home feeds fetched and merged: the web player's "Music" chip (Made For You, Daily Mixes,
/// favorite artists, ...) first, then the unfiltered feed (Recently played, Jump back in, ...).
#[cfg(feature = "spotify-native")]
const SPOTIFY_HOME_FACETS: [&str; 2] = ["music-chip", ""];
#[cfg(feature = "spotify-native")]
const SPOTIFY_HOME_CACHE_TTL_SECS: i64 = 30 * 60;

#[cfg(feature = "spotify-native")]
const SYNAPSE_OAUTH_SUCCESS_HTML: &str = r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>SYNAPSE // SPOTIFY AUTHORIZED</title>
<style>
body{background:#0D0F0C;color:#EAE4D3;font-family:monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{border:1px solid #C8FF00;padding:32px 40px;max-width:460px}
h1{color:#C8FF00;font-size:18px;letter-spacing:0.15em;margin:0 0 12px}
p{color:#9CA690;font-size:13px;line-height:1.6;margin:0}
</style>
</head>
<body><div class="box"><h1>SYNAPSE // SPOTIFY LINK ESTABLISHED</h1><p>Authorization complete. You may close this browser tab and return to SYNAPSE.</p></div></body>
</html>"#;

// ============================================================================
// Native librespot 0.8.0 implementation
// ============================================================================

#[cfg(feature = "spotify-native")]
mod native {
    use super::*;
    use librespot_core::authentication::Credentials;
    use librespot_core::cache::Cache;
    use librespot_core::{Session, SessionConfig, SpotifyUri};
    use librespot_metadata::album::AlbumType as SpAlbumType;
    use librespot_metadata::image::Image as SpImage;
    use librespot_metadata::{
        Album as SpAlbum, Artist as SpArtist, Metadata, Track as SpTrack,
    };
    use librespot_oauth::OAuthClientBuilder;
    use librespot_playback::audio_backend::{Sink, SinkError, SinkResult};
    use librespot_playback::config::{Bitrate, PlayerConfig, VolumeCtrl};
    use librespot_playback::convert::Converter;
    use librespot_playback::decoder::AudioPacket;
    use librespot_playback::mixer::softmixer::SoftMixer;
    use librespot_playback::mixer::{Mixer, MixerConfig};
    use librespot_playback::player::{Player, PlayerEvent, PlayerEventChannel};
    use librespot_playback::{NUM_CHANNELS, SAMPLE_RATE};
    use librespot_protocol::extended_metadata::{
        BatchedEntityRequest, EntityRequest, ExtensionQuery,
    };
    use librespot_protocol::extension_kind::ExtensionKind;
    use librespot_protocol::metadata::{
        Album as ProtoAlbum, Artist as ProtoArtist, Track as ProtoTrack,
    };
    use librespot_protocol::playlist4_external as pl4;
    use protobuf::{EnumOrUnknown, Message, MessageField};
    use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_TYPE};
    use reqwest::Method;
    use serde_json::json;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::time::{Duration, Instant};
    use tokio::sync::{Mutex as AsyncMutex, Semaphore};
    use tokio::task::JoinSet;

    /// Lock-free real-time clock telemetry shared between `SynapseTapSink` and `AppState`.
    /// Measures exact live ring-buffer fill, live OS/hardware output latency, and actual
    /// rendered audio time (immune to buffer underruns and hardcoded latency guesses).
    pub struct SpotifySinkClock {
        /// Exact frames currently queued in the sink's rtrb ring, converted to ms.
        ring_queued_ms: AtomicU32,
        /// Live hardware/OS output latency from `OutputHost` (ms).
        output_latency_ms: AtomicU32,
        /// Monotonic rendered audio time in microseconds (advances ONLY when real PCM plays).
        rendered_us: AtomicU64,
        /// True once the output stream has rendered at least one callback.
        initialized: AtomicBool,
    }

    impl Default for SpotifySinkClock {
        fn default() -> Self {
            Self {
                ring_queued_ms: AtomicU32::new(0),
                output_latency_ms: AtomicU32::new(0),
                rendered_us: AtomicU64::new(0),
                initialized: AtomicBool::new(false),
            }
        }
    }

    impl SpotifySinkClock {
        /// Total delay (ms) between librespot's write cursor and what leaves the speakers.
        pub fn heard_latency_ms(&self) -> u64 {
            if !self.initialized.load(Ordering::Acquire) {
                return 150;
            }
            let ring = self.ring_queued_ms.load(Ordering::Relaxed) as u64;
            let hw = self.output_latency_ms.load(Ordering::Relaxed) as u64;
            ring.saturating_add(hw).min(2_500)
        }

        pub fn output_latency_ms(&self) -> u32 {
            self.output_latency_ms.load(Ordering::Relaxed)
        }

        /// Monotonic rendered audio clock in milliseconds (pauses during underruns/stalls).
        pub fn rendered_ms(&self) -> u64 {
            self.rendered_us.load(Ordering::Relaxed) / 1_000
        }
    }

    /// Custom `librespot_playback::audio_backend::Sink` that plays through Synapse's
    /// self-healing output host (chosen device, Bluetooth/USB recovery, optional WASAPI
    /// exclusive mode, parametric EQ) AND taps raw PCM into SYNAPSE's DSP engine.
    /// Resampling to the device rate happens here on the player thread, not in the
    /// audio callback, using the configured resampler quality.
    pub struct SynapseTapSink {
        output: Arc<std::sync::OnceLock<crate::audio::OutputInfo>>,
        clock: Arc<SpotifySinkClock>,
        tap: Arc<RwLock<Option<PcmTapCallback>>>,
        active: Arc<AtomicBool>,
        drain_ring: Arc<AtomicBool>,
        producer: Option<rtrb::Producer<f32>>,
        host: Option<crate::audio::output::OutputHost>,
        scratch_f32: Vec<f32>,
        resampled: Vec<f32>,
        resampler: crate::audio::resampler::Resampler,
    }

    /// Ring sized for 150 ms at up to 192 kHz; the writer limits fill to 150 ms at the live rate.
    const SINK_RING_FLOATS: usize = 192_000 * 15 / 100 * 2;

    impl SynapseTapSink {
        pub fn new(tap: Arc<RwLock<Option<PcmTapCallback>>>) -> Self {
            Self::with_output(tap, Arc::default(), Arc::default())
        }

        fn with_output(
            tap: Arc<RwLock<Option<PcmTapCallback>>>,
            output: Arc<std::sync::OnceLock<crate::audio::OutputInfo>>,
            clock: Arc<SpotifySinkClock>,
        ) -> Self {
            let mut sink = Self {
                output,
                clock,
                tap,
                active: Arc::new(AtomicBool::new(false)),
                drain_ring: Arc::new(AtomicBool::new(false)),
                producer: None,
                host: None,
                scratch_f32: Vec::with_capacity(4096),
                resampled: Vec::with_capacity(8192),
                resampler: crate::audio::resampler::Resampler::new(
                    SAMPLE_RATE,
                    SAMPLE_RATE,
                    crate::audio::settings::live().resampler_quality(),
                ),
            };
            // Pre-warm the shared-mode output so the first `start()` is instant. Exclusive
            // mode opens on demand instead, so an idle Spotify player never locks the device.
            if !crate::audio::settings::live().settings().exclusive_mode {
                let _ = sink.ensure_output_stream();
            }
            sink
        }

        fn ensure_output_stream(&mut self) -> SinkResult<()> {
            if self.host.is_some() && self.producer.is_some() {
                return Ok(());
            }
            let (producer, mut consumer) = rtrb::RingBuffer::<f32>::new(SINK_RING_FLOATS);
            let active_flag = self.active.clone();
            let drain_flag = self.drain_ring.clone();
            let clock = Arc::clone(&self.clock);
            let mut chain = crate::audio::eq::ProcessingChain::new(false);
            let mut frac_us_rem: u64 = 0;

            // Real-time callback: zero allocations, zero blocking locks.
            let render: crate::audio::output::RenderFn = Box::new(move |data: &mut [f32], rate: u32| {
                if drain_flag.swap(false, Ordering::AcqRel) {
                    let avail = consumer.slots();
                    if avail > 0 {
                        if let Ok(chunk) = consumer.read_chunk(avail) {
                            chunk.commit_all();
                        }
                    }
                    clock.ring_queued_ms.store(0, Ordering::Relaxed);
                }
                if !active_flag.load(Ordering::Acquire) {
                    data.fill(0.0);
                    return;
                }
                let take = (consumer.slots() & !1).min(data.len());
                if take > 0 {
                    if let Ok(chunk) = consumer.read_chunk(take) {
                        let (s1, s2) = chunk.as_slices();
                        data[..s1.len()].copy_from_slice(s1);
                        data[s1.len()..s1.len() + s2.len()].copy_from_slice(s2);
                        chunk.commit_all();
                    }
                    // Rational accumulation avoids ~4-10 ms/min integer truncation drift at 44.1/48 kHz
                    let taken_frames = (take / 2) as u64;
                    let rate_u64 = rate.max(1) as u64;
                    let total_num = taken_frames
                        .saturating_mul(1_000_000)
                        .saturating_add(frac_us_rem);
                    let delta_us = total_num / rate_u64;
                    frac_us_rem = total_num % rate_u64;
                    clock.rendered_us.fetch_add(delta_us, Ordering::Relaxed);
                }
                let rem_frames = (consumer.slots() / 2) as u64;
                let rem_ms = ((rem_frames * 1000) / (rate.max(1) as u64)).min(1_000) as u32;
                clock.ring_queued_ms.store(rem_ms, Ordering::Relaxed);
                clock.initialized.store(true, Ordering::Release);
                data[take..].fill(0.0);
                chain.process(&mut data[..take], rate);
            });
            // Samples queued for the old rate would play at the wrong pitch: drop them.
            let rate_drain = self.drain_ring.clone();
            let host = crate::audio::output::OutputHost::open(
                crate::audio::settings::OutputRole::Spotify,
                Some(SAMPLE_RATE),
                render,
                Some(Box::new(move |_sr| rate_drain.store(true, Ordering::Release))),
            )
            .map_err(SinkError::NotConnected)?;

            let status = crate::audio::settings::live()
                .output_status(crate::audio::settings::OutputRole::Spotify);
            let _ = self.output.set(crate::audio::OutputInfo {
                device: status.device,
                sample_rate: Some(host.sample_rate()),
                source_rate: Some(SAMPLE_RATE),
            });
            self.clock
                .output_latency_ms
                .store(host.latency_ms(), Ordering::Relaxed);
            self.producer = Some(producer);
            self.host = Some(host);
            Ok(())
        }

        fn release_output(&mut self) {
            self.host = None;
            self.producer = None;
            self.clock.ring_queued_ms.store(0, Ordering::Relaxed);
        }
    }

    impl Sink for SynapseTapSink {
        fn start(&mut self) -> SinkResult<()> {
            // Playback (re)starting is the user's resume after a device-loss pause.
            crate::audio::output::release_hold(crate::audio::settings::OutputRole::Spotify);
            self.drain_ring.store(false, Ordering::Release);
            self.ensure_output_stream()?;
            self.active.store(true, Ordering::Release);
            Ok(())
        }

        fn stop(&mut self) -> SinkResult<()> {
            self.active.store(false, Ordering::Release);
            self.drain_ring.store(true, Ordering::Release);
            self.clock.ring_queued_ms.store(0, Ordering::Relaxed);
            // Shared mode stays warm across track switches (<1 ms restart); exclusive mode
            // releases the device so local playback and other apps can use it.
            if self.host.as_ref().is_some_and(|h| h.is_exclusive()) {
                self.release_output();
            }
            Ok(())
        }

        fn write(&mut self, packet: AudioPacket, _converter: &mut Converter) -> SinkResult<()> {
            self.ensure_output_stream()?;

            let samples_f64 = match packet {
                AudioPacket::Samples(s) => s,
                AudioPacket::Raw(_) => return Ok(()),
            };
            if samples_f64.is_empty() {
                return Ok(());
            }

            // Reuse pre-allocated scratch buffer (zero heap allocations per audio packet)
            self.scratch_f32.clear();
            self.scratch_f32.reserve(samples_f64.len());
            self.scratch_f32.extend(samples_f64.iter().map(|&s| s as f32));

            // 1. Tap raw f32 PCM straight into SYNAPSE's DSP analyzer!
            if let Ok(guard) = self.tap.read() {
                if let Some(ref cb) = *guard {
                    cb(&self.scratch_f32, SAMPLE_RATE, NUM_CHANNELS as u16);
                }
            }

            // 2. Resample 44.1 kHz -> live device rate on this (non-real-time) thread.
            let device_rate = self.host.as_ref().map(|h| h.sample_rate()).unwrap_or(SAMPLE_RATE);
            if let Some(ref host) = self.host {
                self.clock
                    .output_latency_ms
                    .store(host.latency_ms(), Ordering::Relaxed);
            }
            self.resampler.configure(
                SAMPLE_RATE,
                device_rate,
                crate::audio::settings::live().resampler_quality(),
            );
            self.resampler.process(&self.scratch_f32, &mut self.resampled);

            // 3. Push into the lock-free ring, keeping ~150 ms queued at the device rate.
            let Some(producer) = self.producer.as_mut() else {
                return Err(SinkError::NotConnected("Output unavailable".into()));
            };
            let target = ((device_rate as usize) * 15 / 100 * 2).min(SINK_RING_FLOATS);
            let samples = self.resampled.as_slice();
            let mut offset = 0usize;
            let mut stall_spins = 0usize;
            while offset < samples.len() {
                if !self.active.load(Ordering::Acquire) {
                    break;
                }
                let queued = SINK_RING_FLOATS - producer.slots();
                let room = target.saturating_sub(queued).min(producer.slots()) & !1;
                if room == 0 {
                    std::thread::sleep(Duration::from_millis(1));
                    stall_spins += 1;
                    if stall_spins > 1000 {
                        // Avoid deadlock if the output is held or hung
                        break;
                    }
                    continue;
                }
                stall_spins = 0;
                let n = room.min(samples.len() - offset);
                if let Ok(chunk) = producer.write_chunk_uninit(n) {
                    chunk.fill_from_iter(samples[offset..offset + n].iter().copied());
                    offset += n;
                    let queued_frames = ((SINK_RING_FLOATS - producer.slots()) / 2) as u64;
                    let q_ms = ((queued_frames * 1000) / (device_rate.max(1) as u64)).min(1_000) as u32;
                    self.clock.ring_queued_ms.store(q_ms, Ordering::Relaxed);
                } else {
                    std::thread::sleep(Duration::from_millis(1));
                }
            }

            Ok(())
        }
    }

    struct ActiveSpotifySession {
        output: Arc<std::sync::OnceLock<crate::audio::OutputInfo>>,
        session: Session,
        player: Arc<Player>,
        mixer: SoftMixer,
        username: String,
        event_channel: Option<PlayerEventChannel>,
        /// A track is loaded, playing or paused on this player. Recovery never replaces a
        /// session while this is set.
        playback_engaged: Arc<AtomicBool>,
    }

    /// Conditions a new session must still meet when it is about to replace the current one.
    #[derive(Clone, Copy, Default)]
    struct ConnectGuard {
        /// Abort if `disconnect` ran after this logout generation was read.
        logout_gen: Option<u64>,
        /// Abort instead of stopping a player that has a track loaded.
        keep_live_playback: bool,
    }

    /// Mirrors the player's events into `engaged`: set while a track is loading, playing or
    /// paused, cleared when it stops or ends. Ends with the player.
    fn spawn_playback_watch(mut rx: PlayerEventChannel, engaged: Arc<AtomicBool>) {
        tokio::spawn(async move {
            let mut current = None;
            while let Some(event) = rx.recv().await {
                match event {
                    PlayerEvent::Loading { track_id, .. }
                    | PlayerEvent::Playing { track_id, .. }
                    | PlayerEvent::Paused { track_id, .. }
                    | PlayerEvent::Seeked { track_id, .. } => {
                        current = Some(track_id);
                        engaged.store(true, Ordering::Release);
                    }
                    PlayerEvent::Unavailable { track_id, .. } if current.as_ref() != Some(&track_id) => {}
                    PlayerEvent::Stopped { .. }
                    | PlayerEvent::EndOfTrack { .. }
                    | PlayerEvent::Unavailable { .. } => engaged.store(false, Ordering::Release),
                    _ => {}
                }
            }
        });
    }

    const RESOLVE_CACHE_MAX_ENTRIES: usize = 1_000;
    const RESOLVE_MISS_TTL_SECS: u64 = 300;
    const RESOLVE_SQLITE_TTL_SECS: i64 = 30 * 24 * 3600;

    struct ResolveCacheEntry {
        uri: Option<String>,
        stored_at: Instant,
    }

    pub struct SpotifyManager {
        http: reqwest::Client,
        pathfinder_http: reqwest::Client,
        data_dir: PathBuf,
        tap: Arc<RwLock<Option<PcmTapCallback>>>,
        sink_clock: Arc<SpotifySinkClock>,
        state: AsyncMutex<Option<ActiveSpotifySession>>,
        connected_flag: AtomicBool,
        last_volume_bits: AtomicU32,
        resolve_cache: RwLock<HashMap<String, ResolveCacheEntry>>,
        reconnect_lock: AsyncMutex<()>,
        last_reconnect_attempt: std::sync::Mutex<Option<Instant>>,
        /// Set when a search failure points at the session's credentials (HTTP 401 or no
        /// token); cleared by a successful search or a new session.
        session_suspect: AtomicBool,
        /// Bumped by every `disconnect`, so an in-flight reconnect can't undo a logout.
        logout_gen: AtomicU64,
        last_forced_recovery: std::sync::Mutex<Option<Instant>>,
        report_app_session_id: [u8; 16],
        report_sequence_id: [u8; 20],
        report_sequence: std::sync::atomic::AtomicI64,
        report_clock: Instant,
    }

    impl SpotifyManager {
        pub fn new(http: reqwest::Client, data_dir: PathBuf) -> Self {
            // Pathfinder returns HTTP 403 with the public catalog's SYNAPSE User-Agent.
            // Use reqwest's default headers for both search and Home.
            let pathfinder_http = crate::providers::discovery::http_client_builder()
                .build()
                .unwrap_or_default();
            Self {
                http,
                pathfinder_http,
                data_dir,
                tap: Arc::new(RwLock::new(None)),
                sink_clock: Arc::new(SpotifySinkClock::default()),
                state: AsyncMutex::new(None),
                connected_flag: AtomicBool::new(false),
                last_volume_bits: AtomicU32::new(u32::MAX),
                resolve_cache: RwLock::new(HashMap::new()),
                reconnect_lock: AsyncMutex::new(()),
                last_reconnect_attempt: std::sync::Mutex::new(None),
                session_suspect: AtomicBool::new(false),
                logout_gen: AtomicU64::new(0),
                last_forced_recovery: std::sync::Mutex::new(None),
                report_app_session_id: rand::random(),
                report_sequence_id: rand::random(),
                report_sequence: std::sync::atomic::AtomicI64::new(0),
                report_clock: Instant::now(),
            }
        }

        /// Live delay (ms) between librespot's write cursor and heard speaker output.
        pub fn heard_latency_ms(&self) -> u64 {
            self.sink_clock.heard_latency_ms()
        }

        /// Live OS/hardware output delivery latency (ms) for Spotify's OutputHost.
        pub fn output_latency_ms(&self) -> u32 {
            self.sink_clock.output_latency_ms()
        }

        /// Monotonic rendered audio time (ms) actually played by SynapseTapSink.
        pub fn rendered_ms(&self) -> u64 {
            self.sink_clock.rendered_ms()
        }

        /// Reports a finished listen to the account's listening history (Recently played,
        /// stats, Wrapped). librespot never does this on its own; see `spotify_report`.
        pub async fn report_play(&self, report: &PlayReport) -> Result<(), String> {
            use crate::providers::spotify_report as rep;

            let (session, _) = self.active_session().await?;
            let uri = SpotifyUri::from_uri(&report.track_uri)
                .map_err(|e| format!("Invalid track URI '{}': {e}", report.track_uri))?;

            let ext = session
                .spclient()
                .get_metadata(ExtensionKind::AUDIO_FILES, &uri)
                .await
                .map_err(|e| format!("AUDIO_FILES lookup failed: {e}"))?;
            let audio_id = rep::parse_audio_id(&ext).ok_or("AUDIO_FILES response had no audio_id")?;

            let track = SpTrack::get(&session, &uri)
                .await
                .map_err(|e| format!("Track metadata failed: {e}"))?;
            use librespot_metadata::audio::AudioFileFormat as F;
            let (file_id, audio_format) = [
                (F::OGG_VORBIS_320, "Vorbis 320 kbps"),
                (F::OGG_VORBIS_160, "Vorbis 160 kbps"),
                (F::OGG_VORBIS_96, "Vorbis 96 kbps"),
            ]
            .iter()
            .find_map(|(fmt, label)| track.files.0.get(fmt).map(|id| (id.0.to_vec(), *label)))
            .ok_or("Track has no Vorbis file")?;

            let device_id = session.device_id().to_string();
            let mut installation_id = hex::decode(&device_id).unwrap_or_else(|_| device_id.clone().into_bytes());
            installation_id.resize(16, 0);
            let identity = rep::ReporterIdentity {
                client_id: hex::decode(session.client_id()).unwrap_or_default(),
                installation_id,
                app_session_id: self.report_app_session_id,
                device_id,
                sequence_id: self.report_sequence_id,
            };
            let file = rep::StreamFile { file_id, audio_format, audio_id };
            let message = rep::raw_core_stream(report, &file, &identity, rand::random(), rand::random());
            let seq = self.report_sequence.fetch_add(1, Ordering::AcqRel) + 1;
            let body = rep::publish_events_request(
                &message,
                &identity,
                seq,
                report.ended_at_ms,
                self.report_clock.elapsed().as_millis() as i64,
                "10.0",
            );

            let access_token = session
                .login5()
                .auth_token()
                .await
                .map_err(|e| format!("Spotify login5 auth token error: {e}"))?
                .access_token;
            let client_token = session.spclient().client_token().await.ok();
            let post = |path: &str, body: Vec<u8>| {
                let mut req = self
                    .http
                    .post(format!("https://spclient.wg.spotify.com{path}"))
                    .bearer_auth(&access_token)
                    .header(CONTENT_TYPE, "application/x-protobuf")
                    .header("app-platform", "Win32")
                    .header("spotify-app-version", rep::REPORTING_VERSION_CODE.to_string())
                    .timeout(Duration::from_secs(20))
                    .body(body);
                if let Some(ref ct) = client_token {
                    req = req.header("client-token", ct);
                }
                req.send()
            };

            let mut attempt = 0;
            loop {
                attempt += 1;
                let resp = post("/gabo-receiver-service/v3/events/", body.clone())
                    .await
                    .map_err(|e| format!("Play event request failed: {e}"))?;
                let status = resp.status();
                let bytes = resp.bytes().await.unwrap_or_default();
                if !status.is_success() {
                    return Err(format!("Play event rejected with HTTP {status}"));
                }
                let rejections = rep::parse_rejections(&bytes);
                if rejections.is_empty() {
                    break;
                }
                if attempt < 3 && rejections.iter().all(|(_, transient, _)| *transient) {
                    tokio::time::sleep(Duration::from_secs(attempt)).await;
                    continue;
                }
                return Err(format!("Play event rejected: {rejections:?}"));
            }

            let history = rep::play_history_request(&report.track_uri, report.ended_at_ms);
            match post(
                "/herodotus/spotify.resumption.v1.ResumePointRevisionService/CreateResumePointRevision",
                history,
            )
            .await
            {
                Ok(r) if r.status().is_success() => {}
                Ok(r) => warn!("Play-history entry returned HTTP {}", r.status()),
                Err(e) => warn!("Play-history entry failed: {e}"),
            }
            info!("Reported listen of {} ({} ms) to Spotify", report.track_uri, report.ms_played);
            Ok(())
        }

        /// Makes sure a live session exists, reconnecting from stored credentials when the
        /// previous one died (sleep, network drop, server-side expiry). Without this a dead
        /// session stays dead until restart and catalog tracks silently fall back to 30s previews.
        /// `only_if_previously_connected` skips the attempt when no session was ever opened.
        pub async fn ensure_session(
            &self,
            db: &Database,
            only_if_previously_connected: bool,
        ) -> SessionHealth {
            {
                let guard = self.state.lock().await;
                match guard.as_ref() {
                    Some(active) if !active.session.is_invalid() => {
                        self.connected_flag.store(true, Ordering::Release);
                        return SessionHealth::Connected;
                    }
                    Some(_) => self.connected_flag.store(false, Ordering::Release),
                    None if only_if_previously_connected => return SessionHealth::Unavailable,
                    None => {}
                }
            }

            let _reconnecting = self.reconnect_lock.lock().await;
            // Another caller may have reconnected while we waited.
            {
                let guard = self.state.lock().await;
                if let Some(active) = guard.as_ref() {
                    if !active.session.is_invalid() {
                        self.connected_flag.store(true, Ordering::Release);
                        return SessionHealth::Connected;
                    }
                }
            }
            if let Ok(mut last) = self.last_reconnect_attempt.lock() {
                if last.is_some_and(|t| t.elapsed() < RECONNECT_COOLDOWN) {
                    return SessionHealth::Unavailable;
                }
                *last = Some(Instant::now());
            }

            match tokio::time::timeout(RECONNECT_TIMEOUT, self.try_restore_session(db)).await {
                Ok(Ok(true)) => {
                    info!("Spotify session was dead; reconnected from stored credentials");
                    SessionHealth::Reconnected
                }
                Ok(_) => SessionHealth::Unavailable,
                Err(_) => {
                    warn!("Spotify reconnect timed out");
                    SessionHealth::Unavailable
                }
            }
        }

        /// Lock-free O(1) connection check so hot playback/search paths never block on the async state mutex.
        pub fn is_connected_fast(&self) -> bool {
            self.connected_flag.load(Ordering::Acquire)
        }

        pub fn set_pcm_tap(&self, callback: PcmTapCallback) {
            if let Ok(mut guard) = self.tap.write() {
                *guard = Some(callback);
            }
        }

        fn cache_dirs(&self) -> (PathBuf, PathBuf) {
            let root = self.data_dir.join("spotify-cache");
            (root.join("credentials"), root.join("audio"))
        }

        fn build_cache(&self) -> Result<Cache, String> {
            let (creds_dir, audio_dir) = self.cache_dirs();
            Cache::new(
                Some(&creds_dir),
                None::<&PathBuf>,
                Some(&audio_dir),
                Some(512 * 1024 * 1024),
            )
            .map_err(|e| format!("Failed to initialize Spotify cache: {e}"))
        }

        async fn connect_with_credentials(
            &self,
            credentials: Credentials,
            db: &Database,
            guard: ConnectGuard,
        ) -> Result<String, String> {
            let cache = self.build_cache()?;
            let session_config = SessionConfig::default();
            let session = Session::new(session_config, Some(cache.clone()));

            session
                .connect(credentials, true)
                .await
                .map_err(|e| format!("Spotify session connect failed: {e}"))?;

            let username = session.username();

            let mixer = SoftMixer::open(MixerConfig {
                volume_ctrl: VolumeCtrl::Log(VolumeCtrl::DEFAULT_DB_RANGE),
                ..MixerConfig::default()
            })
            .map_err(|e| format!("SoftMixer init failed: {e}"))?;
            mixer.set_volume((0.8 * VolumeCtrl::MAX_VOLUME as f32) as u16);

            // Loudness normalization uses Spotify's own track/album gain data. It is fixed
            // per player, so a settings change applies on the next connect.
            let norm = crate::audio::settings::live().settings().normalization;
            crate::audio::commands::note_spotify_normalization(norm.mode);
            let player_config = PlayerConfig {
                bitrate: Bitrate::Bitrate320,
                gapless: true,
                normalisation: norm.mode != crate::audio::settings::NormalizationMode::Off,
                normalisation_type: match norm.mode {
                    crate::audio::settings::NormalizationMode::Album => {
                        librespot_playback::config::NormalisationType::Album
                    }
                    _ => librespot_playback::config::NormalisationType::Track,
                },
                normalisation_method: librespot_playback::config::NormalisationMethod::Basic,
                // librespot targets -14 LUFS; shift to the configured target.
                normalisation_pregain_db: (norm.target_lufs + 14.0) as f64,
                ditherer: None,
                position_update_interval: Some(Duration::from_millis(120)),
                ..PlayerConfig::default()
            };

            let tap_clone = self.tap.clone();
            let clock_clone = Arc::clone(&self.sink_clock);
            let output = Arc::new(std::sync::OnceLock::new());
            let sink_output = output.clone();
            let player = Player::new(
                player_config,
                session.clone(),
                mixer.get_soft_volume(),
                move || Box::new(SynapseTapSink::with_output(tap_clone, sink_output, clock_clone)),
            );

            let event_channel = Some(player.get_player_event_channel());
            let playback_engaged = Arc::new(AtomicBool::new(false));
            spawn_playback_watch(
                player.get_player_event_channel(),
                Arc::clone(&playback_engaged),
            );

            let mut state = self.state.lock().await;
            let refusal = if guard
                .logout_gen
                .is_some_and(|g| g != self.logout_gen.load(Ordering::Acquire))
            {
                Some("Spotify was logged out while reconnecting")
            } else if guard.keep_live_playback
                && state
                    .as_ref()
                    .is_some_and(|old| old.playback_engaged.load(Ordering::Acquire))
            {
                Some("Spotify playback started while reconnecting")
            } else {
                None
            };
            if let Some(reason) = refusal {
                drop(state);
                player.stop();
                session.shutdown();
                return Err(reason.to_string());
            }

            // Persist reusable cached credentials to keyring + SQLite KV for reliable auto-restore
            if let Some(reusable) = cache.credentials() {
                if let Ok(json_str) = serde_json::to_string(&reusable) {
                    store_spotify_secret(&json_str, db);
                }
            }

            let carried_volume = state.as_ref().map(|old| old.mixer.volume());
            if let Some(old) = state.take() {
                old.player.stop();
                old.session.shutdown();
            }
            // A reconnect keeps the old player's volume instead of jumping back to 80%.
            if let Some(vol) = carried_volume {
                mixer.set_volume(vol);
            }
            *state = Some(ActiveSpotifySession {
                output,
                session,
                player,
                mixer,
                username: username.clone(),
                event_channel,
                playback_engaged,
            });
            self.connected_flag.store(true, Ordering::Release);
            self.session_suspect.store(false, Ordering::Release);
            if carried_volume.is_none() {
                self.last_volume_bits
                    .store(0.8_f32.to_bits(), Ordering::Release);
            }

            info!("Spotify Premium connected as '{username}'");
            Ok(username)
        }

        /// Runs Spotify OAuth PKCE via `librespot-oauth` on `http://127.0.0.1:8898/login`,
        /// opens the user's browser, exchanges the code, connects a `librespot` Session,
        /// persists reusable credentials, and initializes the `SynapseTapSink` player.
        pub async fn start_oauth_pkce(&self, db: &Database) -> Result<String, String> {
            let token = tokio::task::spawn_blocking(|| {
                let client = OAuthClientBuilder::new(
                    SPOTIFY_DESKTOP_CLIENT_ID,
                    SPOTIFY_OAUTH_REDIRECT_URI,
                    vec!["streaming"],
                )
                .open_in_browser()
                .with_custom_message(SYNAPSE_OAUTH_SUCCESS_HTML)
                .build()
                .map_err(|e| format!("OAuthClientBuilder error: {e}"))?;

                client
                    .get_access_token()
                    .map_err(|e| format!("Spotify OAuth PKCE failed: {e}"))
            })
            .await
            .map_err(|e| format!("OAuth task join error: {e}"))??;

            let creds = Credentials::with_access_token(token.access_token);
            self.connect_with_credentials(creds, db, ConnectGuard::default())
                .await
        }

        /// Attempts to restore a previously authenticated Spotify session automatically on boot.
        pub async fn try_restore_session(&self, db: &Database) -> Result<bool, String> {
            let guard = ConnectGuard {
                logout_gen: Some(self.logout_gen.load(Ordering::Acquire)),
                keep_live_playback: false,
            };
            self.restore_session_guarded(db, guard).await
        }

        async fn restore_session_guarded(
            &self,
            db: &Database,
            guard: ConnectGuard,
        ) -> Result<bool, String> {
            // 1. Check keyring / SQLite KV first
            let stored = load_spotify_secret(db)
                .and_then(|raw| serde_json::from_str::<Credentials>(&raw).ok());

            // 2. Fallback to librespot Cache credentials.json
            let creds = match stored {
                Some(c) => Some(c),
                None => self.build_cache().ok().and_then(|c| c.credentials()),
            };

            let Some(credentials) = creds else {
                return Ok(false);
            };

            match self.connect_with_credentials(credentials, db, guard).await {
                Ok(_) => Ok(true),
                Err(e) => {
                    warn!("Spotify session auto-restore failed: {e}");
                    Ok(false)
                }
            }
        }

        pub async fn play_uri(&self, uri: &str) -> Result<(), String> {
            self.play_uri_at(uri, 0).await
        }

        pub async fn play_uri_at(&self, uri: &str, position_ms: u32) -> Result<(), String> {
            let spotify_uri = SpotifyUri::from_uri(uri)
                .map_err(|e| format!("Invalid Spotify URI '{uri}': {e}"))?;
            let guard = self.state.lock().await;
            let active = guard
                .as_ref()
                .ok_or_else(|| "Spotify is not connected".to_string())?;
            if active.session.is_invalid() {
                self.connected_flag.store(false, Ordering::Release);
                return Err("Spotify session expired — reconnect in Settings".to_string());
            }
            // Set before the player's own Loading event arrives, so a recovery that takes the
            // state lock next already sees the track.
            active.playback_engaged.store(true, Ordering::Release);
            active.player.load(spotify_uri, true, position_ms);
            Ok(())
        }

        pub(crate) async fn play_confirmed(
            &self,
            uri: &str,
            position_ms: u32,
            generation: &std::sync::atomic::AtomicU64,
            expected: u64,
        ) -> Result<StartedStream, String> {
            let uri = SpotifyUri::from_uri(uri).map_err(|_| "Invalid Spotify recording")?;
            let (events, player, output) = {
                let guard = self.state.lock().await;
                let active = guard.as_ref().ok_or("Spotify is not connected")?;
                if active.session.is_invalid() {
                    return Err("Spotify session expired".into());
                }
                if generation.load(Ordering::Acquire) != expected {
                    return Err("Playback superseded".into());
                }
                let events = active.player.get_player_event_channel();
                active.playback_engaged.store(true, Ordering::Release);
                active.player.load(uri, true, position_ms);
                (events, active.player.clone(), active.output.clone())
            };
            let result = tokio::time::timeout(Duration::from_secs(15), stream::wait_for_start(events))
                .await
                .unwrap_or_else(|_| Err("Spotify playback timed out. Press Play to retry.".into()));
            if result.is_err() || output.get().is_none() {
                let _guard = self.state.lock().await;
                if generation.load(Ordering::Acquire) == expected {
                    player.stop();
                }
            }
            let mut stream = result?;
            stream.output = output
                .get()
                .cloned()
                .ok_or("Spotify could not open the audio output")?;
            Ok(stream)
        }

        /// Preloads the upcoming Spotify track in the background for instant 0ms gapless transitions.
        pub async fn preload_uri(&self, uri: &str) {
            if !self.is_connected_fast() {
                return;
            }
            let Ok(spotify_uri) = SpotifyUri::from_uri(uri) else {
                return;
            };
            let guard = self.state.lock().await;
            if let Some(active) = guard.as_ref() {
                if !active.session.is_invalid() {
                    active.player.preload(spotify_uri);
                } else {
                    self.connected_flag.store(false, Ordering::Release);
                }
            }
        }

        pub async fn pause(&self) -> Result<(), String> {
            let guard = self.state.lock().await;
            let active = guard
                .as_ref()
                .ok_or_else(|| "Spotify is not connected".to_string())?;
            active.player.pause();
            Ok(())
        }

        pub async fn resume(&self) -> Result<(), String> {
            let guard = self.state.lock().await;
            let active = guard
                .as_ref()
                .ok_or_else(|| "Spotify is not connected".to_string())?;
            active.player.play();
            Ok(())
        }

        pub async fn seek(&self, pos_ms: u32) -> Result<(), String> {
            let guard = self.state.lock().await;
            let active = guard
                .as_ref()
                .ok_or_else(|| "Spotify is not connected".to_string())?;
            active.player.seek(pos_ms);
            Ok(())
        }

        pub async fn stop(&self) -> Result<(), String> {
            let guard = self.state.lock().await;
            if let Some(active) = guard.as_ref() {
                active.player.stop();
                active.playback_engaged.store(false, Ordering::Release);
            }
            Ok(())
        }

        pub async fn set_volume(&self, vol: f32) -> Result<(), String> {
            if !self.is_connected_fast() {
                return Ok(());
            }
            let clamped = vol.clamp(0.0, 1.0);
            let bits = clamped.to_bits();
            if self.last_volume_bits.load(Ordering::Acquire) == bits {
                return Ok(());
            }
            let mapped = (clamped * VolumeCtrl::MAX_VOLUME as f32).round() as u16;
            let guard = self.state.lock().await;
            if let Some(active) = guard.as_ref() {
                active.mixer.set_volume(mapped);
                active.player.emit_volume_changed_event(mapped);
                self.last_volume_bits.store(bits, Ordering::Release);
            }
            Ok(())
        }

        pub async fn disconnect(&self, db: &Database) -> Result<(), String> {
            self.logout_gen.fetch_add(1, Ordering::AcqRel);
            self.session_suspect.store(false, Ordering::Release);
            self.connected_flag.store(false, Ordering::Release);
            self.last_volume_bits.store(u32::MAX, Ordering::Release);
            {
                let mut guard = self.state.lock().await;
                if let Some(active) = guard.take() {
                    active.player.stop();
                    active.session.shutdown();
                }
            }
            delete_spotify_secret(db);
            let (creds_dir, _) = self.cache_dirs();
            let cred_file = creds_dir.join("credentials.json");
            if cred_file.exists() {
                let _ = std::fs::remove_file(cred_file);
            }
            Ok(())
        }

        pub async fn status(&self) -> (bool, Option<String>) {
            let guard = self.state.lock().await;
            match guard.as_ref() {
                Some(active) if !active.session.is_invalid() => {
                    self.connected_flag.store(true, Ordering::Release);
                    (true, Some(active.username.clone()))
                }
                _ => {
                    self.connected_flag.store(false, Ordering::Release);
                    (false, None)
                }
            }
        }

        /// Takes the `PlayerEventChannel` for forwarding playback events (`EndOfTrack`, `PositionChanged`, etc.).
        pub async fn take_event_channel(&self) -> Option<PlayerEventChannel> {
            let mut guard = self.state.lock().await;
            guard.as_mut().and_then(|a| a.event_channel.take())
        }

        async fn active_session(&self) -> Result<(Session, String), String> {
            let guard = self.state.lock().await;
            let active = guard
                .as_ref()
                .ok_or_else(|| "Spotify is not connected".to_string())?;
            if active.session.is_invalid() {
                self.connected_flag.store(false, Ordering::Release);
                return Err("Spotify session expired — reconnect in Settings".to_string());
            }
            Ok((active.session.clone(), active.username.clone()))
        }

        /// Fetches native Spotify album metadata directly over the active `librespot` session (no Web API key needed).
        pub async fn get_album_via_librespot(&self, album_id: &str) -> Result<AlbumDetail, String> {
            let uri_str = normalize_spotify_uri("album", album_id);
            let uri = SpotifyUri::from_uri(&uri_str)
                .map_err(|e| format!("Invalid Spotify album URI '{uri_str}': {e}"))?;

            let (session, _) = self.active_session().await?;

            let sp_album = SpAlbum::get(&session, &uri)
                .await
                .map_err(|e| format!("Spotify album metadata error: {e}"))?;

            let mut summary = sp_album_to_summary(&sp_album);
            let fallback_album = AlbumFallback {
                id: summary.id.clone(),
                title: summary.title.clone(),
                artist_name: summary.artist_name.clone(),
                artwork_url: summary.artwork_url.clone(),
                release_year: summary.release_year,
            };

            let track_uris: Vec<SpotifyUri> = sp_album
                .discs
                .iter()
                .flat_map(|disc| disc.tracks.iter().cloned())
                .collect();

            let tracks = hydrate_tracks_batched(
                &session,
                track_uris,
                Some(Arc::new(fallback_album)),
                INTERACTIVE_BATCH_SIZE,
                INTERACTIVE_BATCH_CONCURRENCY,
            )
            .await;

            let duration_ms: u64 = tracks.iter().map(|t| t.duration_ms).sum();
            let upc = sp_album
                .external_ids
                .iter()
                .find(|e| e.external_type.eq_ignore_ascii_case("upc"))
                .map(|e| e.id.clone());

            summary.track_count = Some(tracks.len() as u32);

            Ok(AlbumDetail {
                summary,
                duration_ms,
                tracks,
                copyright: sp_album.copyrights.first().map(|c| c.text.clone()),
                upc,
                musicbrainz_id: None,
                description: sp_album.reviews.first().cloned(),
                more_by_artist: Vec::new(),
            })
        }

        /// Fetches native Spotify artist profile, split discography, top tracks, and related artists
        /// directly via `librespot_metadata::Artist::get`.
        pub async fn get_artist_via_librespot(&self, artist_id: &str) -> Result<ArtistDetail, String> {
            let uri_str = normalize_spotify_uri("artist", artist_id);
            let uri = SpotifyUri::from_uri(&uri_str)
                .map_err(|e| format!("Invalid Spotify artist URI '{uri_str}': {e}"))?;

            let (session, _) = self.active_session().await?;
            let sp_artist = SpArtist::get(&session, &uri)
                .await
                .map_err(|e| format!("Spotify artist metadata error: {e}"))?;

            let image_url = best_sp_image_url(&sp_artist.portraits, &sp_artist.portrait_group);
            let bio = sp_artist
                .biographies
                .first()
                .map(|b| strip_html_tags(&b.text))
                .filter(|s| !s.trim().is_empty());

            let album_uris: Vec<SpotifyUri> =
                sp_artist.albums_current().take(30).cloned().collect();
            let single_uris: Vec<SpotifyUri> =
                sp_artist.singles_current().take(24).cloned().collect();
            let comp_uris: Vec<SpotifyUri> =
                sp_artist.compilations_current().take(16).cloned().collect();

            let country = session.country();
            let mut top_track_uris: Vec<SpotifyUri> = sp_artist
                .top_tracks
                .for_country(&country)
                .iter()
                .take(10)
                .cloned()
                .collect();
            if top_track_uris.is_empty() {
                if let Some(first_country) = sp_artist.top_tracks.first() {
                    top_track_uris = first_country.tracks.iter().take(10).cloned().collect();
                }
            }

            let related_raw: Vec<(SpotifyUri, String, Option<String>)> = sp_artist
                .related
                .iter()
                .take(10)
                .map(|a| {
                    (
                        a.id.clone(),
                        a.name.clone(),
                        best_sp_image_url(&a.portraits, &a.portrait_group),
                    )
                })
                .collect();

            let mut combined_album_uris: Vec<SpotifyUri> =
                Vec::with_capacity(album_uris.len() + single_uris.len() + comp_uris.len());
            combined_album_uris.extend(album_uris.iter().cloned());
            combined_album_uris.extend(single_uris.iter().cloned());
            combined_album_uris.extend(comp_uris.iter().cloned());

            let (resolved_albums, top_tracks, related_artists) = tokio::join!(
                hydrate_sp_albums_map(
                    &session,
                    combined_album_uris,
                    INTERACTIVE_BATCH_SIZE,
                    INTERACTIVE_BATCH_CONCURRENCY,
                ),
                hydrate_tracks_batched(
                    &session,
                    top_track_uris,
                    None,
                    INTERACTIVE_BATCH_SIZE,
                    INTERACTIVE_BATCH_CONCURRENCY,
                ),
                hydrate_related_artists_batched(&session, related_raw),
            );

            let mut albums = build_album_summaries_from_map(&resolved_albums, &album_uris, None);
            let mut eps_and_singles = build_album_summaries_from_map(
                &resolved_albums,
                &single_uris,
                Some(ReleaseType::Single),
            );
            let mut compilations = build_album_summaries_from_map(
                &resolved_albums,
                &comp_uris,
                Some(ReleaseType::Compilation),
            );

            let sort_newest = |list: &mut Vec<AlbumSummary>| {
                list.sort_by(|a, b| {
                    b.release_date
                        .as_deref()
                        .unwrap_or("")
                        .cmp(a.release_date.as_deref().unwrap_or(""))
                });
            };
            sort_newest(&mut albums);
            sort_newest(&mut eps_and_singles);
            sort_newest(&mut compilations);

            let total_releases = (albums.len() + eps_and_singles.len() + compilations.len()) as u32;
            let provider_id = uri.to_id().unwrap_or_else(|_| uri_str.clone());
            let summary = ArtistSummary {
                id: uri_str,
                provider: ProviderKind::Spotify,
                provider_id,
                name: sp_artist.name,
                image_url,
                followers: None,
                album_count: Some(total_releases),
                genres: Vec::new(),
            };

            Ok(ArtistDetail {
                summary,
                bio,
                albums,
                eps_and_singles,
                compilations,
                top_tracks,
                related_artists,
            })
        }

        /// Fetches a Spotify playlist and hydrates its tracks over the native `librespot` session.
        pub async fn get_playlist_via_librespot(
            &self,
            playlist_id: &str,
        ) -> Result<Playlist, String> {
            let uri_str = normalize_spotify_uri("playlist", playlist_id);
            let uri = SpotifyUri::from_uri(&uri_str)
                .map_err(|e| format!("Invalid Spotify playlist URI '{uri_str}': {e}"))?;

            let (session, _) = self.active_session().await?;
            let (playlist, tracks) = hydrate_playlist_with_tracks(
                &session,
                &uri,
                &uri_str,
                1000,
                INTERACTIVE_BATCH_SIZE,
                INTERACTIVE_BATCH_CONCURRENCY,
            )
            .await?;
            let track_count = if tracks.is_empty() && playlist.track_count > 0 {
                playlist.track_count
            } else {
                tracks.len()
            };
            Ok(Playlist {
                track_count,
                tracks: Some(tracks),
                ..playlist
            })
        }

        /// Creates a new playlist on the user's Spotify account and attaches it to their rootlist.
        pub async fn create_spotify_playlist(
            &self,
            name: &str,
            description: Option<&str>,
        ) -> Result<Playlist, String> {
            let trimmed_name = name.trim();
            if trimmed_name.is_empty() {
                return Err("Playlist name cannot be empty".to_string());
            }
            let clean_desc = description
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);

            let (session, username) = self.active_session().await?;

            let create_req = pl4::SelectedListContent {
                attributes: MessageField::some(pl4::ListAttributes {
                    name: Some(trimmed_name.to_string()),
                    description: clean_desc.clone(),
                    ..Default::default()
                }),
                ..Default::default()
            };

            let reply_bytes = session
                .spclient()
                .request_with_protobuf(&Method::POST, "/playlist/v2/playlist", None, &create_req)
                .await
                .map_err(|e| format!("Failed to create Spotify playlist: {e}"))?;

            let reply = pl4::CreateListReply::parse_from_bytes(&reply_bytes)
                .map_err(|e| format!("Failed to parse Spotify CreateListReply: {e}"))?;
            let raw_uri = reply.uri().trim();
            if raw_uri.is_empty() {
                return Err("Spotify returned empty playlist URI".to_string());
            }
            let canonical_uri = normalize_spotify_uri("playlist", raw_uri);

            let rootlist_changes = pl4::ListChanges {
                deltas: vec![pl4::Delta {
                    ops: vec![pl4::Op {
                        kind: Some(EnumOrUnknown::new(pl4::op::Kind::ADD)),
                        add: MessageField::some(pl4::Add {
                            add_first: Some(true),
                            items: vec![pl4::Item {
                                uri: Some(canonical_uri.clone()),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    info: MessageField::some(make_change_info(&username)),
                    ..Default::default()
                }],
                ..Default::default()
            };

            let rootlist_endpoint = format!("/playlist/v2/user/{username}/rootlist/changes");
            session
                .spclient()
                .request_with_protobuf(&Method::POST, &rootlist_endpoint, None, &rootlist_changes)
                .await
                .map_err(|e| format!("Failed to add playlist to Spotify rootlist: {e}"))?;

            let now = chrono::Utc::now().timestamp();
            info!("Created Spotify playlist '{trimmed_name}' ({canonical_uri})");
            Ok(Playlist {
                id: canonical_uri,
                name: trimmed_name.to_string(),
                description: clean_desc,
                artwork_url: None,
                provider: ProviderKind::Spotify,
                track_count: 0,
                created_at: now,
                updated_at: now,
                tracks: Some(Vec::new()),
            })
        }

        /// Appends a track URI to a Spotify playlist via native `playlist4_external` mutation.
        pub async fn add_track_to_spotify_playlist(
            &self,
            playlist_id: &str,
            track_uri: &str,
        ) -> Result<(), String> {
            let (session, username) = self.active_session().await?;
            let pl_uri_str = normalize_spotify_uri("playlist", playlist_id);
            let pl_uri = SpotifyUri::from_uri(&pl_uri_str)
                .map_err(|e| format!("Invalid Spotify playlist URI '{pl_uri_str}': {e}"))?;
            let base62 = pl_uri
                .to_id()
                .map_err(|e| format!("Invalid Spotify playlist ID: {e}"))?;
            let canonical_track_uri = normalize_spotify_uri("track", track_uri);

            let changes = pl4::ListChanges {
                deltas: vec![pl4::Delta {
                    ops: vec![pl4::Op {
                        kind: Some(EnumOrUnknown::new(pl4::op::Kind::ADD)),
                        add: MessageField::some(pl4::Add {
                            add_last: Some(true),
                            items: vec![pl4::Item {
                                uri: Some(canonical_track_uri),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    info: MessageField::some(make_change_info(&username)),
                    ..Default::default()
                }],
                ..Default::default()
            };

            let endpoint = format!("/playlist/v2/playlist/{base62}/changes");
            session
                .spclient()
                .request_with_protobuf(&Method::POST, &endpoint, None, &changes)
                .await
                .map_err(|e| format!("Spotify playlist add track failed: {e}"))?;
            Ok(())
        }

        /// Removes a track URI from a Spotify playlist via native `playlist4_external` mutation.
        pub async fn remove_track_from_spotify_playlist(
            &self,
            playlist_id: &str,
            track_uri: &str,
        ) -> Result<(), String> {
            let (session, username) = self.active_session().await?;
            let pl_uri_str = normalize_spotify_uri("playlist", playlist_id);
            let pl_uri = SpotifyUri::from_uri(&pl_uri_str)
                .map_err(|e| format!("Invalid Spotify playlist URI '{pl_uri_str}': {e}"))?;
            let base62 = pl_uri
                .to_id()
                .map_err(|e| format!("Invalid Spotify playlist ID: {e}"))?;
            let canonical_track_uri = normalize_spotify_uri("track", track_uri);

            let changes = pl4::ListChanges {
                deltas: vec![pl4::Delta {
                    ops: vec![pl4::Op {
                        kind: Some(EnumOrUnknown::new(pl4::op::Kind::REM)),
                        rem: MessageField::some(pl4::Rem {
                            items_as_key: Some(true),
                            items: vec![pl4::Item {
                                uri: Some(canonical_track_uri),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    info: MessageField::some(make_change_info(&username)),
                    ..Default::default()
                }],
                ..Default::default()
            };

            let endpoint = format!("/playlist/v2/playlist/{base62}/changes");
            session
                .spclient()
                .request_with_protobuf(&Method::POST, &endpoint, None, &changes)
                .await
                .map_err(|e| format!("Spotify playlist remove track failed: {e}"))?;
            Ok(())
        }

        /// Renames and/or updates the description of a Spotify playlist via native `playlist4_external`.
        pub async fn rename_spotify_playlist(
            &self,
            playlist_id: &str,
            name: &str,
            description: Option<&str>,
        ) -> Result<(), String> {
            let trimmed_name = name.trim();
            if trimmed_name.is_empty() {
                return Err("Playlist name cannot be empty".to_string());
            }

            let (session, username) = self.active_session().await?;
            let pl_uri_str = normalize_spotify_uri("playlist", playlist_id);
            let pl_uri = SpotifyUri::from_uri(&pl_uri_str)
                .map_err(|e| format!("Invalid Spotify playlist URI '{pl_uri_str}': {e}"))?;
            let base62 = pl_uri
                .to_id()
                .map_err(|e| format!("Invalid Spotify playlist ID: {e}"))?;

            let mut no_value = Vec::new();
            let desc_val = match description {
                Some(raw) => {
                    let t = raw.trim();
                    if t.is_empty() {
                        no_value.push(EnumOrUnknown::new(pl4::ListAttributeKind::LIST_DESCRIPTION));
                        None
                    } else {
                        Some(t.to_string())
                    }
                }
                None => None,
            };

            let changes = pl4::ListChanges {
                deltas: vec![pl4::Delta {
                    ops: vec![pl4::Op {
                        kind: Some(EnumOrUnknown::new(
                            pl4::op::Kind::UPDATE_LIST_ATTRIBUTES,
                        )),
                        update_list_attributes: MessageField::some(pl4::UpdateListAttributes {
                            new_attributes: MessageField::some(pl4::ListAttributesPartialState {
                                values: MessageField::some(pl4::ListAttributes {
                                    name: Some(trimmed_name.to_string()),
                                    description: desc_val,
                                    ..Default::default()
                                }),
                                no_value,
                                ..Default::default()
                            }),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    info: MessageField::some(make_change_info(&username)),
                    ..Default::default()
                }],
                ..Default::default()
            };

            let endpoint = format!("/playlist/v2/playlist/{base62}/changes");
            session
                .spclient()
                .request_with_protobuf(&Method::POST, &endpoint, None, &changes)
                .await
                .map_err(|e| format!("Spotify playlist rename failed: {e}"))?;
            Ok(())
        }

        /// Removes a Spotify playlist from the user's rootlist (unfollow / delete from library).
        pub async fn delete_spotify_playlist(&self, playlist_id: &str) -> Result<(), String> {
            let (session, username) = self.active_session().await?;
            let playlist_uri = normalize_spotify_uri("playlist", playlist_id);

            let changes = pl4::ListChanges {
                deltas: vec![pl4::Delta {
                    ops: vec![pl4::Op {
                        kind: Some(EnumOrUnknown::new(pl4::op::Kind::REM)),
                        rem: MessageField::some(pl4::Rem {
                            items_as_key: Some(true),
                            items: vec![pl4::Item {
                                uri: Some(playlist_uri),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    info: MessageField::some(make_change_info(&username)),
                    ..Default::default()
                }],
                ..Default::default()
            };

            let endpoint = format!("/playlist/v2/user/{username}/rootlist/changes");
            session
                .spclient()
                .request_with_protobuf(&Method::POST, &endpoint, None, &changes)
                .await
                .map_err(|e| format!("Spotify playlist delete failed: {e}"))?;
            Ok(())
        }

        /// Syncs the user's complete Spotify library directly via native `librespot 0.8` endpoints:
        /// 1. Saved Albums & Liked Tracks via `POST /collection/v2/paging` (up to 5 pages)
        /// 2. All Rootlist Playlists & their paginated tracks via `spclient().get_rootlist(0, Some(200))`
        /// Uses 40-item batched `extended-metadata` requests to avoid 429 rate-limit track drops.
        /// Upserts idempotently into SQLite without creating duplicates.
        pub async fn sync_library(&self, db: &Database) -> Result<SpotifySyncReport, String> {
            let (session, username) = self.active_session().await?;
            info!("Starting native Spotify library sync for '{username}'");

            let (collection_res, rootlist_res) = tokio::join!(
                fetch_collection_uris(&session, &username),
                session.spclient().get_rootlist(0, Some(200)),
            );

            let (album_uris_str, track_uris_str) = match collection_res {
                Ok(pair) => pair,
                Err(e) => {
                    warn!("Spotify collection paging warning: {e}");
                    (Vec::new(), Vec::new())
                }
            };

            let playlist_uris_str: Vec<String> = match rootlist_res {
                Ok(bytes) => extract_playlist_uris_from_bytes(&bytes)
                    .into_iter()
                    .take(60)
                    .collect(),
                Err(e) => {
                    warn!("Spotify rootlist fetch warning: {e}");
                    Vec::new()
                }
            };

            let album_uris: Vec<SpotifyUri> = album_uris_str
                .into_iter()
                .take(120)
                .filter_map(|s| SpotifyUri::from_uri(&s).ok())
                .collect();
            let track_uris: Vec<SpotifyUri> = track_uris_str
                .into_iter()
                .take(200)
                .filter_map(|s| SpotifyUri::from_uri(&s).ok())
                .collect();

            // Phase 1: Hydrate saved albums & liked tracks in polite background 50-item batches (concurrency 2)
            let (hydrated_albums, hydrated_tracks) = tokio::join!(
                hydrate_albums_batched(
                    &session,
                    album_uris,
                    None,
                    SYNC_BATCH_SIZE,
                    SYNC_BATCH_CONCURRENCY,
                ),
                hydrate_tracks_batched(
                    &session,
                    track_uris,
                    None,
                    SYNC_BATCH_SIZE,
                    SYNC_BATCH_CONCURRENCY,
                ),
            );

            // Phase 2: Hydrate all rootlist playlists with full pagination (up to 1000 tracks each)
            // at low concurrency (2) so peak spclient load stays gentle and never trips 429s.
            let hydrated_playlists =
                hydrate_playlists_concurrent(&session, playlist_uris_str, 2, 1000).await;

            let mut albums_synced = 0usize;
            for alb in &hydrated_albums {
                if db.save_album_if_absent(alb).is_ok() {
                    albums_synced += 1;
                }
            }

            let mut tracks_synced = 0usize;
            for trk in &hydrated_tracks {
                if db.save_favorite_track_if_absent(trk).is_ok() {
                    tracks_synced += 1;
                }
            }

            let mut playlists_synced = 0usize;
            for (playlist, tracks) in &hydrated_playlists {
                if db.upsert_synced_playlist(playlist, tracks).is_ok() {
                    playlists_synced += 1;
                }
            }

            let _ = db.set_kv(
                KV_SPOTIFY_LAST_SYNC_KEY,
                &chrono::Utc::now().timestamp().to_string(),
            );

            info!(
                "Native Spotify library sync complete: {albums_synced} albums, {tracks_synced} tracks, {playlists_synced} playlists"
            );

            Ok(SpotifySyncReport {
                albums_synced,
                tracks_synced,
                playlists_synced,
            })
        }

        /// Native Spotify catalog search via `POST https://api-partner.spotify.com/pathfinder/v1/query`
        /// using `session.login5().auth_token()` + `session.spclient().client_token()`.
        pub async fn pathfinder_search(
            &self,
            query: &str,
            limit: usize,
        ) -> Result<SearchResults, String> {
            let trimmed = query.trim();
            if trimmed.is_empty() {
                return Ok(SearchResults {
                    query: String::new(),
                    albums: Vec::new(),
                    artists: Vec::new(),
                    tracks: Vec::new(),
                    playlists: Vec::new(),
                });
            }

            let (session, _) = self.active_session().await?;
            let attempts = retry_once(|| async {
                let (access_token, client_token) = search_tokens(&session).await?;
                self.fetch_search(PATHFINDER_URL, &access_token, &client_token, trimmed, limit)
                    .await
            });
            let result = tokio::time::timeout(SEARCH_BUDGET, attempts)
                .await
                .unwrap_or(Err(SearchError::TimedOut));
            match &result {
                Ok(_) => self.session_suspect.store(false, Ordering::Release),
                Err(e) if e.implicates_session() => {
                    self.session_suspect.store(true, Ordering::Release)
                }
                Err(_) => {}
            }
            result.map_err(|e| e.to_string())
        }

        /// Replaces a session that is alive but keeps failing searches with a fresh one from the
        /// stored credentials. Call it after a failed lookup.
        ///
        /// - No session (never connected, or logged out): `Unavailable`; nothing is restored.
        /// - Session marked invalid: same as `ensure_session(db, true)`.
        /// - Session alive and no search failure blamed on it (only HTTP 401 or a missing token
        ///   count, not 403, rate limits or network errors): `Connected`, untouched.
        /// - Session suspect, but a track is loaded, playing or paused, a forced recovery ran in
        ///   the last `FORCED_RECOVERY_COOLDOWN`, another caller already replaced the session,
        ///   or the reconnect fails: `Connected`, the existing session is kept.
        /// - Otherwise reconnects (bounded by `RECONNECT_TIMEOUT`) and returns `Reconnected`:
        ///   the player and its event channel are new. The old session is only replaced once
        ///   the new one is up, and not if `disconnect` ran or playback started meanwhile.
        ///
        /// Single-flight with `ensure_session` through `reconnect_lock`.
        pub async fn recover_session(&self, db: &Database) -> SessionHealth {
            let (invalid, engaged) = {
                let state = self.state.lock().await;
                match state.as_ref() {
                    None => return SessionHealth::Unavailable,
                    Some(active) => (
                        active.session.is_invalid(),
                        active.playback_engaged.load(Ordering::Acquire),
                    ),
                }
            };
            if invalid {
                return self.ensure_session(db, true).await;
            }
            if !self.session_suspect.load(Ordering::Acquire) {
                return SessionHealth::Connected;
            }
            if engaged {
                info!("Spotify session looks unhealthy; keeping it until playback stops");
                return SessionHealth::Connected;
            }

            let logout_gen = self.logout_gen.load(Ordering::Acquire);
            let _reconnecting = self.reconnect_lock.lock().await;
            // Another caller may have reconnected (clearing the flag) or logged out meanwhile.
            if !self.session_suspect.load(Ordering::Acquire)
                || logout_gen != self.logout_gen.load(Ordering::Acquire)
            {
                return if self.state.lock().await.is_some() {
                    SessionHealth::Connected
                } else {
                    SessionHealth::Unavailable
                };
            }
            if let Ok(mut last) = self.last_forced_recovery.lock() {
                if last.is_some_and(|t| t.elapsed() < FORCED_RECOVERY_COOLDOWN) {
                    return SessionHealth::Connected;
                }
                *last = Some(Instant::now());
            }

            let guard = ConnectGuard {
                logout_gen: Some(logout_gen),
                keep_live_playback: true,
            };
            match tokio::time::timeout(RECONNECT_TIMEOUT, self.restore_session_guarded(db, guard))
                .await
            {
                Ok(Ok(true)) => {
                    info!("Spotify session kept failing searches; replaced it with a new one");
                    SessionHealth::Reconnected
                }
                Ok(_) => SessionHealth::Connected,
                Err(_) => {
                    warn!("Spotify session recovery timed out; keeping the current session");
                    SessionHealth::Connected
                }
            }
        }

        /// Checks, without playing anything, that Spotify playback can work end to end:
        /// `session` (signed in, access token issued), `search` (a real catalog search) and
        /// `stream` (for a search result: track metadata, an audio decryption key and the
        /// file's CDN location; no audio is downloaded and the player is never touched).
        /// Returns a JSON array of `{id, status: "ok"|"error"|"skipped", detail}`.
        pub async fn playback_diagnostics(&self) -> Value {
            let skip_after = |what: &str| format!("Skipped because the {what} check failed.");

            let session = match self.active_session().await {
                Ok((session, _)) => session,
                Err(e) => {
                    let detail = if e.contains("expired") {
                        "The Spotify session has expired. Reconnect Spotify in Settings."
                    } else {
                        "Spotify is not connected."
                    };
                    return json!([
                        check("session", CheckStatus::Error, detail),
                        check("search", CheckStatus::Skipped, skip_after("session")),
                        check("stream", CheckStatus::Skipped, skip_after("session")),
                    ]);
                }
            };
            let session_row = match search_tokens(&session).await {
                Ok(_) => check(
                    "session",
                    CheckStatus::Ok,
                    "Signed in, and Spotify issued an access token.",
                ),
                Err(e) => {
                    return json!([
                        check("session", CheckStatus::Error, describe_search_error(&e)),
                        check("search", CheckStatus::Skipped, skip_after("session")),
                        check("stream", CheckStatus::Skipped, skip_after("session")),
                    ]);
                }
            };

            let candidates: Vec<String> = match tokio::time::timeout(
                SEARCH_BUDGET,
                retry_once(|| async {
                    let (access_token, client_token) = search_tokens(&session).await?;
                    self.fetch_search(
                        PATHFINDER_URL,
                        &access_token,
                        &client_token,
                        DIAGNOSTIC_SEARCH_QUERY,
                        5,
                    )
                    .await
                }),
            )
            .await
            .unwrap_or(Err(SearchError::TimedOut))
            {
                Ok(res) if res.tracks.is_empty() => {
                    return json!([
                        session_row,
                        check(
                            "search",
                            CheckStatus::Error,
                            "Spotify search answered but found no tracks for a well-known song.",
                        ),
                        check("stream", CheckStatus::Skipped, "Skipped because search found no tracks."),
                    ]);
                }
                Ok(res) => res
                    .tracks
                    .iter()
                    .filter_map(|t| t.stream_uri.clone())
                    .filter(|uri| uri.starts_with("spotify:track:"))
                    .take(3)
                    .collect(),
                Err(e) => {
                    return json!([
                        session_row,
                        check("search", CheckStatus::Error, describe_search_error(&e)),
                        check("stream", CheckStatus::Skipped, skip_after("search")),
                    ]);
                }
            };
            let search_row = check(
                "search",
                CheckStatus::Ok,
                "A catalog search returned matching tracks.",
            );
            let stream_row = check_stream_access(&session, &candidates).await;
            json!([session_row, search_row, stream_row])
        }

        async fn fetch_search(
            &self,
            url: &str,
            access_token: &str,
            client_token: &str,
            trimmed: &str,
            limit: usize,
        ) -> Result<SearchResults, SearchError> {
            let body = json!({
                "variables": {
                    "searchTerm": trimmed,
                    "offset": 0,
                    "limit": limit.clamp(1, 50),
                    "numberOfTopResults": 4,
                    "includeAudiobooks": false,
                    "includeArtistHasConcertsField": false,
                    "includePreReleases": false
                },
                "operationName": "searchDesktop",
                "extensions": {
                    "persistedQuery": {
                        "version": 1,
                        "sha256Hash": PATHFINDER_SEARCH_HASH
                    }
                }
            });

            let resp = self
                .pathfinder_http
                .post(url)
                .bearer_auth(access_token)
                .header("client-token", client_token)
                .header(CONTENT_TYPE, "application/json")
                .header(ACCEPT, "application/json")
                .timeout(Duration::from_secs(5))
                .json(&body)
                .send()
                .await
                .map_err(|e| SearchError::Transport(e.to_string()))?;

            if !resp.status().is_success() {
                return Err(SearchError::Http(resp.status().as_u16()));
            }

            let val: Value = resp
                .json()
                .await
                .map_err(|e| SearchError::Decode(e.to_string()))?;

            parse_pathfinder_search_response(trimmed, &val).map_err(SearchError::Rejected)
        }

        /// Personalized Spotify Home shelves (Made For You, Daily Mixes, Recently played, ...)
        /// via the web player's `home` persisted query on Pathfinder. Fetches the "Music" chip
        /// feed and the unfiltered feed concurrently and merges them (either alone is enough).
        /// Cached per account for `SPOTIFY_HOME_CACHE_TTL_SECS`; `force` bypasses the cache.
        pub async fn spotify_home(
            &self,
            db: &Database,
            time_zone: &str,
            force: bool,
        ) -> Result<SpotifyHomePayload, String> {
            let (session, username) = self.active_session().await?;
            let cache_key = format!("spotify_home:v2:{username}");
            if !force {
                if let Some(cached) = db.get_cached_json(&cache_key) {
                    if let Ok(payload) = serde_json::from_str::<SpotifyHomePayload>(&cached) {
                        if !payload.shelves.is_empty() {
                            return Ok(payload);
                        }
                    }
                }
            }

            let access_token = session
                .login5()
                .auth_token()
                .await
                .map_err(|e| format!("Spotify login5 auth token error: {e}"))?
                .access_token;
            let client_token = session
                .spclient()
                .client_token()
                .await
                .map_err(|e| format!("Spotify client token error: {e}"))?;

            let tz = if time_zone.trim().is_empty() { "UTC" } else { time_zone.trim() };
            let sp_t = session.device_id().to_string();
            let [primary_facet, secondary_facet] = SPOTIFY_HOME_FACETS;
            let (primary, secondary) = tokio::join!(
                self.fetch_home_feed(&access_token, &client_token, tz, &sp_t, primary_facet),
                self.fetch_home_feed(&access_token, &client_token, tz, &sp_t, secondary_facet),
            );

            let payload = match (primary, secondary) {
                (Ok(a), Ok(b)) => merge_spotify_home_payloads(a, Some(b)),
                (Ok(a), Err(e)) | (Err(e), Ok(a)) => {
                    debug!("Spotify Home: one feed failed, using the other: {e}");
                    merge_spotify_home_payloads(a, None)
                }
                (Err(e), Err(_)) => return Err(e),
            };
            debug!("Spotify Home: {} shelves", payload.shelves.len());
            if let Ok(serialized) = serde_json::to_string(&payload) {
                db.set_cached_json(&cache_key, &serialized, SPOTIFY_HOME_CACHE_TTL_SECS);
            }
            Ok(payload)
        }

        /// One `home` Pathfinder call for `facet` ("" = unfiltered), trying each known hash on
        /// both Pathfinder endpoint versions until one answers with a parseable home feed.
        async fn fetch_home_feed(
            &self,
            access_token: &str,
            client_token: &str,
            time_zone: &str,
            sp_t: &str,
            facet: &str,
        ) -> Result<SpotifyHomePayload, String> {
            // Mirrors the web player's own `home` variables (web-player bundle, Dec 2026).
            let variables = json!({
                "timeZone": time_zone,
                "sp_t": sp_t,
                "facet": facet,
                "sectionItemsLimit": SPOTIFY_HOME_MAX_ITEMS,
                "homeEndUserIntegration": "INTEGRATION_WEB_PLAYER",
                "includeHomeChapterVideoCards": false,
                "includeEpisodeContentRatingsV2": false
            });

            let mut last_err = String::from("Spotify Home: no attempt made");
            for hash in PATHFINDER_HOME_HASHES {
                for url in [PATHFINDER_V2_URL, PATHFINDER_URL] {
                    let body = json!({
                        "variables": variables,
                        "operationName": "home",
                        "extensions": {
                            "persistedQuery": { "version": 1, "sha256Hash": hash }
                        }
                    });
                    let resp = match self
                        .pathfinder_http
                        .post(url)
                        .bearer_auth(access_token)
                        .header("client-token", client_token)
                        .header("app-platform", "WebPlayer")
                        .header(CONTENT_TYPE, "application/json")
                        .header(ACCEPT, "application/json")
                        .timeout(Duration::from_secs(10))
                        .json(&body)
                        .send()
                        .await
                    {
                        Ok(r) => r,
                        Err(e) => {
                            last_err = format!("Spotify Home request failed: {e}");
                            continue;
                        }
                    };
                    let status = resp.status();
                    if status == reqwest::StatusCode::UNAUTHORIZED
                        || status == reqwest::StatusCode::FORBIDDEN
                    {
                        return Err(format!("Spotify Home returned HTTP {status}"));
                    }
                    if !status.is_success() {
                        last_err = format!(
                            "Spotify Home returned HTTP {status} ({url}, hash {})",
                            &hash[..8]
                        );
                        continue;
                    }
                    let val: Value = match resp.json().await {
                        Ok(v) => v,
                        Err(e) => {
                            last_err = format!("Spotify Home JSON parse error: {e}");
                            continue;
                        }
                    };
                    match parse_pathfinder_home_response(&val) {
                        Ok(payload) => {
                            debug!(
                                "Spotify Home feed '{facet}': {} shelves via {url} (hash {})",
                                payload.shelves.len(),
                                &hash[..8]
                            );
                            return Ok(payload);
                        }
                        Err(e) => last_err = e,
                    }
                }
            }
            Err(last_err)
        }


        fn check_resolve_cache(&self, cache_key: &str) -> Option<Option<String>> {
            let guard = self.resolve_cache.read().ok()?;
            let entry = guard.get(cache_key)?;
            match &entry.uri {
                Some(uri) => Some(Some(uri.clone())),
                None if entry.stored_at.elapsed() < Duration::from_secs(RESOLVE_MISS_TTL_SECS) => {
                    Some(None)
                }
                None => None,
            }
        }

        fn insert_resolve_cache(&self, cache_key: String, uri: Option<String>) {
            if let Ok(mut guard) = self.resolve_cache.write() {
                if guard.len() >= RESOLVE_CACHE_MAX_ENTRIES && !guard.contains_key(&cache_key) {
                    let miss_ttl = Duration::from_secs(RESOLVE_MISS_TTL_SECS);
                    guard.retain(|_, v| v.uri.is_some() || v.stored_at.elapsed() < miss_ttl);
                    if guard.len() >= RESOLVE_CACHE_MAX_ENTRIES {
                        let mut by_age: Vec<(String, Instant)> = guard
                            .iter()
                            .map(|(k, v)| (k.clone(), v.stored_at))
                            .collect();
                        by_age.sort_by_key(|(_, ts)| *ts);
                        let to_remove = (guard.len() + 1)
                            .saturating_sub(RESOLVE_CACHE_MAX_ENTRIES)
                            .max(200)
                            .min(by_age.len());
                        for (old_k, _) in by_age.into_iter().take(to_remove) {
                            guard.remove(&old_k);
                        }
                    }
                }
                guard.insert(
                    cache_key,
                    ResolveCacheEntry {
                        uri,
                        stored_at: Instant::now(),
                    },
                );
            }
        }

        async fn resolve_track_uri_network(
            &self,
            artist: &str,
            title: &str,
        ) -> Result<Option<String>, String> {
            let query = if artist.is_empty() {
                title.to_string()
            } else {
                format!("{title} {artist}")
            };

            let res = self.pathfinder_search(&query, 6).await?;
            let mut matched = pick_best_spotify_track_match(&res.tracks, artist, title);

            if matched.is_none() {
                let clean_t = strip_track_decorations(title);
                let primary_a = primary_artist_name(artist);
                if clean_t != title || primary_a != artist {
                    let retry_q = if primary_a.is_empty() {
                        clean_t.clone()
                    } else {
                        format!("{clean_t} {primary_a}")
                    };
                    let res = self.pathfinder_search(&retry_q, 6).await?;
                    matched = pick_best_spotify_track_match(&res.tracks, primary_a, &clean_t);
                }
            }

            Ok(matched)
        }

        /// Matches any external catalog track (Deezer / MusicBrainz) to a full-length 320kbps
        /// `spotify:track:...` URI using RAM cache + native Pathfinder search.
        pub async fn resolve_track_uri(&self, artist: &str, title: &str) -> Option<String> {
            let a = artist.trim();
            let t = title.trim();
            if t.is_empty() {
                return None;
            }

            let cache_key = format!("{}|{}", a.to_lowercase(), t.to_lowercase());
            if let Some(cached) = self.check_resolve_cache(&cache_key) {
                return cached;
            }

            if self.active_session().await.is_err() {
                return None;
            }

            let matched = self.resolve_track_uri_network(a, t).await.ok()?;
            self.insert_resolve_cache(cache_key, matched.clone());
            matched
        }

        /// Matches any external catalog track to a `spotify:track:...` URI using a 2-tier
        /// RAM (`<0.01ms`) + persistent SQLite `metadata_cache` (`<1ms` across restarts) cache,
        /// falling back to native Pathfinder search only on cold cache misses.
        /// Only confirmed misses are cached in RAM. Failed requests must be retryable immediately.
        pub async fn resolve_track_uri_with_db(
            &self,
            db: &Database,
            artist: &str,
            title: &str,
        ) -> Result<Option<String>, String> {
            let a = artist.trim();
            let t = title.trim();
            if t.is_empty() {
                return Ok(None);
            }

            let cache_key = format!("{}|{}", a.to_lowercase(), t.to_lowercase());
            if let Some(cached) = self.check_resolve_cache(&cache_key) {
                return Ok(cached);
            }

            let db_key = format!("spotify:resolve:v1:{cache_key}");
            if let Some(cached_uri) = db.get_cached_json(&db_key) {
                if cached_uri.starts_with("spotify:track:") {
                    self.insert_resolve_cache(cache_key, Some(cached_uri.clone()));
                    return Ok(Some(cached_uri));
                }
            }

            let matched = self.resolve_track_uri_network(a, t).await?;
            self.insert_resolve_cache(cache_key, matched.clone());
            if let Some(ref uri) = matched {
                db.set_cached_json(&db_key, uri, RESOLVE_SQLITE_TTL_SECS);
            }
            Ok(matched)
        }

        /// Optional Spotify Web API search helper (active only when the user configures their own
        /// Spotify Web API client ID & bearer token in Settings).
        pub async fn web_api_search(
            &self,
            access_token: &str,
            query: &str,
            limit: usize,
        ) -> Result<SearchResults, String> {
            web_api_search_impl(&self.http, access_token, query, limit).await
        }

        /// Optional Spotify Web API resolver: maps an ISRC or artist+title to a playable `spotify:track:...` URI.
        pub async fn resolve_spotify_track_via_web_api(
            &self,
            access_token: &str,
            isrc: Option<&str>,
            artist: &str,
            title: &str,
        ) -> Result<Option<String>, String> {
            resolve_spotify_track_impl(&self.http, access_token, isrc, artist, title).await
        }

        pub fn save_web_api_token(db: &Database, token: &str) {
            let _ = db.set_kv(KV_WEB_API_TOKEN_KEY, token);
        }

        pub fn load_web_api_token(db: &Database) -> Option<String> {
            db.get_kv(KV_WEB_API_TOKEN_KEY).filter(|s| !s.is_empty())
        }
    }

    #[derive(Clone)]
    struct AlbumFallback {
        id: String,
        title: String,
        artist_name: String,
        artwork_url: Option<String>,
        release_year: Option<i32>,
    }

    /// Login5 access token + client token for Pathfinder, each bounded by `TOKEN_TIMEOUT`.
    /// A refusal blames the session (`Token`); a timeout is treated as a network problem.
    async fn search_tokens(session: &Session) -> Result<(String, String), SearchError> {
        let access_token = match tokio::time::timeout(TOKEN_TIMEOUT, session.login5().auth_token())
            .await
        {
            Ok(Ok(token)) => token.access_token,
            Ok(Err(e)) => {
                return Err(SearchError::Token(format!(
                    "Spotify login5 auth token error: {e}"
                )))
            }
            Err(_) => {
                return Err(SearchError::Transport(
                    "Spotify login5 auth token timed out".to_string(),
                ))
            }
        };
        let client_token =
            match tokio::time::timeout(TOKEN_TIMEOUT, session.spclient().client_token()).await {
                Ok(Ok(token)) => token,
                Ok(Err(e)) => {
                    return Err(SearchError::Token(format!("Spotify client token error: {e}")))
                }
                Err(_) => {
                    return Err(SearchError::Transport(
                        "Spotify client token timed out".to_string(),
                    ))
                }
            };
        Ok((access_token, client_token))
    }

    /// The `stream` diagnostics row. For up to three candidate tracks: loads track metadata
    /// (following one relinked alternative, as the player does), picks the Vorbis file the
    /// player would use, requests its audio key and resolves its CDN location. Nothing is
    /// downloaded or played, and the player, queue and listening history are not touched.
    async fn check_stream_access(session: &Session, candidates: &[String]) -> Value {
        use librespot_core::cdn_url::CdnUrl;
        use librespot_core::{FileId, SpotifyId};
        use librespot_metadata::audio::AudioFileFormat as F;

        const FORMATS: [(F, &str); 3] = [
            (F::OGG_VORBIS_320, "320 kbps"),
            (F::OGG_VORBIS_160, "160 kbps"),
            (F::OGG_VORBIS_96, "96 kbps"),
        ];
        let pick = |track: &SpTrack| -> Option<(FileId, &'static str)> {
            FORMATS
                .iter()
                .find_map(|(fmt, label)| track.files.get(fmt).map(|id| (*id, *label)))
        };
        let load = |uri: SpotifyUri| async move {
            match tokio::time::timeout(DIAGNOSTIC_STEP_TIMEOUT, SpTrack::get(session, &uri)).await {
                Ok(Ok(track)) => Ok(track),
                Ok(Err(_)) => Err("Spotify would not send track details."),
                Err(_) => Err("Loading track details from Spotify timed out."),
            }
        };

        let mut problem: Option<&'static str> = None;
        for uri in candidates {
            let Ok(sp_uri) = SpotifyUri::from_uri(uri) else {
                continue;
            };
            let mut track = match load(sp_uri).await {
                Ok(track) => track,
                Err(p) => {
                    problem = Some(p);
                    continue;
                }
            };
            if pick(&track).is_none() {
                if let Some(alt) = track.alternatives.first().cloned() {
                    match load(alt).await {
                        Ok(alt_track) => track = alt_track,
                        Err(p) => {
                            problem = Some(p);
                            continue;
                        }
                    }
                }
            }
            let Some((file_id, label)) = pick(&track) else {
                continue;
            };
            let Ok(track_id) = SpotifyId::try_from(&track.id) else {
                continue;
            };

            match tokio::time::timeout(
                Duration::from_secs(5),
                session.audio_key().request(track_id, file_id),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(_)) => {
                    problem = Some(
                        "Spotify declined stream access. Check your subscription and track availability.",
                    );
                    continue;
                }
                Err(_) => {
                    problem = Some("Spotify did not answer the audio key request in time.");
                    continue;
                }
            }

            let located = tokio::time::timeout(
                DIAGNOSTIC_STEP_TIMEOUT,
                CdnUrl::new(file_id).resolve_audio(session),
            )
            .await;
            match located {
                Ok(Ok(cdn)) if cdn.try_get_urls().is_ok_and(|urls| !urls.is_empty()) => {
                    return check(
                        "stream",
                        CheckStatus::Ok,
                        format!(
                            "Spotify granted the audio key and a stream location for a \
                             {label} track. Nothing was played."
                        ),
                    );
                }
                Ok(_) => {
                    problem = Some(
                        "Spotify granted the audio key but returned no stream location for it.",
                    )
                }
                Err(_) => {
                    problem = Some(
                        "Spotify granted the audio key but locating the stream timed out.",
                    )
                }
            }
        }

        match problem {
            Some(p) => check("stream", CheckStatus::Error, p),
            None => check(
                "stream",
                CheckStatus::Skipped,
                "None of the search results had an audio file that could be checked.",
            ),
        }
    }

    fn best_sp_image_url(primary: &[SpImage], fallback: &[SpImage]) -> Option<String> {
        primary
            .iter()
            .max_by_key(|img| img.width)
            .or_else(|| fallback.iter().max_by_key(|img| img.width))
            .and_then(|img| img.id.to_base16().ok())
            .map(|hex_id| format!("https://i.scdn.co/image/{hex_id}"))
    }

    fn format_sp_date(ts_ms: i64) -> (Option<String>, Option<i32>) {
        if ts_ms == 0 {
            return (None, None);
        }
        chrono::DateTime::from_timestamp_millis(ts_ms)
            .map(|dt| {
                (
                    Some(dt.format("%Y-%m-%d").to_string()),
                    dt.format("%Y").to_string().parse::<i32>().ok(),
                )
            })
            .unwrap_or((None, None))
    }

    fn sp_album_to_summary(sp_album: &SpAlbum) -> AlbumSummary {
        let uri_str = sp_album.id.to_uri().unwrap_or_default();
        let provider_id = sp_album.id.to_id().unwrap_or_else(|_| uri_str.clone());
        let artwork_url = best_sp_image_url(&sp_album.covers, &sp_album.cover_group);

        let artist_name = sp_album
            .artists
            .iter()
            .map(|a| a.name.clone())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let artist_name = if artist_name.is_empty() {
            "Unknown Artist".to_string()
        } else {
            artist_name
        };
        let artist_id = sp_album
            .artists
            .first()
            .and_then(|a| a.id.to_uri().ok());

        let (release_date, release_year) = format_sp_date(sp_album.date.as_timestamp_ms());
        let track_count: usize = sp_album.discs.iter().map(|d| d.tracks.len()).sum();

        let release_type = match sp_album.type_str.to_ascii_lowercase().as_str() {
            "single" => ReleaseType::Single,
            "ep" => ReleaseType::Ep,
            "compilation" => ReleaseType::Compilation,
            _ => match sp_album.album_type {
                SpAlbumType::SINGLE => ReleaseType::Single,
                SpAlbumType::EP => ReleaseType::Ep,
                SpAlbumType::COMPILATION => ReleaseType::Compilation,
                _ => ReleaseType::Album,
            },
        };

        AlbumSummary {
            id: uri_str,
            provider: ProviderKind::Spotify,
            provider_id,
            title: sp_album.name.clone(),
            artist_name,
            artist_id,
            artwork_url,
            release_date,
            release_year,
            release_type,
            track_count: if track_count > 0 {
                Some(track_count as u32)
            } else {
                None
            },
            genre: None,
            label: if sp_album.label.is_empty() {
                None
            } else {
                Some(sp_album.label.clone())
            },
            catalog_number: None,
            is_saved: false,
        }
    }

    fn sp_track_to_track(
        sp_track: &SpTrack,
        fallback_uri: &SpotifyUri,
        fallback_album: Option<&AlbumFallback>,
    ) -> Track {
        let t_uri = sp_track
            .id
            .to_uri()
            .unwrap_or_else(|_| fallback_uri.to_uri().unwrap_or_default());
        let t_id = sp_track.id.to_id().unwrap_or_else(|_| t_uri.clone());

        let t_artists = sp_track
            .artists
            .iter()
            .map(|a| a.name.clone())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let artist_name = if !t_artists.is_empty() {
            t_artists
        } else if let Some(fb) = fallback_album {
            fb.artist_name.clone()
        } else {
            "Unknown Artist".to_string()
        };
        let artist_id = sp_track
            .artists
            .first()
            .and_then(|a| a.id.to_uri().ok());

        let embedded_album_uri = sp_track
            .album
            .id
            .to_uri()
            .ok()
            .filter(|u| !u.is_empty());
        let album_id = embedded_album_uri.or_else(|| fallback_album.map(|fb| fb.id.clone()));

        let album_title = if !sp_track.album.name.is_empty() {
            sp_track.album.name.clone()
        } else if let Some(fb) = fallback_album {
            fb.title.clone()
        } else {
            String::new()
        };

        let album_artist = {
            let alb_art = sp_track
                .album
                .artists
                .iter()
                .map(|a| a.name.clone())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            if !alb_art.is_empty() {
                Some(alb_art)
            } else {
                fallback_album.map(|fb| fb.artist_name.clone())
            }
        };

        let artwork_url = best_sp_image_url(&sp_track.album.covers, &sp_track.album.cover_group)
            .or_else(|| fallback_album.and_then(|fb| fb.artwork_url.clone()));

        let (_, embedded_year) = format_sp_date(sp_track.album.date.as_timestamp_ms());
        let release_year = embedded_year.or_else(|| fallback_album.and_then(|fb| fb.release_year));

        let isrc = sp_track
            .external_ids
            .iter()
            .find(|e| e.external_type.eq_ignore_ascii_case("isrc"))
            .map(|e| e.id.clone());

        Track {
            id: t_uri.clone(),
            provider: ProviderKind::Spotify,
            provider_id: t_id,
            title: sp_track.name.clone(),
            artist_name,
            artist_id,
            album_title,
            album_id,
            album_artist,
            track_number: Some(sp_track.number.max(0) as u32),
            disc_number: Some(sp_track.disc_number.max(1) as u32),
            duration_ms: sp_track.duration.max(0) as u64,
            artwork_url: artwork_url.clone(),
            public_artwork_url: artwork_url,
            preview_url: None,
            stream_uri: Some(t_uri),
            isrc,
            release_year,
            explicit: sp_track.is_explicit,
            bitrate_kbps: Some(320),
            format: Some("OGG 320".to_string()),
            is_favorite: false,
            is_preview_only: false,
        }
    }

    async fn fetch_collection_uris(
        session: &Session,
        username: &str,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        let mut album_uris = Vec::new();
        let mut track_uris = Vec::new();
        let mut seen_albums = HashSet::new();
        let mut seen_tracks = HashSet::new();
        let mut pagination_token = String::new();

        for _page in 0..5 {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(ACCEPT, HeaderValue::from_static("application/json"));

            let payload = json!({
                "username": username,
                "set": "collection",
                "pagination_token": pagination_token,
                "limit": 200
            });
            let body_bytes = serde_json::to_vec(&payload)
                .map_err(|e| format!("Failed to serialize collection paging body: {e}"))?;

            let resp_bytes = session
                .spclient()
                .request(
                    &Method::POST,
                    "/collection/v2/paging",
                    Some(headers),
                    Some(&body_bytes),
                )
                .await
                .map_err(|e| format!("Spotify /collection/v2/paging error: {e}"))?;

            let val: Value = serde_json::from_slice(&resp_bytes)
                .map_err(|e| format!("Spotify collection JSON parse error: {e}"))?;

            if let Some(items) = val.get("items").and_then(Value::as_array) {
                for item in items {
                    if let Some(uri) = item.get("uri").and_then(Value::as_str) {
                        if uri.starts_with("spotify:album:") {
                            if seen_albums.insert(uri.to_string()) {
                                album_uris.push(uri.to_string());
                            }
                        } else if uri.starts_with("spotify:track:") {
                            if seen_tracks.insert(uri.to_string()) {
                                track_uris.push(uri.to_string());
                            }
                        }
                    }
                }
            }

            let next_token = val
                .get("next_page_token")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if next_token.is_empty() {
                break;
            }
            pagination_token = next_token;
        }

        Ok((album_uris, track_uris))
    }

    const INTERACTIVE_BATCH_SIZE: usize = 60;
    const INTERACTIVE_BATCH_CONCURRENCY: usize = 4;
    const SYNC_BATCH_SIZE: usize = 50;
    const SYNC_BATCH_CONCURRENCY: usize = 2;
    const METADATA_FALLBACK_CONCURRENCY: usize = 4;
    const RETRY_BACKOFF_MS: u64 = 400;

    fn make_change_info(username: &str) -> pl4::ChangeInfo {
        pl4::ChangeInfo {
            user: Some(username.to_string()),
            timestamp: Some(chrono::Utc::now().timestamp_millis()),
            source: MessageField::some(pl4::SourceInfo {
                client: Some(EnumOrUnknown::new(pl4::source_info::Client::CLIENT)),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    async fn hydrate_sp_albums_map(
        session: &Session,
        uris: Vec<SpotifyUri>,
        batch_size: usize,
        concurrency: usize,
    ) -> HashMap<String, SpAlbum> {
        if uris.is_empty() {
            return HashMap::new();
        }

        let batch_size = batch_size.max(1);
        let concurrency = concurrency.max(1);

        let mut unique: Vec<(SpotifyUri, String)> = Vec::with_capacity(uris.len());
        let mut seen = HashSet::with_capacity(uris.len());
        for uri in uris {
            if let Ok(s) = uri.to_uri() {
                if seen.insert(s.clone()) {
                    unique.push((uri, s));
                }
            }
        }

        if unique.is_empty() {
            return HashMap::new();
        }

        // 1. Batched extended-metadata hydration (configurable batch_size & concurrency, 1 retry after 400ms)
        let sem = Arc::new(Semaphore::new(concurrency));
        let mut batch_set: JoinSet<Vec<(String, SpAlbum)>> = JoinSet::new();

        for chunk in unique.chunks(batch_size) {
            let chunk_strs: Vec<String> = chunk.iter().map(|(_, s)| s.clone()).collect();
            let sess = session.clone();
            let sem_cl = Arc::clone(&sem);
            batch_set.spawn(async move {
                let Ok(_permit) = sem_cl.acquire_owned().await else {
                    return Vec::new();
                };
                let req = BatchedEntityRequest {
                    entity_request: chunk_strs
                        .iter()
                        .map(|uri_str| EntityRequest {
                            entity_uri: uri_str.clone(),
                            query: vec![ExtensionQuery {
                                extension_kind: EnumOrUnknown::new(ExtensionKind::ALBUM_V4),
                                ..Default::default()
                            }],
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                };

                let resp = match sess.spclient().get_extended_metadata(req.clone()).await {
                    Ok(r) => Ok(r),
                    Err(first_err) => {
                        debug!(
                            "Batched album metadata request failed ({first_err}); retrying after {RETRY_BACKOFF_MS}ms"
                        );
                        tokio::time::sleep(Duration::from_millis(RETRY_BACKOFF_MS)).await;
                        sess.spclient().get_extended_metadata(req).await
                    }
                };

                let Ok(batched) = resp else {
                    return Vec::new();
                };

                let mut parsed = Vec::with_capacity(chunk_strs.len());
                for arr in batched.extended_metadata {
                    for item in arr.extension_data {
                        let Some(any_data) = item.extension_data.as_ref() else {
                            continue;
                        };
                        if any_data.value.is_empty() {
                            continue;
                        }
                        if let Ok(proto_alb) = ProtoAlbum::parse_from_bytes(&any_data.value) {
                            if let Ok(sp_alb) = SpAlbum::try_from(&proto_alb) {
                                parsed.push((item.entity_uri, sp_alb));
                            }
                        }
                    }
                }
                parsed
            });
        }

        let mut resolved: HashMap<String, SpAlbum> = HashMap::with_capacity(unique.len());
        while let Some(res) = batch_set.join_next().await {
            if let Ok(entries) = res {
                for (entity_uri, sp_alb) in entries {
                    if let Ok(canon) = sp_alb.id.to_uri() {
                        if canon != entity_uri {
                            resolved.entry(canon).or_insert_with(|| sp_alb.clone());
                        }
                    }
                    if !entity_uri.is_empty() {
                        resolved.insert(entity_uri, sp_alb);
                    }
                }
            }
        }

        // 2. Fallback to individual SpAlbum::get (concurrency 4) only for any URIs missing from batch
        let missing: Vec<(SpotifyUri, String)> = unique
            .into_iter()
            .filter(|(_, s)| !resolved.contains_key(s))
            .collect();

        if !missing.is_empty() {
            let fb_sem = Arc::new(Semaphore::new(METADATA_FALLBACK_CONCURRENCY));
            let mut fb_set: JoinSet<(String, Option<SpAlbum>)> = JoinSet::new();
            for (uri, s) in missing {
                let sess = session.clone();
                let sem_cl = Arc::clone(&fb_sem);
                fb_set.spawn(async move {
                    let Ok(_permit) = sem_cl.acquire_owned().await else {
                        return (s, None);
                    };
                    match SpAlbum::get(&sess, &uri).await {
                        Ok(alb) => (s, Some(alb)),
                        Err(_) => (s, None),
                    }
                });
            }
            while let Some(res) = fb_set.join_next().await {
                if let Ok((s, Some(alb))) = res {
                    resolved.insert(s, alb);
                }
            }
        }

        resolved
    }

    fn build_album_summaries_from_map(
        resolved: &HashMap<String, SpAlbum>,
        uris: &[SpotifyUri],
        default_type_if_album: Option<ReleaseType>,
    ) -> Vec<AlbumSummary> {
        let mut out = Vec::with_capacity(uris.len());
        for uri in uris {
            let Ok(s) = uri.to_uri() else {
                continue;
            };
            if let Some(sp_alb) = resolved.get(&s) {
                let mut summary = sp_album_to_summary(sp_alb);
                if let Some(ref rt) = default_type_if_album {
                    if summary.release_type == ReleaseType::Album {
                        summary.release_type = match (rt, summary.track_count) {
                            (ReleaseType::Single, Some(n)) if (4..=6).contains(&n) => {
                                ReleaseType::Ep
                            }
                            _ => rt.clone(),
                        };
                    }
                }
                out.push(summary);
            }
        }
        out
    }

    async fn hydrate_albums_batched(
        session: &Session,
        uris: Vec<SpotifyUri>,
        default_type_if_album: Option<ReleaseType>,
        batch_size: usize,
        concurrency: usize,
    ) -> Vec<AlbumSummary> {
        if uris.is_empty() {
            return Vec::new();
        }
        let resolved = hydrate_sp_albums_map(session, uris.clone(), batch_size, concurrency).await;
        build_album_summaries_from_map(&resolved, &uris, default_type_if_album)
    }

    async fn hydrate_tracks_batched(
        session: &Session,
        uris: Vec<SpotifyUri>,
        fallback_album: Option<Arc<AlbumFallback>>,
        batch_size: usize,
        concurrency: usize,
    ) -> Vec<Track> {
        if uris.is_empty() {
            return Vec::new();
        }

        let batch_size = batch_size.max(1);
        let concurrency = concurrency.max(1);

        let ordered: Vec<(SpotifyUri, String)> = uris
            .into_iter()
            .filter_map(|uri| {
                let s = uri.to_uri().ok()?;
                Some((uri, s))
            })
            .collect();

        let mut unique: Vec<(SpotifyUri, String)> = Vec::with_capacity(ordered.len());
        let mut seen = HashSet::with_capacity(ordered.len());
        for (uri, s) in &ordered {
            if seen.insert(s.clone()) {
                unique.push((uri.clone(), s.clone()));
            }
        }

        // 1. Batched extended-metadata hydration (configurable batch_size & concurrency, 1 retry after 400ms)
        let sem = Arc::new(Semaphore::new(concurrency));
        let mut batch_set: JoinSet<Vec<(String, SpTrack)>> = JoinSet::new();

        for chunk in unique.chunks(batch_size) {
            let chunk_strs: Vec<String> = chunk.iter().map(|(_, s)| s.clone()).collect();
            let sess = session.clone();
            let sem_cl = Arc::clone(&sem);
            batch_set.spawn(async move {
                let Ok(_permit) = sem_cl.acquire_owned().await else {
                    return Vec::new();
                };
                let req = BatchedEntityRequest {
                    entity_request: chunk_strs
                        .iter()
                        .map(|uri_str| EntityRequest {
                            entity_uri: uri_str.clone(),
                            query: vec![ExtensionQuery {
                                extension_kind: EnumOrUnknown::new(ExtensionKind::TRACK_V4),
                                ..Default::default()
                            }],
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                };

                let resp = match sess.spclient().get_extended_metadata(req.clone()).await {
                    Ok(r) => Ok(r),
                    Err(first_err) => {
                        debug!(
                            "Batched track metadata request failed ({first_err}); retrying after {RETRY_BACKOFF_MS}ms"
                        );
                        tokio::time::sleep(Duration::from_millis(RETRY_BACKOFF_MS)).await;
                        sess.spclient().get_extended_metadata(req).await
                    }
                };

                let Ok(batched) = resp else {
                    return Vec::new();
                };

                let mut parsed = Vec::with_capacity(chunk_strs.len());
                for arr in batched.extended_metadata {
                    for item in arr.extension_data {
                        let Some(any_data) = item.extension_data.as_ref() else {
                            continue;
                        };
                        if any_data.value.is_empty() {
                            continue;
                        }
                        if let Ok(proto_trk) = ProtoTrack::parse_from_bytes(&any_data.value) {
                            if let Ok(sp_trk) = SpTrack::try_from(&proto_trk) {
                                parsed.push((item.entity_uri, sp_trk));
                            }
                        }
                    }
                }
                parsed
            });
        }

        let mut resolved: HashMap<String, SpTrack> = HashMap::with_capacity(unique.len());
        while let Some(res) = batch_set.join_next().await {
            if let Ok(entries) = res {
                for (entity_uri, sp_trk) in entries {
                    if let Ok(canon) = sp_trk.id.to_uri() {
                        if canon != entity_uri {
                            resolved.entry(canon).or_insert_with(|| sp_trk.clone());
                        }
                    }
                    if !entity_uri.is_empty() {
                        resolved.insert(entity_uri, sp_trk);
                    }
                }
            }
        }

        // 2. Fallback to individual SpTrack::get (concurrency 4) only for any URIs missing from batch
        let missing: Vec<(SpotifyUri, String)> = unique
            .into_iter()
            .filter(|(_, s)| !resolved.contains_key(s))
            .collect();

        if !missing.is_empty() {
            let fb_sem = Arc::new(Semaphore::new(METADATA_FALLBACK_CONCURRENCY));
            let mut fb_set: JoinSet<(String, Option<SpTrack>)> = JoinSet::new();
            for (uri, s) in missing {
                let sess = session.clone();
                let sem_cl = Arc::clone(&fb_sem);
                fb_set.spawn(async move {
                    let Ok(_permit) = sem_cl.acquire_owned().await else {
                        return (s, None);
                    };
                    match SpTrack::get(&sess, &uri).await {
                        Ok(trk) => (s, Some(trk)),
                        Err(_) => (s, None),
                    }
                });
            }
            while let Some(res) = fb_set.join_next().await {
                if let Ok((s, Some(trk))) = res {
                    resolved.insert(s, trk);
                }
            }
        }

        // 3. Reconstruct in exact original order
        let mut out = Vec::with_capacity(ordered.len());
        for (uri, s) in ordered {
            if let Some(sp_trk) = resolved.get(&s) {
                out.push(sp_track_to_track(sp_trk, &uri, fallback_album.as_deref()));
            }
        }
        out
    }

    async fn hydrate_related_artists_batched(
        session: &Session,
        raw: Vec<(SpotifyUri, String, Option<String>)>,
    ) -> Vec<ArtistSummary> {
        if raw.is_empty() {
            return Vec::new();
        }

        let mut need_hydrate: Vec<(SpotifyUri, String)> = Vec::new();
        let mut seen_need: HashSet<String> = HashSet::new();
        for (uri, name, existing_img) in &raw {
            if existing_img.is_none() || name.is_empty() {
                if let Ok(uri_str) = uri.to_uri() {
                    if seen_need.insert(uri_str.clone()) {
                        need_hydrate.push((uri.clone(), uri_str));
                    }
                }
            }
        }

        let mut resolved: HashMap<String, (String, Option<String>)> =
            HashMap::with_capacity(need_hydrate.len());

        if !need_hydrate.is_empty() {
            // 1. Single batched ARTIST_V4 extended-metadata request for all related artists missing portrait/name
            let req = BatchedEntityRequest {
                entity_request: need_hydrate
                    .iter()
                    .map(|(_, uri_str)| EntityRequest {
                        entity_uri: uri_str.clone(),
                        query: vec![ExtensionQuery {
                            extension_kind: EnumOrUnknown::new(ExtensionKind::ARTIST_V4),
                            ..Default::default()
                        }],
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            };

            let resp = match session.spclient().get_extended_metadata(req.clone()).await {
                Ok(r) => Ok(r),
                Err(first_err) => {
                    debug!(
                        "Batched artist metadata request failed ({first_err}); retrying after {RETRY_BACKOFF_MS}ms"
                    );
                    tokio::time::sleep(Duration::from_millis(RETRY_BACKOFF_MS)).await;
                    session.spclient().get_extended_metadata(req).await
                }
            };

            if let Ok(batched) = resp {
                for arr in batched.extended_metadata {
                    for item in arr.extension_data {
                        let Some(any_data) = item.extension_data.as_ref() else {
                            continue;
                        };
                        if any_data.value.is_empty() {
                            continue;
                        }
                        if let Ok(proto_art) = ProtoArtist::parse_from_bytes(&any_data.value) {
                            if let Ok(sp_art) = SpArtist::try_from(&proto_art) {
                                let img =
                                    best_sp_image_url(&sp_art.portraits, &sp_art.portrait_group);
                                let info = (sp_art.name, img);
                                if let Ok(canon) = sp_art.id.to_uri() {
                                    if canon != item.entity_uri {
                                        resolved.entry(canon).or_insert_with(|| info.clone());
                                    }
                                }
                                if !item.entity_uri.is_empty() {
                                    resolved.insert(item.entity_uri, info);
                                }
                            }
                        }
                    }
                }
            }

            // 2. Fallback to individual SpArtist::get only for any URIs missing from the batch
            let missing: Vec<(SpotifyUri, String)> = need_hydrate
                .into_iter()
                .filter(|(_, s)| !resolved.contains_key(s))
                .collect();

            if !missing.is_empty() {
                let fb_sem = Arc::new(Semaphore::new(METADATA_FALLBACK_CONCURRENCY));
                let mut fb_set: JoinSet<(String, Option<(String, Option<String>)>)> = JoinSet::new();
                for (uri, s) in missing {
                    let sess = session.clone();
                    let sem_cl = Arc::clone(&fb_sem);
                    fb_set.spawn(async move {
                        let Ok(_permit) = sem_cl.acquire_owned().await else {
                            return (s, None);
                        };
                        match SpArtist::get(&sess, &uri).await {
                            Ok(full) => {
                                let img =
                                    best_sp_image_url(&full.portraits, &full.portrait_group);
                                (s, Some((full.name, img)))
                            }
                            Err(_) => (s, None),
                        }
                    });
                }
                while let Some(res) = fb_set.join_next().await {
                    if let Ok((s, Some(info))) = res {
                        resolved.insert(s, info);
                    }
                }
            }
        }

        // 3. Reconstruct in exact original order
        let mut out = Vec::with_capacity(raw.len());
        for (uri, name, existing_img) in raw {
            let uri_str = uri.to_uri().unwrap_or_default();
            if uri_str.is_empty() {
                continue;
            }
            let provider_id = uri.to_id().unwrap_or_else(|_| uri_str.clone());
            let mut final_name = name;
            let mut image_url = existing_img;

            if let Some((ref r_name, ref r_img)) = resolved.get(&uri_str) {
                if final_name.is_empty() {
                    final_name = r_name.clone();
                }
                if image_url.is_none() {
                    image_url = r_img.clone();
                }
            }

            if !final_name.is_empty() {
                out.push(ArtistSummary {
                    id: uri_str,
                    provider: ProviderKind::Spotify,
                    provider_id,
                    name: final_name,
                    image_url,
                    followers: None,
                    album_count: None,
                    genres: Vec::new(),
                });
            }
        }
        out
    }

    async fn fetch_playlist_page(
        session: &Session,
        base62: &str,
        from: usize,
        length: usize,
    ) -> Result<pl4::SelectedListContent, String> {
        let endpoint = format!("/playlist/v2/playlist/{base62}?from={from}&length={length}");
        let bytes = match session
            .spclient()
            .request(&Method::GET, &endpoint, None, None)
            .await
        {
            Ok(b) => b,
            Err(first_err) => {
                debug!(
                    "Playlist page fetch failed for {base62} (from={from}): {first_err}; retrying after {RETRY_BACKOFF_MS}ms"
                );
                tokio::time::sleep(Duration::from_millis(RETRY_BACKOFF_MS)).await;
                session
                    .spclient()
                    .request(&Method::GET, &endpoint, None, None)
                    .await
                    .map_err(|e| format!("Spotify playlist metadata error: {e}"))?
            }
        };

        pl4::SelectedListContent::parse_from_bytes(&bytes)
            .map_err(|e| format!("Spotify playlist protobuf parse error: {e}"))
    }

    async fn hydrate_playlist_with_tracks(
        session: &Session,
        uri: &SpotifyUri,
        canonical_id: &str,
        max_tracks: usize,
        batch_size: usize,
        concurrency: usize,
    ) -> Result<(Playlist, Vec<Track>), String> {
        const PAGE_LEN: usize = 100;
        let base62 = uri
            .to_id()
            .map_err(|e| format!("Invalid Spotify playlist URI '{canonical_id}': {e}"))?;

        let page0 = fetch_playlist_page(session, &base62, 0, PAGE_LEN).await?;
        let attrs = page0.attributes.get_or_default();

        if attrs.deleted_by_owner() {
            return Err("Playlist deleted by owner".to_string());
        }

        let name = attrs.name().trim().to_string();
        if name.is_empty() {
            return Err("Playlist has empty name".to_string());
        }

        let description = {
            let desc = strip_html_tags(attrs.description());
            if desc.is_empty() {
                None
            } else {
                Some(desc)
            }
        };

        let mut artwork_url = attrs
            .picture_size
            .iter()
            .find(|p| !p.url().trim().is_empty())
            .map(|p| p.url().to_string());
        if artwork_url.is_none() && !attrs.picture().is_empty() {
            let hex_id = hex::encode(attrs.picture());
            artwork_url = Some(format!("https://i.scdn.co/image/{hex_id}"));
        }

        let raw_ts = page0.timestamp();
        let ts_ms = if raw_ts > 9_295_169_800_000 {
            raw_ts / 1000
        } else {
            raw_ts
        };
        let ts_secs = ts_ms / 1000;
        let now = chrono::Utc::now().timestamp();
        let ts = if ts_secs > 0 { ts_secs } else { now };

        let total_length = page0.length().max(0) as usize;
        let mut track_uris: Vec<SpotifyUri> = Vec::with_capacity(total_length.min(max_tracks));
        let mut fetched = 0usize;
        let mut last_page_count = 0usize;

        if let Some(contents) = page0.contents.as_ref() {
            last_page_count = contents.items.len();
            fetched += last_page_count;
            for item in &contents.items {
                if track_uris.len() >= max_tracks {
                    break;
                }
                let item_uri = item.uri();
                if item_uri.starts_with("spotify:track:") {
                    if let Ok(sp_uri) = SpotifyUri::from_uri(item_uri) {
                        track_uris.push(sp_uri);
                    }
                }
            }
        }

        // Paginate remaining pages (from=100, 200, ...) up to max_tracks
        while fetched < total_length && track_uris.len() < max_tracks && last_page_count > 0 {
            match fetch_playlist_page(session, &base62, fetched, PAGE_LEN).await {
                Ok(page) => {
                    let Some(contents) = page.contents.as_ref() else {
                        break;
                    };
                    if contents.items.is_empty() {
                        break;
                    }
                    last_page_count = contents.items.len();
                    fetched += last_page_count;
                    for item in &contents.items {
                        if track_uris.len() >= max_tracks {
                            break;
                        }
                        let item_uri = item.uri();
                        if item_uri.starts_with("spotify:track:") {
                            if let Ok(sp_uri) = SpotifyUri::from_uri(item_uri) {
                                track_uris.push(sp_uri);
                            }
                        }
                    }
                }
                Err(e) => {
                    warn!("Spotify playlist '{name}' pagination stopped at offset {fetched}: {e}");
                    break;
                }
            }
        }

        let expected_track_count = track_uris.len();
        let tracks = hydrate_tracks_batched(session, track_uris, None, batch_size, concurrency).await;

        if artwork_url.is_none() {
            artwork_url = tracks
                .iter()
                .find_map(|t| t.artwork_url.clone().or_else(|| t.public_artwork_url.clone()));
        }

        // Keep expected_track_count when hydration completely fails so DB wipe protection engages
        let reported_track_count = if tracks.is_empty() && expected_track_count > 0 {
            expected_track_count
        } else {
            tracks.len()
        };

        let playlist = Playlist {
            id: canonical_id.to_string(),
            name,
            description,
            artwork_url,
            provider: ProviderKind::Spotify,
            track_count: reported_track_count,
            created_at: ts,
            updated_at: ts,
            tracks: None,
        };

        Ok((playlist, tracks))
    }

    async fn hydrate_playlists_concurrent(
        session: &Session,
        playlist_uris: Vec<String>,
        concurrency: usize,
        max_tracks_per_playlist: usize,
    ) -> Vec<(Playlist, Vec<Track>)> {
        let sem = Arc::new(Semaphore::new(concurrency.max(1)));
        let mut set: JoinSet<(usize, Option<(Playlist, Vec<Track>)>)> = JoinSet::new();

        for (idx, uri_str) in playlist_uris.into_iter().enumerate() {
            let Ok(uri) = SpotifyUri::from_uri(&uri_str) else {
                continue;
            };
            let sess = session.clone();
            let sem_cl = Arc::clone(&sem);
            set.spawn(async move {
                let Ok(_permit) = sem_cl.acquire_owned().await else {
                    return (idx, None);
                };
                match hydrate_playlist_with_tracks(
                    &sess,
                    &uri,
                    &uri_str,
                    max_tracks_per_playlist,
                    SYNC_BATCH_SIZE,
                    SYNC_BATCH_CONCURRENCY,
                )
                .await
                {
                    Ok(pair) => (idx, Some(pair)),
                    Err(_) => (idx, None),
                }
            });
        }

        let mut indexed: Vec<(usize, (Playlist, Vec<Track>))> = Vec::new();
        while let Some(res) = set.join_next().await {
            if let Ok((idx, Some(pair))) = res {
                indexed.push((idx, pair));
            }
        }
        indexed.sort_by_key(|(idx, _)| *idx);
        indexed.into_iter().map(|(_, p)| p).collect()
    }

    #[tokio::test]
    async fn grace_search_omits_the_public_catalog_user_agent() {
        use crate::providers::discovery::{build_http_client, SYNAPSE_USER_AGENT};
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        // reqwest applies client defaults at send time, so inspect the actual HTTP request.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/query", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                assert!(!line.contains(SYNAPSE_USER_AGENT));
                if let Some(size) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = size.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["variables"]["searchTerm"], "Grace Jeff Buckley");
            let response = json!({"data": {"searchV2": {"tracksV2": {"items": [
                {"item": {"data": {
                    "uri": "spotify:track:64SIlhd3BaHCCMSfajXG7l",
                    "name": "Grace",
                    "artists": {"items": [{"profile": {"name": "Jeff Buckley"}}]}
                }}}
            ]}}}});
            let reply = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{response}");
            reader.get_mut().write_all(reply.as_bytes()).await.unwrap();
        });
        let mgr = SpotifyManager::new(build_http_client(), PathBuf::new());
        let result = mgr
            .fetch_search(&url, "test", "test", "Grace Jeff Buckley", 6)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(
            pick_best_spotify_track_match(&result.tracks, "Jeff Buckley", "Grace").as_deref(),
            Some("spotify:track:64SIlhd3BaHCCMSfajXG7l")
        );
    }

    #[cfg(test)]
    mod recovery_tests {
        use super::*;
        use crate::providers::discovery::build_http_client;
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        /// Answers the n-th request with `statuses[n]` (the last one repeats) and counts requests.
        async fn scripted_pathfinder(statuses: Vec<u16>) -> (String, Arc<AtomicUsize>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/query", listener.local_addr().unwrap());
            let hits = Arc::new(AtomicUsize::new(0));
            let counter = Arc::clone(&hits);
            tokio::spawn(async move {
                loop {
                    let (socket, _) = listener.accept().await.unwrap();
                    let n = counter.fetch_add(1, Ordering::SeqCst);
                    let status = statuses[n.min(statuses.len() - 1)];
                    let mut reader = BufReader::new(socket);
                    let mut length = 0;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                            break;
                        }
                        if let Some(size) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                            length = size.trim().parse().unwrap();
                        }
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).await.unwrap();
                    let payload = if status == 200 {
                        json!({"data": {"searchV2": {"tracksV2": {"items": [
                            {"item": {"data": {
                                "uri": "spotify:track:64SIlhd3BaHCCMSfajXG7l",
                                "name": "Grace",
                                "artists": {"items": [{"profile": {"name": "Jeff Buckley"}}]}
                            }}}
                        ]}}}})
                        .to_string()
                    } else {
                        String::new()
                    };
                    let reply = format!(
                        "HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = reader.get_mut().write_all(reply.as_bytes()).await;
                }
            });
            (url, hits)
        }

        async fn search_with_retry(
            mgr: &SpotifyManager,
            url: &str,
        ) -> Result<SearchResults, SearchError> {
            retry_once(|| mgr.fetch_search(url, "test", "test", "Grace Jeff Buckley", 6)).await
        }

        #[tokio::test]
        async fn transient_search_failures_are_retried_once() {
            let mgr = SpotifyManager::new(build_http_client(), PathBuf::new());

            let (url, hits) = scripted_pathfinder(vec![503, 200]).await;
            let res = search_with_retry(&mgr, &url).await.unwrap();
            assert_eq!(res.tracks.len(), 1);
            assert_eq!(hits.load(Ordering::SeqCst), 2);

            let (url, hits) = scripted_pathfinder(vec![502, 502, 200]).await;
            assert_eq!(search_with_retry(&mgr, &url).await.unwrap_err(), SearchError::Http(502));
            assert_eq!(hits.load(Ordering::SeqCst), 2, "never more than one retry");
        }

        #[tokio::test]
        async fn forbidden_and_rate_limited_searches_are_not_retried() {
            let mgr = SpotifyManager::new(build_http_client(), PathBuf::new());
            for status in [403, 429, 401] {
                let (url, hits) = scripted_pathfinder(vec![status, 200]).await;
                let err = search_with_retry(&mgr, &url).await.unwrap_err();
                assert_eq!(err, SearchError::Http(status));
                assert_eq!(err.implicates_session(), status == 401);
                assert_eq!(hits.load(Ordering::SeqCst), 1, "HTTP {status} must not retry");
            }
        }

        #[tokio::test]
        async fn search_failures_keep_their_messages() {
            let mgr = SpotifyManager::new(build_http_client(), PathBuf::new());
            let (url, _) = scripted_pathfinder(vec![403]).await;
            let err = search_with_retry(&mgr, &url).await.unwrap_err();
            assert_eq!(err.to_string(), "Spotify Pathfinder returned HTTP 403");
            assert_eq!(
                mgr.pathfinder_search("Grace", 6).await.unwrap_err(),
                "Spotify is not connected"
            );
        }

        fn temp_db(tag: &str) -> (Database, PathBuf) {
            let dir = std::env::temp_dir().join(format!(
                "synapse_spotify_{tag}_{}",
                rand::random::<u32>()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            (Database::open(&dir).expect("open test db"), dir)
        }

        #[tokio::test]
        async fn recovery_never_starts_a_session_that_was_not_there() {
            let (db, dir) = temp_db("recover");
            let mgr = SpotifyManager::new(reqwest::Client::new(), dir.clone());
            assert_eq!(mgr.recover_session(&db).await, SessionHealth::Unavailable);

            // A suspect flag left over from a failed search doesn't change that, and no
            // reconnect attempt (or cooldown) is spent on it. (`disconnect` is not called here:
            // it would clear this machine's real keyring entry.)
            mgr.session_suspect.store(true, Ordering::Release);
            mgr.logout_gen.fetch_add(1, Ordering::AcqRel);
            assert_eq!(mgr.recover_session(&db).await, SessionHealth::Unavailable);
            assert!(mgr.last_forced_recovery.lock().unwrap().is_none());
            assert!(mgr.last_reconnect_attempt.lock().unwrap().is_none());
            let _ = std::fs::remove_dir_all(dir);
        }

        #[tokio::test]
        async fn diagnostics_without_a_session_skip_search_and_stream() {
            let mgr = SpotifyManager::new(reqwest::Client::new(), PathBuf::new());
            let rows = mgr.playback_diagnostics().await;
            let rows = rows.as_array().unwrap();
            let ids: Vec<_> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
            let statuses: Vec<_> = rows.iter().map(|r| r["status"].as_str().unwrap()).collect();
            assert_eq!(ids, ["session", "search", "stream"]);
            assert_eq!(statuses, ["error", "skipped", "skipped"]);
            assert_eq!(rows[0]["detail"], "Spotify is not connected.");
            assert!(rows.iter().all(|r| !r["detail"].as_str().unwrap().is_empty()));
        }
    }
}

#[cfg(feature = "spotify-native")]
pub use native::{SpotifyManager, SynapseTapSink};

// ============================================================================
// Stub fallback when compiled without `spotify-native` feature
// ============================================================================

#[cfg(not(feature = "spotify-native"))]
mod stub {
    use super::*;

    pub struct SpotifyManager {
        http: reqwest::Client,
        _data_dir: PathBuf,
    }

    impl SpotifyManager {
        pub fn new(http: reqwest::Client, data_dir: PathBuf) -> Self {
            Self {
                http,
                _data_dir: data_dir,
            }
        }

        pub fn is_connected_fast(&self) -> bool {
            false
        }

        pub fn heard_latency_ms(&self) -> u64 {
            150
        }

        pub fn output_latency_ms(&self) -> u32 {
            0
        }

        pub fn rendered_ms(&self) -> u64 {
            0
        }

        pub async fn ensure_session(
            &self,
            _db: &Database,
            _only_if_previously_connected: bool,
        ) -> SessionHealth {
            SessionHealth::Unavailable
        }

        pub async fn recover_session(&self, _db: &Database) -> SessionHealth {
            SessionHealth::Unavailable
        }

        pub async fn playback_diagnostics(&self) -> Value {
            let skipped = "Skipped because the session check failed.";
            serde_json::json!([
                check(
                    "session",
                    CheckStatus::Error,
                    "This build of SYNAPSE was made without Spotify playback support.",
                ),
                check("search", CheckStatus::Skipped, skipped),
                check("stream", CheckStatus::Skipped, skipped),
            ])
        }

        pub async fn report_play(&self, _report: &PlayReport) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub fn set_pcm_tap(&self, _callback: PcmTapCallback) {}

        pub async fn start_oauth_pkce(&self, _db: &Database) -> Result<String, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn try_restore_session(&self, _db: &Database) -> Result<bool, String> {
            Ok(false)
        }

        pub async fn play_uri(&self, _uri: &str) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn play_uri_at(&self, _uri: &str, _position_ms: u32) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub(crate) async fn play_confirmed(
            &self,
            _uri: &str,
            _position_ms: u32,
            _generation: &std::sync::atomic::AtomicU64,
            _expected: u64,
        ) -> Result<StartedStream, String> {
            Err("Spotify is unavailable in this build".into())
        }

        pub async fn preload_uri(&self, _uri: &str) {}

        pub async fn pause(&self) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn resume(&self) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn seek(&self, _pos_ms: u32) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn stop(&self) -> Result<(), String> {
            Ok(())
        }

        pub async fn set_volume(&self, _vol: f32) -> Result<(), String> {
            Ok(())
        }

        pub async fn disconnect(&self, db: &Database) -> Result<(), String> {
            delete_spotify_secret(db);
            Ok(())
        }

        pub async fn status(&self) -> (bool, Option<String>) {
            (false, None)
        }

        pub async fn get_album_via_librespot(&self, _album_id: &str) -> Result<AlbumDetail, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn get_artist_via_librespot(
            &self,
            _artist_id: &str,
        ) -> Result<ArtistDetail, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn get_playlist_via_librespot(
            &self,
            _playlist_id: &str,
        ) -> Result<Playlist, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn create_spotify_playlist(
            &self,
            _name: &str,
            _description: Option<&str>,
        ) -> Result<Playlist, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn add_track_to_spotify_playlist(
            &self,
            _playlist_id: &str,
            _track_uri: &str,
        ) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn remove_track_from_spotify_playlist(
            &self,
            _playlist_id: &str,
            _track_uri: &str,
        ) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn rename_spotify_playlist(
            &self,
            _playlist_id: &str,
            _name: &str,
            _description: Option<&str>,
        ) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn delete_spotify_playlist(&self, _playlist_id: &str) -> Result<(), String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn sync_library(&self, _db: &Database) -> Result<SpotifySyncReport, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn pathfinder_search(
            &self,
            _query: &str,
            _limit: usize,
        ) -> Result<SearchResults, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn spotify_home(
            &self,
            _db: &Database,
            _time_zone: &str,
            _force: bool,
        ) -> Result<SpotifyHomePayload, String> {
            Err("Built without 'spotify-native' feature".to_string())
        }

        pub async fn resolve_track_uri(&self, _artist: &str, _title: &str) -> Option<String> {
            None
        }

        pub async fn resolve_track_uri_with_db(
            &self,
            _db: &Database,
            _artist: &str,
            _title: &str,
        ) -> Result<Option<String>, String> {
            Ok(None)
        }

        pub async fn web_api_search(
            &self,
            access_token: &str,
            query: &str,
            limit: usize,
        ) -> Result<SearchResults, String> {
            web_api_search_impl(&self.http, access_token, query, limit).await
        }

        pub async fn resolve_spotify_track_via_web_api(
            &self,
            access_token: &str,
            isrc: Option<&str>,
            artist: &str,
            title: &str,
        ) -> Result<Option<String>, String> {
            resolve_spotify_track_impl(&self.http, access_token, isrc, artist, title).await
        }

        pub fn save_web_api_token(db: &Database, token: &str) {
            let _ = db.set_kv(KV_WEB_API_TOKEN_KEY, token);
        }

        pub fn load_web_api_token(db: &Database) -> Option<String> {
            db.get_kv(KV_WEB_API_TOKEN_KEY).filter(|s| !s.is_empty())
        }
    }
}

#[cfg(not(feature = "spotify-native"))]
pub use stub::SpotifyManager;

// ============================================================================
// Shared Credential Helpers & Optional Spotify Web API Search/Resolve
// ============================================================================

#[allow(dead_code)]
fn store_spotify_secret(value: &str, db: &Database) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_CREDS_USER) {
        if let Err(e) = entry.set_password(value) {
            warn!("Keyring store warning (spotify): {e}");
        }
    }
    if let Err(e) = db.set_kv(KV_CREDS_KEY, value) {
        warn!("DB store warning (spotify): {e}");
    }
}

#[allow(dead_code)]
fn load_spotify_secret(db: &Database) -> Option<String> {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_CREDS_USER) {
        if let Ok(pw) = entry.get_password() {
            if !pw.is_empty() {
                return Some(pw);
            }
        }
    }
    db.get_kv(KV_CREDS_KEY).filter(|s| !s.is_empty())
}

fn delete_spotify_secret(db: &Database) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_CREDS_USER) {
        let _ = entry.delete_credential();
    }
    let _ = db.delete_kv(KV_CREDS_KEY);
    let _ = db.delete_kv(KV_WEB_API_TOKEN_KEY);
}

async fn web_api_search_impl(
    http: &reqwest::Client,
    access_token: &str,
    query: &str,
    limit: usize,
) -> Result<SearchResults, String> {
    let encoded = urlencoding::encode(query.trim());
    let url = format!(
        "https://api.spotify.com/v1/search?q={encoded}&type=album,artist,track,playlist&limit={}",
        limit.min(50)
    );

    let resp = http
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Spotify Web API request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Spotify Web API HTTP {}", resp.status()));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Spotify Web API JSON error: {e}"))?;

    let albums: Vec<AlbumSummary> = body
        .pointer("/albums/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_web_api_album).collect())
        .unwrap_or_default();

    let artists: Vec<ArtistSummary> = body
        .pointer("/artists/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_web_api_artist).collect())
        .unwrap_or_default();

    let tracks: Vec<Track> = body
        .pointer("/tracks/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_web_api_track).collect())
        .unwrap_or_default();

    let playlists: Vec<Playlist> = body
        .pointer("/playlists/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_web_api_playlist).collect())
        .unwrap_or_default();

    Ok(SearchResults {
        query: query.to_string(),
        albums,
        artists,
        tracks,
        playlists,
    })
}

async fn resolve_spotify_track_impl(
    http: &reqwest::Client,
    access_token: &str,
    isrc: Option<&str>,
    artist: &str,
    title: &str,
) -> Result<Option<String>, String> {
    let q = match isrc.filter(|s| !s.trim().is_empty()) {
        Some(code) => format!("isrc:{code}"),
        None => format!("track:{title} artist:{artist}"),
    };
    let encoded = urlencoding::encode(&q);
    let url = format!("https://api.spotify.com/v1/search?q={encoded}&type=track&limit=1");

    let resp = http
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Spotify Web API resolve failed: {e}"))?;

    if !resp.status().is_success() {
        return Ok(None);
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Spotify Web API JSON error: {e}"))?;

    Ok(body
        .pointer("/tracks/items/0/uri")
        .and_then(Value::as_str)
        .map(String::from))
}

fn parse_web_api_album(v: &Value) -> Option<AlbumSummary> {
    let id = v.get("id")?.as_str()?;
    let uri = v
        .get("uri")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| format!("spotify:album:{id}"));
    let title = v.get("name")?.as_str()?.to_string();
    let artist_name = v
        .get("artists")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let artist_id = v
        .pointer("/artists/0/uri")
        .and_then(Value::as_str)
        .map(String::from);
    let artwork_url = v
        .pointer("/images/0/url")
        .and_then(Value::as_str)
        .map(String::from);
    let release_date = v
        .get("release_date")
        .and_then(Value::as_str)
        .map(String::from);
    let release_year = release_date
        .as_deref()
        .and_then(|d| d.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());
    let release_type = match v.get("album_type").and_then(Value::as_str).unwrap_or("") {
        "single" => ReleaseType::Single,
        "compilation" => ReleaseType::Compilation,
        _ => ReleaseType::Album,
    };

    Some(AlbumSummary {
        id: uri,
        provider: ProviderKind::Spotify,
        provider_id: id.to_string(),
        title,
        artist_name,
        artist_id,
        artwork_url,
        release_date,
        release_year,
        release_type,
        track_count: v
            .get("total_tracks")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        genre: None,
        label: None,
        catalog_number: None,
        is_saved: false,
    })
}

fn parse_web_api_artist(v: &Value) -> Option<ArtistSummary> {
    let id = v.get("id")?.as_str()?;
    let uri = v
        .get("uri")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| format!("spotify:artist:{id}"));
    let name = v.get("name")?.as_str()?.to_string();
    let image_url = v
        .pointer("/images/0/url")
        .and_then(Value::as_str)
        .map(String::from);
    let followers = v.pointer("/followers/total").and_then(Value::as_u64);
    let genres = v
        .get("genres")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    Some(ArtistSummary {
        id: uri,
        provider: ProviderKind::Spotify,
        provider_id: id.to_string(),
        name,
        image_url,
        followers,
        album_count: None,
        genres,
    })
}

fn parse_web_api_track(v: &Value) -> Option<Track> {
    let id = v.get("id")?.as_str()?;
    let uri = v
        .get("uri")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| format!("spotify:track:{id}"));
    let title = v.get("name")?.as_str()?.to_string();
    let artist_name = v
        .get("artists")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let artist_id = v
        .pointer("/artists/0/uri")
        .and_then(Value::as_str)
        .map(String::from);
    let album_title = v
        .pointer("/album/name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let album_id = v
        .pointer("/album/uri")
        .and_then(Value::as_str)
        .map(String::from);
    let artwork_url = v
        .pointer("/album/images/0/url")
        .and_then(Value::as_str)
        .map(String::from);
    let release_year = v
        .pointer("/album/release_date")
        .and_then(Value::as_str)
        .and_then(|d| d.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());
    let preview_url = v
        .get("preview_url")
        .and_then(Value::as_str)
        .map(String::from);
    let isrc = v
        .pointer("/external_ids/isrc")
        .and_then(Value::as_str)
        .map(String::from);

    Some(Track {
        id: uri.clone(),
        provider: ProviderKind::Spotify,
        provider_id: id.to_string(),
        title,
        artist_name,
        artist_id,
        album_title,
        album_id,
        album_artist: None,
        track_number: v
            .get("track_number")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        disc_number: v
            .get("disc_number")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        duration_ms: v.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
        artwork_url: artwork_url.clone(),
        public_artwork_url: artwork_url,
        preview_url,
        stream_uri: Some(uri),
        isrc,
        release_year,
        explicit: v.get("explicit").and_then(Value::as_bool).unwrap_or(false),
        bitrate_kbps: Some(320),
        format: Some("SPOTIFY".to_string()),
        is_favorite: false,
        is_preview_only: false,
    })
}

fn parse_web_api_playlist(v: &Value) -> Option<Playlist> {
    let id = v.get("id")?.as_str()?;
    let name = v.get("name")?.as_str()?.to_string();
    let description = v
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let artwork_url = v
        .pointer("/images/0/url")
        .and_then(Value::as_str)
        .map(String::from);
    let track_count = v
        .pointer("/tracks/total")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let now = chrono::Utc::now().timestamp();

    Some(Playlist {
        id: format!("spotify:playlist:{id}"),
        name,
        description,
        artwork_url,
        provider: ProviderKind::Spotify,
        track_count,
        created_at: now,
        updated_at: now,
        tracks: None,
    })
}

// ============================================================================
// Pure Helpers: URI Normalization, Rootlist Parsing, Pathfinder Parsing & Track Matching
// ============================================================================

#[allow(dead_code)]
fn normalize_spotify_uri(kind: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    let prefix = format!("spotify:{kind}:");
    if trimmed.starts_with(&prefix) {
        return trimmed.to_string();
    }
    if let Some(pos) = trimmed.rfind(&format!(":{kind}:")) {
        let id = &trimmed[pos + kind.len() + 2..];
        if !id.is_empty() {
            return format!("{prefix}{id}");
        }
    }
    format!("{prefix}{trimmed}")
}

/// Extracts deduplicated `spotify:playlist:<base62>` URIs from raw rootlist protobuf bytes,
/// handling both `spotify:playlist:<id>` and legacy `spotify:user:<owner>:playlist:<id>`.
#[allow(dead_code)]
pub(crate) fn extract_playlist_uris_from_bytes(bytes: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0usize;
    let len = bytes.len();

    while i < len {
        if bytes[i..].starts_with(b"spotify:playlist:") {
            let start = i + b"spotify:playlist:".len();
            let mut end = start;
            while end < len && bytes[end].is_ascii_alphanumeric() {
                end += 1;
            }
            if end - start >= 16 {
                if let Ok(id) = std::str::from_utf8(&bytes[start..end]) {
                    let uri = format!("spotify:playlist:{id}");
                    if seen.insert(uri.clone()) {
                        out.push(uri);
                    }
                }
            }
            i = end;
            continue;
        }

        if bytes[i..].starts_with(b"spotify:user:") {
            let mut j = i + b"spotify:user:".len();
            while j < len && bytes[j].is_ascii_graphic() && bytes[j] != b':' {
                j += 1;
            }
            if j < len && bytes[j..].starts_with(b":playlist:") {
                let start = j + b":playlist:".len();
                let mut end = start;
                while end < len && bytes[end].is_ascii_alphanumeric() {
                    end += 1;
                }
                if end - start >= 16 {
                    if let Ok(id) = std::str::from_utf8(&bytes[start..end]) {
                        let uri = format!("spotify:playlist:{id}");
                        if seen.insert(uri.clone()) {
                            out.push(uri);
                        }
                    }
                }
                i = end;
                continue;
            }
        }

        i += 1;
    }

    out
}

#[allow(dead_code)]
pub(crate) fn parse_pathfinder_search_response(
    query: &str,
    body: &Value,
) -> Result<SearchResults, String> {
    // GraphQL can return HTTP 200 for a rejected query or a failed tracks section.
    let search_v2 = &body["data"]["searchV2"];
    let items = search_v2
        .pointer("/tracksV2/items")
        .and_then(Value::as_array)
        .ok_or("Spotify search returned no track results section")?;

    let albums: Vec<AlbumSummary> = search_v2
        .pointer("/albumsV2/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_pathfinder_album).collect())
        .unwrap_or_default();

    let artists: Vec<ArtistSummary> = search_v2
        .pointer("/artists/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_pathfinder_artist).collect())
        .unwrap_or_default();

    let tracks: Vec<Track> = items.iter().filter_map(parse_pathfinder_track).collect();
    if tracks.is_empty() && (!items.is_empty() || body.pointer("/errors/0").is_some()) {
        return Err("Spotify search returned unusable track results".to_string());
    }

    let playlists: Vec<Playlist> = search_v2
        .pointer("/playlists/items")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_pathfinder_playlist).collect())
        .unwrap_or_default();

    Ok(SearchResults {
        query: query.to_string(),
        albums,
        artists,
        tracks,
        playlists,
    })
}

/// Max shelves kept from the merged Spotify Home feeds / items kept per shelf
/// (also sent as `sectionItemsLimit`; Spotify caps most sections at 10 regardless).
const SPOTIFY_HOME_MAX_SHELVES: usize = 16;
const SPOTIFY_HOME_MAX_ITEMS: usize = 20;
/// Safety bound on sections parsed from one response before merging.
const SPOTIFY_HOME_MAX_SECTIONS: usize = 60;

/// Reads a Pathfinder label object (`{ transformedLabel, text, translatedBaseText }`) or a plain string.
fn pathfinder_label(v: Option<&Value>) -> Option<String> {
    let v = v?;
    if let Some(s) = v.as_str() {
        let s = s.trim();
        return (!s.is_empty()).then(|| s.to_string());
    }
    for key in ["transformedLabel", "text"] {
        if let Some(s) = v.get(key).and_then(Value::as_str) {
            let s = strip_html_tags(s.trim());
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    // `translatedBaseText` may contain `{0}`-style placeholders; only use it when it has none.
    v.get("translatedBaseText")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('{'))
        .map(String::from)
}

/// Turns one Pathfinder entity (`content.data`, or `entity.data` inside a list) into a home item.
fn parse_pathfinder_home_entity(data: &Value) -> Option<SpotifyHomeItem> {
    let uri = data.get("uri").and_then(Value::as_str)?;
    if uri.starts_with("spotify:playlist:") {
        parse_pathfinder_playlist(data).map(|playlist| SpotifyHomeItem::Playlist { playlist })
    } else if uri.starts_with("spotify:album:") {
        parse_pathfinder_album(data).map(|album| SpotifyHomeItem::Album { album })
    } else if uri.starts_with("spotify:artist:") {
        parse_pathfinder_artist(data).map(|artist| SpotifyHomeItem::Artist { artist })
    } else {
        None
    }
}

fn spotify_home_item_id(item: &SpotifyHomeItem) -> &str {
    match item {
        SpotifyHomeItem::Playlist { playlist } => &playlist.id,
        SpotifyHomeItem::Album { album } => &album.id,
        SpotifyHomeItem::Artist { artist } => &artist.id,
    }
}

/// Parses the web player's `home` Pathfinder response into titled shelves.
///
/// Shape (Nov 2026): `data.home.{__typename: "HomeResponsePayload", greeting, sectionContainer.sections.items[]}`;
/// each section has `data.{__typename, title, subtitle}` and `sectionItems.items[].content.{__typename, data}`,
/// where `content.__typename` is `PlaylistResponseWrapper` / `AlbumResponseWrapper` / `ArtistResponseWrapper`
/// (entity at `content.data`) or `ListResponseWrapper` (entities at `content.data.items.items[].entity.data`).
/// The feed's tail is many single-card `HomeFeedBaselineSectionData` sections that repeat a title
/// ("Made for you" x5, "More like X" x2, ...); sections sharing a title are merged into one shelf.
/// Podcasts, episodes, audiobooks and the Liked Songs collection are skipped. Every field is optional.
#[allow(dead_code)]
pub(crate) fn parse_pathfinder_home_response(body: &Value) -> Result<SpotifyHomePayload, String> {
    let home = match body.pointer("/data/home") {
        Some(h) if !h.is_null() => h,
        _ => {
            let msg = body
                .pointer("/errors/0/message")
                .and_then(Value::as_str)
                .unwrap_or("response has no data.home");
            return Err(format!("Spotify Home: {msg}"));
        }
    };
    if let Some(kind) = home.get("__typename").and_then(Value::as_str) {
        if kind != "HomeResponsePayload" {
            return Err(format!("Spotify Home returned {kind}"));
        }
    }

    let greeting = pathfinder_label(home.get("greeting"));
    let sections = home
        .pointer("/sectionContainer/sections/items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut shelves: Vec<SpotifyHomeShelf> = Vec::new();
    for (idx, section) in sections.iter().enumerate() {
        let sdata = section.get("data").unwrap_or(&Value::Null);
        let section_kind = sdata.get("__typename").and_then(Value::as_str).unwrap_or("");

        let mut items: Vec<SpotifyHomeItem> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let entries = section
            .pointer("/sectionItems/items")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for entry in entries {
            let content = entry.get("content").unwrap_or(entry);
            let wrapper = content.get("__typename").and_then(Value::as_str).unwrap_or("");
            let cdata = content.get("data").unwrap_or(&Value::Null);
            let mut push = |item: SpotifyHomeItem| {
                if seen.insert(spotify_home_item_id(&item).to_string()) {
                    items.push(item);
                }
            };
            if wrapper == "ListResponseWrapper" || cdata.pointer("/items/items").is_some() {
                if let Some(list) = cdata.pointer("/items/items").and_then(Value::as_array) {
                    for li in list {
                        let ent = li
                            .pointer("/entity/data")
                            .or_else(|| li.get("data"))
                            .unwrap_or(li);
                        if let Some(item) = parse_pathfinder_home_entity(ent) {
                            push(item);
                        }
                    }
                }
            } else if let Some(item) = parse_pathfinder_home_entity(cdata) {
                push(item);
            }
            if items.len() >= SPOTIFY_HOME_MAX_ITEMS {
                break;
            }
        }
        if items.is_empty() {
            continue;
        }

        let title = pathfinder_label(sdata.get("title")).unwrap_or_else(|| {
            match section_kind {
                "HomeRecentlyPlayedSectionData" => "Recently played".to_string(),
                // The untitled quick-access grid under the greeting: your most recent picks.
                "HomeShortsSectionData" => "Jump back in".to_string(),
                _ => "Picked for you".to_string(),
            }
        });
        let subtitle = pathfinder_label(sdata.get("subtitle"));
        let id = section
            .get("uri")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("home-section-{idx}"));

        push_or_merge_home_shelf(
            &mut shelves,
            SpotifyHomeShelf {
                id,
                title,
                subtitle,
                items,
            },
            None,
        );
        if shelves.len() >= SPOTIFY_HOME_MAX_SECTIONS {
            break;
        }
    }

    if shelves.is_empty() {
        return Err("Spotify Home: response contained no playable shelves".to_string());
    }

    Ok(SpotifyHomePayload {
        greeting,
        shelves,
        fetched_at: chrono::Utc::now().timestamp(),
    })
}

fn home_shelf_title_key(title: &str) -> String {
    title.trim().to_lowercase()
}

/// Appends `shelf` (or inserts it at `at`), or, when a shelf with the same title already
/// exists, folds its items into that one (deduped, capped at `SPOTIFY_HOME_MAX_ITEMS`).
fn push_or_merge_home_shelf(shelves: &mut Vec<SpotifyHomeShelf>, shelf: SpotifyHomeShelf, at: Option<usize>) {
    let key = home_shelf_title_key(&shelf.title);
    if let Some(existing) = shelves.iter_mut().find(|s| home_shelf_title_key(&s.title) == key) {
        let mut seen: HashSet<String> = existing
            .items
            .iter()
            .map(|i| spotify_home_item_id(i).to_string())
            .collect();
        for item in shelf.items {
            if existing.items.len() >= SPOTIFY_HOME_MAX_ITEMS {
                break;
            }
            if seen.insert(spotify_home_item_id(&item).to_string()) {
                existing.items.push(item);
            }
        }
        if existing.subtitle.is_none() {
            existing.subtitle = shelf.subtitle;
        }
        return;
    }
    match at {
        Some(i) if i < shelves.len() => shelves.insert(i, shelf),
        _ => shelves.push(shelf),
    }
}

/// Merges a second Home feed into the first: same-titled shelves are combined, new ones are
/// inserted near their position in the second feed. Caps the result at `SPOTIFY_HOME_MAX_SHELVES`.
#[allow(dead_code)]
pub(crate) fn merge_spotify_home_payloads(
    primary: SpotifyHomePayload,
    secondary: Option<SpotifyHomePayload>,
) -> SpotifyHomePayload {
    let SpotifyHomePayload {
        greeting,
        mut shelves,
        ..
    } = primary;
    let mut greeting = greeting;
    if let Some(second) = secondary {
        if greeting.is_none() {
            greeting = second.greeting;
        }
        for (idx, shelf) in second.shelves.into_iter().enumerate() {
            push_or_merge_home_shelf(&mut shelves, shelf, Some(idx));
        }
    }
    // Single-card shelves (lone "For fans of X" baseline cards) sink below the full rows.
    let (full, sparse): (Vec<_>, Vec<_>) = shelves.into_iter().partition(|s| s.items.len() > 1);
    let mut shelves = full;
    shelves.extend(sparse);
    shelves.truncate(SPOTIFY_HOME_MAX_SHELVES);
    SpotifyHomePayload {
        greeting,
        shelves,
        fetched_at: chrono::Utc::now().timestamp(),
    }
}

fn pick_best_source_url(sources: Option<&Value>) -> Option<String> {
    let arr = sources?.as_array()?;
    arr.iter()
        .filter_map(|s| {
            let url = s.get("url").and_then(Value::as_str)?;
            if url.is_empty() {
                return None;
            }
            let w = s.get("width").and_then(Value::as_u64).unwrap_or(0);
            Some((w, url.to_string()))
        })
        .max_by_key(|(w, _)| *w)
        .map(|(_, url)| url)
}

fn parse_pathfinder_album(item: &Value) -> Option<AlbumSummary> {
    let data = item.get("data").unwrap_or(item);
    let uri = data.get("uri").and_then(Value::as_str)?;
    if !uri.starts_with("spotify:album:") {
        return None;
    }
    let provider_id = uri.strip_prefix("spotify:album:").unwrap_or(uri).to_string();
    let title = data.get("name").and_then(Value::as_str)?.to_string();
    if title.is_empty() {
        return None;
    }

    let artists_arr = data.pointer("/artists/items").and_then(Value::as_array);
    let artist_name = artists_arr
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    a.pointer("/profile/name")
                        .or_else(|| a.get("name"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let artist_id = artists_arr
        .and_then(|arr| arr.first())
        .and_then(|a| a.get("uri").and_then(Value::as_str))
        .map(String::from);

    let artwork_url = pick_best_source_url(data.pointer("/coverArt/sources"));
    let release_year = data
        .pointer("/date/year")
        .and_then(Value::as_i64)
        .map(|y| y as i32);
    let release_date = data
        .pointer("/date/isoString")
        .and_then(Value::as_str)
        .and_then(|s| s.get(0..10))
        .map(String::from)
        .or_else(|| release_year.map(|y| y.to_string()));

    let release_type = match data
        .get("type")
        .or_else(|| data.get("albumType"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "single" => ReleaseType::Single,
        "ep" => ReleaseType::Ep,
        "compilation" => ReleaseType::Compilation,
        _ => ReleaseType::Album,
    };

    Some(AlbumSummary {
        id: uri.to_string(),
        provider: ProviderKind::Spotify,
        provider_id,
        title,
        artist_name,
        artist_id,
        artwork_url,
        release_date,
        release_year,
        release_type,
        track_count: None,
        genre: None,
        label: None,
        catalog_number: None,
        is_saved: false,
    })
}

fn parse_pathfinder_artist(item: &Value) -> Option<ArtistSummary> {
    let data = item.get("data").unwrap_or(item);
    let uri = data.get("uri").and_then(Value::as_str)?;
    if !uri.starts_with("spotify:artist:") {
        return None;
    }
    let provider_id = uri
        .strip_prefix("spotify:artist:")
        .unwrap_or(uri)
        .to_string();
    let name = data
        .pointer("/profile/name")
        .or_else(|| data.get("name"))
        .and_then(Value::as_str)?
        .to_string();
    if name.is_empty() {
        return None;
    }
    let image_url = pick_best_source_url(data.pointer("/visuals/avatarImage/sources"));

    Some(ArtistSummary {
        id: uri.to_string(),
        provider: ProviderKind::Spotify,
        provider_id,
        name,
        image_url,
        followers: None,
        album_count: None,
        genres: Vec::new(),
    })
}

fn parse_pathfinder_track(entry: &Value) -> Option<Track> {
    let data = entry
        .pointer("/item/data")
        .or_else(|| entry.get("data"))
        .unwrap_or(entry);

    let uri = data.get("uri").and_then(Value::as_str)?;
    if !uri.starts_with("spotify:track:") {
        return None;
    }
    let provider_id = data
        .get("id")
        .and_then(Value::as_str)
        .or_else(|| uri.strip_prefix("spotify:track:"))
        .unwrap_or(uri)
        .to_string();
    let title = data.get("name").and_then(Value::as_str)?.to_string();
    if title.is_empty() {
        return None;
    }

    let artists_arr = data.pointer("/artists/items").and_then(Value::as_array);
    let artist_name = artists_arr
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    a.pointer("/profile/name")
                        .or_else(|| a.get("name"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let artist_id = artists_arr
        .and_then(|arr| arr.first())
        .and_then(|a| a.get("uri").and_then(Value::as_str))
        .map(String::from);

    let album_obj = data.get("albumOfTrack");
    let album_title = album_obj
        .and_then(|a| a.get("name").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let album_id = album_obj
        .and_then(|a| a.get("uri").and_then(Value::as_str))
        .map(String::from);
    let artwork_url = album_obj.and_then(|a| pick_best_source_url(a.pointer("/coverArt/sources")));
    let release_year = album_obj
        .and_then(|a| a.pointer("/date/year").and_then(Value::as_i64))
        .map(|y| y as i32);

    let duration_ms = data
        .pointer("/duration/totalMilliseconds")
        .or_else(|| data.pointer("/trackDuration/totalMilliseconds"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let explicit = data
        .pointer("/contentRating/label")
        .and_then(Value::as_str)
        .map(|s| s.eq_ignore_ascii_case("EXPLICIT"))
        .unwrap_or(false);

    Some(Track {
        id: uri.to_string(),
        provider: ProviderKind::Spotify,
        provider_id,
        title,
        artist_name,
        artist_id,
        album_title,
        album_id,
        album_artist: None,
        track_number: data
            .get("trackNumber")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        disc_number: data
            .get("discNumber")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        duration_ms,
        artwork_url: artwork_url.clone(),
        public_artwork_url: artwork_url,
        preview_url: None,
        stream_uri: Some(uri.to_string()),
        isrc: None,
        release_year,
        explicit,
        bitrate_kbps: Some(320),
        format: Some("OGG 320".to_string()),
        is_favorite: false,
        is_preview_only: false,
    })
}

fn parse_pathfinder_playlist(item: &Value) -> Option<Playlist> {
    let data = item.get("data").unwrap_or(item);
    let uri = data.get("uri").and_then(Value::as_str)?;
    if !uri.starts_with("spotify:playlist:") {
        return None;
    }
    let name = data.get("name").and_then(Value::as_str)?.to_string();
    if name.is_empty() {
        return None;
    }

    let description = data
        .get("description")
        .and_then(Value::as_str)
        .map(strip_html_tags)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            data.pointer("/ownerV2/data/name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|owner| format!("By {owner}"))
        });

    let artwork_url = pick_best_source_url(data.pointer("/images/items/0/sources"))
        .or_else(|| pick_best_source_url(data.pointer("/coverArt/sources")));

    let now = chrono::Utc::now().timestamp();
    Some(Playlist {
        id: uri.to_string(),
        name,
        description,
        artwork_url,
        provider: ProviderKind::Spotify,
        track_count: 0,
        created_at: now,
        updated_at: now,
        tracks: None,
    })
}

#[allow(dead_code)]
fn normalize_match_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_space = true;
    for ch in input.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    out.trim().to_string()
}

#[allow(dead_code)]
fn strip_track_decorations(title: &str) -> String {
    let mut s = title.trim().to_string();
    for sep in ['(', '[', '-'] {
        if let Some(idx) = s.find(sep) {
            let prefix = s[..idx].trim();
            if prefix.chars().count() >= 2 {
                s = prefix.to_string();
            }
        }
    }
    s
}

#[allow(dead_code)]
fn primary_artist_name(artist: &str) -> &str {
    artist
        .split([',', '&', '/'])
        .next()
        .map(str::trim)
        .unwrap_or(artist.trim())
}

#[allow(dead_code)]
pub(crate) fn pick_best_spotify_track_match(
    candidates: &[Track],
    target_artist: &str,
    target_title: &str,
) -> Option<String> {
    let norm_title = normalize_match_str(target_title);
    let clean_title = normalize_match_str(&strip_track_decorations(target_title));
    let norm_artist = normalize_match_str(target_artist);
    let primary_artist = normalize_match_str(primary_artist_name(target_artist));

    if norm_title.is_empty() {
        return None;
    }

    let mut best: Option<(i32, String)> = None;

    for cand in candidates {
        let Some(ref uri) = cand.stream_uri else {
            continue;
        };
        if !uri.starts_with("spotify:track:") {
            continue;
        }

        let cand_title = normalize_match_str(&cand.title);
        let cand_clean_title = normalize_match_str(&strip_track_decorations(&cand.title));
        let cand_artist = normalize_match_str(&cand.artist_name);

        let mut score = 0i32;

        if cand_title == norm_title {
            score += 6;
        } else if !clean_title.is_empty() && cand_clean_title == clean_title {
            score += 5;
        } else if cand_title.contains(&norm_title) || norm_title.contains(&cand_title) {
            score += 3;
        } else if !clean_title.is_empty()
            && (cand_title.contains(&clean_title) || clean_title.contains(&cand_clean_title))
        {
            score += 2;
        } else {
            continue;
        }

        if !norm_artist.is_empty() {
            if cand_artist == norm_artist {
                score += 5;
            } else if cand_artist.contains(&norm_artist) || norm_artist.contains(&cand_artist) {
                score += 4;
            } else if !primary_artist.is_empty()
                && (cand_artist.contains(&primary_artist) || primary_artist.contains(&cand_artist))
            {
                score += 3;
            } else {
                // Artist mismatch: penalize so we don't accidentally play a cover or wrong song
                score -= 4;
            }
        }

        // Minimum threshold: require solid title + artist confidence
        let min_threshold = if norm_artist.is_empty() { 4 } else { 5 };
        if score >= min_threshold {
            let replace = match &best {
                Some((best_score, _)) => score > *best_score,
                None => true,
            };
            if replace {
                best = Some((score, uri.clone()));
            }
        }
    }

    best.map(|(_, uri)| uri)
}

#[allow(dead_code)]
fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_extract_playlist_uris_from_rootlist_bytes() {
        let raw = b"\x0a\x28spotify:playlist:37i9dQZF1DXcBWIGoYBM5M\x12\x00\
                    \x0a\x30spotify:user:abhinav:playlist:6rqhFgbbKwnb9MLmUQDhG6\x00\
                    \x0a\x28spotify:playlist:37i9dQZF1DXcBWIGoYBM5M\x00\
                    spotify:playlist:short";
        let uris = extract_playlist_uris_from_bytes(raw);
        assert_eq!(
            uris,
            vec![
                "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M".to_string(),
                "spotify:playlist:6rqhFgbbKwnb9MLmUQDhG6".to_string(),
            ]
        );
    }

    #[test]
    fn test_parse_pathfinder_home_response() {
        let sample = json!({
            "data": { "home": {
                "__typename": "HomeResponsePayload",
                "greeting": { "transformedLabel": "Good evening" },
                "sectionContainer": { "sections": { "items": [
                    {
                        "uri": "spotify:section:shorts",
                        "data": { "__typename": "HomeShortsSectionData" },
                        "sectionItems": { "items": [
                            { "content": { "__typename": "PlaylistResponseWrapper", "data": {
                                "__typename": "Playlist",
                                "uri": "spotify:playlist:37i9dQZF1E35xyz",
                                "name": "Daily Mix 1",
                                "description": "<a href=\"x\">Boards of Canada</a>, Autechre and more",
                                "images": { "items": [{ "sources": [
                                    { "url": "https://i.scdn.co/small", "width": 60 },
                                    { "url": "https://i.scdn.co/large", "width": 640 }
                                ]}]}
                            }}},
                            { "content": { "__typename": "UnknownType", "data": { "uri": "spotify:user:me:collection" } } }
                        ]}
                    },
                    {
                        "uri": "spotify:section:mfy",
                        "data": { "__typename": "HomeGenericSectionData",
                                  "title": { "transformedLabel": "Made For You", "translatedBaseText": "Made For {0}" } },
                        "sectionItems": { "items": [
                            { "content": { "__typename": "AlbumResponseWrapper", "data": {
                                "uri": "spotify:album:abc",
                                "name": "Music Has the Right to Children",
                                "albumType": "ALBUM",
                                "artists": { "items": [{ "uri": "spotify:artist:boc", "profile": { "name": "Boards of Canada" } }] },
                                "coverArt": { "sources": [{ "url": "https://i.scdn.co/album", "width": 300 }] }
                            }}},
                            { "content": { "__typename": "ArtistResponseWrapper", "data": {
                                "uri": "spotify:artist:ae",
                                "profile": { "name": "Autechre" },
                                "visuals": { "avatarImage": { "sources": [{ "url": "https://i.scdn.co/ae", "width": 320 }] } }
                            }}},
                            { "content": { "__typename": "EpisodeOrChapterResponseWrapper", "data": { "uri": "spotify:episode:1", "name": "Pod" } } }
                        ]}
                    },
                    {
                        "data": { "__typename": "HomeRecentlyPlayedSectionData", "title": {} },
                        "sectionItems": { "items": [
                            { "content": { "__typename": "ListResponseWrapper", "data": { "items": { "items": [
                                { "entity": { "data": { "uri": "spotify:album:abc", "name": "Music Has the Right to Children" } } },
                                { "entity": { "data": { "uri": "spotify:album:abc", "name": "dupe" } } },
                                { "entity": { "data": { "uri": "spotify:playlist:p2", "name": "Late Night", "ownerV2": { "data": { "name": "Me" } } } } }
                            ]}}}}
                        ]}
                    },
                    { "data": { "title": { "text": "Empty shelf" } }, "sectionItems": { "items": [] } }
                ]}}
            }}
        });

        let res = parse_pathfinder_home_response(&sample).expect("parses");
        assert_eq!(res.greeting.as_deref(), Some("Good evening"));
        assert_eq!(res.shelves.len(), 3);

        let shorts = &res.shelves[0];
        assert_eq!(shorts.title, "Jump back in");
        assert_eq!(shorts.id, "spotify:section:shorts");
        assert_eq!(shorts.items.len(), 1);
        match &shorts.items[0] {
            SpotifyHomeItem::Playlist { playlist } => {
                assert_eq!(playlist.name, "Daily Mix 1");
                assert_eq!(playlist.artwork_url.as_deref(), Some("https://i.scdn.co/large"));
                assert_eq!(
                    playlist.description.as_deref(),
                    Some("Boards of Canada, Autechre and more")
                );
            }
            other => panic!("expected playlist, got {other:?}"),
        }

        let mfy = &res.shelves[1];
        assert_eq!(mfy.title, "Made For You");
        assert_eq!(mfy.items.len(), 2);
        assert!(matches!(&mfy.items[0], SpotifyHomeItem::Album { album } if album.artist_name == "Boards of Canada"));
        assert!(matches!(&mfy.items[1], SpotifyHomeItem::Artist { artist } if artist.name == "Autechre"));

        let recent = &res.shelves[2];
        assert_eq!(recent.title, "Recently played");
        assert_eq!(recent.items.len(), 2);
        assert!(recent.id.starts_with("home-section-"));

        let err = parse_pathfinder_home_response(&json!({
            "errors": [{ "message": "PersistedQueryNotFound" }]
        }))
        .unwrap_err();
        assert!(err.contains("PersistedQueryNotFound"));

        let err = parse_pathfinder_home_response(&json!({
            "data": { "home": { "__typename": "GenericError" } }
        }))
        .unwrap_err();
        assert!(err.contains("GenericError"));
    }

    #[test]
    fn test_spotify_home_baseline_sections_and_feed_merge() {
        let playlist_section = |uri: &str, title: &str, pl: &str| {
            json!({
                "uri": uri,
                "data": { "__typename": "HomeFeedBaselineSectionData", "title": { "transformedLabel": title } },
                "sectionItems": { "items": [
                    { "content": { "__typename": "PlaylistResponseWrapper", "data": {
                        "__typename": "Playlist", "uri": pl, "name": pl
                    }}}
                ]}
            })
        };
        let feed = |sections: Vec<Value>| {
            json!({ "data": { "home": {
                "__typename": "HomeResponsePayload",
                "sectionContainer": { "sections": { "items": sections } }
            }}})
        };

        let music = parse_pathfinder_home_response(&feed(vec![
            playlist_section("s:1", "Made For Deus", "spotify:playlist:dm1"),
            playlist_section("s:2", "Made for you", "spotify:playlist:radio1"),
            playlist_section("s:3", "Made for you", "spotify:playlist:radio2"),
            playlist_section("s:4", "made for you", "spotify:playlist:radio1"),
        ]))
        .expect("music feed");
        assert_eq!(music.shelves.len(), 2);
        assert_eq!(music.shelves[1].title, "Made for you");
        assert_eq!(music.shelves[1].items.len(), 2);

        let all = parse_pathfinder_home_response(&feed(vec![
            playlist_section("s:5", "Made For Deus", "spotify:playlist:dm2"),
            playlist_section("s:6", "Recently played", "spotify:playlist:recent"),
        ]))
        .expect("default feed");

        let merged = merge_spotify_home_payloads(music, Some(all));
        let titles: Vec<&str> = merged.shelves.iter().map(|s| s.title.as_str()).collect();
        // "Recently played" lands at index 1, then sinks below full rows (it has one card).
        assert_eq!(titles, ["Made For Deus", "Made for you", "Recently played"]);
        assert_eq!(merged.shelves[0].items.len(), 2);
    }

    #[test]
    fn test_parse_pathfinder_search_response() {
        let sample = json!({
            "data": {
                "searchV2": {
                    "albumsV2": {
                        "items": [{
                            "data": {
                                "uri": "spotify:album:4LH4d3cOWNNsVw41Gqt2kv",
                                "name": "The Dark Side of the Moon",
                                "artists": { "items": [{ "uri": "spotify:artist:0k17h0D3J5VfsdmQ1iZtE9", "profile": { "name": "Pink Floyd" } }] },
                                "coverArt": { "sources": [{ "url": "https://i.scdn.co/image/small", "width": 64 }, { "url": "https://i.scdn.co/image/big", "width": 640 }] },
                                "date": { "year": 1973 }
                            }
                        }]
                    },
                    "artists": {
                        "items": [{
                            "data": {
                                "uri": "spotify:artist:0k17h0D3J5VfsdmQ1iZtE9",
                                "profile": { "name": "Pink Floyd" },
                                "visuals": { "avatarImage": { "sources": [{ "url": "https://i.scdn.co/image/pf", "width": 640 }] } }
                            }
                        }]
                    },
                    "tracksV2": {
                        "items": [{
                            "item": {
                                "data": {
                                    "uri": "spotify:track:3TO7bbrUKrOSPGRTB5MeCz",
                                    "id": "3TO7bbrUKrOSPGRTB5MeCz",
                                    "name": "Time",
                                    "artists": { "items": [{ "uri": "spotify:artist:0k17h0D3J5VfsdmQ1iZtE9", "profile": { "name": "Pink Floyd" } }] },
                                    "albumOfTrack": {
                                        "uri": "spotify:album:4LH4d3cOWNNsVw41Gqt2kv",
                                        "name": "The Dark Side of the Moon",
                                        "coverArt": { "sources": [{ "url": "https://i.scdn.co/image/big", "width": 640 }] }
                                    },
                                    "duration": { "totalMilliseconds": 413947 },
                                    "contentRating": { "label": "NONE" }
                                }
                            }
                        }]
                    },
                    "playlists": {
                        "items": [{
                            "data": {
                                "uri": "spotify:playlist:37i9dQZF1DXaQ34lqGBfrU",
                                "name": "This Is Pink Floyd",
                                "description": "Essential tracks.",
                                "images": { "items": [{ "sources": [{ "url": "https://i.scdn.co/image/pl", "width": 300 }] }] }
                            }
                        }]
                    }
                }
            }
        });

        let res = parse_pathfinder_search_response("Pink Floyd", &sample).unwrap();
        assert_eq!(res.albums.len(), 1);
        assert_eq!(res.albums[0].artwork_url.as_deref(), Some("https://i.scdn.co/image/big"));
        assert_eq!(res.artists.len(), 1);
        assert_eq!(res.artists[0].name, "Pink Floyd");
        assert_eq!(res.tracks.len(), 1);
        assert_eq!(res.tracks[0].format.as_deref(), Some("OGG 320"));
        assert_eq!(res.tracks[0].bitrate_kbps, Some(320));
        assert!(!res.tracks[0].is_preview_only);
        assert_eq!(
            res.tracks[0].stream_uri.as_deref(),
            Some("spotify:track:3TO7bbrUKrOSPGRTB5MeCz")
        );
        assert_eq!(res.playlists.len(), 1);
        assert_eq!(res.playlists[0].provider, ProviderKind::Spotify);
    }

    #[test]
    fn test_pick_best_spotify_track_match() {
        let mk = |uri: &str, title: &str, artist: &str| Track {
            id: uri.to_string(),
            provider: ProviderKind::Spotify,
            provider_id: uri.to_string(),
            title: title.to_string(),
            artist_name: artist.to_string(),
            artist_id: None,
            album_title: String::new(),
            album_id: None,
            album_artist: None,
            track_number: None,
            disc_number: None,
            duration_ms: 200_000,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: Some(uri.to_string()),
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: Some(320),
            format: Some("OGG 320".to_string()),
            is_favorite: false,
            is_preview_only: false,
        };

        let cands = vec![
            mk("spotify:track:wrong", "Time", "Hans Zimmer"),
            mk("spotify:track:right", "Time - 2023 Remaster", "Pink Floyd"),
        ];
        assert_eq!(
            pick_best_spotify_track_match(&cands, "Pink Floyd", "Time"),
            Some("spotify:track:right".to_string())
        );
        assert_eq!(
            pick_best_spotify_track_match(&cands, "Aphex Twin", "Xtal"),
            None
        );
    }

    #[test]
    fn search_errors_are_not_empty_results() {
        let rejected = json!({"errors": [{"message": "PersistedQueryNotFound"}]});
        let malformed = json!({"data": {"searchV2": {"tracksV2": {"items": [{}]}}}});
        let empty = json!({"data": {"searchV2": {"tracksV2": {"items": []}}}});
        assert!(parse_pathfinder_search_response("Grace", &rejected).is_err());
        assert!(parse_pathfinder_search_response("Grace", &malformed).is_err());
        assert!(parse_pathfinder_search_response("Grace", &empty)
            .unwrap()
            .tracks
            .is_empty());
    }

    #[cfg(feature = "spotify-native")]
    #[tokio::test]
    async fn test_resolve_track_uri_ram_and_sqlite_cache() {
        let tmp = std::env::temp_dir().join(format!(
            "synapse-spotify-cache-test-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open(&tmp).expect("open test db");
        let mgr = SpotifyManager::new(reqwest::Client::new(), tmp.clone());

        // A failed lookup (no active session) must not mask an immediate retry.
        assert!(mgr
            .resolve_track_uri_with_db(&db, "Pink Floyd", "Time")
            .await
            .is_err());

        // Seed persistent SQLite cache and verify resolve_track_uri_with_db hits it without a session
        // and promotes the result into the RAM resolve_cache.
        db.set_cached_json(
            "spotify:resolve:v1:pink floyd|time",
            "spotify:track:3TO7bbrUKrOSPGRTB5MeCz",
            3600,
        );

        let from_db = mgr
            .resolve_track_uri_with_db(&db, "  Pink Floyd ", " TIME ")
            .await
            .unwrap();
        assert_eq!(
            from_db.as_deref(),
            Some("spotify:track:3TO7bbrUKrOSPGRTB5MeCz")
        );

        // Now resolve_track_uri (RAM-only path) must also hit immediately without a session!
        let from_ram = mgr.resolve_track_uri("pink floyd", "time").await;
        assert_eq!(
            from_ram.as_deref(),
            Some("spotify:track:3TO7bbrUKrOSPGRTB5MeCz")
        );

        drop(db);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
