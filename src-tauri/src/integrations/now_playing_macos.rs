//! macOS Now Playing (MPNowPlayingInfoCenter) and remote commands (MPRemoteCommandCenter)
//! through `souvlaki`: keyboard media keys, Control Center, the menu-bar Now Playing widget,
//! AirPods / headset buttons and the lock screen all drive playback through the same
//! [`SmtcCommand`] callback the Windows SMTC integration uses.
//!
//! Every `souvlaki` call runs on the main thread (`AppHandle::run_on_main_thread`, which runs
//! inline when already there): remote-command handlers are delivered on the main run loop and
//! the autoreleased Foundation objects souvlaki creates need AppKit's per-event pool.
//! Updates are diffed here so the 10 Hz playback ticker only reaches the main thread when the
//! track, play state or position actually changes (plus a 2 s position refresh while playing).

use super::smtc::{
    effective_timeline_duration_ms, is_remote_http_art_url, resolve_local_art_path, SmtcCommand,
};
use crate::models::{PlaybackSnapshot, Track};
use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tracing::{info, warn};

type ControlsSlot = Arc<Mutex<Option<MediaControls>>>;

/// What was last handed to the OS, so unchanged ticks are skipped.
#[derive(Default)]
struct Published {
    track_id: Option<String>,
    duration_ms: u64,
    playing: Option<bool>,
    pos_ms: u64,
    at: Option<Instant>,
}

struct MetaUpdate {
    title: String,
    artist: String,
    album: String,
    cover_url: Option<String>,
    duration_ms: u64,
}

pub struct MacNowPlaying {
    app: AppHandle,
    controls: ControlsSlot,
    art_cache_dir: Option<PathBuf>,
    active: Arc<AtomicBool>,
    published: Mutex<Published>,
}

fn map_event(event: MediaControlEvent) -> Option<SmtcCommand> {
    match event {
        MediaControlEvent::Play => Some(SmtcCommand::Play),
        MediaControlEvent::Pause => Some(SmtcCommand::Pause),
        MediaControlEvent::Toggle => Some(SmtcCommand::TogglePlayPause),
        MediaControlEvent::Next => Some(SmtcCommand::Next),
        MediaControlEvent::Previous => Some(SmtcCommand::Previous),
        MediaControlEvent::Stop => Some(SmtcCommand::Stop),
        MediaControlEvent::SetPosition(MediaPosition(at)) => {
            Some(SmtcCommand::SeekMs(at.as_millis().min(u64::MAX as u128) as u64))
        }
        _ => None,
    }
}

/// Artwork URL for `MPMediaItemArtwork`: a public https URL, or the cached local file as a
/// percent-encoded `file://` URL (NSURL rejects raw paths with spaces such as
/// `~/Library/Application Support`).
fn cover_url_for(track: &Track, art_cache_dir: Option<&Path>) -> Option<String> {
    if let Some(remote) = track
        .public_artwork_url
        .as_deref()
        .filter(|u| is_remote_http_art_url(u))
        .or_else(|| track.artwork_url.as_deref().filter(|u| is_remote_http_art_url(u)))
    {
        return Some(remote.to_string());
    }
    let local = track.artwork_url.as_deref()?;
    let path = resolve_local_art_path(local, art_cache_dir)?;
    reqwest::Url::from_file_path(&path).ok().map(|u| u.to_string())
}

impl MacNowPlaying {
    /// Registers the remote-command handlers. Call from Tauri `setup` (main thread) so the
    /// session is live, and `is_active()` accurate, when this returns.
    pub fn new<F>(app: AppHandle, art_cache_dir: Option<PathBuf>, on_command: F) -> Self
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
    {
        let controls: ControlsSlot = Arc::new(Mutex::new(None));
        let active = Arc::new(AtomicBool::new(false));
        let slot = Arc::clone(&controls);
        let flag = Arc::clone(&active);
        let scheduled = app.run_on_main_thread(move || {
            let config = PlatformConfig {
                display_name: "SYNAPSE",
                dbus_name: "app.synapse.desktop",
                hwnd: None,
            };
            let mut mc = match MediaControls::new(config) {
                Ok(mc) => mc,
                Err(e) => {
                    warn!("macOS Now Playing unavailable: {e}");
                    return;
                }
            };
            if let Err(e) = mc.attach(move |event| {
                if let Some(cmd) = map_event(event) {
                    on_command(cmd);
                }
            }) {
                warn!("macOS remote command registration failed: {e}");
                return;
            }
            let _ = mc.set_playback(MediaPlayback::Stopped);
            if let Ok(mut guard) = slot.lock() {
                *guard = Some(mc);
                flag.store(true, Ordering::Release);
                info!("macOS Now Playing + remote commands attached");
            }
        });
        if let Err(e) = scheduled {
            warn!("Could not schedule macOS Now Playing setup on the main thread: {e}");
        }
        Self {
            app,
            controls,
            art_cache_dir,
            active,
            published: Mutex::new(Published::default()),
        }
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    /// Runs `f` against the live controls on the main thread.
    fn dispatch<F>(&self, f: F)
    where
        F: FnOnce(&mut MediaControls) + Send + 'static,
    {
        let controls = Arc::clone(&self.controls);
        let _ = self.app.run_on_main_thread(move || {
            if let Ok(mut guard) = controls.lock() {
                if let Some(mc) = guard.as_mut() {
                    f(mc);
                }
            }
        });
    }

    pub fn update_playback(&self, snapshot: &PlaybackSnapshot) {
        if !self.is_active() {
            return;
        }
        let Some(track) = snapshot.current_track.as_ref() else {
            let had_track = self
                .published
                .lock()
                .map(|mut p| {
                    let had = p.track_id.is_some();
                    *p = Published::default();
                    had
                })
                .unwrap_or(false);
            if had_track {
                self.dispatch(|mc| {
                    let _ = mc.set_metadata(MediaMetadata::default());
                    let _ = mc.set_playback(MediaPlayback::Stopped);
                });
            }
            return;
        };

        let duration_ms = effective_timeline_duration_ms(snapshot.duration_ms, track.duration_ms);
        let pos_ms = if duration_ms > 0 {
            snapshot.position_ms.min(duration_ms)
        } else {
            snapshot.position_ms
        };
        let playing = snapshot.is_playing;

        let (meta_changed, push) = {
            let Ok(mut p) = self.published.lock() else {
                return;
            };
            let track_changed = p.track_id.as_deref() != Some(track.id.as_str());
            let meta_changed = track_changed || p.duration_ms != duration_ms;
            let status_changed = p.playing != Some(playing);
            // Where the OS clock should be now if nothing happened since the last push.
            let expected = match (p.at, p.playing) {
                (Some(at), Some(true)) => p.pos_ms.saturating_add(at.elapsed().as_millis() as u64),
                _ => p.pos_ms,
            };
            let jumped = pos_ms.abs_diff(expected) > 1_500;
            let stale = playing && p.at.map_or(true, |t| t.elapsed() >= Duration::from_secs(2));
            let push = meta_changed || status_changed || jumped || stale;
            if push {
                p.track_id = Some(track.id.clone());
                p.duration_ms = duration_ms;
                p.playing = Some(playing);
                p.pos_ms = pos_ms;
                p.at = Some(Instant::now());
            }
            (meta_changed, push)
        };
        if !push {
            return;
        }

        let meta = meta_changed.then(|| MetaUpdate {
            title: track.title.clone(),
            artist: track.artist_name.clone(),
            album: track.album_title.clone(),
            cover_url: cover_url_for(track, self.art_cache_dir.as_deref()),
            duration_ms,
        });
        self.dispatch(move |mc| {
            if let Some(m) = meta {
                // Replaces the whole Now Playing dictionary (elapsed time included), so the
                // playback state below must follow it. souvlaki loads the artwork off-thread.
                let _ = mc.set_metadata(MediaMetadata {
                    title: Some(m.title.as_str()),
                    album: Some(m.album.as_str()),
                    artist: Some(m.artist.as_str()),
                    cover_url: m.cover_url.as_deref(),
                    duration: (m.duration_ms > 0).then(|| Duration::from_millis(m.duration_ms)),
                });
            }
            let progress = Some(MediaPosition(Duration::from_millis(pos_ms)));
            let _ = mc.set_playback(if playing {
                MediaPlayback::Playing { progress }
            } else {
                MediaPlayback::Paused { progress }
            });
        });
    }

    pub fn clear(&self) {
        if !self.is_active() {
            return;
        }
        if let Ok(mut p) = self.published.lock() {
            *p = Published::default();
        }
        self.dispatch(|mc| {
            let _ = mc.set_metadata(MediaMetadata::default());
            let _ = mc.set_playback(MediaPlayback::Stopped);
        });
    }

    /// Detaches the remote-command handlers (dropping `MediaControls` detaches them).
    pub fn shutdown(&self) {
        self.active.store(false, Ordering::Release);
        let controls = Arc::clone(&self.controls);
        let _ = self.app.run_on_main_thread(move || {
            if let Ok(mut guard) = controls.lock() {
                drop(guard.take());
            }
        });
    }
}
