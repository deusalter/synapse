mod playback;
mod gapless;
pub mod listening;
pub mod queue;

use crate::audio::AudioEngine;
use crate::models::PlaybackSource;
use crate::db::Database;
use crate::integrations::smtc::SmtcCommand;
use crate::integrations::IntegrationsHub;
use crate::models::{
    AlbumDetail, AlbumSummary, AppSettings, ArtistDetail, AudioCaptureMode, DetectedMusicFolder,
    DiscoverPayload, HistoryEntry, LastfmAuthInit, LastfmConnectStatus, LocalImportReport,
    LyricsDocument, NeteaseQrInit, NeteaseQrPoll, PlaybackSnapshot, Playlist, ProviderKind,
    ProviderStatus, RepeatMode, ScanReport, SearchResults, SpotifyHomePayload, SpotifySyncReport,
    Track,
};
use crate::providers::spotify::{SessionHealth, KV_SPOTIFY_LAST_SYNC_KEY};

const SPOTIFY_WATCHDOG_INTERVAL: Duration = Duration::from_secs(60);
use crate::providers::{local, ProviderHub};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Emitter, State};
use tracing::{info, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActiveBackend {
    None,
    Decoder,
    Spotify,
}

struct PlaybackRuntime {
    snapshot: PlaybackSnapshot,
    backend: ActiveBackend,
    spotify_anchor_pos_ms: u64,
    spotify_anchor_instant: Option<Instant>,
    /// `SynapseTapSink::rendered_ms()` captured alongside `spotify_anchor_pos_ms`, so
    /// Spotify position tracks actual rendered audio frames and pauses during underruns.
    spotify_anchor_rendered_ms: Option<u64>,
    last_session_save: Instant,
    /// Queue states before recent edits, newest last (see `queue::QueueUndo`).
    queue_undo: Vec<queue::QueueUndo>,
}

pub struct AppState {
    gapless: gapless::GaplessPlanner,
    activity: listening::Activity,
    clock_epoch: Instant,
    pub db: Arc<Database>,
    pub audio: Arc<AudioEngine>,
    pub providers: Arc<ProviderHub>,
    pub integrations: Arc<IntegrationsHub>,
    runtime: Mutex<PlaybackRuntime>,
    app_handle: Mutex<Option<AppHandle>>,
    play_gen: Arc<AtomicU64>,
    decoder_start_lock: Arc<Mutex<()>>,
    spotify_sync_in_flight: AtomicBool,
    album_prewarm_in_flight: AtomicBool,
    shutdown_done: AtomicBool,
    self_weak: std::sync::OnceLock<std::sync::Weak<AppState>>,
    /// Listening time of the Spotify track playing now, reported to Spotify when it ends.
    spotify_listen: Mutex<Option<SpotifyListen>>,
}

/// KV flag: "0" turns off reporting Synapse plays to Spotify's listening history.
pub const KV_SPOTIFY_REPORT_PLAYS: &str = "spotify_report_plays";

struct SpotifyListen {
    track_uri: String,
    started_at_ms: i64,
    played_ms: u64,
    last_tick: Option<Instant>,
    shuffle: bool,
}

fn spotify_track_uri(track: &Track) -> Option<String> {
    match track.stream_uri.as_deref() {
        Some(uri) if uri.starts_with("spotify:track:") => Some(uri.to_string()),
        _ if track.provider == ProviderKind::Spotify => {
            Some(format!("spotify:track:{}", track.provider_id))
        }
        _ => None,
    }
}

impl AppState {
    pub fn new(db: Arc<Database>) -> Arc<Self> {
        let audio = AudioEngine::new();
        let providers = Arc::new(ProviderHub::new(&db));
        let integrations = Arc::new(IntegrationsHub::new(
            Arc::clone(&db),
            providers.http.clone(),
        ));

        // Wire librespot SynapseTapSink directly into SYNAPSE's 60Hz DSP engine
        let pcm_tap = audio.pcm_tap_handle();
        providers.spotify.set_pcm_tap(Arc::new(move |samples, sr, _ch| {
            pcm_tap.push_pcm_interleaved(samples, sr);
        }));

        // Apply saved settings & restore last playback session (paused)
        let settings = db.get_settings();
        audio.set_volume(settings.volume);
        let active_cap = audio.set_capture_mode(settings.audio_capture_mode);

        let mut restored = db.load_session().unwrap_or_default();
        restored.volume = settings.volume;
        restored.audio_capture_active = active_cap;
        restored.is_playing = false;
        restored.is_buffering = false;

        let state = Arc::new(Self {
            gapless: gapless::GaplessPlanner::default(),
            activity: listening::Activity::new(&db),
            clock_epoch: Instant::now(),
            db,
            audio,
            providers,
            integrations,
            runtime: Mutex::new(PlaybackRuntime {
                snapshot: restored,
                backend: ActiveBackend::None,
                spotify_anchor_pos_ms: 0,
                spotify_anchor_instant: None,
                spotify_anchor_rendered_ms: None,
                last_session_save: Instant::now(),
                queue_undo: Vec::new(),
            }),
            app_handle: Mutex::new(None),
            play_gen: Arc::new(AtomicU64::new(0)),
            decoder_start_lock: Arc::new(Mutex::new(())),
            spotify_sync_in_flight: AtomicBool::new(false),
            album_prewarm_in_flight: AtomicBool::new(false),
            shutdown_done: AtomicBool::new(false),
            self_weak: std::sync::OnceLock::new(),
            spotify_listen: Mutex::new(None),
        });
        let _ = state.self_weak.set(Arc::downgrade(&state));

        let weak = Arc::downgrade(&state);
        state.audio.set_gapless_handoff_callback(Arc::new(move |token| {
            if let Some(st) = weak.upgrade() {
                tauri::async_runtime::spawn(async move {
                    st.handle_gapless_handoff(token).await;
                });
            }
        }));

        // Wire natural track-ended auto-advance callback
        let weak = Arc::downgrade(&state);
        state.audio.set_track_ended_callback(Arc::new(move || {
            if let Some(st) = weak.upgrade() {
                tauri::async_runtime::spawn(async move {
                    let _ = st.handle_track_ended().await;
                });
            }
        }));

        state
    }

    pub fn attach_app(self: &Arc<Self>, app: AppHandle) {
        use crate::audio::{commands as output_commands, settings::OutputRole};
        output_commands::init(Arc::clone(&self.db), Some(app.clone()));
        let weak = Arc::downgrade(self);
        output_commands::set_device_lost_handler(Arc::new(move |role, _| {
            let Some(st) = weak.upgrade() else {return};
            tauri::async_runtime::spawn(async move {
                let active = st.runtime.lock().is_ok_and(|rt| rt.snapshot.is_playing &&
                    matches!((rt.backend, role), (ActiveBackend::Decoder, OutputRole::Local) |
                        (ActiveBackend::Spotify, OutputRole::Spotify)));
                if active && crate::audio::output::is_held(role) {
                    st.pause_playback().await;
                    st.emit_toast("warn", "Output disconnected. Press Play to continue on the available device.");
                }
            });
        }));
        if let Ok(mut guard) = self.app_handle.lock() {
            *guard = Some(app.clone());
        }

        // Share the reconnect lock with Play so a slow startup never replaces a live player.
        let st_spotify = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            if st_spotify.ensure_spotify_session(false).await {
                st_spotify.spawn_spotify_library_sync(false);
                st_spotify.spawn_saved_album_prewarmer(Duration::from_secs(4));
            }
        });

        // Spotify sessions die on sleep / network drops; revive them from stored credentials
        // so library and catalog playback keep using full tracks instead of 30s previews.
        let st_watch = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(SPOTIFY_WATCHDOG_INTERVAL);
            interval.tick().await;
            loop {
                interval.tick().await;
                st_watch.ensure_spotify_session(true).await;
            }
        });

        // 100ms playback telemetry, session persistence & social/SMTC ticker for tight lyrics sync
        let st_tick = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(100));
            loop {
                interval.tick().await;
                st_tick.tick_playback();
            }
        });
    }

    /// Returns whether a live Spotify session is available, reconnecting a dead one first.
    /// A reconnect opens a new player, so its event channel gets a fresh listener.
    async fn ensure_spotify_session(&self, only_if_previously_connected: bool) -> bool {
        match self
            .providers
            .spotify
            .ensure_session(&self.db, only_if_previously_connected)
            .await
        {
            SessionHealth::Connected => true,
            SessionHealth::Reconnected => {
                if let Some(st) = self.self_weak.get().and_then(|w| w.upgrade()) {
                    st.spawn_spotify_event_listener();
                }
                self.emit_provider_status().await;
                true
            }
            SessionHealth::Unavailable => false,
        }
    }

    pub fn spawn_spotify_event_listener(self: &Arc<Self>) {
        #[cfg(feature = "spotify-native")]
        {
            let st = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                let Some(mut rx) = st.providers.spotify.take_event_channel().await else {
                    return;
                };
                use librespot_playback::player::PlayerEvent;
                info!("Spotify PlayerEventChannel listener started");
                while let Some(event) = rx.recv().await {
                    match event {
                        PlayerEvent::EndOfTrack { .. } => {
                            let is_spotify = st
                                .runtime
                                .lock()
                                .map(|rt| rt.backend == ActiveBackend::Spotify)
                                .unwrap_or(false);
                            if is_spotify {
                                let _ = st.handle_track_ended().await;
                            }
                        }
                        PlayerEvent::Playing { position_ms, .. } => {
                            // Compensate live sink ring fill + OS/hardware output latency
                            let live_lat = st.providers.spotify.heard_latency_ms();
                            let heard_ms = (position_ms as u64).saturating_sub(live_lat);
                            let rendered_now = st.providers.spotify.rendered_ms();
                            let out_lat = st.providers.spotify.output_latency_ms();
                            let mono = st.clock_mono_ms();
                            let mut broadcast_snap = None;
                            if let Ok(mut rt) = st.runtime.lock() {
                                if rt.backend == ActiveBackend::Spotify {
                                    rt.spotify_anchor_pos_ms = heard_ms;
                                    rt.spotify_anchor_instant = Some(Instant::now());
                                    rt.spotify_anchor_rendered_ms = Some(rendered_now);
                                    rt.snapshot.position_ms = heard_ms;
                                    rt.snapshot.output_latency_ms = out_lat;
                                    rt.snapshot.clock_mono_ms = mono;
                                    rt.snapshot.is_playing = true;
                                    rt.snapshot.is_buffering = false;
                                    rt.snapshot.error = None;
                                    broadcast_snap = Some(rt.snapshot.clone());
                                }
                            }
                            if let Some(snap) = broadcast_snap {
                                st.broadcast_playback(&snap);
                            }
                        }
                        PlayerEvent::Paused { position_ms, .. } => {
                            // Compute paused position from our live rendered-frame anchor when
                            // available (matching `pause_playback()`), avoiding the race where
                            // `SynapseTapSink::stop()` drains the ring before this task runs!
                            let rendered_now = st.providers.spotify.rendered_ms();
                            let live_lat = st.providers.spotify.heard_latency_ms();
                            let mono = st.clock_mono_ms();
                            let mut broadcast_snap = None;
                            if let Ok(mut rt) = st.runtime.lock() {
                                if rt.backend == ActiveBackend::Spotify {
                                    let paused_pos = if let Some(anchor_ren) = rt.spotify_anchor_rendered_ms.take() {
                                        rt.spotify_anchor_pos_ms
                                            .saturating_add(rendered_now.saturating_sub(anchor_ren))
                                    } else if let Some(anchor) = rt.spotify_anchor_instant.take() {
                                        rt.spotify_anchor_pos_ms
                                            .saturating_add(anchor.elapsed().as_millis() as u64)
                                    } else if !rt.snapshot.is_playing {
                                        // Already paused by `pause_playback()` — preserve exact frozen pos
                                        rt.spotify_anchor_pos_ms
                                    } else {
                                        (position_ms as u64).saturating_sub(live_lat)
                                    };
                                    let clamped = if rt.snapshot.duration_ms > 0 {
                                        paused_pos.min(rt.snapshot.duration_ms)
                                    } else {
                                        paused_pos
                                    };
                                    rt.spotify_anchor_pos_ms = clamped;
                                    rt.spotify_anchor_instant = None;
                                    rt.spotify_anchor_rendered_ms = None;
                                    rt.snapshot.position_ms = clamped;
                                    rt.snapshot.clock_mono_ms = mono;
                                    rt.snapshot.is_playing = false;
                                    rt.snapshot.is_buffering = false;
                                    broadcast_snap = Some(rt.snapshot.clone());
                                }
                            }
                            if let Some(snap) = broadcast_snap {
                                st.broadcast_playback(&snap);
                            }
                        }
                        PlayerEvent::PositionCorrection { position_ms, .. }
                        | PlayerEvent::PositionChanged { position_ms, .. }
                        | PlayerEvent::Seeked { position_ms, .. } => {
                            let live_lat = st.providers.spotify.heard_latency_ms();
                            let heard_ms = (position_ms as u64).saturating_sub(live_lat);
                            let rendered_now = st.providers.spotify.rendered_ms();
                            let out_lat = st.providers.spotify.output_latency_ms();
                            let mono = st.clock_mono_ms();
                            let mut broadcast_snap = None;
                            if let Ok(mut rt) = st.runtime.lock() {
                                if rt.backend == ActiveBackend::Spotify {
                                    rt.spotify_anchor_pos_ms = heard_ms;
                                    rt.snapshot.position_ms = heard_ms;
                                    rt.snapshot.output_latency_ms = out_lat;
                                    rt.snapshot.clock_mono_ms = mono;
                                    if rt.snapshot.is_playing {
                                        rt.spotify_anchor_instant = Some(Instant::now());
                                        rt.spotify_anchor_rendered_ms = Some(rendered_now);
                                    }
                                    broadcast_snap = Some(rt.snapshot.clone());
                                }
                            }
                            if let Some(snap) = broadcast_snap {
                                st.broadcast_playback(&snap);
                            }
                        }
                        PlayerEvent::Loading { position_ms, .. } => {
                            if let Ok(mut rt) = st.runtime.lock() {
                                if rt.backend == ActiveBackend::Spotify {
                                    rt.spotify_anchor_pos_ms = position_ms as u64;
                                    rt.spotify_anchor_instant = None;
                                    rt.spotify_anchor_rendered_ms = None;
                                    rt.snapshot.is_buffering = true;
                                }
                            }
                        }
                        PlayerEvent::TimeToPreloadNextTrack { .. } => {
                            let next_uri = st.runtime.lock().ok().and_then(|rt| {
                                let next_idx = queue::peek_next(&rt.snapshot)?;
                                rt.snapshot.queue.get(next_idx).and_then(|tr| {
                                    if tr.provider == ProviderKind::Spotify {
                                        Some(
                                            tr.stream_uri
                                                .clone()
                                                .unwrap_or_else(|| format!("spotify:track:{}", tr.provider_id)),
                                        )
                                    } else {
                                        None
                                    }
                                })
                            });
                            if let Some(uri) = next_uri {
                                st.providers.spotify.preload_uri(&uri).await;
                            }
                        }
                        PlayerEvent::Unavailable { track_id, .. } => {
                            let mut should_broadcast = false;
                            let err_msg = "Spotify track is unavailable for playback".to_string();
                            if let Ok(mut rt) = st.runtime.lock() {
                                // A preload failure arrives on the current play request,
                                // but its track ID belongs to the upcoming recording.
                                let current = rt.snapshot.current_track.as_ref();
                                if rt.backend == ActiveBackend::Spotify
                                    && current.and_then(spotify_track_uri) == track_id.to_uri().ok()
                                {
                                    rt.snapshot.preview_available = current.is_some_and(playback::can_preview);
                                    rt.snapshot.playback_path = None;
                                    rt.backend = ActiveBackend::None;
                                    rt.snapshot.is_playing = false;
                                    rt.snapshot.is_buffering = false;
                                    rt.spotify_anchor_instant = None;
                                    rt.spotify_anchor_rendered_ms = None;
                                    rt.snapshot.error = Some(err_msg.clone());
                                    should_broadcast = true;
                                }
                            }
                            if should_broadcast {
                                st.note_error(&err_msg);
                                st.checkpoint_pass(true, false);
                                let snap = st.snapshot();
                                st.broadcast_playback(&snap);
                                st.emit_toast("warn", &err_msg);
                            }
                        }
                        _ => {}
                    }
                }
                info!("Spotify PlayerEventChannel listener exited");
            });
        }
    }

    pub fn spawn_spotify_library_sync(self: &Arc<Self>, force: bool) {
        if !force {
            let has_saved_albums = self.db.has_saved_albums();
            let last_sync_ts = self
                .db
                .get_kv(KV_SPOTIFY_LAST_SYNC_KEY)
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            let now = chrono::Utc::now().timestamp();
            if has_saved_albums && now.saturating_sub(last_sync_ts) < 600 {
                return;
            }
        }

        if self.spotify_sync_in_flight.swap(true, Ordering::AcqRel) {
            return;
        }

        let st = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let res = st.providers.spotify.sync_library(&st.db).await;
            let converted = convert_saved_catalog_albums(&st).await;
            if converted > 0 {
                info!("Re-filed {converted} saved Discover album(s) as Spotify albums");
            }
            st.spotify_sync_in_flight.store(false, Ordering::Release);
            match res {
                Ok(report) => {
                    if let Ok(guard) = st.app_handle.lock() {
                        if let Some(app) = guard.as_ref() {
                            let _ = app.emit("synapse://library-updated", &report);
                        }
                    }
                    st.emit_provider_status().await;
                    st.emit_toast(
                        "info",
                        &format!(
                            "Spotify library synced: {} albums, {} tracks, {} playlists",
                            report.albums_synced, report.tracks_synced, report.playlists_synced
                        ),
                    );
                    st.spawn_saved_album_prewarmer(Duration::from_millis(500));
                }
                Err(e) => {
                    warn!("Background Spotify library sync failed: {e}");
                }
            }
        });
    }

    /// Gentle low-priority background pre-warmer that caches detail metadata for up to 12
    /// uncached saved Spotify albums (scanned from the user's first 16 saved Spotify albums)
    /// one at a time with a 150ms yield between requests so Library clicks hit cache in <1ms.
    pub fn spawn_saved_album_prewarmer(self: &Arc<Self>, delay: Duration) {
        let st = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if st.shutdown_done.load(Ordering::Acquire)
                || !st.providers.spotify.is_connected_fast()
                || st.spotify_sync_in_flight.load(Ordering::Acquire)
            {
                return;
            }
            if st.album_prewarm_in_flight.swap(true, Ordering::AcqRel) {
                return;
            }

            let db = Arc::clone(&st.db);
            let candidates: Vec<String> = tokio::task::spawn_blocking(move || {
                db.get_saved_albums()
                    .into_iter()
                    .filter(|alb| alb.id.starts_with("spotify:album:"))
                    .take(16)
                    .filter(|alb| {
                        let cache_key = format!("album:detail:v1:{}", alb.id);
                        db.get_cached_json(&cache_key).is_none()
                    })
                    .take(12)
                    .map(|alb| alb.id)
                    .collect()
            })
            .await
            .unwrap_or_default();

            let mut warmed = 0usize;
            let total = candidates.len();
            for (idx, album_id) in candidates.into_iter().enumerate() {
                if st.shutdown_done.load(Ordering::Acquire)
                    || !st.providers.spotify.is_connected_fast()
                {
                    break;
                }
                if st
                    .providers
                    .get_album_detail(&st.db, &album_id)
                    .await
                    .is_ok()
                {
                    warmed += 1;
                }
                if idx + 1 < total {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
            }

            if warmed > 0 {
                info!("Background pre-warmed {warmed} saved Spotify albums into cache");
            }
            st.album_prewarm_in_flight.store(false, Ordering::Release);
        });
    }

    pub fn flush_session(&self) {
        if self.is_private() { return; }
        self.checkpoint_pass(false, false);
        if let Ok(mut rt) = self.runtime.lock() {
            match rt.backend {
                ActiveBackend::Decoder => {
                    let pos = self.audio.position_ms();
                    if pos > 0 || rt.snapshot.is_playing {
                        rt.snapshot.position_ms = pos;
                    }
                }
                ActiveBackend::Spotify => {
                    if rt.snapshot.is_playing {
                        if let Some(anchor) = rt.spotify_anchor_instant {
                            let elapsed = anchor.elapsed().as_millis() as u64;
                            let pos = rt.spotify_anchor_pos_ms.saturating_add(elapsed);
                            rt.snapshot.position_ms = if rt.snapshot.duration_ms > 0 {
                                pos.min(rt.snapshot.duration_ms)
                            } else {
                                pos
                            };
                        }
                    }
                }
                ActiveBackend::None => {}
            }
            let _ = self.db.save_session(&rt.snapshot);
        }
    }

    pub fn shutdown(&self) {
        self.flush_session();
        self.gapless_invalidate();
        if self.shutdown_done.swap(true, Ordering::AcqRel) {
            return;
        }
        self.play_gen.fetch_add(1, Ordering::SeqCst);
        self.audio.stop();
        self.integrations.shutdown();
    }

    fn emit_toast(&self, level: &str, message: &str) {
        if let Ok(guard) = self.app_handle.lock() {
            if let Some(app) = guard.as_ref() {
                let _ = app.emit(
                    "synapse://toast",
                    serde_json::json!({ "level": level, "message": message }),
                );
            }
        }
    }

    fn is_play_gen_stale(&self, expected_gen: u64) -> bool {
        self.play_gen.load(Ordering::Acquire) != expected_gen
    }

    async fn stop_audio_if_current(&self, expected_gen: u64) {
        let audio = Arc::clone(&self.audio);
        let play_gen = Arc::clone(&self.play_gen);
        let start_lock = Arc::clone(&self.decoder_start_lock);
        let _ = tokio::task::spawn_blocking(move || {
            let _guard = start_lock.lock().ok();
            if play_gen.load(Ordering::Acquire) == expected_gen {
                audio.stop();
            }
        })
        .await;
    }

    async fn play_local_guarded(
        &self,
        path: String,
        seed: f32,
        my_gen: u64,
    ) -> Result<Option<u64>, String> {
        if self.is_play_gen_stale(my_gen) {
            return Ok(None);
        }
        let audio = Arc::clone(&self.audio);
        let play_gen = Arc::clone(&self.play_gen);
        let start_lock = Arc::clone(&self.decoder_start_lock);
        tokio::task::spawn_blocking(move || {
            let _guard = start_lock.lock().ok();
            if play_gen.load(Ordering::Acquire) != my_gen {
                return Ok(None);
            }
            audio.play_local(&path, seed).map(Some)
        })
        .await
        .map_err(|e| format!("Local playback task failed: {e}"))?
    }

    async fn play_http_url_guarded(
        &self,
        url: String,
        seed: f32,
        my_gen: u64,
    ) -> Result<Option<u64>, String> {
        if self.is_play_gen_stale(my_gen) {
            return Ok(None);
        }

        let mut resp = self
            .providers
            .http
            .get(&url)
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| format!("HTTP audio request failed: {e}"))?;

        if self.is_play_gen_stale(my_gen) {
            return Ok(None);
        }

        if !resp.status().is_success() {
            return Err(format!(
                "HTTP audio stream returned status {}",
                resp.status()
            ));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        let capacity_hint = resp
            .content_length()
            .map(|n| (n as usize).min(128 * 1024 * 1024))
            .unwrap_or(0);
        let mut bytes = Vec::with_capacity(capacity_hint);

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Failed to read HTTP audio body: {e}"))?
        {
            if self.is_play_gen_stale(my_gen) {
                return Ok(None);
            }
            bytes.extend_from_slice(&chunk);
        }

        if self.is_play_gen_stale(my_gen) {
            return Ok(None);
        }

        if bytes.is_empty() {
            return Err("HTTP audio stream returned empty payload".to_string());
        }

        let hint = self.runtime.lock().ok().and_then(|rt| {
            let t = rt.snapshot.current_track.as_ref()?;
            (t.provider == ProviderKind::Netease).then(|| (t.id.clone(), t.album_id.clone()))
        });
        let audio = Arc::clone(&self.audio);
        let play_gen = Arc::clone(&self.play_gen);
        let start_lock = Arc::clone(&self.decoder_start_lock);
        tokio::task::spawn_blocking(move || {
            let _guard = start_lock.lock().ok();
            if play_gen.load(Ordering::Acquire) != my_gen {
                return Ok(None);
            }
            if let Some((key, album)) = hint { audio.set_stream_track_hint(Some(key), album); }
            audio
                .play_bytes(bytes, &url, content_type.as_deref(), seed)
                .map(Some)
        })
        .await
        .map_err(|e| format!("HTTP audio decode task failed: {e}"))?
    }

    pub fn handle_smtc_command(self: &Arc<Self>, cmd: SmtcCommand) {
        let st = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = match cmd {
                SmtcCommand::Play => {
                    let playing = st
                        .runtime
                        .lock()
                        .map(|rt| rt.snapshot.is_playing)
                        .unwrap_or(false);
                    if !playing {
                        st.toggle_play_pause_inner().await
                    } else {
                        Ok(st.snapshot())
                    }
                }
                SmtcCommand::Pause => {
                    let playing = st
                        .runtime
                        .lock()
                        .map(|rt| rt.snapshot.is_playing)
                        .unwrap_or(false);
                    if playing {
                        st.toggle_play_pause_inner().await
                    } else {
                        Ok(st.snapshot())
                    }
                }
                SmtcCommand::TogglePlayPause => st.toggle_play_pause_inner().await,
                SmtcCommand::Next => st.next_track_inner().await,
                SmtcCommand::Previous => st.prev_track_inner().await,
                SmtcCommand::Stop => {
                    st.gapless_invalidate();
                    st.checkpoint_pass(true, false);
                    let stop_gen = st.play_gen.fetch_add(1, Ordering::SeqCst) + 1;
                    st.stop_audio_if_current(stop_gen).await;
                    let _ = st.providers.spotify.stop().await;
                    if let Ok(mut rt) = st.runtime.lock() {
                        rt.snapshot.is_playing = false;
                        rt.snapshot.position_ms = 0;
                        rt.spotify_anchor_instant = None;
                        rt.spotify_anchor_rendered_ms = None;
                    }
                    let snap = st.snapshot();
                    st.broadcast_playback(&snap);
                    Ok(snap)
                }
                SmtcCommand::SeekMs(ms) => st.seek_to_inner(ms).await,
            };
        });
    }

    fn compute_track_seed(track: &Track) -> f32 {
        let mut h: u32 = 2166136261;
        for b in track.id.bytes().chain(track.title.bytes()) {
            h ^= b as u32;
            h = h.wrapping_mul(16777619);
        }
        (h % 100_000) as f32 / 100.0
    }

    fn clock_mono_ms(&self) -> u64 {
        self.clock_epoch.elapsed().as_millis() as u64
    }

    pub fn snapshot(&self) -> PlaybackSnapshot {
        self.runtime
            .lock()
            .map(|rt| {
                let mut s = rt.snapshot.clone();
                if s.clock_mono_ms == 0 {
                    s.clock_mono_ms = self.clock_mono_ms();
                }
                s
            })
            .unwrap_or_default()
    }

    fn broadcast_playback(&self, snap: &PlaybackSnapshot) {
        if let Ok(guard) = self.app_handle.lock() {
            if let Some(app) = guard.as_ref() {
                let _ = app.emit("synapse://playback-state", snap);
            }
        }
        if !self.is_private() {
            let shallow = snap.shallow_without_queue();
            self.observe_pass(&shallow);
            self.integrations.on_playback_snapshot(&shallow);
        }
    }

    fn broadcast_tick(&self, tick: &crate::models::PlaybackTick, shallow: &PlaybackSnapshot) {
        if let Ok(guard) = self.app_handle.lock() {
            if let Some(app) = guard.as_ref() {
                let _ = app.emit("synapse://playback-tick", tick);
            }
        }
        if !self.is_private() {
            self.observe_pass(shallow);
            self.integrations.on_playback_snapshot(shallow);
        }
    }

    pub async fn emit_provider_status(&self) {
        let status = self.build_provider_status().await;
        if let Ok(guard) = self.app_handle.lock() {
            if let Some(app) = guard.as_ref() {
                let _ = app.emit("synapse://provider-status", &status);
            }
        }
    }

    pub async fn build_provider_status(&self) -> ProviderStatus {
        let (spotify_connected, spotify_user) = self.providers.spotify.status().await;
        let (netease_connected, netease_user) = self.providers.netease.status();
        let (local_track_count, local_album_count) = self.db.local_counts();
        let local_folders = self.db.get_local_folders();
        let settings = self.db.get_settings();
        ProviderStatus {
            spotify_connected,
            spotify_user,
            spotify_has_web_api_key: settings
                .spotify_web_api_client_id
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false),
            netease_connected,
            netease_user,
            lastfm_connected: self.integrations.lastfm.is_connected(),
            lastfm_user: self.integrations.lastfm.username(),
            lastfm_pending_scrobbles: self.integrations.lastfm.pending_scrobbles(),
            discord_connected: self.integrations.discord_connected(),
            smtc_active: self.integrations.smtc_active(),
            local_track_count,
            local_album_count,
            local_folders,
        }
    }

    fn tick_playback(&self) {
        let mut maybe_tick: Option<(crate::models::PlaybackTick, PlaybackSnapshot)> = None;
        let mut maybe_save_snap: Option<PlaybackSnapshot> = None;

        if let Ok(mut rt) = self.runtime.lock() {
            // Skip polling capture/output labels when completely idle and paused
            let active_backend = !matches!(rt.backend, ActiveBackend::None);
            if active_backend && (rt.snapshot.is_playing || rt.snapshot.is_buffering) {
                rt.snapshot.audio_capture_active = self.audio.active_capture_label();
                if let Some(path) = rt.snapshot.playback_path.as_mut() {
                    use crate::audio::settings::{live, OutputRole};
                    let role = if path.source == PlaybackSource::Spotify {
                        OutputRole::Spotify
                    } else {
                        OutputRole::Local
                    };
                    let output = live().output_status(role);
                    if output.open {
                        path.output_device = output.device;
                        path.output_sample_rate = output.sample_rate;
                    }
                }
            }

            match rt.backend {
                ActiveBackend::Decoder => {
                    let pos = self.audio.position_ms();
                    let dur = self.audio.duration_ms();
                    let playing = self.audio.is_playing();
                    let out_lat = self.audio.output_latency_ms();
                    let mono = self.clock_mono_ms();
                    if dur > 0 {
                        rt.snapshot.duration_ms = dur;
                    }
                    rt.snapshot.position_ms = pos;
                    rt.snapshot.output_latency_ms = out_lat;
                    rt.snapshot.clock_mono_ms = mono;
                    rt.snapshot.is_playing = playing;
                    if playing {
                        if let Some(ref tr) = rt.snapshot.current_track {
                            let seed = Self::compute_track_seed(tr);
                            self.audio
                                .update_dsp_track_meta(seed, rt.snapshot.duration_ms, pos);
                        }
                        maybe_tick = Some((rt.snapshot.to_tick(), rt.snapshot.shallow_without_queue()));
                    }
                }
                ActiveBackend::Spotify => {
                    self.tally_spotify_listen(
                        rt.snapshot.is_playing && rt.spotify_anchor_instant.is_some(),
                    );
                    if rt.snapshot.is_playing && !rt.snapshot.is_buffering {
                        let elapsed_opt = match (rt.spotify_anchor_rendered_ms, rt.spotify_anchor_instant) {
                            (Some(anchor_ren), _) => {
                                let now_ren = self.providers.spotify.rendered_ms();
                                Some(now_ren.saturating_sub(anchor_ren))
                            }
                            (None, Some(anchor)) => Some(anchor.elapsed().as_millis() as u64),
                            _ => None,
                        };
                        if let Some(elapsed) = elapsed_opt {
                            let pos = (rt.spotify_anchor_pos_ms + elapsed)
                                .min(rt.snapshot.duration_ms.max(1));
                            rt.snapshot.position_ms = pos;
                            rt.snapshot.output_latency_ms = self.providers.spotify.output_latency_ms();
                            rt.snapshot.clock_mono_ms = self.clock_mono_ms();
                            if let Some(ref tr) = rt.snapshot.current_track {
                                let seed = Self::compute_track_seed(tr);
                                self.audio
                                    .update_dsp_track_meta(seed, rt.snapshot.duration_ms, pos);
                            }
                            maybe_tick =
                                Some((rt.snapshot.to_tick(), rt.snapshot.shallow_without_queue()));
                        }
                    }
                }
                ActiveBackend::None => {}
            }

            // Only persist periodic session checkpoints while actively playing (eliminates 720 idle disk writes/hr)
            if rt.snapshot.is_playing && rt.last_session_save.elapsed().as_secs() >= 5 {
                rt.last_session_save = Instant::now();
                maybe_save_snap = Some(rt.snapshot.clone());
            }
        }

        if let Some((ref tick, ref shallow)) = maybe_tick {
            self.broadcast_tick(tick, shallow);
        }
        if let Some(snap_to_save) = maybe_save_snap {
            if !self.is_private() {
                let db = Arc::clone(&self.db);
                let pending_listen = self.activity.snapshot_pass();
                tokio::task::spawn_blocking(move || {
                    if let Some((id, listen)) = pending_listen {
                        let _ = db.checkpoint_listen(&id, &listen);
                    }
                    let _ = db.save_session(&snap_to_save);
                });
            }
        }
    }

    /// Adds real playing time (not wall time while paused or buffering) to the current listen.
    fn tally_spotify_listen(&self, playing: bool) {
        let Ok(mut guard) = self.spotify_listen.lock() else { return };
        let Some(listen) = guard.as_mut() else { return };
        let now = Instant::now();
        if playing {
            if let Some(last) = listen.last_tick {
                // Clamp so a stalled ticker (sleep, suspend) never counts as listening.
                listen.played_ms += now.duration_since(last).as_millis().min(1_000) as u64;
            }
            listen.last_tick = Some(now);
        } else {
            listen.last_tick = None;
        }
    }

    /// Ends the current listen; reports it to Spotify if it was a real stream (30s+).
    fn finish_spotify_listen(&self, track_done: bool) {
        let Some(listen) = self.spotify_listen.lock().ok().and_then(|mut g| g.take()) else {
            return;
        };
        if self.is_private() || listen.played_ms < crate::providers::spotify_report::MIN_REPORTED_MS {
            return;
        }
        if self.db.get_kv(KV_SPOTIFY_REPORT_PLAYS).as_deref() == Some("0") {
            return;
        }
        let report = crate::providers::spotify::PlayReport {
            track_uri: listen.track_uri,
            context_uri: None,
            started_at_ms: listen.started_at_ms,
            ended_at_ms: chrono::Utc::now().timestamp_millis(),
            ms_played: listen.played_ms,
            track_done,
            shuffle: listen.shuffle,
        };
        let providers = Arc::clone(&self.providers);
        tauri::async_runtime::spawn(async move {
            if let Err(e) = providers.spotify.report_play(&report).await {
                warn!("Could not report listen of {} to Spotify: {e}", report.track_uri);
            }
        });
    }

    async fn handle_track_ended(&self) -> Result<(), String> {
        self.checkpoint_pass(true, true);
        self.finish_spotify_listen(true);
        let (repeat, queue_len, idx) = {
            let rt = self.runtime.lock().map_err(|e| e.to_string())?;
            (
                rt.snapshot.repeat_mode,
                rt.snapshot.queue.len(),
                rt.snapshot.queue_index,
            )
        };

        if repeat == RepeatMode::One {
            let current = self.snapshot().current_track;
            if let Some(track) = current {
                let _ = self.start_playing_resolved(track).await;
            }
            return Ok(());
        }

        if queue_len > 0 && (idx + 1 < queue_len || repeat == RepeatMode::All) {
            let _ = self.next_track_inner().await;
        } else {
            if let Ok(mut rt) = self.runtime.lock() {
                rt.snapshot.is_playing = false;
                rt.snapshot.position_ms = rt.snapshot.duration_ms;
            }
            let snap = self.snapshot();
            self.broadcast_playback(&snap);
        }
        Ok(())
    }

    async fn start_playing_resolved(&self, track: Track) -> Result<PlaybackSnapshot, String> {
        self.start_playing_resolved_at(track, 0).await
    }

    async fn start_playing_resolved_at(
        &self,
        track: Track,
        resume_pos_ms: u64,
    ) -> Result<PlaybackSnapshot, String> {
        self.start_playback(track, resume_pos_ms, false).await
    }

    async fn start_playback(
        &self,
        mut track: Track,
        resume_pos_ms: u64,
        preview: bool,
    ) -> Result<PlaybackSnapshot, String> {
        let my_gen = self.play_gen.fetch_add(1, Ordering::SeqCst) + 1;
        self.gapless_invalidate();
        self.checkpoint_pass(true, false);
        let (prev_backend, pending) = {
            let mut rt = self.runtime.lock().map_err(|e| e.to_string())?;
            let old = (rt.backend, rt.snapshot.is_buffering);
            rt.backend = ActiveBackend::None;
            rt.spotify_anchor_instant = None;
            rt.spotify_anchor_rendered_ms = None;
            old
        };
        if prev_backend == ActiveBackend::Decoder || pending {
            self.stop_audio_if_current(my_gen).await;
        }
        // An explicit local selection or a catalog lookup can change backends.
        // Stop the old stream before opening the decoder, including a pending load.
        let switching = prev_backend == ActiveBackend::Spotify
            && (preview || track.provider != ProviderKind::Spotify);
        if !self.is_play_gen_stale(my_gen) && (pending || switching) {
            let _ = self.providers.spotify.stop().await;
        }
        if self.is_play_gen_stale(my_gen) {
            return Ok(self.snapshot());
        }

        // Hydrate favorite state
        track.is_favorite = self.db.is_track_favorite(&track.id);

        // If track has no public artwork URL yet, only promote genuine public https:// URLs
        if track.public_artwork_url.is_none() {
            if let Some(ref art) = track.artwork_url {
                if art.starts_with("https://") && !art.contains("synapse.localhost") {
                    track.public_artwork_url = Some(art.clone());
                }
            }
        }

        let initial_pos_ms = if track.duration_ms > 0 && resume_pos_ms >= track.duration_ms {
            0
        } else {
            resume_pos_ms
        };

        // Update buffering state immediately so UI feels instantaneous
        {
            let maybe_snap = if let Ok(mut rt) = self.runtime.lock() {
                if self.is_play_gen_stale(my_gen) {
                    return Ok(rt.snapshot.clone());
                }
                rt.snapshot.current_track = Some(track.clone());
                rt.snapshot.playback_path = None;
                rt.snapshot.preview_available = false;
                rt.snapshot.is_buffering = true;
                rt.snapshot.is_playing = false;
                rt.snapshot.position_ms = initial_pos_ms;
                rt.snapshot.clock_mono_ms = self.clock_mono_ms();
                rt.snapshot.duration_ms = track.duration_ms;
                rt.snapshot.error = None;
                Some(rt.snapshot.clone())
            } else {
                None
            };
            if let Some(snap) = maybe_snap {
                self.broadcast_playback(&snap);
            }
        }

        let result = self
            .start_source(&mut track, initial_pos_ms, my_gen, preview)
            .await;
        if self.is_play_gen_stale(my_gen) {
            return Ok(self.snapshot());
        }
        let (backend_used, resolved_duration_ms, playback_path, play_error) = match result {
            Ok((path, duration)) => {
                let backend = match path.source {
                    PlaybackSource::Spotify => ActiveBackend::Spotify,
                    _ => ActiveBackend::Decoder,
                };
                (backend, duration, Some(path), None)
            }
            Err(error) => (ActiveBackend::None, track.duration_ms, None, Some(error)),
        };

        // Apply session-resume seek immediately on Decoder backend so restored playback resumes at saved position
        let effective_start_ms = if resolved_duration_ms > 0 && initial_pos_ms >= resolved_duration_ms {
            0
        } else {
            initial_pos_ms
        };

        if play_error.is_none() && backend_used == ActiveBackend::Decoder && effective_start_ms > 0
        {
            if !self.is_play_gen_stale(my_gen) {
                self.audio.seek_ms(effective_start_ms);
            }
        }

        if let Some(ref error) = play_error { self.note_error(error); }
        let local_art_target = if play_error.is_none()
            && !self.is_private()
            && track.provider == ProviderKind::Local
            && track.public_artwork_url.is_none()
        {
            Some((
                track.artist_name.clone(),
                track.album_title.clone(),
                track.id.clone(),
            ))
        } else {
            None
        };

        // A new play ends whatever listen was running; start counting the new one.
        self.finish_spotify_listen(false);
        if backend_used == ActiveBackend::Spotify && play_error.is_none() && !self.is_private() {
            if let Some(track_uri) = spotify_track_uri(&track) {
                let shuffle = self.runtime.lock().map(|rt| rt.snapshot.shuffle).unwrap_or(false);
                if let Ok(mut g) = self.spotify_listen.lock() {
                    *g = Some(SpotifyListen {
                        track_uri,
                        started_at_ms: chrono::Utc::now().timestamp_millis(),
                        played_ms: 0,
                        last_tick: None,
                        shuffle,
                    });
                }
            }
        }

        let mut next_track_for_preload: Option<Track> = None;
        let snap = {
            if let Ok(mut rt) = self.runtime.lock() {
                if self.is_play_gen_stale(my_gen) {
                    return Ok(rt.snapshot.clone());
                }
                rt.backend = backend_used;
                rt.snapshot.playback_path = playback_path;
                rt.snapshot.preview_available = play_error.is_some() && playback::can_preview(&track);
                rt.snapshot.current_track = Some(track);
                rt.snapshot.duration_ms = resolved_duration_ms;
                rt.snapshot.audio_capture_active = self.audio.active_capture_label();
                rt.snapshot.error = play_error.clone();
                rt.snapshot.position_ms = effective_start_ms;
                rt.snapshot.is_buffering = false;
                rt.snapshot.is_playing = play_error.is_none();
                if backend_used == ActiveBackend::Spotify {
                    rt.spotify_anchor_pos_ms = effective_start_ms;
                    rt.spotify_anchor_instant = Some(Instant::now());
                    rt.spotify_anchor_rendered_ms = Some(self.providers.spotify.rendered_ms());
                }
                rt.snapshot.clock_mono_ms = self.clock_mono_ms();

                if play_error.is_none() {
                    // Shuffle is the queue order itself, so the next entry is known.
                    next_track_for_preload = queue::peek_next(&rt.snapshot)
                        .and_then(|i| rt.snapshot.queue.get(i).cloned());
                }

                rt.snapshot.clone()
            } else {
                self.snapshot()
            }
        };

        self.broadcast_playback(&snap);

        if !self.is_private() {
            let db = Arc::clone(&self.db);
            let snap_for_db = snap.clone();
            tokio::task::spawn_blocking(move || {
                let _ = db.save_session(&snap_for_db);
            });
        }

        // Resolve public artwork for local tracks asynchronously (Discord Rich Presence)
        if let Some((artist, album, track_id)) = local_art_target {
            let providers = Arc::clone(&self.providers);
            let db = Arc::clone(&self.db);
            let integrations = Arc::clone(&self.integrations);
            let play_gen = Arc::clone(&self.play_gen);
            let snap_clone = snap.clone();
            let owner = self.self_weak.get().cloned();
            tauri::async_runtime::spawn(async move {
                if let Some(url) = providers
                    .resolve_public_artwork_url(&db, &artist, &album)
                    .await
                {
                    if play_gen.load(Ordering::Acquire) != my_gen {
                        return;
                    }
                    let mut updated = snap_clone;
                    if let Some(ref mut tr) = updated.current_track {
                        if tr.id == track_id {
                            tr.public_artwork_url = Some(url);
                            if owner.and_then(|s| s.upgrade()).is_some_and(|st| !st.is_private()) {
                                integrations.discord.update_presence(&updated);
                            }
                        }
                    }
                }
            });
        }

        if backend_used == ActiveBackend::Decoder { self.gapless_refresh(); }
        // Eagerly preload next Spotify track & pre-warm next track's lyrics in background
        // so even immediate manual skips have 0ms track gap and 0ms cached lyrics!
        if let Some(next_tr) = next_track_for_preload {
            let db = Arc::clone(&self.db);
            let providers = Arc::clone(&self.providers);
            let integrations = Arc::clone(&self.integrations);
            let play_gen = Arc::clone(&self.play_gen);
            tauri::async_runtime::spawn(async move {
                if play_gen.load(Ordering::Acquire) != my_gen {
                    return;
                }
                let preload_fut = async {
                    if providers.spotify.is_connected_fast() {
                        let next_uri = if next_tr.provider == ProviderKind::Spotify {
                            Some(
                                next_tr
                                    .stream_uri
                                    .clone()
                                    .unwrap_or_else(|| {
                                        format!("spotify:track:{}", next_tr.provider_id)
                                    }),
                            )
                        } else if matches!(
                            next_tr.provider,
                            ProviderKind::Deezer | ProviderKind::Musicbrainz
                        ) {
                            let preference = db.get_settings().playback_preference;
                            let local = playback::local_match(&db, &next_tr).await;
                            if local.as_ref().is_some_and(|t| crate::providers::playback::local_first(&preference, t)) {
                                None
                            } else {
                                playback::spotify_match(&db, &providers, &next_tr).await
                                    .ok().flatten().as_ref().and_then(spotify_track_uri)
                            }
                        } else {
                            None
                        };
                        if play_gen.load(Ordering::Acquire) != my_gen {
                            return;
                        }
                        if let Some(uri) = next_uri {
                            providers.spotify.preload_uri(&uri).await;
                        }
                    }
                };
                let lyrics_fut = async {
                    let _ = integrations.get_lyrics(&next_tr).await;
                };
                tokio::join!(preload_fut, lyrics_fut);
            });
        }

        if let Some(err) = play_error {
            self.emit_toast("warn", &err);
        }

        Ok(snap)
    }

    pub async fn play_track_inner(
        &self,
        track: Track,
        queue: Option<Vec<Track>>,
        start_index: Option<usize>,
        position_ms: u64,
    ) -> Result<PlaybackSnapshot, String> {
        let track = match queue.filter(|q| !q.is_empty()) {
            Some(q) => {
                let idx = start_index
                    .or_else(|| q.iter().position(|t| t.id == track.id))
                    .unwrap_or(0);
                // Replacing the queue is an edit: Undo brings the old one back.
                let snap = self.edit_queue(|s| {
                    queue::replace(s, q, idx, &mut rand::thread_rng())
                });
                snap.queue.get(snap.queue_index).cloned().unwrap_or(track)
            }
            None => {
                let mut rt = self.runtime.lock().map_err(|e| e.to_string())?;
                queue::play_single(&mut rt.snapshot, track)
            }
        };
        self.start_playing_resolved_at(track, position_ms).await
    }

    async fn pause_playback(&self) {
        let (backend, generation) = match self.runtime.lock() {
            Ok(rt) if rt.snapshot.is_playing => (rt.backend,self.play_gen.load(Ordering::Acquire)),
            _ => return
        };
        match backend {
            ActiveBackend::Decoder => self.audio.pause(),
            ActiveBackend::Spotify => { let _ = self.providers.spotify.pause().await; }
            ActiveBackend::None => return,
        }
        if let Ok(mut rt) = self.runtime.lock() {
            if self.is_play_gen_stale(generation) { return; }
            if backend == ActiveBackend::Spotify {
                if let Some(anchor_ren) = rt.spotify_anchor_rendered_ms.take() {
                    rt.spotify_anchor_pos_ms += self.providers.spotify.rendered_ms().saturating_sub(anchor_ren);
                    rt.snapshot.position_ms = rt.spotify_anchor_pos_ms;
                    rt.spotify_anchor_instant = None;
                } else if let Some(anchor) = rt.spotify_anchor_instant.take() {
                    rt.spotify_anchor_pos_ms += anchor.elapsed().as_millis() as u64;
                    rt.snapshot.position_ms = rt.spotify_anchor_pos_ms;
                }
            }
            rt.snapshot.clock_mono_ms = self.clock_mono_ms();
            rt.snapshot.is_playing = false;
        }
        self.broadcast_playback(&self.snapshot());
    }

    pub async fn toggle_play_pause_inner(&self) -> Result<PlaybackSnapshot, String> {
        let (backend, is_playing, current_track, saved_pos_ms) = {
            let rt = self.runtime.lock().map_err(|e| e.to_string())?;
            (
                rt.backend,
                rt.snapshot.is_playing,
                rt.snapshot.current_track.clone(),
                rt.snapshot.position_ms,
            )
        };

        if backend == ActiveBackend::None {
            if let Some(tr) = current_track {
                return self.start_playing_resolved_at(tr, saved_pos_ms).await;
            }
            return Ok(self.snapshot());
        }

        if is_playing {
            self.pause_playback().await;
            return Ok(self.snapshot());
        } else {
            match backend {
                ActiveBackend::Decoder => self.audio.resume(),
                ActiveBackend::Spotify => {
                    crate::audio::output::release_hold(crate::audio::settings::OutputRole::Spotify);
                    let _ = self.providers.spotify.resume().await;
                }
                ActiveBackend::None => {}
            }
            if let Ok(mut rt) = self.runtime.lock() {
                if backend == ActiveBackend::Spotify {
                    rt.spotify_anchor_instant = Some(Instant::now());
                    rt.spotify_anchor_rendered_ms = Some(self.providers.spotify.rendered_ms());
                }
                rt.snapshot.clock_mono_ms = self.clock_mono_ms();
                rt.snapshot.is_playing = true;
            }
        }

        let snap = self.snapshot();
        self.broadcast_playback(&snap);
        Ok(snap)
    }

    pub async fn next_track_inner(&self) -> Result<PlaybackSnapshot, String> {
        let next_track = {
            let mut rt = self.runtime.lock().map_err(|e| e.to_string())?;
            match queue::advance(&mut rt.snapshot, &mut rand::thread_rng()) {
                Some(t) => t,
                None => return Ok(rt.snapshot.clone()),
            }
        };
        self.start_playing_resolved(next_track).await
    }

    pub async fn prev_track_inner(&self) -> Result<PlaybackSnapshot, String> {
        let prev_track = {
            let mut rt = self.runtime.lock().map_err(|e| e.to_string())?;
            queue::go_back(&mut rt.snapshot)
        };
        // Nothing earlier: restart the current track.
        let Some(prev_track) = prev_track else {
            return self.seek_to_inner(0).await;
        };
        self.start_playing_resolved(prev_track).await
    }

    pub async fn seek_to_inner(&self, position_ms: u64) -> Result<PlaybackSnapshot, String> {
        if let Some(result) = self.gapless_seek_guard(position_ms).await { return result; }
        let (backend, clamped_pos) = {
            let rt = self.runtime.lock().map_err(|e| e.to_string())?;
            let clamped = if rt.snapshot.duration_ms > 0 {
                position_ms.min(rt.snapshot.duration_ms)
            } else {
                position_ms
            };
            (rt.backend, clamped)
        };
        match backend {
            ActiveBackend::Decoder => self.audio.seek_ms(clamped_pos),
            ActiveBackend::Spotify => {
                let _ = self.providers.spotify.seek(clamped_pos as u32).await;
            }
            ActiveBackend::None => {}
        }
        if let Ok(mut rt) = self.runtime.lock() {
            let final_pos = if rt.snapshot.duration_ms > 0 {
                clamped_pos.min(rt.snapshot.duration_ms)
            } else {
                clamped_pos
            };
            rt.snapshot.position_ms = final_pos;
            rt.snapshot.seek_seq = rt.snapshot.seek_seq.wrapping_add(1);
            if backend == ActiveBackend::Spotify {
                rt.spotify_anchor_pos_ms = final_pos;
                // Wait for librespot PlayerEvent::Seeked / Playing to restart anchor after seek buffer flush
                rt.spotify_anchor_instant = None;
                rt.spotify_anchor_rendered_ms = None;
            }
            rt.snapshot.clock_mono_ms = self.clock_mono_ms();
        }
        let snap = self.snapshot();
        self.broadcast_playback(&snap);
        Ok(snap)
    }
}

// ============================================================================
// TAURI IPC COMMAND HANDLERS
// ============================================================================

#[tauri::command]
pub async fn discover_home(state: State<'_, Arc<AppState>>) -> Result<DiscoverPayload, String> {
    state.providers.discover_home(&state.db).await
}

/// Personalized Spotify Home shelves for Discover's "From your Spotify" section.
/// `Ok(None)` when Spotify isn't connected; failures are logged and returned as errors so the
/// UI can hide the section. Cached ~30 min per account (`refresh` bypasses the cache).
/// A session that died (sleep, network drop) is revived first instead of failing the call.
#[tauri::command]
pub async fn spotify_home(
    state: State<'_, Arc<AppState>>,
    time_zone: Option<String>,
    refresh: Option<bool>,
) -> Result<Option<SpotifyHomePayload>, String> {
    if !state.ensure_spotify_session(true).await {
        return Ok(None);
    }
    let tz = time_zone.unwrap_or_default();
    match state
        .providers
        .spotify
        .spotify_home(&state.db, &tz, refresh.unwrap_or(false))
        .await
    {
        Ok(payload) => Ok(Some(payload)),
        Err(e) => {
            warn!("Spotify Home shelves unavailable: {e}");
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn search_catalog(
    state: State<'_, Arc<AppState>>,
    query: String,
    provider_filter: Option<String>,
) -> Result<SearchResults, String> {
    state
        .providers
        .search(&state.db, &query, provider_filter.as_deref())
        .await
}

#[tauri::command]
pub async fn get_album_detail(
    state: State<'_, Arc<AppState>>,
    album_id: String,
) -> Result<AlbumDetail, String> {
    state.providers.get_album_detail(&state.db, &album_id).await
}

#[tauri::command]
pub async fn get_artist_detail(
    state: State<'_, Arc<AppState>>,
    artist_id: String,
) -> Result<ArtistDetail, String> {
    state
        .providers
        .get_artist_detail(&state.db, &artist_id)
        .await
}

#[tauri::command]
pub fn get_playback_state(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    state.snapshot()
}

#[tauri::command]
pub async fn play_track(
    state: State<'_, Arc<AppState>>,
    track: Track,
    queue: Option<Vec<Track>>,
    start_index: Option<usize>,
    position_ms: Option<u64>,
) -> Result<PlaybackSnapshot, String> {
    state.play_track_inner(track, queue, start_index, position_ms.unwrap_or(0)).await
}

#[tauri::command]
pub async fn play_preview(
    state: State<'_, Arc<AppState>>,
) -> Result<PlaybackSnapshot, String> {
    let snap = state.snapshot();
    let track = snap.current_track
        .filter(|t| snap.preview_available && playback::can_preview(t))
        .ok_or("No preview is available for the current track")?;
    state.start_playback(track, 0, true).await
}

#[tauri::command]
pub async fn spotify_playback_diagnostics(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, String> {
    state.ensure_spotify_session(false).await;
    tokio::time::timeout(Duration::from_secs(35), state.providers.spotify.playback_diagnostics())
        .await
        .map_err(|_| "Spotify took too long to respond. Try again.".to_string())
}

#[tauri::command]
pub async fn preload_track(
    state: State<'_, Arc<AppState>>,
    track_uri: String,
) -> Result<(), String> {
    let uri = track_uri.trim().to_string();
    if state.providers.spotify.is_connected_fast() && uri.starts_with("spotify:track:") {
        let providers = Arc::clone(&state.providers);
        tauri::async_runtime::spawn(async move {
            providers.spotify.preload_uri(&uri).await;
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn play_album(
    state: State<'_, Arc<AppState>>,
    album_id: String,
    start_index: Option<usize>,
) -> Result<PlaybackSnapshot, String> {
    let detail = state.providers.get_album_detail(&state.db, &album_id).await?;
    if detail.tracks.is_empty() {
        return Err("Album has no playable tracks".to_string());
    }
    let idx = start_index
        .unwrap_or(0)
        .min(detail.tracks.len().saturating_sub(1));
    let first = detail.tracks[idx].clone();
    state
        .play_track_inner(first, Some(detail.tracks), Some(idx), 0)
        .await
}

#[tauri::command]
pub async fn toggle_play_pause(
    state: State<'_, Arc<AppState>>,
) -> Result<PlaybackSnapshot, String> {
    state.toggle_play_pause_inner().await
}

#[tauri::command]
pub async fn next_track(state: State<'_, Arc<AppState>>) -> Result<PlaybackSnapshot, String> {
    state.next_track_inner().await
}

#[tauri::command]
pub async fn prev_track(state: State<'_, Arc<AppState>>) -> Result<PlaybackSnapshot, String> {
    state.prev_track_inner().await
}

#[tauri::command]
pub async fn seek_to(
    state: State<'_, Arc<AppState>>,
    position_ms: u64,
) -> Result<PlaybackSnapshot, String> {
    state.seek_to_inner(position_ms).await
}

#[tauri::command]
pub async fn set_volume(
    state: State<'_, Arc<AppState>>,
    volume: f32,
) -> Result<PlaybackSnapshot, String> {
    let v = volume.clamp(0.0, 1.0);
    state.audio.set_volume(v * state.sleep_gain());
    let (muted, snap) = if let Ok(mut rt) = state.runtime.lock() {
        rt.snapshot.volume = v;
        (rt.snapshot.muted, rt.snapshot.clone())
    } else {
        (false, state.snapshot())
    };
    let _ = state
        .providers
        .spotify
        .set_volume(if muted { 0.0 } else { v * state.sleep_gain() })
        .await;
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || {
        let mut settings = db.get_settings();
        settings.volume = v;
        let _ = db.save_settings(&settings);
    });
    state.broadcast_playback(&snap);
    Ok(snap)
}

#[tauri::command]
pub async fn toggle_mute(state: State<'_, Arc<AppState>>) -> Result<PlaybackSnapshot, String> {
    let (muted, vol) = {
        let mut rt = state.runtime.lock().map_err(|e| e.to_string())?;
        rt.snapshot.muted = !rt.snapshot.muted;
        (rt.snapshot.muted, rt.snapshot.volume)
    };
    state.audio.set_muted(muted);
    let _ = state
        .providers
        .spotify
        .set_volume(if muted { 0.0 } else { vol * state.sleep_gain() })
        .await;
    let snap = state.snapshot();
    state.broadcast_playback(&snap);
    Ok(snap)
}

#[tauri::command]
pub fn toggle_shuffle(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    state.edit_queue(|s| {
        let on = !s.shuffle;
        queue::set_shuffle(s, on, &mut rand::thread_rng())
    })
}

#[tauri::command]
pub fn cycle_repeat(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    if let Ok(mut rt) = state.runtime.lock() {
        rt.snapshot.repeat_mode = match rt.snapshot.repeat_mode {
            RepeatMode::Off => RepeatMode::All,
            RepeatMode::All => RepeatMode::One,
            RepeatMode::One => RepeatMode::Off,
        };
    }
    let snap = state.snapshot();
    state.publish_queue(&snap);
    snap
}

#[tauri::command]
pub fn queue_add_next(state: State<'_, Arc<AppState>>, track: Track) -> PlaybackSnapshot {
    state.edit_queue(|s| queue::add_next(s, vec![track]))
}

#[tauri::command]
pub fn queue_add_end(state: State<'_, Arc<AppState>>, track: Track) -> PlaybackSnapshot {
    state.edit_queue(|s| queue::add_end(s, vec![track]))
}

#[tauri::command]
pub fn queue_remove(state: State<'_, Arc<AppState>>, index: usize) -> PlaybackSnapshot {
    state.edit_queue(|s| {
        queue::remove(s, index);
    })
}

#[tauri::command]
pub fn queue_move(
    state: State<'_, Arc<AppState>>,
    from_index: usize,
    to_index: usize,
) -> PlaybackSnapshot {
    state.edit_queue(|s| {
        queue::move_entry(s, from_index, to_index);
    })
}

#[tauri::command]
pub async fn queue_jump(
    state: State<'_, Arc<AppState>>,
    index: usize,
) -> Result<PlaybackSnapshot, String> {
    let track = {
        let mut rt = state.runtime.lock().map_err(|e| e.to_string())?;
        match queue::jump(&mut rt.snapshot, index) {
            Some(t) => t,
            None => return Ok(rt.snapshot.clone()),
        }
    };
    state.start_playing_resolved(track).await
}

#[tauri::command]
pub fn queue_clear(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    state.edit_queue(queue::clear)
}

#[tauri::command]
pub fn subscribe_audio_analysis(
    state: State<'_, Arc<AppState>>,
    channel: Channel<Response>,
) -> Result<(), String> {
    state.audio.subscribe_dsp_channel(channel);
    Ok(())
}

#[tauri::command]
pub fn set_audio_capture_mode(
    state: State<'_, Arc<AppState>>,
    mode: AudioCaptureMode,
) -> String {
    let label = state.audio.set_capture_mode(mode);
    let mut settings = state.db.get_settings();
    settings.audio_capture_mode = mode;
    let _ = state.db.save_settings(&settings);
    if let Ok(mut rt) = state.runtime.lock() {
        rt.snapshot.audio_capture_active = label.clone();
    }
    let snap = state.snapshot();
    state.broadcast_playback(&snap);
    label
}

fn make_throttled_scan_progress(
    app: AppHandle,
) -> impl Fn(usize, usize, &str) + Send + Sync {
    let last_emit = std::sync::Mutex::new(None::<std::time::Instant>);
    move |scanned: usize, total: usize, file: &str| {
        let should_emit = scanned <= 1
            || scanned >= total
            || last_emit
                .lock()
                .ok()
                .map(|mut guard| {
                    let now = std::time::Instant::now();
                    if guard.is_none_or(|prev| now.duration_since(prev) >= Duration::from_millis(60))
                    {
                        *guard = Some(now);
                        true
                    } else {
                        false
                    }
                })
                .unwrap_or(false);
        if should_emit {
            let _ = app.emit(
                "synapse://scan-progress",
                serde_json::json!({
                    "scanned": scanned,
                    "total": total,
                    "currentFile": file
                }),
            );
        }
    }
}

#[tauri::command]
pub async fn add_local_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<ScanReport, String> {
    state.db.add_local_folder(&path)?;
    let db = Arc::clone(&state.db);
    let report = tokio::task::spawn_blocking(move || {
        let cb = make_throttled_scan_progress(app);
        local::scan_folder(&db, std::path::Path::new(&path), Some(&cb))
    })
    .await
    .map_err(|e| e.to_string())??;
    state.emit_provider_status().await;
    Ok(report)
}

#[tauri::command]
pub async fn remove_local_folder(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<(), String> {
    state.db.remove_local_folder(&path)?;
    state.emit_provider_status().await;
    Ok(())
}

#[tauri::command]
pub async fn rescan_local_library(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<ScanReport, String> {
    let db = Arc::clone(&state.db);
    let report = tokio::task::spawn_blocking(move || {
        let cb = make_throttled_scan_progress(app);
        local::rescan_library(&db, Some(&cb))
    })
    .await
    .map_err(|e| e.to_string())??;
    state.emit_provider_status().await;
    Ok(report)
}

#[tauri::command]
pub fn get_local_albums(state: State<'_, Arc<AppState>>) -> Vec<AlbumSummary> {
    state.db.get_local_albums()
}

#[tauri::command]
pub fn get_local_tracks(state: State<'_, Arc<AppState>>) -> Vec<Track> {
    state.db.get_local_tracks()
}

#[tauri::command]
pub async fn import_local_paths(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    play_first: bool,
) -> Result<LocalImportReport, String> {
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    let mut seen_dirs: std::collections::HashSet<String> = std::collections::HashSet::new();

    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = std::path::Path::new(trimmed);
        if p.is_dir() {
            let norm = trimmed
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_ascii_lowercase();
            if seen_dirs.insert(norm) {
                dirs.push(trimmed.to_string());
            }
        } else if p.is_file() && local::is_supported_audio_file(p) {
            files.push(p.to_path_buf());
        }
    }

    let mut folders_added: Vec<String> = Vec::new();
    let mut imported_tracks: Vec<Track> = Vec::new();
    let mut seen_track_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut album_ids: std::collections::HashSet<String> = std::collections::HashSet::new();

    for dir_str in dirs {
        state.db.add_local_folder(&dir_str)?;
        folders_added.push(dir_str.clone());
        let db = Arc::clone(&state.db);
        let app_clone = app.clone();
        let dir_for_scan = dir_str.clone();
        let (_report, scanned_tracks) = tokio::task::spawn_blocking(move || {
            let cb = make_throttled_scan_progress(app_clone);
            local::scan_folder_with_tracks(&db, std::path::Path::new(&dir_for_scan), Some(&cb))
        })
        .await
        .map_err(|e| format!("Local folder import task failed: {e}"))??;

        for track in scanned_tracks {
            if seen_track_ids.insert(track.id.clone()) {
                if let Some(ref aid) = track.album_id {
                    album_ids.insert(aid.clone());
                }
                imported_tracks.push(track);
            }
        }
    }

    if !files.is_empty() {
        let db = Arc::clone(&state.db);
        let (file_tracks, _file_albums) =
            tokio::task::spawn_blocking(move || local::import_files(&db, &files))
                .await
                .map_err(|e| format!("Local file import task failed: {e}"))??;

        for track in file_tracks {
            if seen_track_ids.insert(track.id.clone()) {
                if let Some(ref aid) = track.album_id {
                    album_ids.insert(aid.clone());
                }
                imported_tracks.push(track);
            }
        }
    }

    let tracks_added = imported_tracks.len();
    let albums_found = album_ids.len();

    if play_first && !imported_tracks.is_empty() {
        let first = imported_tracks[0].clone();
        if let Err(e) = state
            .play_track_inner(first, Some(imported_tracks.clone()), Some(0), 0)
            .await
        {
            warn!("Auto-play after local import failed: {e}");
        }
    }

    state.emit_provider_status().await;

    Ok(LocalImportReport {
        imported_tracks,
        folders_added,
        tracks_added,
        albums_found,
    })
}

#[tauri::command]
pub async fn pick_local_files(app: AppHandle) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let picked = app
            .dialog()
            .file()
            .set_title("Import Local Audio Files — SYNAPSE")
            .add_filter(
                "Audio Files",
                &["flac", "mp3", "wav", "ogg", "m4a", "aac", "aiff", "aif"],
            )
            .blocking_pick_files();

        let paths = picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|fp| fp.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        Ok(paths)
    })
    .await
    .map_err(|e| format!("File picker task failed: {e}"))?
}

#[tauri::command]
pub fn detect_music_folders(state: State<'_, Arc<AppState>>) -> Vec<DetectedMusicFolder> {
    let existing = state.db.get_local_folders();
    local::detect_default_music_folders(&existing)
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let target = std::path::Path::new(&path);
    if !target.exists() {
        return Err(format!("Path does not exist on disk: {path}"));
    }

    #[cfg(target_os = "windows")]
    {
        let normalized = target.to_string_lossy().replace('/', "\\");
        let mut cmd = std::process::Command::new("explorer.exe");
        if target.is_file() {
            cmd.arg("/select,").arg(&normalized);
        } else {
            cmd.arg(&normalized);
        }
        cmd.spawn()
            .map_err(|e| format!("Failed to launch Explorer: {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        // Absolute path: a Finder/Dock-launched app gets a minimal PATH.
        let mut cmd = std::process::Command::new("/usr/bin/open");
        if target.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(target);
        cmd.spawn()
            .map_err(|e| format!("Failed to launch Finder: {e}"))?;
        Ok(())
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = if target.is_file() {
            target.parent().unwrap_or(target)
        } else {
            target
        };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {e}"))?;
        Ok(())
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAlbumOutcome {
    pub saved: bool,
    /// The album record that was saved or removed. For Discover (catalog) albums this is
    /// the matched Spotify album when Spotify is connected.
    pub album: AlbumSummary,
}

#[tauri::command]
pub async fn toggle_save_album(
    state: State<'_, Arc<AppState>>,
    album: AlbumSummary,
) -> Result<SaveAlbumOutcome, String> {
    let db = &state.db;

    // Unsave: the card may be a catalog album that was saved as its Spotify match.
    if let Some(target_id) = db.album_aliases().get(&album.id).cloned() {
        if db.is_album_saved(&target_id) {
            let removed = db
                .get_saved_album(&target_id)
                .unwrap_or_else(|| AlbumSummary { id: target_id.clone(), ..album.clone() });
            db.toggle_save_album(&removed)?;
            return Ok(SaveAlbumOutcome { saved: false, album: removed });
        }
    }
    if db.is_album_saved(&album.id) {
        let saved = db.toggle_save_album(&album)?;
        return Ok(SaveAlbumOutcome { saved, album });
    }

    // Save: catalog albums become their Spotify album whenever there's a match.
    if is_catalog_provider(&album.provider) {
        if let Some(mut sp_album) = match_spotify_album(&state, &album).await {
            db.save_album_if_absent(&sp_album)?;
            db.set_album_alias(&album.id, &sp_album.id)?;
            sp_album.is_saved = true;
            return Ok(SaveAlbumOutcome { saved: true, album: sp_album });
        }
    }
    let saved = db.toggle_save_album(&album)?;
    Ok(SaveAlbumOutcome { saved, album })
}

/// Whether Synapse reports finished Spotify plays to the account's listening history.
#[tauri::command]
pub fn get_spotify_report_plays(state: State<'_, Arc<AppState>>) -> bool {
    state.db.get_kv(KV_SPOTIFY_REPORT_PLAYS).as_deref() != Some("0")
}

#[tauri::command]
pub fn set_spotify_report_plays(state: State<'_, Arc<AppState>>, enabled: bool) -> Result<(), String> {
    state
        .db
        .set_kv(KV_SPOTIFY_REPORT_PLAYS, if enabled { "1" } else { "0" })
}

#[tauri::command]
pub fn get_saved_album_alias_ids(state: State<'_, Arc<AppState>>) -> Vec<String> {
    state.db.saved_alias_ids()
}

fn is_catalog_provider(provider: &ProviderKind) -> bool {
    matches!(provider, ProviderKind::Deezer | ProviderKind::Musicbrainz)
}

fn album_match_key(s: &str) -> String {
    let lower = s.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut depth = 0usize;
    for ch in lower.chars() {
        match ch {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 && (ch.is_alphanumeric() || ch.is_whitespace()) => out.push(ch),
            _ => {}
        }
    }
    let joined = out.split_whitespace().collect::<Vec<_>>().join(" ");
    joined
        .trim_end_matches(" deluxe edition")
        .trim_end_matches(" deluxe")
        .trim_end_matches(" remastered")
        .trim_end_matches(" ep")
        .trim()
        .to_string()
}

/// Finds the Spotify album for a catalog album by searching Spotify for "artist title".
pub(crate) async fn match_spotify_album(state: &AppState, album: &AlbumSummary) -> Option<AlbumSummary> {
    if !state.providers.spotify.is_connected_fast() {
        return None;
    }
    let query = format!("{} {}", album.artist_name, album.title);
    let results = match state.providers.spotify.pathfinder_search(&query, 12).await {
        Ok(r) => r,
        Err(e) => {
            warn!("Spotify album match search failed: {e}");
            return None;
        }
    };
    pick_spotify_album(&results.albums, album)
}

pub(crate) fn pick_spotify_album(candidates: &[AlbumSummary], album: &AlbumSummary) -> Option<AlbumSummary> {
    let want_title = album_match_key(&album.title);
    let want_raw = album.title.trim().to_lowercase();
    let want_artist = album_match_key(&album.artist_name);
    if want_title.is_empty() {
        return None;
    }
    let mut best: Option<(i32, &AlbumSummary)> = None;
    for cand in candidates.iter().filter(|c| c.provider == ProviderKind::Spotify) {
        let cand_title = album_match_key(&cand.title);
        let cand_artist = album_match_key(&cand.artist_name);
        let artist_ok = !want_artist.is_empty()
            && (cand_artist == want_artist
                || cand_artist.contains(&want_artist)
                || want_artist.contains(&cand_artist));
        if !artist_ok || cand_title != want_title {
            continue;
        }
        let mut score = 100;
        if cand.title.trim().to_lowercase() == want_raw {
            score += 20; // same edition wording
        }
        if let (Some(a), Some(b)) = (album.track_count, cand.track_count) {
            score -= (a as i32 - b as i32).abs().min(20) * 2;
        }
        if let (Some(a), Some(b)) = (album.release_year, cand.release_year) {
            score -= (a - b).abs().min(10);
        }
        if best.map(|(s, _)| score > s).unwrap_or(true) {
            best = Some((score, cand));
        }
    }
    best.map(|(_, c)| c.clone())
}

/// Re-files catalog albums that were saved before Spotify was connected as their Spotify albums.
pub(crate) async fn convert_saved_catalog_albums(state: &AppState) -> usize {
    let catalog: Vec<AlbumSummary> = state
        .db
        .get_saved_albums()
        .into_iter()
        .filter(|a| is_catalog_provider(&a.provider))
        .collect();
    let mut converted = 0;
    for album in catalog {
        if let Some(sp) = match_spotify_album(state, &album).await {
            if state.db.save_album_if_absent(&sp).is_ok() && state.db.set_album_alias(&album.id, &sp.id).is_ok() {
                if state.db.is_album_saved(&album.id) {
                    let _ = state.db.toggle_save_album(&album);
                }
                converted += 1;
            }
        }
    }
    converted
}

#[tauri::command]
pub fn get_saved_albums(state: State<'_, Arc<AppState>>) -> Vec<AlbumSummary> {
    state.db.get_saved_albums()
}

#[tauri::command]
pub fn toggle_favorite_track(
    state: State<'_, Arc<AppState>>,
    track: Track,
) -> Result<bool, String> {
    state.db.toggle_favorite_track(&track)
}

#[tauri::command]
pub fn get_favorite_tracks(state: State<'_, Arc<AppState>>) -> Vec<Track> {
    state.db.get_favorite_tracks()
}

#[tauri::command]
pub fn get_playlists(state: State<'_, Arc<AppState>>) -> Vec<Playlist> {
    state.db.get_playlists()
}

#[tauri::command]
pub async fn create_playlist(
    state: State<'_, Arc<AppState>>,
    name: String,
    description: Option<String>,
) -> Result<Playlist, String> {
    if state.providers.spotify.is_connected_fast() {
        match state
            .providers
            .spotify
            .create_spotify_playlist(&name, description.as_deref())
            .await
        {
            Ok(pl) => {
                state.db.upsert_synced_playlist(&pl, &[])?;
                return state.db.get_playlist_detail(&pl.id);
            }
            Err(e) => {
                warn!("Spotify playlist creation failed, falling back to local playlist: {e}");
            }
        }
    }
    state.db.create_playlist(&name, description)
}

#[tauri::command]
pub async fn rename_playlist(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
    name: String,
    description: Option<String>,
) -> Result<Playlist, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Playlist name cannot be empty".to_string());
    }
    if playlist_id.starts_with("spotify:playlist:") && state.providers.spotify.is_connected_fast() {
        state
            .providers
            .spotify
            .rename_spotify_playlist(&playlist_id, trimmed, description.as_deref())
            .await
            .map_err(|e| format!("Could not update Spotify playlist: {e}"))?;
    }
    state.db.rename_playlist(&playlist_id, trimmed, description)
}

#[tauri::command]
pub async fn delete_playlist(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
) -> Result<(), String> {
    if playlist_id.starts_with("spotify:playlist:") && state.providers.spotify.is_connected_fast() {
        if let Err(e) = state
            .providers
            .spotify
            .delete_spotify_playlist(&playlist_id)
            .await
        {
            warn!("Spotify playlist delete warning for '{playlist_id}': {e}");
        }
    }
    state.db.delete_playlist(&playlist_id)
}

#[tauri::command]
pub async fn add_track_to_playlist(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
    mut track: Track,
) -> Result<Playlist, String> {
    if playlist_id.starts_with("spotify:playlist:") && state.providers.spotify.is_connected_fast() {
        let sp_uri = if track.id.starts_with("spotify:track:") {
            Some(track.id.clone())
        } else {
            track
                .stream_uri
                .as_ref()
                .filter(|u| u.starts_with("spotify:track:"))
                .cloned()
        };
        let resolved_uri = match sp_uri {
            Some(u) => Some(u),
            None => {
                let looked_up = state
                    .providers
                    .spotify
                    .resolve_track_uri_with_db(&state.db, &track.artist_name, &track.title)
                    .await;
                match looked_up {
                    Ok(found) => found,
                    // A file on disk can always go in the playlist, even when Spotify can't be asked.
                    Err(e) if track.provider == ProviderKind::Local => {
                        warn!("Spotify lookup failed for local track '{}': {e}", track.title);
                        None
                    }
                    Err(e) => return Err(e),
                }
            }
        };
        match resolved_uri {
            Some(uri) => {
                state
                    .providers
                    .spotify
                    .add_track_to_spotify_playlist(&playlist_id, &uri)
                    .await
                    .map_err(|e| format!("Could not update Spotify playlist: {e}"))?;
                if !track
                    .stream_uri
                    .as_deref()
                    .unwrap_or("")
                    .starts_with("spotify:track:")
                {
                    track.stream_uri = Some(uri);
                }
            }
            // Not on Spotify (most often a local file): the entry lives in Synapse's copy of the
            // playlist only, and `upsert_synced_playlist` carries it across Spotify refreshes.
            None => info!(
                "'{}' by '{}' has no Spotify match; keeping it in '{playlist_id}' inside Synapse only",
                track.title, track.artist_name
            ),
        }
    }
    state.db.add_track_to_playlist(&playlist_id, &track)
}

#[tauri::command]
pub async fn remove_track_from_playlist(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
    track_id: String,
) -> Result<Playlist, String> {
    if playlist_id.starts_with("spotify:playlist:") && state.providers.spotify.is_connected_fast() {
        let sp_uri = if track_id.starts_with("spotify:track:") {
            Some(track_id.clone())
        } else {
            state
                .db
                .get_playlist_track(&playlist_id, &track_id)
                .and_then(|t| {
                    if t.id.starts_with("spotify:track:") {
                        Some(t.id)
                    } else {
                        t.stream_uri.filter(|u| u.starts_with("spotify:track:"))
                    }
                })
        };
        if let Some(uri) = sp_uri {
            state
                .providers
                .spotify
                .remove_track_from_spotify_playlist(&playlist_id, &uri)
                .await
                .map_err(|e| format!("Could not update Spotify playlist: {e}"))?;
        }
    }
    state.db.remove_track_from_playlist(&playlist_id, &track_id)
}

#[tauri::command]
pub async fn refresh_playlist(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
) -> Result<Playlist, String> {
    if playlist_id.starts_with("spotify:playlist:") && state.providers.spotify.is_connected_fast() {
        let fresh = state
            .providers
            .spotify
            .get_playlist_via_librespot(&playlist_id)
            .await?;
        let tracks = fresh.tracks.clone().unwrap_or_default();
        state.db.upsert_synced_playlist(&fresh, &tracks)?;
        return state.db.get_playlist_detail(&playlist_id);
    }
    state.db.get_playlist_detail(&playlist_id)
}

#[tauri::command]
pub async fn get_playlist_detail(
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
    refresh: Option<bool>,
) -> Result<Playlist, String> {
    let force_refresh = refresh.unwrap_or(false);
    let existing = state.db.get_playlist_detail(&playlist_id).ok();

    let should_refresh_spotify = playlist_id.starts_with("spotify:playlist:")
        && state.providers.spotify.is_connected_fast()
        && (force_refresh
            || existing.is_none()
            || existing.as_ref().map(|p| p.track_count == 0).unwrap_or(false));

    if should_refresh_spotify {
        match state
            .providers
            .spotify
            .get_playlist_via_librespot(&playlist_id)
            .await
        {
            Ok(fresh) => {
                if existing.is_some() {
                    let tracks = fresh.tracks.clone().unwrap_or_default();
                    let _ = state.db.upsert_synced_playlist(&fresh, &tracks);
                    if let Ok(stored) = state.db.get_playlist_detail(&playlist_id) {
                        return Ok(stored);
                    }
                }
                return Ok(fresh);
            }
            Err(e) => {
                warn!("Spotify playlist refresh failed for '{playlist_id}': {e}");
                if let Some(pl) = existing {
                    return Ok(pl);
                }
                return Err(e);
            }
        }
    }

    if let Some(pl) = existing {
        return Ok(pl);
    }
    if playlist_id.starts_with("spotify:playlist:") {
        return state
            .providers
            .spotify
            .get_playlist_via_librespot(&playlist_id)
            .await;
    }
    state.db.get_playlist_detail(&playlist_id)
}

#[tauri::command]
pub fn get_listening_history(
    state: State<'_, Arc<AppState>>,
    limit: Option<usize>,
) -> Vec<HistoryEntry> {
    state.db.get_history(limit.unwrap_or(100))
}

#[tauri::command]
pub async fn get_lyrics(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    track: Track,
) -> Result<LyricsDocument, String> {
    let doc = state.integrations.get_lyrics(&track).await;
    // Non-blocking, serialized, cancellable background alignment for online-fetched local lyrics
    state
        .integrations
        .schedule_local_lyrics_alignment(track, doc.clone(), move |aligned| {
            let _ = app.emit("synapse://lyrics-updated", &aligned);
        });
    Ok(doc)
}

/// Machine-translates lyric lines into `target` (e.g. "en"), cached per track.
#[tauri::command]
pub async fn translate_lyrics(
    state: State<'_, Arc<AppState>>,
    track_id: String,
    lines: Vec<String>,
    target: String,
) -> Result<crate::integrations::lyric_translate::LyricTranslation, String> {
    crate::integrations::lyric_translate::translate_lines(
        &state.db,
        &state.integrations.http,
        &track_id,
        &lines,
        &target,
    )
    .await
}

#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> AppSettings {
    state.db.get_settings()
}

#[tauri::command]
pub async fn save_settings(
    state: State<'_, Arc<AppState>>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    state.db.save_settings(&settings)?;
    state.integrations.apply_settings(&settings);
    state.audio.set_volume(settings.volume * state.sleep_gain());
    state.gapless_refresh();
    state.emit_provider_status().await;
    Ok(settings)
}

#[tauri::command]
pub async fn get_provider_status(
    state: State<'_, Arc<AppState>>,
) -> Result<ProviderStatus, String> {
    Ok(state.build_provider_status().await)
}

#[tauri::command]
pub async fn spotify_start_oauth(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let user = state.providers.spotify.start_oauth_pkce(&state.db).await?;
    state.inner().spawn_spotify_event_listener();
    state.emit_provider_status().await;
    state.inner().spawn_spotify_library_sync(true);
    Ok(user)
}

#[tauri::command]
pub async fn sync_spotify_library(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<SpotifySyncReport, String> {
    let report = state.providers.spotify.sync_library(&state.db).await?;
    let _ = app.emit("synapse://library-updated", &report);
    state.emit_provider_status().await;
    state
        .inner()
        .spawn_saved_album_prewarmer(Duration::from_millis(500));
    Ok(report)
}

#[tauri::command]
pub async fn spotify_disconnect(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.providers.spotify.disconnect(&state.db).await?;
    state.emit_provider_status().await;
    Ok(())
}

#[tauri::command]
pub async fn netease_qr_init(state: State<'_, Arc<AppState>>) -> Result<NeteaseQrInit, String> {
    state.providers.netease.qr_init().await
}

#[tauri::command]
pub async fn netease_qr_poll(
    state: State<'_, Arc<AppState>>,
    key: String,
) -> Result<NeteaseQrPoll, String> {
    let res = state.providers.netease.qr_poll(&state.db, &key).await?;
    if res.code == 803 {
        state.emit_provider_status().await;
    }
    Ok(res)
}

#[tauri::command]
pub async fn netease_disconnect(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.providers.netease.disconnect(&state.db)?;
    state.emit_provider_status().await;
    Ok(())
}

#[tauri::command]
pub async fn lastfm_start_auth(
    state: State<'_, Arc<AppState>>,
    api_key: String,
    api_secret: String,
) -> Result<LastfmAuthInit, String> {
    let mut settings = state.db.get_settings();
    settings.lastfm_api_key = Some(api_key.clone());
    settings.lastfm_api_secret = Some(api_secret.clone());
    let _ = state.db.save_settings(&settings);
    state
        .integrations
        .lastfm
        .start_auth(api_key, api_secret)
        .await
}

#[tauri::command]
pub async fn lastfm_complete_auth(
    state: State<'_, Arc<AppState>>,
    token: String,
) -> Result<String, String> {
    let user = state
        .integrations
        .lastfm
        .complete_auth_with_stored_keys(&token)
        .await?;
    state.emit_provider_status().await;
    Ok(user)
}

fn emit_lastfm_auth(app: &AppHandle, status: &LastfmConnectStatus) {
    let _ = app.emit("synapse://lastfm-auth", status);
}

/// One-click Last.fm connect: gets a token, opens the approval page in the default browser,
/// then polls `auth.getSession` in the background until approved, expired, failed, cancelled
/// or timed out. Progress is emitted on `synapse://lastfm-auth`. Explicit `api_key`/`api_secret`
/// (the user's own Last.fm API account) override Synapse's built-in key.
#[tauri::command]
pub async fn lastfm_connect_browser(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    api_key: Option<String>,
    api_secret: Option<String>,
) -> Result<LastfmConnectStatus, String> {
    use crate::integrations::lastfm::{SessionPoll, AUTH_POLL_INTERVAL, AUTH_POLL_TIMEOUT};
    use tauri_plugin_opener::OpenerExt;

    let lastfm = Arc::clone(&state.integrations.lastfm);
    let (key, secret, own_key) = lastfm.resolve_connect_credentials(api_key, api_secret)?;

    let pending = match lastfm.begin_browser_auth(key, secret, own_key).await {
        Ok(p) => p,
        Err(e) => {
            emit_lastfm_auth(&app, &lastfm.connect_status());
            return Err(e);
        }
    };

    if let Err(e) = app.opener().open_url(pending.auth_url.as_str(), None::<&str>) {
        // The UI still offers "Open again", so keep waiting.
        warn!("Could not open the Last.fm approval page: {}", e);
    }

    let status = lastfm.connect_status();
    emit_lastfm_auth(&app, &status);

    let st = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let deadline = Instant::now() + AUTH_POLL_TIMEOUT;
        loop {
            tokio::time::sleep(AUTH_POLL_INTERVAL).await;
            if !lastfm.is_auth_current(pending.generation) {
                return; // cancelled or superseded by a newer attempt
            }
            match lastfm.poll_browser_auth(&pending).await {
                SessionPoll::Authorized(user) => {
                    emit_lastfm_auth(&app, &lastfm.connect_status());
                    st.emit_provider_status().await;
                    st.emit_toast("success", &format!("Last.fm connected as {}", user));
                    // Send anything queued while disconnected.
                    let _ = lastfm.flush_scrobbles().await;
                    st.emit_provider_status().await;
                    return;
                }
                SessionPoll::Pending => {
                    if Instant::now() >= deadline {
                        lastfm.fail_browser_auth(
                            pending.generation,
                            "Timed out waiting for approval on last.fm.".to_string(),
                        );
                        emit_lastfm_auth(&app, &lastfm.connect_status());
                        return;
                    }
                }
                SessionPoll::Failed(msg) => {
                    if lastfm.is_auth_current(pending.generation) {
                        lastfm.fail_browser_auth(pending.generation, msg);
                        emit_lastfm_auth(&app, &lastfm.connect_status());
                    }
                    return;
                }
            }
        }
    });

    Ok(status)
}

#[tauri::command]
pub async fn lastfm_cancel_connect(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<LastfmConnectStatus, String> {
    state.integrations.lastfm.cancel_browser_auth();
    let status = state.integrations.lastfm.connect_status();
    emit_lastfm_auth(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn lastfm_connect_status(
    state: State<'_, Arc<AppState>>,
) -> Result<LastfmConnectStatus, String> {
    Ok(state.integrations.lastfm.connect_status())
}

#[tauri::command]
pub async fn lastfm_disconnect(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.integrations.lastfm.disconnect();
    state.emit_provider_status().await;
    Ok(())
}

#[tauri::command]
pub async fn lastfm_flush_scrobbles(state: State<'_, Arc<AppState>>) -> Result<usize, String> {
    let flushed = state.integrations.lastfm.flush_scrobbles().await?;
    state.emit_provider_status().await;
    Ok(flushed)
}

#[tauri::command]
pub async fn discord_set_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<bool, String> {
    state.integrations.discord.set_enabled(enabled);
    let mut settings = state.db.get_settings();
    settings.discord_rpc_enabled = enabled;
    let _ = state.db.save_settings(&settings);
    state.emit_provider_status().await;
    Ok(enabled)
}

#[cfg(test)]
mod album_match_tests {
    use super::*;

    fn album(provider: &str, id: &str, title: &str, artist: &str, tracks: u32) -> AlbumSummary {
        serde_json::from_value(serde_json::json!({
            "id": id, "provider": provider, "providerId": id, "title": title,
            "artistName": artist, "releaseType": "album", "trackCount": tracks
        }))
        .unwrap()
    }

    #[test]
    fn picks_same_album_on_spotify_and_prefers_matching_edition() {
        let dz = album("deezer", "dz:1", "Modal Soul", "Nujabes", 14);
        let cands = vec![
            album("spotify", "sp:a", "Modal Soul (Deluxe)", "Nujabes", 20),
            album("spotify", "sp:b", "Modal Soul", "Nujabes", 14),
            album("spotify", "sp:c", "Metaphorical Music", "Nujabes", 15),
        ];
        assert_eq!(pick_spotify_album(&cands, &dz).map(|a| a.id), Some("sp:b".to_string()));
    }

    #[test]
    fn rejects_other_artists_and_titles() {
        let dz = album("deezer", "dz:1", "Modal Soul", "Nujabes", 14);
        let cands = vec![
            album("spotify", "sp:x", "Modal Soul", "Someone Else", 14),
            album("spotify", "sp:y", "Modal Soul Classics", "Nujabes", 14),
        ];
        assert!(pick_spotify_album(&cands, &dz).is_none());
    }
}
