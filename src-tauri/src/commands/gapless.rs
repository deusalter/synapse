//! Queue side of gapless local playback.
//!
//! While a local file plays on the decoder, the planner resolves the queue's next
//! entry (`queue[queue_index + 1]`, the same entry under repeat-one, entry 0 under
//! repeat-all at the end) to a local file and primes it in the decoder. When the
//! decoder reports the handoff, the planner moves `queue_index`, current track,
//! duration and playback path to the next track in one step.
//!
//! Every plan records the play generation and a fingerprint of the queue. Any change
//! (a new play, skip, queue edit, shuffle or repeat change) invalidates it, and a
//! handoff that arrives for a plan that is no longer valid is treated as a natural
//! track end, so the correct next track plays instead of the stale one.
use super::*;
use crate::audio::gapless::PrimedInfo;
use crate::models::{PlaybackPath, PlaybackSource};
use crate::providers::playback::local_first;
use std::collections::hash_map::DefaultHasher;
use std::collections::VecDeque;
use std::hash::{Hash, Hasher};

const GAPLESS_REASON: &str = "Continued without a gap from your local library.";
const RECENT_TOKENS: usize = 16;

#[derive(Clone)]
struct Plan {
    token: u64,
    gen: u64,
    fingerprint: u64,
    next_index: usize,
    /// Queue entry as the user sees it.
    track: Track,
    /// Local recording that will actually play.
    local: Track,
    info: Option<PrimedInfo>,
}

#[derive(Default)]
pub(super) struct GaplessPlanner {
    last_token: AtomicU64,
    plan: Mutex<Option<Plan>>,
    /// Play generation each recent token was armed under, so a handoff for an
    /// invalidated plan can still be told apart from one of an older session.
    recent: Mutex<VecDeque<(u64, u64)>>,
}

impl GaplessPlanner {
    fn remember(&self, token: u64, gen: u64) {
        if let Ok(mut r) = self.recent.lock() {
            if r.len() >= RECENT_TOKENS {
                r.pop_front();
            }
            r.push_back((token, gen));
        }
    }

    fn gen_of(&self, token: u64) -> Option<u64> {
        self.recent
            .lock()
            .ok()?
            .iter()
            .find(|(t, _)| *t == token)
            .map(|(_, g)| *g)
    }
}

/// Identity of everything that decides which entry plays next.
fn queue_fingerprint(snap: &PlaybackSnapshot) -> u64 {
    let mut h = DefaultHasher::new();
    snap.queue_index.hash(&mut h);
    snap.shuffle.hash(&mut h);
    (snap.repeat_mode as u8).hash(&mut h);
    snap.queue.len().hash(&mut h);
    for t in &snap.queue {
        t.id.hash(&mut h);
    }
    h.finish()
}

/// The entry that plays after the current one ends naturally.
fn next_index(snap: &PlaybackSnapshot) -> Option<usize> {
    let len = snap.queue.len();
    let idx = snap.queue_index;
    if idx >= len {
        return None;
    }
    match snap.repeat_mode {
        RepeatMode::One => Some(idx),
        _ if idx + 1 < len => Some(idx + 1),
        // A new shuffled pass has no predetermined first track.
        RepeatMode::All if !snap.shuffle => Some(0),
        _ => None,
    }
}

/// A full local recording is playing and the queue agrees about what it is.
fn current_is_gapless_source(snap: &PlaybackSnapshot) -> bool {
    let Some(current) = snap.current_track.as_ref() else {
        return false;
    };
    !snap.is_buffering
        && snap.error.is_none()
        && !current.is_preview_only
        && snap
            .playback_path
            .as_ref()
            .is_some_and(|p| p.source == PlaybackSource::Local)
        && snap
            .queue
            .get(snap.queue_index)
            .is_some_and(|q| q.id == current.id)
}

/// Mirrors `start_local_recording`: what the snapshot shows once `local` is audible.
fn handed_off_track(mut track: Track, local: &Track, info: Option<PrimedInfo>) -> Track {
    let primed_ms = info.map(|i| i.duration_ms).unwrap_or(0);
    track.duration_ms = if primed_ms > 0 {
        primed_ms
    } else {
        local.duration_ms
    };
    track.format.clone_from(&local.format);
    track.bitrate_kbps = local.bitrate_kbps;
    track.is_preview_only = false;
    if is_catalog_provider(&track.provider) {
        track.stream_uri = None;
    }
    if track.public_artwork_url.is_none() {
        if let Some(art) = track.artwork_url.as_ref() {
            if art.starts_with("https://") && !art.contains("synapse.localhost") {
                track.public_artwork_url = Some(art.clone());
            }
        }
    }
    track
}

impl AppState {
    /// Hook: the next entry may have changed. Drops anything primed and primes again.
    pub(super) fn gapless_refresh(&self) {
        self.gapless_invalidate();
        self.spawn_gapless_prime();
    }

    /// Hook: drops the plan and the primed file without priming again.
    pub(super) fn gapless_invalidate(&self) {
        if let Ok(mut plan) = self.gapless.plan.lock() {
            *plan = None;
            self.audio.clear_gapless();
        }
    }

    fn spawn_gapless_prime(&self) {
        let Some(st) = self.self_weak.get().and_then(|w| w.upgrade()) else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            st.prime_gapless_next().await;
        });
    }

    async fn prime_gapless_next(&self) {
        let (gen, fingerprint, next_idx, next) = {
            let Ok(rt) = self.runtime.lock() else { return };
            if rt.backend != ActiveBackend::Decoder || !current_is_gapless_source(&rt.snapshot) {
                return;
            }
            let Some(i) = next_index(&rt.snapshot) else {
                return;
            };
            (
                self.play_gen.load(Ordering::Acquire),
                queue_fingerprint(&rt.snapshot),
                i,
                rt.snapshot.queue[i].clone(),
            )
        };

        // Resolve the entry to a local file the way `start_source` would pick it.
        let local = match next.provider {
            ProviderKind::Local => Some(next.clone()),
            ProviderKind::Deezer | ProviderKind::Musicbrainz => {
                let preference = self.db.get_settings().playback_preference;
                playback::local_match(&self.db, &next)
                    .await
                    .filter(|t| local_first(&preference, t))
            }
            _ => None,
        };
        let Some(local) = local else { return };
        let Some(path) = local.stream_uri.clone().filter(|p| !p.trim().is_empty()) else {
            return;
        };

        let token = self.gapless.last_token.fetch_add(1, Ordering::AcqRel) + 1;
        // Register and arm while holding the runtime lock, so a queue edit (which
        // takes this lock first and invalidates after) can never leave a stale arm.
        {
            let Ok(rt) = self.runtime.lock() else { return };
            if self.is_play_gen_stale(gen)
                || rt.backend != ActiveBackend::Decoder
                || queue_fingerprint(&rt.snapshot) != fingerprint
            {
                return;
            }
            let Ok(mut plan) = self.gapless.plan.lock() else {
                return;
            };
            if !self.audio.arm_gapless(token) {
                return;
            }
            self.gapless.remember(token, gen);
            *plan = Some(Plan {
                token,
                gen,
                fingerprint,
                next_index: next_idx,
                track: next,
                local,
                info: None,
            });
        }

        let audio = Arc::clone(&self.audio);
        let primed = tokio::task::spawn_blocking(move || audio.prime_gapless(&path, token))
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
        if let Ok(mut plan) = self.gapless.plan.lock() {
            if plan.as_ref().is_some_and(|p| p.token == token) {
                match primed {
                    Ok(Some(info)) => {
                        if let Some(p) = plan.as_mut() {
                            p.info = Some(info);
                        }
                    }
                    Ok(None) => *plan = None,
                    Err(e) => {
                        warn!("Gapless prime failed, next track will start normally: {e}");
                        *plan = None;
                    }
                }
            }
        }
    }

    /// Hook for seeking: once the decoder has switched files but the old file's tail is
    /// still playing, the old file can no longer be sought. Reopen it at the target.
    pub(super) async fn gapless_seek_guard(
        &self,
        position_ms: u64,
    ) -> Option<Result<PlaybackSnapshot, String>> {
        let current = {
            let rt = self.runtime.lock().ok()?;
            if rt.backend != ActiveBackend::Decoder {
                return None;
            }
            rt.snapshot.current_track.clone()?
        };
        if !self.audio.gapless_pending() {
            return None;
        }
        Some(self.start_playing_resolved_at(current, position_ms).await)
    }

    /// Hook for the decoder's handoff callback. Returns the track that is now audible
    /// when the queue advanced, for history. `None` when nothing changed or when a stale
    /// handoff was turned into a normal track end (which records its own history).
    pub(super) async fn handle_gapless_handoff(&self, token: u64) -> Option<Track> {
        let Some(armed_gen) = self.gapless.gen_of(token) else {
            return None;
        };
        if self.is_play_gen_stale(armed_gen) {
            // A newer play replaced the session this handoff belongs to.
            return None;
        }
        let plan = self
            .gapless
            .plan
            .lock()
            .ok()
            .and_then(|mut p| p.take_if(|p| p.token == token));
        let favorite = plan
            .as_ref()
            .map(|p| self.db.is_track_favorite(&p.track.id))
            .unwrap_or(false);

        let committed = {
            let mut rt = match self.runtime.lock() {
                Ok(rt) => rt,
                Err(_) => return None,
            };
            if self.is_play_gen_stale(armed_gen) || rt.backend != ActiveBackend::Decoder {
                return None;
            }
            match plan {
                Some(p)
                    if p.gen == armed_gen
                        && queue_fingerprint(&rt.snapshot) == p.fingerprint
                        && p.next_index < rt.snapshot.queue.len() =>
                {
                    // New generation: work tied to the previous track (artwork, preloads) stops.
                    self.play_gen.fetch_add(1, Ordering::SeqCst);
                    let mut track = handed_off_track(p.track, &p.local, p.info);
                    track.is_favorite = favorite;
                    let output = self.audio.output_info();
                    if rt.snapshot.repeat_mode != RepeatMode::One {
                        queue::advance(&mut rt.snapshot, &mut rand::thread_rng());
                    }
                    rt.snapshot.playback_path = Some(PlaybackPath {
                        source: PlaybackSource::Local,
                        format: track.format.clone(),
                        bitrate_kbps: track.bitrate_kbps,
                        output_device: output.device,
                        output_sample_rate: output.sample_rate,
                        source_sample_rate: output.source_rate,
                        reason: GAPLESS_REASON.into(),
                    });
                    rt.snapshot.preview_available = false;
                    rt.snapshot.error = None;
                    rt.snapshot.is_buffering = false;
                    rt.snapshot.duration_ms = track.duration_ms;
                    rt.snapshot.position_ms = self.audio.position_ms();
                    rt.snapshot.output_latency_ms = self.audio.output_latency_ms();
                    rt.snapshot.clock_mono_ms = self.clock_mono_ms();
                    rt.snapshot.is_playing = self.audio.is_playing();
                    rt.snapshot.current_track = Some(track.clone());
                    Some((track, rt.snapshot.clone()))
                }
                _ => None,
            }
        };

        let Some((track, snap)) = committed else {
            // The decoder played a file the queue no longer agrees with: finish the
            // previous track normally so the right next entry starts.
            info!("Gapless handoff {token} went stale; advancing from the current queue");
            let _ = self.handle_track_ended().await;
            return None;
        };

        self.checkpoint_pass(true, true);
        self.audio.update_dsp_track_meta(
            Self::compute_track_seed(&track),
            snap.duration_ms,
            snap.position_ms,
        );
        self.broadcast_playback(&snap);
        if !self.is_private() {
            let db = Arc::clone(&self.db);
            tokio::task::spawn_blocking(move || {
                let _ = db.save_session(&snap);
            });
        }
        self.spawn_gapless_prime();
        Some(track)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str, provider: ProviderKind) -> Track {
        Track {
            id: id.into(),
            provider,
            provider_id: id.into(),
            title: id.into(),
            artist_name: "a".into(),
            artist_id: None,
            album_title: "b".into(),
            album_id: None,
            album_artist: None,
            track_number: None,
            disc_number: None,
            duration_ms: 1000,
            artwork_url: Some("https://img/x.jpg".into()),
            public_artwork_url: None,
            preview_url: None,
            stream_uri: Some(format!("C:/music/{id}.flac")),
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        }
    }

    fn playing(ids: &[&str], idx: usize) -> PlaybackSnapshot {
        let mut s = PlaybackSnapshot::default();
        s.queue = ids.iter().map(|i| track(i, ProviderKind::Local)).collect();
        s.queue_index = idx;
        s.current_track = s.queue.get(idx).cloned();
        s.playback_path = Some(PlaybackPath {
            source: PlaybackSource::Local,
            format: None,
            bitrate_kbps: None,
            output_device: None,
            output_sample_rate: None,
            source_sample_rate: None,
            reason: String::new(),
        });
        s.repeat_mode = RepeatMode::Off;
        s
    }

    /// Optional Windows test. Sends digital silence through the real decoder and output.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires an audio device"]
    async fn muted_local_handoff() {
        let dir = std::env::temp_dir().join(format!("synapse-silent-{}", uuid::Uuid::new_v4()));
        let db = Arc::new(Database::open(&dir).unwrap());
        db.set_kv("private_listening", "1").unwrap();
        let state = AppState::new(db);
        state.audio.set_muted(true);
        let mut files = Vec::new();
        for (id, rate) in [("a", 44100u32), ("b", 48000u32)] {
            let mut bytes = Vec::new();
            let data = rate * 4 * 2;
            bytes.extend_from_slice(b"RIFF");
            bytes.extend_from_slice(&(data + 36).to_le_bytes());
            bytes.extend_from_slice(b"WAVEfmt ");
            bytes.extend_from_slice(&16u32.to_le_bytes());
            bytes.extend_from_slice(&1u16.to_le_bytes());
            bytes.extend_from_slice(&2u16.to_le_bytes());
            bytes.extend_from_slice(&rate.to_le_bytes());
            bytes.extend_from_slice(&(rate * 4).to_le_bytes());
            bytes.extend_from_slice(&4u16.to_le_bytes());
            bytes.extend_from_slice(&16u16.to_le_bytes());
            bytes.extend_from_slice(b"data");
            bytes.extend_from_slice(&data.to_le_bytes());
            bytes.resize(data as usize + 44, 0);
            let path = dir.join(format!("{id}.wav"));
            std::fs::write(&path, bytes).unwrap();
            let mut t = track(id, ProviderKind::Local);
            t.stream_uri = Some(path.to_string_lossy().into_owned());
            t.duration_ms = 2000;
            files.push(t);
        }
        let snap = state
            .play_track_inner(files[0].clone(), Some(files), Some(0), 0)
            .await
            .unwrap();
        assert!(snap.is_playing, "{:?}", snap.error);
        for _ in 0..80 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if state.snapshot().queue_index == 1 {
                break;
            }
        }
        let snap = state.snapshot();
        state.shutdown();
        assert_eq!(snap.current_track.unwrap().id, "b");
        assert_eq!(snap.queue_history[0].id, "a");
        let path = snap.playback_path.unwrap();
        assert_eq!(path.reason, GAPLESS_REASON);
        assert_eq!(path.source_sample_rate, Some(48000));
        assert!(state.db.measured_history().unwrap().is_empty());
        assert!(state.db.load_session().is_none());
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn next_index_follows_queue_order_and_repeat() {
        let mut s = playing(&["a", "b", "c"], 0);
        assert_eq!(next_index(&s), Some(1));
        s.queue_index = 2;
        assert_eq!(next_index(&s), None);
        s.repeat_mode = RepeatMode::All;
        assert_eq!(next_index(&s), Some(0));
        s.repeat_mode = RepeatMode::One;
        assert_eq!(next_index(&s), Some(2));
        s.queue_index = 3;
        assert_eq!(next_index(&s), None, "index past the end never primes");
    }

    #[test]
    fn shuffled_queue_uses_its_materialized_order() {
        let mut s = playing(&["c", "a", "b"], 1);
        s.shuffle = true;
        assert_eq!(next_index(&s), Some(2));
        assert_eq!(s.queue[2].id, "b");
        s.repeat_mode = RepeatMode::All;
        s.queue_index = 2;
        assert_eq!(next_index(&s), None);
    }

    #[test]
    fn fingerprint_changes_with_anything_that_moves_next() {
        let base = playing(&["a", "b", "c"], 0);
        let fp = queue_fingerprint(&base);
        assert_eq!(fp, queue_fingerprint(&base.clone()));
        let mut s = base.clone();
        s.queue.swap(1, 2);
        assert_ne!(fp, queue_fingerprint(&s));
        let mut s = base.clone();
        s.queue_index = 1;
        assert_ne!(fp, queue_fingerprint(&s));
        let mut s = base.clone();
        s.repeat_mode = RepeatMode::All;
        assert_ne!(fp, queue_fingerprint(&s));
        let mut s = base.clone();
        s.shuffle = true;
        assert_ne!(fp, queue_fingerprint(&s));
        let mut s = base.clone();
        s.queue.push(track("d", ProviderKind::Local));
        assert_ne!(fp, queue_fingerprint(&s));
        let mut s = base.clone();
        s.position_ms = 500;
        s.is_playing = !s.is_playing;
        assert_eq!(
            fp,
            queue_fingerprint(&s),
            "position and pause do not change next"
        );
    }

    #[test]
    fn only_full_local_playback_is_a_gapless_source() {
        let s = playing(&["a", "b"], 0);
        assert!(current_is_gapless_source(&s));
        let mut p = s.clone();
        p.playback_path.as_mut().unwrap().source = PlaybackSource::Preview;
        assert!(!current_is_gapless_source(&p));
        let mut p = s.clone();
        p.playback_path.as_mut().unwrap().source = PlaybackSource::Spotify;
        assert!(!current_is_gapless_source(&p));
        let mut p = s.clone();
        p.is_buffering = true;
        assert!(!current_is_gapless_source(&p));
        let mut p = s.clone();
        p.error = Some("x".into());
        assert!(!current_is_gapless_source(&p));
        let mut p = s.clone();
        p.current_track = Some(track("z", ProviderKind::Local));
        assert!(
            !current_is_gapless_source(&p),
            "queue and current must agree"
        );
    }

    #[test]
    fn handed_off_track_takes_primed_timing_and_hides_catalog_paths() {
        let local = Track {
            format: Some("FLAC".into()),
            bitrate_kbps: Some(900),
            ..track("l", ProviderKind::Local)
        };
        let t = handed_off_track(
            track("d", ProviderKind::Deezer),
            &local,
            Some(PrimedInfo {
                duration_ms: 1234,
                source_rate: Some(44_100),
            }),
        );
        assert_eq!(t.duration_ms, 1234);
        assert_eq!(t.format.as_deref(), Some("FLAC"));
        assert_eq!(t.bitrate_kbps, Some(900));
        assert!(t.stream_uri.is_none());
        assert_eq!(t.public_artwork_url.as_deref(), Some("https://img/x.jpg"));
        let t = handed_off_track(track("l", ProviderKind::Local), &local, None);
        assert_eq!(t.duration_ms, local.duration_ms);
        assert!(t.stream_uri.is_some());
    }

    #[test]
    fn planner_remembers_recent_generations() {
        let p = GaplessPlanner::default();
        for t in 1..=20u64 {
            p.remember(t, t * 10);
        }
        assert_eq!(p.gen_of(20), Some(200));
        assert_eq!(p.gen_of(5), Some(50));
        assert_eq!(p.gen_of(4), None, "bounded history");
    }
}
