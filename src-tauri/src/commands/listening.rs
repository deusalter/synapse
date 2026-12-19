use super::*;
use crate::db::Listen;
use serde::Serialize;

pub(super) struct Activity {
    private: AtomicBool,
    current: Mutex<Option<Pass>>,
    timer: AtomicU64,
}

struct Pass {
    id: String,
    listen: Listen,
    tick: Option<Instant>,
}

impl Pass {
    fn sample(&mut self, position: u64, playing: bool, now: Instant) {
        // Count only real playing time between heartbeats, never timeline jumps or sleep.
        if let Some(last) = self.tick {
            self.listen.played_ms +=
                now.saturating_duration_since(last).as_millis().min(500) as u64;
        }
        self.tick = playing.then_some(now);
        self.listen.position_ms = position;
    }
}

fn completed(listened: u64, duration: u64, ended: bool) -> bool {
    duration > 0 && (listened >= duration - duration / 10 || (ended && listened >= duration / 2))
}

fn gain(remaining: u64) -> f32 {
    (remaining as f32 / 30_000.0).clamp(0.0, 1.0)
}

fn millis() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

impl Activity {
    pub(super) fn new(db: &Database) -> Self {
        Self {
            private: AtomicBool::new(db.get_kv("private_listening").as_deref() == Some("1")),
            current: Mutex::new(None),
            timer: AtomicU64::new(0),
        }
    }

    pub(super) fn snapshot_pass(&self) -> Option<(String, Listen)> {
        self.current
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|p| (p.id.clone(), p.listen.clone())))
    }
}

impl AppState {
    pub(crate) fn is_private(&self) -> bool {
        self.activity.private.load(Ordering::Acquire)
    }

    pub(super) fn observe_pass(&self, snap: &PlaybackSnapshot) {
        let Ok(mut guard) = self.activity.current.lock() else {
            return;
        };
        if self.is_private() {
            return;
        }
        let Some(track) = snap.current_track.as_ref() else {
            return;
        };
        if track.is_preview_only || snap.playback_path.is_none() {
            return;
        }
        let active = snap.is_playing && !snap.is_buffering && snap.error.is_none();
        if active && guard.is_none() {
            *guard = Some(Pass {
                id: uuid::Uuid::new_v4().to_string(),
                listen: Listen {
                    track: track.clone(),
                    started_at: chrono::Utc::now().timestamp_millis(),
                    played_ms: 0,
                    position_ms: snap.position_ms,
                    completed: false,
                },
                tick: None,
            });
        }
        if let Some(pass) = guard.as_mut().filter(|p| p.listen.track.id == track.id) {
            pass.sample(snap.position_ms, active, Instant::now());
        }
    }

    pub(super) fn checkpoint_pass(&self, finish: bool, ended: bool) {
        let Ok(mut guard) = self.activity.current.lock() else {
            return;
        };
        let Some(pass) = guard.as_mut() else { return };
        let listen = &mut pass.listen;
        if finish {
            listen.completed = completed(listen.played_ms, listen.track.duration_ms, ended);
            if ended {
                listen.position_ms = listen.track.duration_ms;
            }
        }
        if let Err(e) = self.db.checkpoint_listen(&pass.id, listen) {
            warn!("Listening history save failed: {e}");
        }
        if finish {
            *guard = None;
        }
    }

    pub(super) fn note_error(&self, reason: &str) {
        if self.is_private() {
            return;
        }
        // Only persist allowlisted explanations. Decoder and HTTP errors can contain
        // local paths, signed URLs or raw response bodies.
        let text = error_advice(reason);
        let mut records = errors(&self.db);
        records.insert(0, (millis(), text.into()));
        records.truncate(40);
        let _ = self
            .db
            .set_kv("playback_errors", &serde_json::json!(records).to_string());
    }

    pub(super) fn sleep_gain(&self) -> f32 {
        match self.activity.timer.load(Ordering::Acquire) {
            0 => 1.0,
            until => gain(until.saturating_sub(millis())),
        }
    }

    async fn apply_gain(&self) {
        let (volume, muted) = match self.runtime.lock() {
            Ok(rt) => (rt.snapshot.volume, rt.snapshot.muted),
            Err(_) => return,
        };
        let volume = volume * self.sleep_gain();
        self.audio.set_volume(volume);
        let _ = self
            .providers
            .spotify
            .set_volume(if muted { 0.0 } else { volume })
            .await;
    }
}

fn error_advice(reason: &str) -> &'static str {
    let lower = reason.to_ascii_lowercase();
    if lower.contains("output") || lower.contains("device") {
        "Audio output unavailable. Reconnect the device or select another output."
    } else if lower.contains("preview") {
        "Preview unavailable. Try a different listing."
    } else if lower.contains("search") {
        "Spotify search failed. Test the connection in Settings."
    } else if lower.contains("matching") {
        "No matching full recording. Choose another edition or check the local library."
    } else if lower.contains("spotify") {
        "Spotify stream unavailable. Test the connection and check this edition."
    } else if lower.contains("netease") {
        "NetEase stream unavailable. Check sign-in and regional availability."
    } else if lower.contains("file") || lower.contains("decode") {
        "File unreadable. Check its format and folder, then rescan."
    } else {
        "Playback failed. Check the source, network and output device."
    }
}

fn errors(db: &Database) -> Vec<(u64, String)> {
    db.get_kv("playback_errors")
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn listening_history(state: State<'_, Arc<AppState>>) -> Result<Vec<Listen>, String> {
    let state = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        state.checkpoint_pass(false, false);
        state.db.measured_history()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn set_private_listening(state: State<'_, Arc<AppState>>, enabled: bool) -> Result<(), String> {
    if enabled == state.is_private() {
        return Ok(());
    }
    if !enabled {
        // Previous and Undo may contain tracks heard only during private listening.
        // Restore the public history before permitting the first session write.
        let history = state.db.load_session().unwrap_or_default().queue_history;
        if let Ok(mut rt) = state.runtime.lock() {
            rt.snapshot.queue_history = history;
            rt.queue_undo.clear();
            rt.snapshot.queue_undo_depth = 0;
        }
    } else {
        state.flush_session();
    }
    state
        .db
        .set_kv("private_listening", if enabled { "1" } else { "0" })?;
    state.activity.private.store(enabled, Ordering::Release);
    if enabled {
        state.checkpoint_pass(true, false);
        if let Ok(mut listen) = state.spotify_listen.lock() {
            *listen = None;
        }
        state.integrations.discord.clear_presence();
        state.integrations.lastfm.reset_playback();
        if let Ok(guard) = state.integrations.smtc.read() {
            if let Some(smtc) = guard.as_ref() {
                smtc.clear();
            }
        }
    } else {
        state.broadcast_playback(&state.snapshot());
    }
    Ok(())
}

#[tauri::command]
pub async fn sleep_timer(state: State<'_, Arc<AppState>>, minutes: u32) -> Result<u64, String> {
    if minutes > 720 {
        return Err("Choose at most 12 hours.".into());
    }
    let until = if minutes == 0 {
        0
    } else {
        millis() + minutes as u64 * 60_000
    };
    state.activity.timer.store(until, Ordering::Release);
    state.apply_gain().await;
    if until != 0 {
        let st = Arc::clone(state.inner());
        tauri::async_runtime::spawn(async move {
            while st.activity.timer.load(Ordering::Acquire) == until {
                let remaining = until.saturating_sub(millis());
                if remaining == 0 {
                    if st
                        .activity
                        .timer
                        .compare_exchange(until, 0, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                    {
                        let snap = st.snapshot();
                        if snap.is_playing {
                            st.pause_playback().await;
                        } else if snap.is_buffering {
                            let generation = st.play_gen.fetch_add(1, Ordering::SeqCst) + 1;
                            st.stop_audio_if_current(generation).await;
                            if !st.is_play_gen_stale(generation) {
                                let _ = st.providers.spotify.stop().await;
                                if let Ok(mut rt) = st.runtime.lock() {
                                    rt.snapshot.is_buffering = false;
                                    rt.snapshot.is_playing = false;
                                    rt.backend = ActiveBackend::None;
                                }
                                st.broadcast_playback(&st.snapshot());
                            }
                        }
                        st.apply_gain().await;
                        st.emit_toast("info", "Sleep timer finished");
                    }
                    break;
                }
                if remaining <= 30_000 {
                    st.apply_gain().await;
                }
                tokio::time::sleep(Duration::from_millis(if remaining > 30_000 {
                    1000
                } else {
                    200
                }))
                .await;
            }
        });
    }
    Ok(until)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    private: bool,
    sleep_until: u64,
    errors: Vec<(u64, String)>,
    local_tracks: usize,
    folders: Vec<(String, bool)>,
    output: Option<String>,
    spotify: bool,
}

#[tauri::command]
pub async fn desktop_status(state: State<'_, Arc<AppState>>) -> Result<DesktopStatus, String> {
    let st = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        let folders = st
            .db
            .get_local_folders()
            .into_iter()
            .map(|p| {
                let exists = std::path::Path::new(&p).is_dir();
                (p, exists)
            })
            .collect();
        DesktopStatus {
            private: st.is_private(),
            sleep_until: st.activity.timer.load(Ordering::Acquire),
            errors: errors(&st.db),
            local_tracks: st.db.local_counts().0,
            folders,
            output: st
                .snapshot()
                .playback_path
                .and_then(|path| path.output_device)
                .or_else(|| {
                    cpal::traits::HostTrait::default_output_device(&cpal::default_host())
                        .and_then(|device| cpal::traits::DeviceTrait::name(&device).ok())
                }),
            spotify: st.providers.spotify.is_connected_fast(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_playback_errors(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.db.delete_kv("playback_errors")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seeks_are_not_whole_listens() {
        assert!(!completed(1000, 180000, true));
        assert!(completed(179000, 180000, true));
        assert!(!completed(5000, 0, false));
        assert!(!completed(80000, 180000, false));
    }
    #[test]
    fn fade_is_bounded() {
        assert_eq!(gain(32_000), 1.);
        assert_eq!(gain(15_000), 0.5);
        assert_eq!(gain(0), 0.);
    }
    #[test]
    fn log_drops_raw_error_details() {
        assert!(!error_advice("Spotify error https://example.com?token=secret").contains("secret"));
    }
}
