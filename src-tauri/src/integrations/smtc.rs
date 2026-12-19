use crate::models::PlaybackSnapshot;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use tracing::{debug, info, warn};

const SMTC_STATE_INIT: u8 = 0;
const SMTC_STATE_ACTIVE: u8 = 1;
const SMTC_STATE_FAILED: u8 = 2;

/// Media transport commands forwarded from Windows SMTC hardware/flyout controls
/// (keyboard media keys, taskbar/lockscreen flyout, Bluetooth headsets) to the playback engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmtcCommand {
    Play,
    Pause,
    TogglePlayPause,
    Next,
    Previous,
    Stop,
    SeekMs(u64),
}

enum SmtcMsg {
    UpdatePlayback(PlaybackSnapshot),
    ApplyThumbnailUri {
        track_id: String,
        uri: String,
    },
    ApplyThumbnailBytes {
        track_id: String,
        bytes: Vec<u8>,
    },
    Clear,
    Shutdown,
}

/// Native Windows WinRT System Media Transport Controls (`windows 0.62`).
///
/// Runs all WinRT COM interactions on a dedicated MTA worker thread, loads album artwork
/// thumbnails asynchronously (HTTPS URI or local cached bytes via `InMemoryRandomAccessStream`),
/// and degrades gracefully without panicking if WinRT/COM initialization fails.
pub struct WindowsSmtc {
    tx: Sender<SmtcMsg>,
    state: Arc<AtomicU8>,
}

impl WindowsSmtc {
    /// Initializes Windows SMTC bound to the application's Win32 window handle (`hwnd`),
    /// forwarding media button and timeline seek requests to `on_command`.
    pub fn new<F>(hwnd: isize, art_cache_dir: Option<PathBuf>, on_command: F) -> Self
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
    {
        Self::new_with_ready(hwnd, art_cache_dir, on_command, |_| {})
    }

    pub fn new_with_ready<F, R>(
        hwnd: isize,
        art_cache_dir: Option<PathBuf>,
        on_command: F,
        on_ready: R,
    ) -> Self
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
        R: FnOnce(bool) + Send + 'static,
    {
        let (instance, failed_cb) =
            Self::new_with_deferred_failure(hwnd, art_cache_dir, on_command, on_ready);
        if let Some(cb) = failed_cb {
            cb(false);
        }
        instance
    }

    /// Creates `WindowsSmtc` without running `on_ready(false)` synchronously on failure; instead
    /// returns the callback so callers holding an `RwLock` can invoke it after dropping the guard.
    pub fn new_with_deferred_failure<F, R>(
        hwnd: isize,
        art_cache_dir: Option<PathBuf>,
        on_command: F,
        on_ready: R,
    ) -> (Self, Option<Box<dyn FnOnce(bool) + Send>>)
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
        R: FnOnce(bool) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<SmtcMsg>();
        #[cfg(target_os = "windows")]
        let state = Arc::new(AtomicU8::new(SMTC_STATE_INIT));
        #[cfg(not(target_os = "windows"))]
        let state = Arc::new(AtomicU8::new(SMTC_STATE_FAILED));
        let callback: Arc<dyn Fn(SmtcCommand) + Send + Sync> = Arc::new(on_command);
        let mut deferred_failure: Option<Box<dyn FnOnce(bool) + Send>> = None;

        #[cfg(target_os = "windows")]
        {
            let worker_tx = tx.clone();
            let worker_state = Arc::clone(&state);
            let on_ready = Arc::new(std::sync::Mutex::new(Some(
                Box::new(on_ready) as Box<dyn FnOnce(bool) + Send>
            )));
            let on_ready_worker = Arc::clone(&on_ready);

            if std::thread::Builder::new()
                .name("synapse-smtc".to_string())
                .spawn(move || {
                    win_impl::worker_main(
                        hwnd,
                        art_cache_dir,
                        rx,
                        worker_tx,
                        callback,
                        worker_state,
                        Box::new(move |ok| {
                            if let Ok(mut slot) = on_ready_worker.lock() {
                                if let Some(cb) = slot.take() {
                                    cb(ok);
                                }
                            }
                        }),
                    );
                })
                .is_err()
            {
                state.store(SMTC_STATE_FAILED, Ordering::Release);
                if let Ok(mut slot) = on_ready.lock() {
                    deferred_failure = slot.take();
                }
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            let _ = (hwnd, art_cache_dir, rx, callback);
            deferred_failure = Some(Box::new(on_ready));
            debug!("Windows SMTC is unavailable on non-Windows targets");
        }

        (Self { tx, state }, deferred_failure)
    }

    /// Convenience constructor returning `(WindowsSmtc, Receiver<SmtcCommand>)`.
    pub fn with_channel(
        hwnd: isize,
        art_cache_dir: Option<PathBuf>,
    ) -> (Self, Receiver<SmtcCommand>) {
        let (cmd_tx, cmd_rx) = mpsc::channel::<SmtcCommand>();
        let smtc = Self::new(hwnd, art_cache_dir, move |cmd| {
            let _ = cmd_tx.send(cmd);
        });
        (smtc, cmd_rx)
    }

    pub fn is_active(&self) -> bool {
        self.state.load(Ordering::Acquire) == SMTC_STATE_ACTIVE
    }

    fn can_accept_messages(&self) -> bool {
        self.state.load(Ordering::Acquire) != SMTC_STATE_FAILED
    }

    pub fn update_playback(&self, snapshot: &PlaybackSnapshot) {
        if !self.can_accept_messages() {
            return;
        }
        let _ = self.tx.send(SmtcMsg::UpdatePlayback(snapshot.shallow_without_queue()));
    }

    /// Pushes raw image bytes (JPEG/PNG/WebP) directly as the active SMTC thumbnail.
    pub fn set_thumbnail_bytes(&self, track_id: String, bytes: Vec<u8>) {
        if !self.can_accept_messages() || bytes.is_empty() {
            return;
        }
        let _ = self
            .tx
            .send(SmtcMsg::ApplyThumbnailBytes { track_id, bytes });
    }

    pub fn clear(&self) {
        if !self.can_accept_messages() {
            return;
        }
        let _ = self.tx.send(SmtcMsg::Clear);
    }

    pub fn shutdown(&self) {
        let _ = self.tx.send(SmtcMsg::Shutdown);
    }
}

impl Drop for WindowsSmtc {
    fn drop(&mut self) {
        let _ = self.tx.send(SmtcMsg::Shutdown);
    }
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use std::time::{Duration, Instant};
    use windows::core::{factory, Ref, HSTRING};
    use windows::Foundation::{TimeSpan, TypedEventHandler, Uri};
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
        SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{
        DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference,
    };
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::{
        ISystemMediaTransportControlsInterop, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
    };

    const TICKS_PER_MS: i64 = 10_000;

    fn ms_to_timespan(ms: u64) -> TimeSpan {
        TimeSpan {
            Duration: (ms as i64).saturating_mul(TICKS_PER_MS),
        }
    }

    fn init_smtc(
        hwnd_raw: isize,
        on_command: &Arc<dyn Fn(SmtcCommand) + Send + Sync>,
    ) -> windows::core::Result<(SystemMediaTransportControls, i64, i64)> {
        if hwnd_raw == 0 {
            return Err(windows::core::Error::from(
                windows::Win32::Foundation::E_INVALIDARG,
            ));
        }

        let interop: ISystemMediaTransportControlsInterop =
            factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()?;
        let hwnd = HWND(hwnd_raw as *mut c_void);
        let smtc: SystemMediaTransportControls = unsafe { interop.GetForWindow(hwnd)? };

        smtc.SetIsEnabled(true)?;
        smtc.SetIsPlayEnabled(true)?;
        smtc.SetIsPauseEnabled(true)?;
        smtc.SetIsNextEnabled(true)?;
        smtc.SetIsPreviousEnabled(true)?;
        smtc.SetIsStopEnabled(true)?;
        smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed)?;

        let btn_cb = Arc::clone(on_command);
        let btn_handler = TypedEventHandler::<
            SystemMediaTransportControls,
            SystemMediaTransportControlsButtonPressedEventArgs,
        >::new(move |_sender: Ref<SystemMediaTransportControls>,
                     args: Ref<SystemMediaTransportControlsButtonPressedEventArgs>| {
            if let Some(args) = args.as_ref() {
                if let Ok(button) = args.Button() {
                    let cmd = match button {
                        SystemMediaTransportControlsButton::Play => Some(SmtcCommand::Play),
                        SystemMediaTransportControlsButton::Pause => Some(SmtcCommand::Pause),
                        SystemMediaTransportControlsButton::Next => Some(SmtcCommand::Next),
                        SystemMediaTransportControlsButton::Previous => {
                            Some(SmtcCommand::Previous)
                        }
                        SystemMediaTransportControlsButton::Stop => Some(SmtcCommand::Stop),
                        _ => None,
                    };
                    if let Some(c) = cmd {
                        btn_cb(c);
                    }
                }
            }
            Ok(())
        });
        let btn_token = smtc.ButtonPressed(&btn_handler)?;

        let seek_cb = Arc::clone(on_command);
        let seek_handler = TypedEventHandler::<
            SystemMediaTransportControls,
            PlaybackPositionChangeRequestedEventArgs,
        >::new(move |_sender: Ref<SystemMediaTransportControls>,
                     args: Ref<PlaybackPositionChangeRequestedEventArgs>| {
            if let Some(args) = args.as_ref() {
                if let Ok(ts) = args.RequestedPlaybackPosition() {
                    let ms = (ts.Duration.max(0) / TICKS_PER_MS) as u64;
                    seek_cb(SmtcCommand::SeekMs(ms));
                }
            }
            Ok(())
        });
        let seek_token = smtc.PlaybackPositionChangeRequested(&seek_handler)?;

        Ok((smtc, btn_token, seek_token))
    }

    pub fn worker_main(
        hwnd: isize,
        art_cache_dir: Option<PathBuf>,
        rx: Receiver<SmtcMsg>,
        self_tx: Sender<SmtcMsg>,
        on_command: Arc<dyn Fn(SmtcCommand) + Send + Sync>,
        state: Arc<AtomicU8>,
        on_ready: Box<dyn FnOnce(bool) + Send>,
    ) {
        let ro_init_ok = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();

        let (smtc, btn_token, seek_token) = match init_smtc(hwnd, &on_command) {
            Ok(tuple) => {
                state.store(SMTC_STATE_ACTIVE, Ordering::Release);
                on_ready(true);
                info!("Windows WinRT SMTC initialized for HWND 0x{:X}", hwnd);
                tuple
            }
            Err(e) => {
                warn!("Windows WinRT SMTC initialization degraded gracefully: {}", e);
                state.store(SMTC_STATE_FAILED, Ordering::Release);
                on_ready(false);
                if ro_init_ok {
                    unsafe { RoUninitialize() };
                }
                return;
            }
        };

        let mut current_track_id: Option<String> = None;
        let mut last_status: Option<MediaPlaybackStatus> = None;
        let mut last_timeline_push: Option<Instant> = None;
        let mut last_pushed_pos_ms: u64 = 0;

        let mut pending_msg: Option<SmtcMsg> = None;
        loop {
            let msg = match pending_msg.take() {
                Some(m) => m,
                None => match rx.recv() {
                    Ok(m) => m,
                    Err(_) => break,
                },
            };
            let msg = match msg {
                SmtcMsg::UpdatePlayback(mut latest) => {
                    // Coalesce bursty 10Hz playback updates so slow WinRT COM calls never build a backlog
                    while let Ok(next) = rx.try_recv() {
                        match next {
                            SmtcMsg::UpdatePlayback(newer) => latest = newer,
                            other => {
                                pending_msg = Some(other);
                                break;
                            }
                        }
                    }
                    SmtcMsg::UpdatePlayback(latest)
                }
                other => other,
            };
            match msg {
                SmtcMsg::Shutdown => break,
                SmtcMsg::Clear => {
                    current_track_id = None;
                    last_status = Some(MediaPlaybackStatus::Stopped);
                    let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Stopped);
                    if let Ok(updater) = smtc.DisplayUpdater() {
                        let _ = updater.ClearAll();
                        let _ = updater.Update();
                    }
                }
                SmtcMsg::ApplyThumbnailUri { track_id, uri } => {
                    if current_track_id.as_deref() != Some(track_id.as_str()) {
                        continue;
                    }
                    if let Err(e) = apply_thumbnail_uri(&smtc, &uri) {
                        debug!("SMTC URI thumbnail skipped: {}", e);
                    }
                }
                SmtcMsg::ApplyThumbnailBytes { track_id, bytes } => {
                    if current_track_id.as_deref() != Some(track_id.as_str()) {
                        continue;
                    }
                    if let Err(e) = apply_thumbnail_bytes(&smtc, &bytes) {
                        debug!("SMTC in-memory thumbnail skipped: {}", e);
                    }
                }
                SmtcMsg::UpdatePlayback(snapshot) => {
                    let Some(track) = snapshot.current_track.as_ref() else {
                        if current_track_id.is_some() {
                            current_track_id = None;
                            last_status = Some(MediaPlaybackStatus::Stopped);
                            let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Stopped);
                            if let Ok(updater) = smtc.DisplayUpdater() {
                                let _ = updater.ClearAll();
                                let _ = updater.Update();
                            }
                        }
                        continue;
                    };

                    let new_status = if snapshot.is_playing {
                        MediaPlaybackStatus::Playing
                    } else {
                        MediaPlaybackStatus::Paused
                    };

                    let track_changed = current_track_id.as_deref() != Some(track.id.as_str());
                    let status_changed = last_status != Some(new_status);

                    if status_changed {
                        let _ = smtc.SetPlaybackStatus(new_status);
                        last_status = Some(new_status);
                    }

                    if track_changed {
                        current_track_id = Some(track.id.clone());
                        if let Ok(updater) = smtc.DisplayUpdater() {
                            let _ = updater.SetType(MediaPlaybackType::Music);
                            if let Ok(music) = updater.MusicProperties() {
                                let _ = music.SetTitle(&HSTRING::from(track.title.as_str()));
                                let _ = music.SetArtist(&HSTRING::from(track.artist_name.as_str()));
                                let _ =
                                    music.SetAlbumTitle(&HSTRING::from(track.album_title.as_str()));
                                let album_artist = track
                                    .album_artist
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or(track.artist_name.as_str());
                                let _ = music.SetAlbumArtist(&HSTRING::from(album_artist));
                            }
                            let _ = updater.Update();
                        }

                        // Load album artwork asynchronously so display text updates instantaneously
                        spawn_async_thumbnail_loader(
                            track.id.clone(),
                            track.public_artwork_url.clone(),
                            track.artwork_url.clone(),
                            art_cache_dir.clone(),
                            self_tx.clone(),
                        );
                    }

                    // Update Windows SMTC timeline properties
                    // Prefer actual decoded stream duration (crucial for 30s previews where track.duration_ms is full length)
                    let duration_ms = effective_timeline_duration_ms(
                        snapshot.duration_ms,
                        track.duration_ms,
                    );
                    let pos_ms = snapshot.position_ms.min(duration_ms);
                    let jumped = pos_ms.abs_diff(last_pushed_pos_ms) > 2_000;
                    let stale = last_timeline_push
                        .map(|t| t.elapsed() >= Duration::from_secs(2))
                        .unwrap_or(true);

                    if duration_ms > 0 && (track_changed || status_changed || jumped || stale) {
                        if let Ok(timeline) = SystemMediaTransportControlsTimelineProperties::new() {
                            let _ = timeline.SetStartTime(ms_to_timespan(0));
                            let _ = timeline.SetMinSeekTime(ms_to_timespan(0));
                            let _ = timeline.SetEndTime(ms_to_timespan(duration_ms));
                            let _ = timeline.SetMaxSeekTime(ms_to_timespan(duration_ms));
                            let _ = timeline.SetPosition(ms_to_timespan(pos_ms));
                            let _ = smtc.UpdateTimelineProperties(&timeline);
                            last_timeline_push = Some(Instant::now());
                            last_pushed_pos_ms = pos_ms;
                        }
                    }
                }
            }
        }

        let _ = smtc.RemoveButtonPressed(btn_token);
        let _ = smtc.RemovePlaybackPositionChangeRequested(seek_token);
        let _ = smtc.SetIsEnabled(false);
        state.store(SMTC_STATE_FAILED, Ordering::Release);

        if ro_init_ok {
            unsafe { RoUninitialize() };
        }
    }

    fn apply_thumbnail_uri(
        smtc: &SystemMediaTransportControls,
        uri_str: &str,
    ) -> windows::core::Result<()> {
        let uri = Uri::CreateUri(&HSTRING::from(uri_str))?;
        let stream_ref = RandomAccessStreamReference::CreateFromUri(&uri)?;
        let updater = smtc.DisplayUpdater()?;
        updater.SetThumbnail(&stream_ref)?;
        updater.Update()?;
        Ok(())
    }

    fn apply_thumbnail_bytes(
        smtc: &SystemMediaTransportControls,
        bytes: &[u8],
    ) -> windows::core::Result<()> {
        let mem_stream = InMemoryRandomAccessStream::new()?;
        let output = mem_stream.GetOutputStreamAt(0)?;
        let writer = DataWriter::CreateDataWriter(&output)?;
        writer.WriteBytes(bytes)?;
        writer.StoreAsync()?.join()?;
        writer.FlushAsync()?.join()?;
        let _ = writer.DetachStream()?;
        mem_stream.Seek(0)?;

        let stream_ref = RandomAccessStreamReference::CreateFromStream(&mem_stream)?;
        let updater = smtc.DisplayUpdater()?;
        updater.SetThumbnail(&stream_ref)?;
        updater.Update()?;
        Ok(())
    }

    fn spawn_async_thumbnail_loader(
        track_id: String,
        public_artwork_url: Option<String>,
        artwork_url: Option<String>,
        art_cache_dir: Option<PathBuf>,
        tx: Sender<SmtcMsg>,
    ) {
        // Prefer genuine public remote HTTP(S) URI if available (never route localhost / synapse.localhost to WinRT CreateFromUri)
        if let Some(http_url) = public_artwork_url
            .as_deref()
            .filter(|u| is_remote_http_art_url(u))
            .or_else(|| artwork_url.as_deref().filter(|u| is_remote_http_art_url(u)))
        {
            let _ = tx.send(SmtcMsg::ApplyThumbnailUri {
                track_id,
                uri: http_url.to_string(),
            });
            return;
        }

        // Otherwise resolve local cached artwork (e.g. `http://synapse.localhost/art/local/<file>`,
        // `synapse://art/local/<file>`, or local file path) off-thread -> InMemoryRandomAccessStream
        let Some(local_ref) = artwork_url else {
            return;
        };

        let resolved_path = resolve_local_art_path(&local_ref, art_cache_dir.as_deref());
        let Some(path) = resolved_path else {
            return;
        };

        let _ = std::thread::Builder::new()
            .name("synapse-smtc-art".to_string())
            .spawn(move || {
                if let Ok(bytes) = std::fs::read(&path) {
                    if !bytes.is_empty() {
                        let _ = tx.send(SmtcMsg::ApplyThumbnailBytes { track_id, bytes });
                    }
                }
            });
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn effective_timeline_duration_ms(snapshot_duration_ms: u64, track_duration_ms: u64) -> u64 {
    if snapshot_duration_ms > 0 {
        snapshot_duration_ms
    } else {
        track_duration_ms
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn is_remote_http_art_url(url_str: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url_str) else {
        return false;
    };
    if !matches!(parsed.scheme(), "https" | "http") {
        return false;
    }
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                !(v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified())
            }
            std::net::IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                let is_ula = (seg0 & 0xfe00) == 0xfc00;
                let is_link_local = (seg0 & 0xffc0) == 0xfe80;
                !(v6.is_loopback() || v6.is_unspecified() || is_ula || is_link_local)
            }
        };
    }
    true
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn resolve_local_art_path(
    artwork_ref: &str,
    art_cache_dir: Option<&std::path::Path>,
) -> Option<PathBuf> {
    if let Some(rel) = artwork_ref
        .strip_prefix("http://synapse.localhost/art/local/")
        .or_else(|| artwork_ref.strip_prefix("https://synapse.localhost/art/local/"))
        .or_else(|| artwork_ref.strip_prefix("synapse://art/local/"))
        .or_else(|| artwork_ref.strip_prefix("synapse://localhost/art/local/"))
        .or_else(|| artwork_ref.strip_prefix("http://synapse.localhost/art/"))
        .or_else(|| artwork_ref.strip_prefix("https://synapse.localhost/art/"))
        .or_else(|| artwork_ref.strip_prefix("synapse://art/"))
        .or_else(|| artwork_ref.strip_prefix("synapse://localhost/art/"))
    {
        let without_query = rel.split('?').next().unwrap_or(rel);
        let clean = without_query.trim_start_matches('/');
        if !clean.is_empty()
            && !clean.contains("..")
            && !clean.contains('/')
            && !clean.contains('\\')
        {
            if let Some(dir) = art_cache_dir {
                let candidate = dir.join(clean);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        return None;
    }

    let stripped = artwork_ref
        .strip_prefix("file:///")
        .or_else(|| artwork_ref.strip_prefix("file://"))
        .unwrap_or(artwork_ref);
    let p = PathBuf::from(stripped);
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_remote_http_art_url_rejects_localhost_and_synapse_localhost() {
        assert!(is_remote_http_art_url("https://e-cdns-images.dzcdn.net/images/cover/abc.jpg"));
        assert!(!is_remote_http_art_url("http://synapse.localhost/art/local/abc.jpg"));
        assert!(!is_remote_http_art_url("https://synapse.localhost/art/local/abc.jpg"));
        assert!(!is_remote_http_art_url("http://localhost:8080/art.jpg"));
        assert!(!is_remote_http_art_url("http://127.0.0.1/art.jpg"));
        assert!(!is_remote_http_art_url("http://[::1]/art.jpg"));
        assert!(!is_remote_http_art_url("synapse://art/local/abc.jpg"));
    }

    #[test]
    fn test_resolve_local_art_path_strips_all_local_prefixes() {
        let dir = std::env::temp_dir().join(format!("synapse_smtc_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("cover123.jpg");
        std::fs::write(&file, b"fakejpg").unwrap();

        for url in [
            "http://synapse.localhost/art/local/cover123.jpg",
            "https://synapse.localhost/art/local/cover123.jpg",
            "synapse://art/local/cover123.jpg",
            "synapse://art/cover123.jpg",
            "synapse://localhost/art/local/cover123.jpg",
            "http://synapse.localhost/art/local/cover123.jpg?v=1",
        ] {
            assert_eq!(
                resolve_local_art_path(url, Some(&dir)).as_deref(),
                Some(file.as_path()),
                "failed to resolve {url}"
            );
        }

        // Path traversal must be rejected
        assert!(resolve_local_art_path("http://synapse.localhost/art/local/../cover123.jpg", Some(&dir)).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_effective_timeline_duration_ms_prefers_snapshot_for_previews() {
        assert_eq!(effective_timeline_duration_ms(30_000, 240_000), 30_000);
        assert_eq!(effective_timeline_duration_ms(0, 240_000), 240_000);
    }
}
