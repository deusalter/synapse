use crate::models::PlaybackSnapshot;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};
use uuid::Uuid;

/// Default verified public Discord Music Application Client ID (overridable via `discord_client_id` in Settings).
pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1121632048155742288";

#[cfg(any(target_os = "windows", unix))]
const OP_HANDSHAKE: u32 = 0;
#[cfg(any(target_os = "windows", unix))]
const OP_FRAME: u32 = 1;
#[cfg(any(target_os = "windows", unix))]
const OP_CLOSE: u32 = 2;
#[cfg(any(target_os = "windows", unix))]
const OP_PING: u32 = 3;
#[cfg(any(target_os = "windows", unix))]
const OP_PONG: u32 = 4;

enum RpcCommand {
    Update(PlaybackSnapshot),
    Clear,
    SetEnabled(bool),
    SetClientId(String),
    Shutdown,
}

/// Non-blocking native Windows named-pipe Discord Rich Presence client (`ActivityType::Listening`).
///
/// All pipe I/O runs on a dedicated background thread so Discord connectivity never blocks
/// Tauri IPC commands or audio playback.
pub struct DiscordRpcClient {
    tx: Sender<RpcCommand>,
    enabled: Arc<AtomicBool>,
    connected: Arc<AtomicBool>,
}

impl DiscordRpcClient {
    pub fn new(enabled: bool) -> Self {
        let (tx, rx) = mpsc::channel::<RpcCommand>();
        let enabled_flag = Arc::new(AtomicBool::new(enabled));
        let connected_flag = Arc::new(AtomicBool::new(false));

        let worker_enabled = Arc::clone(&enabled_flag);
        let worker_connected = Arc::clone(&connected_flag);

        let _ = std::thread::Builder::new()
            .name("synapse-discord-rpc".to_string())
            .spawn(move || {
                worker_loop(rx, worker_enabled, worker_connected);
            });

        Self {
            tx,
            enabled: enabled_flag,
            connected: connected_flag,
        }
    }

    pub fn update_presence(&self, snapshot: &PlaybackSnapshot) {
        if !self.enabled.load(Ordering::Relaxed) {
            return;
        }
        let _ = self.tx.send(RpcCommand::Update(snapshot.shallow_without_queue()));
    }

    pub fn clear_presence(&self) {
        let _ = self.tx.send(RpcCommand::Clear);
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
        let _ = self.tx.send(RpcCommand::SetEnabled(enabled));
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_client_id(&self, client_id: String) {
        let trimmed = client_id.trim();
        let resolved = if trimmed.is_empty() {
            DEFAULT_DISCORD_CLIENT_ID.to_string()
        } else {
            trimmed.to_string()
        };
        let _ = self.tx.send(RpcCommand::SetClientId(resolved));
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    pub fn shutdown(&self) {
        let _ = self.tx.send(RpcCommand::Shutdown);
    }
}

impl Drop for DiscordRpcClient {
    fn drop(&mut self) {
        let _ = self.tx.send(RpcCommand::Shutdown);
    }
}

#[derive(Clone, PartialEq, Eq)]
struct PresenceSignature {
    track_id: String,
    is_playing: bool,
    /// Rounded start epoch in seconds (buckets of 2s prevent spam on small clock drift)
    start_bucket: i64,
}

/// Discord IPC transport: the `\\.\pipe\discord-ipc-N` named pipe on Windows, the
/// `discord-ipc-N` Unix domain socket in the user's runtime/temp directory on macOS/Linux.
/// Framing, handshake and activity logic are shared.
#[cfg(any(target_os = "windows", unix))]
mod ipc {
    use super::*;
    use std::io::{Read, Write};

    #[cfg(target_os = "windows")]
    type Conn = std::fs::File;
    #[cfg(unix)]
    type Conn = std::os::unix::net::UnixStream;

    /// Candidate endpoints in the order Discord clients probe them.
    #[cfg(target_os = "windows")]
    fn candidate_paths() -> Vec<String> {
        (0..=9).map(|idx| format!(r"\\.\pipe\discord-ipc-{}", idx)).collect()
    }

    /// macOS puts the socket in `$TMPDIR` (a per-user `/var/folders/...` dir); Linux uses
    /// `$XDG_RUNTIME_DIR`. Fall back through the usual temp variables, then `/tmp`.
    #[cfg(unix)]
    fn candidate_paths() -> Vec<String> {
        let mut dirs: Vec<std::path::PathBuf> = Vec::new();
        for var in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
            if let Some(v) = std::env::var_os(var).filter(|v| !v.is_empty()) {
                let dir = std::path::PathBuf::from(v);
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                }
            }
        }
        let tmp = std::path::PathBuf::from("/tmp");
        if !dirs.contains(&tmp) {
            dirs.push(tmp);
        }
        let mut out = Vec::with_capacity(dirs.len() * 10);
        for dir in &dirs {
            for idx in 0..=9 {
                out.push(dir.join(format!("discord-ipc-{}", idx)).to_string_lossy().into_owned());
            }
        }
        out
    }

    #[cfg(target_os = "windows")]
    fn open_conn(path: &str) -> std::io::Result<Conn> {
        std::fs::OpenOptions::new().read(true).write(true).open(path)
    }

    #[cfg(unix)]
    fn open_conn(path: &str) -> std::io::Result<Conn> {
        let stream = std::os::unix::net::UnixStream::connect(path)?;
        // A wedged Discord must not hang the RPC worker forever on a reply read.
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        stream.set_write_timeout(Some(Duration::from_secs(5)))?;
        Ok(stream)
    }

    pub struct DiscordPipe {
        file: Conn,
    }

    impl DiscordPipe {
        pub fn connect(client_id: &str) -> Result<Self, String> {
            let mut last_err = String::from("no discord-ipc pipe found");
            for pipe_path in candidate_paths() {
                match open_conn(&pipe_path) {
                    Ok(file) => {
                        let mut pipe = Self { file };
                        let handshake = json!({
                            "v": 1,
                            "client_id": client_id,
                        });
                        if let Err(e) = pipe.write_packet(OP_HANDSHAKE, &handshake) {
                            last_err = format!("handshake write on {}: {}", pipe_path, e);
                            continue;
                        }
                        match pipe.read_packet() {
                            Ok((OP_FRAME, payload)) => {
                                if payload.get("evt").and_then(|v| v.as_str()) == Some("READY")
                                    || payload.get("cmd").and_then(|v| v.as_str()) == Some("DISPATCH")
                                {
                                    info!("Connected to Discord IPC on {}", pipe_path);
                                    return Ok(pipe);
                                }
                                last_err = format!("unexpected handshake reply on {}", pipe_path);
                            }
                            Ok((OP_CLOSE, payload)) => {
                                last_err = format!("discord closed handshake: {}", payload);
                            }
                            Ok((op, _)) => {
                                last_err = format!("unexpected opcode {} on handshake", op);
                            }
                            Err(e) => {
                                last_err = format!("handshake read on {}: {}", pipe_path, e);
                            }
                        }
                    }
                    Err(e) => {
                        last_err = e.to_string();
                    }
                }
            }
            Err(last_err)
        }

        pub fn write_packet(&mut self, opcode: u32, payload: &Value) -> Result<(), String> {
            let body = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
            let len = body.len() as u32;
            let mut header = [0u8; 8];
            header[0..4].copy_from_slice(&opcode.to_le_bytes());
            header[4..8].copy_from_slice(&len.to_le_bytes());

            self.file
                .write_all(&header)
                .map_err(|e| format!("pipe write header: {}", e))?;
            self.file
                .write_all(&body)
                .map_err(|e| format!("pipe write body: {}", e))?;
            self.file
                .flush()
                .map_err(|e| format!("pipe flush: {}", e))?;
            Ok(())
        }

        pub fn read_packet(&mut self) -> Result<(u32, Value), String> {
            let mut header = [0u8; 8];
            self.file
                .read_exact(&mut header)
                .map_err(|e| format!("pipe read header: {}", e))?;
            let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
            let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
            if len > 1_048_576 {
                return Err(format!("discord ipc frame too large: {} bytes", len));
            }
            let mut buf = vec![0u8; len];
            self.file
                .read_exact(&mut buf)
                .map_err(|e| format!("pipe read body: {}", e))?;
            let val: Value = serde_json::from_slice(&buf)
                .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&buf) }));
            Ok((opcode, val))
        }

        pub fn send_activity(&mut self, activity: Option<Value>) -> Result<(), String> {
            let nonce = Uuid::new_v4().to_string();
            let frame = json!({
                "cmd": "SET_ACTIVITY",
                "args": {
                    "pid": std::process::id(),
                    "activity": activity,
                },
                "nonce": nonce,
            });
            self.write_packet(OP_FRAME, &frame)?;
            // Consume Discord's response packet so the pipe buffer never backs up
            match self.read_packet()? {
                (OP_PING, payload) => {
                    let _ = self.write_packet(OP_PONG, &payload);
                    Ok(())
                }
                (OP_CLOSE, _) => Err("discord closed ipc pipe".to_string()),
                _ => Ok(()),
            }
        }
    }
}

#[cfg(any(target_os = "windows", unix))]
fn worker_loop(
    rx: mpsc::Receiver<RpcCommand>,
    enabled: Arc<AtomicBool>,
    connected: Arc<AtomicBool>,
) {
    use ipc::DiscordPipe;

    let mut client_id = DEFAULT_DISCORD_CLIENT_ID.to_string();
    let mut pipe: Option<DiscordPipe> = None;
    let mut last_connect_attempt: Option<Instant> = None;
    let mut last_sig: Option<PresenceSignature> = None;
    let mut last_snapshot: Option<PlaybackSnapshot> = None;

    const RECONNECT_BACKOFF: Duration = Duration::from_secs(10);

    // Proactively connect to Discord IPC on startup so Connections shows Connected immediately
    if enabled.load(Ordering::Relaxed) {
        if let Ok(p) = DiscordPipe::connect(&client_id) {
            pipe = Some(p);
            connected.store(true, Ordering::Relaxed);
        }
        last_connect_attempt = Some(Instant::now());
    }

    loop {
        let cmd = match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(c) => c,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // Periodically retry connection if enabled & a track is active
                if enabled.load(Ordering::Relaxed) && pipe.is_none() {
                    if let Some(snap) = last_snapshot.clone() {
                        if snap.current_track.is_some() {
                            RpcCommand::Update(snap)
                        } else {
                            continue;
                        }
                    } else {
                        continue;
                    }
                } else {
                    continue;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };

        // Drain any burst of queued updates so we only send the freshest state
        let mut latest_cmd = cmd;
        while let Ok(next) = rx.try_recv() {
            match next {
                RpcCommand::Shutdown => {
                    latest_cmd = RpcCommand::Shutdown;
                    break;
                }
                RpcCommand::SetEnabled(flag) => {
                    latest_cmd = RpcCommand::SetEnabled(flag);
                }
                RpcCommand::SetClientId(id) => {
                    client_id = id;
                    pipe = None;
                    connected.store(false, Ordering::Relaxed);
                    last_connect_attempt = None;
                    last_sig = None;
                }
                other => latest_cmd = other,
            }
        }

        match latest_cmd {
            RpcCommand::Shutdown => {
                if let Some(mut p) = pipe.take() {
                    let _ = p.send_activity(None);
                }
                connected.store(false, Ordering::Relaxed);
                break;
            }
            RpcCommand::SetClientId(id) => {
                client_id = id;
                pipe = None;
                connected.store(false, Ordering::Relaxed);
                last_connect_attempt = None;
                last_sig = None;
            }
            RpcCommand::SetEnabled(is_enabled) => {
                if !is_enabled {
                    if let Some(mut p) = pipe.take() {
                        let _ = p.send_activity(None);
                    }
                    connected.store(false, Ordering::Relaxed);
                    last_sig = None;
                } else if let Some(snap) = last_snapshot.clone() {
                    last_connect_attempt = None;
                    last_sig = None;
                    apply_update(
                        &snap,
                        &client_id,
                        &mut pipe,
                        &mut last_connect_attempt,
                        &mut last_sig,
                        &connected,
                        RECONNECT_BACKOFF,
                    );
                }
            }
            RpcCommand::Clear => {
                last_sig = None;
                last_snapshot = None;
                if let Some(p) = pipe.as_mut() {
                    if let Err(e) = p.send_activity(None) {
                        debug!("Discord clear failed: {}", e);
                        pipe = None;
                        connected.store(false, Ordering::Relaxed);
                    }
                }
            }
            RpcCommand::Update(snapshot) => {
                last_snapshot = Some(snapshot.clone());
                if !enabled.load(Ordering::Relaxed) {
                    continue;
                }
                apply_update(
                    &snapshot,
                    &client_id,
                    &mut pipe,
                    &mut last_connect_attempt,
                    &mut last_sig,
                    &connected,
                    RECONNECT_BACKOFF,
                );
            }
        }
    }
}

#[cfg(any(target_os = "windows", unix))]
fn apply_update(
    snapshot: &PlaybackSnapshot,
    client_id: &str,
    pipe: &mut Option<ipc::DiscordPipe>,
    last_connect_attempt: &mut Option<Instant>,
    last_sig: &mut Option<PresenceSignature>,
    connected: &Arc<AtomicBool>,
    backoff: Duration,
) {
    let Some(track) = snapshot.current_track.as_ref() else {
        if last_sig.is_some() {
            *last_sig = None;
            if let Some(p) = pipe.as_mut() {
                if p.send_activity(None).is_err() {
                    *pipe = None;
                    connected.store(false, Ordering::Relaxed);
                }
            }
        }
        return;
    };

    let now_ms = Utc::now().timestamp_millis();
    let start_epoch_ms = now_ms - snapshot.position_ms as i64;
    let sig = PresenceSignature {
        track_id: track.id.clone(),
        is_playing: snapshot.is_playing,
        start_bucket: if snapshot.is_playing {
            start_epoch_ms / 2_500
        } else {
            0
        },
    };

    if pipe.is_some() && last_sig.as_ref() == Some(&sig) {
        return;
    }

    // Ensure connected (with non-blocking backoff if Discord is closed)
    if pipe.is_none() {
        let should_try = last_connect_attempt
            .map(|t| t.elapsed() >= backoff)
            .unwrap_or(true);
        if !should_try {
            return;
        }
        *last_connect_attempt = Some(Instant::now());
        match ipc::DiscordPipe::connect(client_id) {
            Ok(p) => {
                *pipe = Some(p);
                connected.store(true, Ordering::Relaxed);
            }
            Err(e) => {
                debug!("Discord not available: {}", e);
                connected.store(false, Ordering::Relaxed);
                return;
            }
        }
    }

    let activity = build_activity_payload(snapshot, now_ms);
    if let Some(p) = pipe.as_mut() {
        match p.send_activity(activity) {
            Ok(()) => {
                *last_sig = Some(sig);
            }
            Err(e) => {
                warn!("Discord SET_ACTIVITY failed, disconnecting: {}", e);
                *pipe = None;
                *last_sig = None;
                connected.store(false, Ordering::Relaxed);
            }
        }
    }
}

#[cfg(not(any(target_os = "windows", unix)))]
fn worker_loop(
    rx: mpsc::Receiver<RpcCommand>,
    _enabled: Arc<AtomicBool>,
    connected: Arc<AtomicBool>,
) {
    connected.store(false, Ordering::Relaxed);
    while let Ok(cmd) = rx.recv() {
        if matches!(cmd, RpcCommand::Shutdown) {
            break;
        }
    }
}

/// Builds the Discord `Activity` JSON payload (`type: 2` = Listening). `name` plus
/// `status_display_type: 0` make the member-list line read "Listening to Synapse", whatever the
/// Discord application behind the client ID is called.
/// Includes `timestamps` (`start`, `end` in Unix seconds) ONLY while playing; omits them when paused.
pub fn build_activity_payload(snapshot: &PlaybackSnapshot, now_epoch_ms: i64) -> Option<Value> {
    let track = snapshot.current_track.as_ref()?;

    let details = clamp_discord_field(&track.title, "Unknown Track");
    let state = clamp_discord_field(&track.artist_name, "Unknown Artist");

    let large_image = track
        .public_artwork_url
        .as_deref()
        .filter(|u| is_public_discord_image_url(u))
        .or_else(|| {
            track
                .artwork_url
                .as_deref()
                .filter(|u| is_public_discord_image_url(u))
        });

    let large_text = if track.album_title.trim().is_empty() {
        "SYNAPSE".to_string()
    } else {
        clamp_discord_field(&track.album_title, "SYNAPSE")
    };

    let assets = if let Some(img) = large_image {
        json!({
            "large_image": img,
            "large_text": large_text,
            "small_text": "SYNAPSE"
        })
    } else {
        json!({
            "large_text": large_text,
            "small_text": "SYNAPSE"
        })
    };

    let mut activity = json!({
        "name": "Synapse",
        "type": 2,
        "status_display_type": 0,
        "details": details,
        "state": state,
        "assets": assets
    });

    if snapshot.is_playing {
        let duration_ms = if snapshot.duration_ms > 0 {
            snapshot.duration_ms
        } else {
            track.duration_ms
        };
        let pos_ms = snapshot.position_ms.min(duration_ms);
        let start_sec = (now_epoch_ms - pos_ms as i64) / 1000;
        if duration_ms > 0 {
            let end_sec = start_sec + (duration_ms as i64 / 1000).max(1);
            activity["timestamps"] = json!({
                "start": start_sec,
                "end": end_sec,
            });
        } else {
            activity["timestamps"] = json!({
                "start": start_sec,
            });
        }
    }

    Some(activity)
}

/// Returns `true` only for genuine public `https://` URLs safe to pass to Discord's CDN proxy.
fn is_public_discord_image_url(url_str: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url_str) else {
        return false;
    };
    if parsed.scheme() != "https" {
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

/// Discord requires presence strings to be 2..=128 characters.
fn clamp_discord_field(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    let s = if trimmed.is_empty() { fallback } else { trimmed };
    let mut out: String = s.chars().take(128).collect();
    if out.chars().count() < 2 {
        out.push(' ');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProviderKind, Track};

    fn sample_track() -> Track {
        Track {
            id: "deezer:42".into(),
            provider: ProviderKind::Deezer,
            provider_id: "42".into(),
            title: "Windowlicker".into(),
            artist_name: "Aphex Twin".into(),
            artist_id: None,
            album_title: "Windowlicker EP".into(),
            album_id: None,
            album_artist: None,
            track_number: Some(1),
            disc_number: Some(1),
            duration_ms: 367_000,
            artwork_url: None,
            public_artwork_url: Some("https://cdn.example.com/art.jpg".into()),
            preview_url: None,
            stream_uri: None,
            isrc: None,
            release_year: Some(1999),
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        }
    }

    #[test]
    fn test_listening_payload_playing_vs_paused() {
        let mut snap = PlaybackSnapshot::default();
        snap.current_track = Some(sample_track());
        snap.is_playing = true;
        snap.position_ms = 60_000;
        snap.duration_ms = 367_000;

        let playing = build_activity_payload(&snap, 1_700_000_000_000).unwrap();
        assert_eq!(playing["type"], 2);
        assert_eq!(playing["name"], "Synapse");
        assert_eq!(playing["status_display_type"], 0);
        assert_eq!(playing["details"], "Windowlicker");
        assert_eq!(playing["state"], "Aphex Twin");
        assert_eq!(playing["assets"]["large_image"], "https://cdn.example.com/art.jpg");
        assert_eq!(playing["timestamps"]["start"], (1_700_000_000_000i64 - 60_000) / 1000);
        assert_eq!(
            playing["timestamps"]["end"],
            (1_700_000_000_000i64 - 60_000) / 1000 + 367
        );

        snap.is_playing = false;
        let paused = build_activity_payload(&snap, 1_700_000_000_000).unwrap();
        assert!(paused.get("timestamps").is_none());
    }

    #[test]
    fn test_excludes_localhost_and_uses_preview_duration() {
        let mut tr = sample_track();
        tr.public_artwork_url = None;
        tr.artwork_url = Some("http://synapse.localhost/art/local/abc.jpg".into());
        tr.is_preview_only = true;
        tr.duration_ms = 240_000;

        let mut snap = PlaybackSnapshot::default();
        snap.current_track = Some(tr);
        snap.is_playing = true;
        snap.position_ms = 5_000;
        snap.duration_ms = 30_000;

        let payload = build_activity_payload(&snap, 1_700_000_000_000).unwrap();
        assert!(payload["assets"].get("large_image").is_none());
        assert_eq!(
            payload["timestamps"]["end"],
            (1_700_000_000_000i64 - 5_000) / 1000 + 30
        );

        assert!(!is_public_discord_image_url("https://synapse.localhost/art/local/abc.jpg"));
        assert!(!is_public_discord_image_url("https://127.0.0.1/art.jpg"));
        assert!(!is_public_discord_image_url("http://cdn.example.com/art.jpg"));
        assert!(is_public_discord_image_url("https://i.scdn.co/image/abc"));
    }
}
