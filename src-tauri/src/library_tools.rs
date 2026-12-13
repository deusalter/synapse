//! Library tools: playlist import/export (M3U/M3U8 and portable JSON) and automatic
//! monitoring of registered local music folders.
//!
//! Safety model:
//! - Files are only read or written at paths the user picks in a native dialog opened
//!   here. No command takes a file path from the webview.
//! - Playlist entries never cause a network request. Remote URLs are rejected, absolute
//!   UNC or device paths are rejected, and a local entry is accepted only when it names an
//!   existing, supported audio file. Its metadata then comes from the file's own tags.
//! - Provider entries are accepted only as strictly shaped Spotify or NetEase track IDs.
//!   Artwork URLs from a playlist file are kept only for known provider image hosts over https.
//! - The folder monitor never deletes tracks of a folder it cannot fully read (missing
//!   drive, walk errors, or a folder that suddenly looks empty).

use crate::commands::AppState;
use crate::db::Database;
use crate::models::{Playlist, ProviderKind, Track};
use crate::providers::local;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tracing::{debug, info, warn};
use walkdir::WalkDir;

const MAX_PLAYLIST_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PLAYLIST_ENTRIES: usize = 20_000;
const MAX_TEXT_LEN: usize = 512;
const MAX_NAME_LEN: usize = 120;
const MAX_REPORTED_MISSING: usize = 50;
const JSON_FORMAT_TAG: &str = "synapse.playlist";
const JSON_FORMAT_VERSION: u32 = 1;

const KV_MONITOR_SETTINGS: &str = "library_monitor_v1";
const DEFAULT_MONITOR_INTERVAL_SECS: u64 = 90;
const MIN_MONITOR_INTERVAL_SECS: u64 = 30;
const MAX_MONITOR_INTERVAL_SECS: u64 = 3600;
const LIBRARY_UPDATED_EVENT: &str = "synapse://library-updated";
const MONITOR_EVENT: &str = "synapse://library-monitor";

/// Image hosts whose https artwork URLs may be carried in from an imported playlist.
const ARTWORK_HOST_SUFFIXES: &[&str] = &[
    "i.scdn.co",
    "mosaic.scdn.co",
    ".spotifycdn.com",
    ".music.126.net",
];

// ---------------------------------------------------------------------------
// Public report types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlaylistFileFormat {
    M3u8,
    Json,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistImportReport {
    pub playlist: Playlist,
    pub source_format: String,
    pub entries_read: usize,
    pub tracks_added: usize,
    pub local_tracks: usize,
    /// Local entries whose file was gone but matched a library track by title and artist.
    pub local_matched_by_tags: usize,
    pub provider_tracks: usize,
    pub duplicates_skipped: usize,
    /// Entries refused for safety: remote URLs, network paths, unsupported files.
    pub rejected: usize,
    pub missing_count: usize,
    /// Up to 50 labels of entries that could not be found.
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistExportReport {
    pub file_name: String,
    pub format: PlaylistFileFormat,
    pub tracks_written: usize,
    /// Tracks with no portable location (for example preview-only catalog tracks).
    pub tracks_skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMonitorSettings {
    pub enabled: bool,
    pub interval_secs: u64,
}

impl Default for LibraryMonitorSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_secs: DEFAULT_MONITOR_INTERVAL_SECS,
        }
    }
}

impl LibraryMonitorSettings {
    fn clamped(mut self) -> Self {
        self.interval_secs = self
            .interval_secs
            .clamp(MIN_MONITOR_INTERVAL_SECS, MAX_MONITOR_INTERVAL_SECS);
        self
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorPassReport {
    pub finished_at: i64,
    pub duration_ms: u64,
    pub folders_checked: usize,
    pub missing_folders: Vec<String>,
    /// Folders that exist but could not be fully read; nothing was removed from them.
    pub partial_folders: Vec<String>,
    pub files_seen: usize,
    pub tracks_updated: usize,
    pub tracks_removed: usize,
    pub unreadable_files: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderHealth {
    pub path: String,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMonitorStatus {
    pub enabled: bool,
    pub interval_secs: u64,
    pub min_interval_secs: u64,
    pub max_interval_secs: u64,
    pub running: bool,
    pub scanning: bool,
    pub folders: Vec<FolderHealth>,
    pub last_report: Option<MonitorPassReport>,
}

// ---------------------------------------------------------------------------
// Playlist entry parsing (pure, no I/O except existence checks during resolution)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum EntryLocation {
    Local(PathBuf),
    Spotify(String),
    Netease(String),
    Rejected(&'static str),
}

#[derive(Debug, Clone, Default)]
struct EntryHints {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_ms: Option<u64>,
    isrc: Option<String>,
    artwork_url: Option<String>,
}

#[derive(Debug, Clone)]
struct PlaylistEntry {
    /// Candidate locations, tried in order (JSON carries a relative and an absolute path).
    locations: Vec<EntryLocation>,
    hints: EntryHints,
    label: String,
}

#[derive(Debug, Clone, Default)]
struct ParsedPlaylist {
    name: Option<String>,
    description: Option<String>,
    entries: Vec<PlaylistEntry>,
}

fn clean_text(raw: &str, max: usize) -> Option<String> {
    let s: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if s.is_empty() {
        return None;
    }
    Some(s.chars().take(max).collect())
}

fn is_spotify_id(id: &str) -> bool {
    id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_netease_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 15 && id.bytes().all(|b| b.is_ascii_digit())
}

fn sanitize_isrc(raw: &str) -> Option<String> {
    let s: String = raw.trim().to_ascii_uppercase();
    (s.len() == 12 && s.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(s)
}

fn sanitize_artwork_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.port().is_some() {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let allowed = ARTWORK_HOST_SUFFIXES.iter().any(|suffix| {
        if let Some(stripped) = suffix.strip_prefix('.') {
            host.ends_with(suffix) && host.len() > stripped.len() + 1
        } else {
            host == *suffix
        }
    });
    allowed.then(|| url.to_string())
}

/// Lexically resolves `.` and `..` without touching the disk, so `C:\a\..\b.flac` and
/// `C:\b.flac` give the same canonical track ID. Returns None if `..` escapes the root.
fn normalize_lexically(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    let mut depth = 0usize;
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if depth == 0 {
                    return None;
                }
                out.pop();
                depth -= 1;
            }
            Component::Normal(part) => {
                out.push(part);
                depth += 1;
            }
        }
    }
    Some(out)
}

/// `C:\...`, `C:/...` or `C:...`: a Windows drive path.
fn has_drive_letter(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn looks_like_network_path(s: &str) -> bool {
    s.starts_with("\\\\") || s.starts_with("//") || s.starts_with("\\/") || s.starts_with("/\\")
}

/// True when `s` begins with a URI scheme (`scheme:`), excluding Windows drive letters.
fn uri_scheme(s: &str) -> Option<String> {
    let colon = s.find(':')?;
    if colon < 2 {
        return None; // "C:\..." or ":..."
    }
    let scheme = &s[..colon];
    let mut chars = scheme.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
    {
        return None;
    }
    Some(scheme.to_ascii_lowercase())
}

/// Decodes a `file:` URL to a local path. Only `file:///C:/...` style (empty or
/// `localhost` host) is accepted; `file://server/share` would reach the network.
fn file_url_to_path(raw: &str) -> Option<String> {
    let rest = raw.get(5..)?; // after "file:"
    let rest = rest.strip_prefix("//")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => return None,
    };
    if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) {
        return None;
    }
    let decoded = urlencoding::decode(path).ok()?.into_owned();
    // "/C:/Music/a.flac" -> "C:/Music/a.flac"
    let trimmed = decoded.trim_start_matches('/');
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        Some(trimmed.to_string())
    } else if cfg!(windows) {
        None
    } else {
        Some(decoded)
    }
}

/// Classifies one playlist location line without touching the disk.
fn classify_location(raw: &str, base_dir: Option<&Path>) -> EntryLocation {
    let s = raw.trim().trim_start_matches('\u{feff}');
    if s.is_empty() {
        return EntryLocation::Rejected("empty");
    }
    if s.contains('\0') {
        return EntryLocation::Rejected("invalid characters");
    }

    let path_str: String = match uri_scheme(s).as_deref() {
        Some("spotify") => {
            let id = s
                .strip_prefix("spotify:track:")
                .or_else(|| s.strip_prefix("SPOTIFY:TRACK:"));
            return match id {
                Some(id) if is_spotify_id(id) => EntryLocation::Spotify(id.to_string()),
                _ => EntryLocation::Rejected("unsupported Spotify URI"),
            };
        }
        Some("netease") => {
            let id = s["netease:".len()..].trim_start_matches("track:");
            return if is_netease_id(id) {
                EntryLocation::Netease(id.to_string())
            } else {
                EntryLocation::Rejected("unsupported NetEase URI")
            };
        }
        Some("https") | Some("http") => {
            // Recognize Spotify share links by shape only; nothing is ever fetched.
            if let Ok(url) = reqwest::Url::parse(s) {
                if url.scheme() == "https"
                    && url.host_str() == Some("open.spotify.com")
                    && url.port().is_none()
                {
                    let mut segs = url.path_segments().into_iter().flatten();
                    let mut first = segs.next();
                    if first.map(|f| f.starts_with("intl-")).unwrap_or(false) {
                        first = segs.next();
                    }
                    if first == Some("track") {
                        if let Some(id) = segs.next().filter(|id| is_spotify_id(id)) {
                            return EntryLocation::Spotify(id.to_string());
                        }
                    }
                }
            }
            return EntryLocation::Rejected("remote URL");
        }
        Some("file") => match file_url_to_path(s) {
            Some(p) => p,
            None => return EntryLocation::Rejected("network file URL"),
        },
        Some(_) => return EntryLocation::Rejected("unsupported URI scheme"),
        None => s.to_string(),
    };

    if looks_like_network_path(&path_str) {
        return EntryLocation::Rejected("network or device path");
    }
    let candidate = PathBuf::from(&path_str);
    let joined = if candidate.is_absolute() {
        candidate
    } else {
        if candidate.has_root() || matches!(candidate.components().next(), Some(Component::Prefix(_))) {
            // "\Music\a.flac" or "C:a.flac": drive-relative, ambiguous.
            return EntryLocation::Rejected("drive-relative path");
        }
        match base_dir {
            Some(base) => base.join(candidate),
            None => return EntryLocation::Rejected("relative path without base"),
        }
    };
    let Some(normalized) = normalize_lexically(&joined) else {
        return EntryLocation::Rejected("path escapes its root");
    };
    if !local::is_supported_audio_file(&normalized) {
        return EntryLocation::Rejected("not a supported audio file");
    }
    EntryLocation::Local(normalized)
}

fn entry_label(hints: &EntryHints, fallback: &str) -> String {
    match (&hints.artist, &hints.title) {
        (Some(a), Some(t)) => format!("{a} - {t}"),
        (None, Some(t)) => t.clone(),
        _ => clean_text(fallback, 200).unwrap_or_else(|| "Unknown entry".into()),
    }
}

/// Parses `#EXTINF:<secs>[ attrs],<Artist> - <Title>` into hints.
fn parse_extinf(rest: &str, hints: &mut EntryHints) {
    let Some(comma) = find_extinf_comma(rest) else {
        return;
    };
    let head = &rest[..comma];
    let display = &rest[comma + 1..];
    let secs_str = head.split_whitespace().next().unwrap_or("");
    if let Ok(secs) = secs_str.parse::<f64>() {
        if secs.is_finite() && secs > 0.0 && secs < 86_400.0 {
            hints.duration_ms = Some((secs * 1000.0) as u64);
        }
    }
    let display = display.trim();
    if let Some((artist, title)) = display.split_once(" - ") {
        hints.artist = clean_text(artist, MAX_TEXT_LEN);
        hints.title = clean_text(title, MAX_TEXT_LEN);
    } else {
        hints.title = clean_text(display, MAX_TEXT_LEN);
    }
}

/// The display-title comma is the first one outside double-quoted attribute values.
fn find_extinf_comma(s: &str) -> Option<usize> {
    let mut in_quotes = false;
    for (i, c) in s.char_indices() {
        match c {
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => return Some(i),
            _ => {}
        }
    }
    None
}

fn parse_m3u(text: &str, base_dir: Option<&Path>) -> ParsedPlaylist {
    let mut out = ParsedPlaylist::default();
    let mut pending = EntryHints::default();
    for line in text.lines() {
        if out.entries.len() >= MAX_PLAYLIST_ENTRIES {
            break;
        }
        let line = line.trim().trim_start_matches('\u{feff}');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix('#') {
            if let Some(v) = rest.strip_prefix("EXTINF:") {
                parse_extinf(v, &mut pending);
            } else if let Some(v) = rest.strip_prefix("EXTALB:") {
                pending.album = clean_text(v, MAX_TEXT_LEN);
            } else if let Some(v) = rest.strip_prefix("EXTART:") {
                if pending.artist.is_none() {
                    pending.artist = clean_text(v, MAX_TEXT_LEN);
                }
            } else if let Some(v) = rest.strip_prefix("PLAYLIST:") {
                out.name = clean_text(v, MAX_NAME_LEN);
            }
            continue;
        }
        let hints = std::mem::take(&mut pending);
        let label = entry_label(&hints, line);
        out.entries.push(PlaylistEntry {
            locations: vec![classify_location(line, base_dir)],
            hints,
            label,
        });
    }
    out
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonPlaylist {
    format: String,
    version: u32,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exported_at: Option<String>,
    #[serde(default)]
    tracks: Vec<JsonTrack>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonTrack {
    provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relative_path: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    isrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    artwork_url: Option<String>,
}

fn parse_json_playlist(text: &str, base_dir: Option<&Path>) -> Result<ParsedPlaylist, String> {
    let doc: JsonPlaylist =
        serde_json::from_str(text).map_err(|e| format!("Not a Synapse playlist file: {e}"))?;
    if doc.format != JSON_FORMAT_TAG {
        return Err("Not a Synapse playlist file (unknown format tag)".into());
    }
    if doc.version > JSON_FORMAT_VERSION {
        return Err(format!(
            "This playlist was made by a newer Synapse (format v{})",
            doc.version
        ));
    }
    let mut out = ParsedPlaylist {
        name: clean_text(&doc.name, MAX_NAME_LEN),
        description: doc.description.as_deref().and_then(|d| clean_text(d, 1000)),
        entries: Vec::new(),
    };
    for t in doc.tracks.into_iter().take(MAX_PLAYLIST_ENTRIES) {
        let hints = EntryHints {
            title: clean_text(&t.title, MAX_TEXT_LEN),
            artist: clean_text(&t.artist, MAX_TEXT_LEN),
            album: t.album.as_deref().and_then(|a| clean_text(a, MAX_TEXT_LEN)),
            duration_ms: t.duration_ms.filter(|d| *d < 86_400_000),
            isrc: t.isrc.as_deref().and_then(sanitize_isrc),
            artwork_url: t.artwork_url.as_deref().and_then(sanitize_artwork_url),
        };
        let mut locations = Vec::new();
        match t.provider.to_ascii_lowercase().as_str() {
            "local" => {
                if let Some(rel) = t.relative_path.as_deref() {
                    // A relative entry must stay relative: never let it carry an absolute path.
                    // `C:\...` is not absolute to a macOS/Linux `Path`, so check its shape there.
                    let p = Path::new(rel);
                    let foreign_drive = cfg!(not(windows)) && has_drive_letter(rel);
                    if !p.is_absolute() && !p.has_root() && uri_scheme(rel).is_none() && !foreign_drive {
                        locations.push(classify_location(rel, base_dir));
                    }
                }
                if let Some(abs) = t.path.as_deref() {
                    locations.push(classify_location(abs, None));
                }
                if locations.is_empty() {
                    locations.push(EntryLocation::Rejected("local entry without a path"));
                }
            }
            "spotify" => {
                let raw = t.id.as_deref().unwrap_or("");
                let id = raw.strip_prefix("spotify:track:").unwrap_or(raw);
                locations.push(if is_spotify_id(id) {
                    EntryLocation::Spotify(id.to_string())
                } else {
                    EntryLocation::Rejected("unsupported Spotify ID")
                });
            }
            "netease" => {
                let raw = t.id.as_deref().unwrap_or("");
                let id = raw.strip_prefix("netease:").unwrap_or(raw);
                locations.push(if is_netease_id(id) {
                    EntryLocation::Netease(id.to_string())
                } else {
                    EntryLocation::Rejected("unsupported NetEase ID")
                });
            }
            _ => locations.push(EntryLocation::Rejected("unsupported provider")),
        }
        let label = entry_label(&hints, t.path.as_deref().or(t.id.as_deref()).unwrap_or(""));
        out.entries.push(PlaylistEntry {
            locations,
            hints,
            label,
        });
    }
    Ok(out)
}

fn provider_track(loc: &EntryLocation, hints: &EntryHints) -> Option<Track> {
    let (provider, id, provider_id, format) = match loc {
        EntryLocation::Spotify(id) => (
            ProviderKind::Spotify,
            format!("spotify:track:{id}"),
            id.clone(),
            None,
        ),
        EntryLocation::Netease(id) => (
            ProviderKind::Netease,
            format!("netease:{id}"),
            id.clone(),
            Some("NETEASE".to_string()),
        ),
        _ => return None,
    };
    Some(Track {
        id: id.clone(),
        provider,
        provider_id,
        title: hints.title.clone().unwrap_or_else(|| "Unknown Title".into()),
        artist_name: hints.artist.clone().unwrap_or_else(|| "Unknown Artist".into()),
        artist_id: None,
        album_title: hints.album.clone().unwrap_or_default(),
        album_id: None,
        album_artist: None,
        track_number: None,
        disc_number: None,
        duration_ms: hints.duration_ms.unwrap_or(0),
        artwork_url: hints.artwork_url.clone(),
        public_artwork_url: hints.artwork_url.clone(),
        preview_url: None,
        stream_uri: Some(id),
        isrc: hints.isrc.clone(),
        release_year: None,
        explicit: false,
        bitrate_kbps: None,
        format,
        is_favorite: false,
        is_preview_only: false,
    })
}

fn match_key(artist: &str, title: &str) -> String {
    format!(
        "{}\u{1f}{}",
        artist.trim().to_lowercase(),
        title.trim().to_lowercase()
    )
}

/// Resolves parsed entries to tracks, indexing referenced local files through the normal
/// local scanner so their metadata comes from their own tags.
fn resolve_entries(
    db: &Database,
    parsed: &ParsedPlaylist,
) -> (Vec<Track>, ResolveStats) {
    let mut stats = ResolveStats::default();

    // Pick each entry's first local candidate that exists on disk.
    let mut slots: Vec<Slot> = Vec::with_capacity(parsed.entries.len());
    let mut files_to_index: Vec<PathBuf> = Vec::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    for entry in &parsed.entries {
        let mut slot = Slot::Missing;
        let mut any_rejected = false;
        for loc in &entry.locations {
            match loc {
                EntryLocation::Local(p) => {
                    if p.is_file() {
                        let key = local::canonical_track_id(p);
                        if seen_files.insert(key.clone()) {
                            files_to_index.push(p.clone());
                        }
                        slot = Slot::Local(key);
                        break;
                    }
                }
                EntryLocation::Spotify(_) | EntryLocation::Netease(_) => {
                    if let Some(t) = provider_track(loc, &entry.hints) {
                        slot = Slot::Provider(Box::new(t));
                        break;
                    }
                }
                EntryLocation::Rejected(reason) => {
                    debug!("Playlist entry rejected ({reason}): {}", entry.label);
                    any_rejected = true;
                }
            }
        }
        if matches!(slot, Slot::Missing) && any_rejected && entry.locations.iter().all(|l| matches!(l, EntryLocation::Rejected(_))) {
            slot = Slot::Rejected;
        }
        slots.push(slot);
    }

    let mut indexed: HashMap<String, Track> = HashMap::new();
    if !files_to_index.is_empty() {
        match local::import_files(db, &files_to_index) {
            Ok((tracks, _)) => {
                for t in tracks {
                    indexed.insert(t.id.clone(), t);
                }
            }
            Err(e) => warn!("Indexing playlist files failed: {e}"),
        }
    }

    // Fallback for moved files: match the library by artist + title, built lazily once.
    let mut library_by_tags: Option<HashMap<String, Track>> = None;

    let mut tracks = Vec::with_capacity(slots.len());
    let mut seen_ids: HashSet<String> = HashSet::new();
    for (slot, entry) in slots.into_iter().zip(parsed.entries.iter()) {
        let resolved = match slot {
            Slot::Local(id) => indexed.get(&id).cloned().map(|t| {
                stats.local += 1;
                t
            }),
            Slot::Provider(t) => {
                stats.provider += 1;
                Some(*t)
            }
            Slot::Rejected => {
                stats.rejected += 1;
                continue;
            }
            Slot::Missing => None,
        };
        let resolved = resolved.or_else(|| {
            let wants_local = entry
                .locations
                .iter()
                .any(|l| matches!(l, EntryLocation::Local(_)));
            let (Some(artist), Some(title)) = (&entry.hints.artist, &entry.hints.title) else {
                return None;
            };
            if !wants_local {
                return None;
            }
            let map = library_by_tags.get_or_insert_with(|| {
                let mut m = HashMap::new();
                for t in db.get_local_tracks() {
                    m.entry(match_key(&t.artist_name, &t.title)).or_insert(t);
                }
                m
            });
            map.get(&match_key(artist, title)).cloned().map(|t| {
                stats.matched_by_tags += 1;
                t
            })
        });
        match resolved {
            Some(t) => {
                if seen_ids.insert(t.id.clone()) {
                    tracks.push(t);
                } else {
                    stats.duplicates += 1;
                }
            }
            None => {
                stats.missing_count += 1;
                if stats.missing.len() < MAX_REPORTED_MISSING {
                    stats.missing.push(entry.label.clone());
                }
            }
        }
    }
    (tracks, stats)
}

enum Slot {
    Local(String),
    Provider(Box<Track>),
    Rejected,
    Missing,
}

#[derive(Debug, Default)]
struct ResolveStats {
    local: usize,
    matched_by_tags: usize,
    provider: usize,
    duplicates: usize,
    rejected: usize,
    missing_count: usize,
    missing: Vec<String>,
}

fn read_playlist_file(path: &Path) -> Result<(ParsedPlaylist, &'static str), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Cannot read playlist: {e}"))?;
    if !meta.is_file() {
        return Err("The selected item is not a file".into());
    }
    if meta.len() > MAX_PLAYLIST_FILE_BYTES {
        return Err("Playlist file is too large (over 8 MB)".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Cannot read playlist: {e}"))?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    // .m3u is often Latin-1/ANSI; decode losslessly when it is not valid UTF-8.
    let text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => e.into_bytes().iter().map(|&b| b as char).collect(),
    };
    let base_dir = path.parent();
    match ext.as_str() {
        "json" => parse_json_playlist(&text, base_dir).map(|p| (p, "json")),
        "m3u" | "m3u8" => Ok((parse_m3u(&text, base_dir), if ext == "m3u" { "m3u" } else { "m3u8" })),
        _ => Err("Unsupported playlist file type (use .m3u, .m3u8 or .json)".into()),
    }
}

/// Imports a playlist file the user picked into a new local playlist.
pub fn import_playlist_from_path(db: &Database, path: &Path) -> Result<PlaylistImportReport, String> {
    let (parsed, source_format) = read_playlist_file(path)?;
    if parsed.entries.is_empty() {
        return Err("The playlist has no entries".into());
    }
    let (tracks, stats) = resolve_entries(db, &parsed);
    if tracks.is_empty() {
        return Err(format!(
            "None of the {} entries could be found or used ({} missing, {} refused)",
            parsed.entries.len(),
            stats.missing_count,
            stats.rejected
        ));
    }
    let name = parsed
        .name
        .clone()
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| clean_text(s, MAX_NAME_LEN))
        })
        .unwrap_or_else(|| "Imported Playlist".into());
    let created = db.create_playlist(&name, parsed.description.clone())?;
    let added = db.append_tracks_to_playlist(&created.id, &tracks)?;
    let playlist = db.get_playlist_detail(&created.id)?;
    Ok(PlaylistImportReport {
        playlist,
        source_format: source_format.into(),
        entries_read: parsed.entries.len(),
        tracks_added: added,
        local_tracks: stats.local,
        local_matched_by_tags: stats.matched_by_tags,
        provider_tracks: stats.provider,
        duplicates_skipped: stats.duplicates,
        rejected: stats.rejected,
        missing_count: stats.missing_count,
        missing: stats.missing,
    })
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

fn one_line(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .to_string()
}

fn local_track_path(t: &Track) -> Option<&str> {
    if t.provider != ProviderKind::Local {
        return None;
    }
    t.stream_uri.as_deref().filter(|s| !s.is_empty())
}

/// Path relative to `base` when the track lives inside it, for portable playlists.
fn relative_to(base: &Path, target: &str) -> Option<String> {
    let rel = Path::new(target).strip_prefix(base).ok()?;
    let s = rel.to_string_lossy().to_string();
    (!s.is_empty()).then_some(s)
}

fn provider_uri(t: &Track) -> Option<String> {
    match t.provider {
        ProviderKind::Spotify => {
            let id = t.provider_id.strip_prefix("spotify:track:").unwrap_or(&t.provider_id);
            is_spotify_id(id).then(|| format!("spotify:track:{id}"))
        }
        ProviderKind::Netease => {
            let id = t.provider_id.strip_prefix("netease:").unwrap_or(&t.provider_id);
            is_netease_id(id).then(|| format!("netease:{id}"))
        }
        _ => None,
    }
}

fn render_m3u8(playlist: &Playlist, tracks: &[Track], base_dir: Option<&Path>) -> (String, usize, usize) {
    let mut out = String::from("#EXTM3U\n");
    out.push_str(&format!("#PLAYLIST:{}\n", one_line(&playlist.name)));
    let (mut written, mut skipped) = (0usize, 0usize);
    for t in tracks {
        let location = if let Some(p) = local_track_path(t) {
            base_dir
                .and_then(|b| relative_to(b, p))
                .unwrap_or_else(|| p.to_string())
        } else if let Some(uri) = provider_uri(t) {
            uri
        } else {
            skipped += 1;
            continue;
        };
        let secs = if t.duration_ms > 0 {
            (t.duration_ms / 1000).max(1) as i64
        } else {
            -1
        };
        out.push_str(&format!(
            "#EXTINF:{secs},{} - {}\n",
            one_line(&t.artist_name),
            one_line(&t.title)
        ));
        if !t.album_title.trim().is_empty() {
            out.push_str(&format!("#EXTALB:{}\n", one_line(&t.album_title)));
        }
        out.push_str(&one_line(&location));
        out.push('\n');
        written += 1;
    }
    (out, written, skipped)
}

fn render_json(playlist: &Playlist, tracks: &[Track], base_dir: Option<&Path>) -> Result<(String, usize, usize), String> {
    let mut items = Vec::with_capacity(tracks.len());
    let mut skipped = 0usize;
    for t in tracks {
        let mut item = JsonTrack {
            title: t.title.clone(),
            artist: t.artist_name.clone(),
            album: Some(t.album_title.clone()).filter(|a| !a.trim().is_empty()),
            duration_ms: Some(t.duration_ms).filter(|d| *d > 0),
            isrc: t.isrc.clone(),
            ..Default::default()
        };
        if let Some(p) = local_track_path(t) {
            item.provider = "local".into();
            item.relative_path = base_dir.and_then(|b| relative_to(b, p));
            item.path = Some(p.to_string());
        } else if let Some(uri) = provider_uri(t) {
            item.provider = match t.provider {
                ProviderKind::Spotify => "spotify".into(),
                _ => "netease".into(),
            };
            item.id = Some(uri);
            item.artwork_url = t
                .public_artwork_url
                .as_deref()
                .or(t.artwork_url.as_deref())
                .and_then(sanitize_artwork_url);
        } else {
            skipped += 1;
            continue;
        }
        items.push(item);
    }
    let written = items.len();
    let doc = JsonPlaylist {
        format: JSON_FORMAT_TAG.into(),
        version: JSON_FORMAT_VERSION,
        name: playlist.name.clone(),
        description: playlist.description.clone(),
        exported_at: Some(chrono::Utc::now().to_rfc3339()),
        tracks: items,
    };
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    Ok((text, written, skipped))
}

pub fn export_playlist_to_path(
    db: &Database,
    playlist_id: &str,
    format: PlaylistFileFormat,
    path: &Path,
) -> Result<PlaylistExportReport, String> {
    let playlist = db.get_playlist_detail(playlist_id)?;
    let tracks = playlist.tracks.clone().unwrap_or_default();
    let base_dir = path.parent();
    let (text, written, skipped) = match format {
        PlaylistFileFormat::M3u8 => render_m3u8(&playlist, &tracks, base_dir),
        PlaylistFileFormat::Json => render_json(&playlist, &tracks, base_dir)?,
    };
    // Write beside the target, then swap in, so a failed write never leaves half a file.
    let tmp = path.with_extension(format!(
        "{}.synapse-tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("tmp")
    ));
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| format!("Cannot write playlist: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Cannot write playlist: {e}"));
    }
    Ok(PlaylistExportReport {
        file_name: path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        format,
        tracks_written: written,
        tracks_skipped: skipped,
    })
}

fn safe_file_stem(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let s = s.trim().trim_end_matches('.').to_string();
    if s.is_empty() {
        "playlist".into()
    } else {
        s.chars().take(100).collect()
    }
}

// ---------------------------------------------------------------------------
// Folder monitor
// ---------------------------------------------------------------------------

fn path_key(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn file_mtime_secs(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Default)]
struct FolderPlan {
    available: bool,
    complete: bool,
    files_seen: usize,
    /// New or modified audio files to (re)index.
    changed: Vec<PathBuf>,
    /// Indexed paths (as stored) that are gone from disk.
    removed: Vec<String>,
}

/// Compares one folder on disk with the indexed `(path_key -> (stored_path, mtime))` map.
/// Only reads directory metadata; never opens audio files.
fn plan_folder(
    root: &Path,
    known: &HashMap<String, (String, i64)>,
    skip_unreadable: &HashMap<String, i64>,
) -> FolderPlan {
    let mut plan = FolderPlan::default();
    if !root.is_dir() {
        return plan;
    }
    plan.available = true;
    plan.complete = true;
    let mut seen: HashSet<String> = HashSet::new();
    for entry in WalkDir::new(root).follow_links(true) {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                debug!("Library monitor walk error under {}: {e}", root.display());
                plan.complete = false;
                if e.depth() == 0 {
                    plan.available = false;
                    return plan;
                }
                continue;
            }
        };
        if !entry.file_type().is_file() || !local::is_supported_audio_file(entry.path()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            plan.complete = false;
            continue;
        };
        plan.files_seen += 1;
        let mtime = file_mtime_secs(&meta);
        let path_str = entry.path().to_string_lossy().to_string();
        let key = path_key(&path_str);
        let is_known_current = known.get(&key).map(|(_, m)| *m == mtime).unwrap_or(false);
        let is_known_unreadable = skip_unreadable.get(&key) == Some(&mtime);
        if !is_known_current && !is_known_unreadable {
            plan.changed.push(entry.path().to_path_buf());
        }
        seen.insert(key);
    }

    if !plan.complete {
        return plan;
    }
    let root_key = path_key(&root.to_string_lossy());
    let prefix = format!("{root_key}\\");
    let under_root: Vec<(&String, &String)> = known
        .iter()
        .filter(|(k, _)| k.starts_with(&prefix))
        .map(|(k, (stored, _))| (k, stored))
        .collect();
    // A folder that suddenly reads empty while tracks are indexed under it is more likely
    // an offline cloud or network drive than a deliberate wipe: keep everything.
    if plan.files_seen == 0 && !under_root.is_empty() {
        plan.complete = false;
        return plan;
    }
    plan.removed = under_root
        .into_iter()
        .filter(|(k, _)| !seen.contains(*k))
        .map(|(_, stored)| stored.clone())
        .collect();
    plan
}

/// Runs one monitor pass over the registered folders, applying changes to the database.
fn run_monitor_pass(db: &Database, unreadable: &Mutex<HashMap<String, i64>>) -> MonitorPassReport {
    let started = Instant::now();
    let folders = db.get_local_folders();
    let known: HashMap<String, (String, i64)> = db
        .local_track_file_mtimes()
        .into_iter()
        .map(|(p, m)| (path_key(&p), (p, m)))
        .collect();
    let skip = unreadable.lock().map(|g| g.clone()).unwrap_or_default();

    let mut report = MonitorPassReport::default();
    let mut changed: Vec<PathBuf> = Vec::new();
    let mut changed_keys: HashSet<String> = HashSet::new();
    let mut removed: Vec<String> = Vec::new();
    for folder in &folders {
        report.folders_checked += 1;
        let plan = plan_folder(Path::new(folder), &known, &skip);
        if !plan.available {
            report.missing_folders.push(folder.clone());
            continue;
        }
        if !plan.complete {
            report.partial_folders.push(folder.clone());
        }
        report.files_seen += plan.files_seen;
        for p in plan.changed {
            if changed_keys.insert(path_key(&p.to_string_lossy())) {
                changed.push(p);
            }
        }
        removed.extend(plan.removed);
    }
    // A file seen under one registered folder is never "removed" because another,
    // nested registration missed it.
    removed.retain(|p| !changed_keys.contains(&path_key(p)));
    removed.sort();
    removed.dedup();

    if !changed.is_empty() {
        match local::import_files(db, &changed) {
            Ok((tracks, _)) => {
                report.tracks_updated = tracks.len();
                let ok: HashSet<String> = tracks
                    .iter()
                    .filter_map(|t| t.stream_uri.as_deref().map(path_key))
                    .collect();
                if let Ok(mut guard) = unreadable.lock() {
                    for p in &changed {
                        let s = p.to_string_lossy();
                        let key = path_key(&s);
                        if ok.contains(&key) {
                            guard.remove(&key);
                        } else if let Ok(meta) = std::fs::metadata(p) {
                            guard.insert(key, file_mtime_secs(&meta));
                            report.unreadable_files += 1;
                        }
                    }
                }
            }
            Err(e) => warn!("Library monitor indexing failed: {e}"),
        }
    }
    if !removed.is_empty() {
        match db.delete_local_tracks_by_paths(&removed) {
            Ok(n) => report.tracks_removed = n,
            Err(e) => warn!("Library monitor removal failed: {e}"),
        }
    }
    report.duration_ms = started.elapsed().as_millis() as u64;
    report.finished_at = chrono::Utc::now().timestamp();
    report
}

struct MonitorShared {
    wake: tokio::sync::Notify,
    started: AtomicBool,
    scanning: AtomicBool,
    last_report: Mutex<Option<MonitorPassReport>>,
    unreadable: Mutex<HashMap<String, i64>>,
}

fn monitor() -> &'static MonitorShared {
    static SHARED: OnceLock<MonitorShared> = OnceLock::new();
    SHARED.get_or_init(|| MonitorShared {
        wake: tokio::sync::Notify::new(),
        started: AtomicBool::new(false),
        scanning: AtomicBool::new(false),
        last_report: Mutex::new(None),
        unreadable: Mutex::new(HashMap::new()),
    })
}

fn load_monitor_settings(db: &Database) -> LibraryMonitorSettings {
    db.get_kv(KV_MONITOR_SETTINGS)
        .and_then(|raw| serde_json::from_str::<LibraryMonitorSettings>(&raw).ok())
        .unwrap_or_default()
        .clamped()
}

fn monitor_status(db: &Database) -> LibraryMonitorStatus {
    let settings = load_monitor_settings(db);
    let shared = monitor();
    LibraryMonitorStatus {
        enabled: settings.enabled,
        interval_secs: settings.interval_secs,
        min_interval_secs: MIN_MONITOR_INTERVAL_SECS,
        max_interval_secs: MAX_MONITOR_INTERVAL_SECS,
        running: shared.started.load(Ordering::SeqCst),
        scanning: shared.scanning.load(Ordering::SeqCst),
        folders: db
            .get_local_folders()
            .into_iter()
            .map(|path| FolderHealth {
                available: Path::new(&path).is_dir(),
                path,
            })
            .collect(),
        last_report: shared.last_report.lock().ok().and_then(|g| g.clone()),
    }
}

/// Runs one pass unless another is in flight. Returns None when skipped.
async fn monitor_pass_and_notify(app: &AppHandle, state: &Arc<AppState>) -> Option<MonitorPassReport> {
    let shared = monitor();
    if shared
        .scanning
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return None;
    }
    let db = Arc::clone(&state.db);
    let result = tokio::task::spawn_blocking(move || run_monitor_pass(&db, &monitor().unreadable)).await;
    shared.scanning.store(false, Ordering::SeqCst);
    let report = match result {
        Ok(r) => r,
        Err(e) => {
            warn!("Library monitor task failed: {e}");
            return None;
        }
    };
    if let Ok(mut g) = shared.last_report.lock() {
        *g = Some(report.clone());
    }
    if report.tracks_updated > 0 || report.tracks_removed > 0 {
        info!(
            "Library monitor: {} updated, {} removed in {} ms",
            report.tracks_updated, report.tracks_removed, report.duration_ms
        );
        let _ = app.emit(LIBRARY_UPDATED_EVENT, &report);
        state.emit_provider_status().await;
    }
    let _ = app.emit(MONITOR_EVENT, &report);
    Some(report)
}

/// Startup hook: starts the background folder monitor once. Call from `setup`.
/// The first pass waits one interval, since startup already rescans the library.
pub fn start_library_monitor(app: AppHandle, state: Arc<AppState>) {
    let shared = monitor();
    if shared.started.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            let settings = load_monitor_settings(&state.db);
            let wait = if settings.enabled {
                Duration::from_secs(settings.interval_secs)
            } else {
                Duration::from_secs(MAX_MONITOR_INTERVAL_SECS)
            };
            let woken = tokio::select! {
                _ = tokio::time::sleep(wait) => false,
                _ = monitor().wake.notified() => true,
            };
            if woken {
                // Settings changed: re-read them and restart the wait.
                continue;
            }
            if load_monitor_settings(&state.db).enabled && !state.db.get_local_folders().is_empty() {
                monitor_pass_and_notify(&app, &state).await;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Opens a file dialog for a .m3u, .m3u8 or Synapse .json playlist and imports it as a new
/// local playlist. Returns None if the user cancels.
#[tauri::command]
pub async fn library_import_playlist(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<PlaylistImportReport>, String> {
    let picker_app = app.clone();
    let picked = tokio::task::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        picker_app
            .dialog()
            .file()
            .set_title("Import Playlist — SYNAPSE")
            .add_filter("Playlists", &["m3u8", "m3u", "json"])
            .blocking_pick_file()
            .and_then(|fp| fp.into_path().ok())
    })
    .await
    .map_err(|e| format!("File picker failed: {e}"))?;
    let Some(path) = picked else {
        return Ok(None);
    };
    let db = Arc::clone(&state.db);
    let report = tokio::task::spawn_blocking(move || import_playlist_from_path(&db, &path))
        .await
        .map_err(|e| format!("Playlist import failed: {e}"))??;
    let _ = app.emit(LIBRARY_UPDATED_EVENT, &report.playlist.id);
    if report.local_tracks > 0 {
        state.emit_provider_status().await;
    }
    Ok(Some(report))
}

/// Opens a save dialog and writes the playlist as M3U8 or portable JSON.
/// Returns None if the user cancels.
#[tauri::command]
pub async fn library_export_playlist(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    playlist_id: String,
    format: PlaylistFileFormat,
) -> Result<Option<PlaylistExportReport>, String> {
    let playlist = state.db.get_playlist_detail(&playlist_id)?;
    let ext = match format {
        PlaylistFileFormat::M3u8 => "m3u8",
        PlaylistFileFormat::Json => "json",
    };
    let suggested = format!("{}.{ext}", safe_file_stem(&playlist.name));
    let picked = tokio::task::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let filter_name = if ext == "json" { "Synapse Playlist" } else { "M3U8 Playlist" };
        app.dialog()
            .file()
            .set_title("Export Playlist — SYNAPSE")
            .set_file_name(&suggested)
            .add_filter(filter_name, &[ext])
            .blocking_save_file()
            .and_then(|fp| fp.into_path().ok())
    })
    .await
    .map_err(|e| format!("Save dialog failed: {e}"))?;
    let Some(mut path) = picked else {
        return Ok(None);
    };
    let has_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false);
    if !has_ext {
        let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
        name.push(format!(".{ext}"));
        path.set_file_name(name);
    }
    let db = Arc::clone(&state.db);
    let report = tokio::task::spawn_blocking(move || {
        export_playlist_to_path(&db, &playlist_id, format, &path)
    })
    .await
    .map_err(|e| format!("Playlist export failed: {e}"))??;
    Ok(Some(report))
}

#[tauri::command]
pub fn library_monitor_status(state: State<'_, Arc<AppState>>) -> LibraryMonitorStatus {
    monitor_status(&state.db)
}

#[tauri::command]
pub fn library_monitor_configure(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
    interval_secs: u64,
) -> Result<LibraryMonitorStatus, String> {
    let settings = LibraryMonitorSettings {
        enabled,
        interval_secs,
    }
    .clamped();
    let raw = serde_json::to_string(&settings).map_err(|e| e.to_string())?;
    state.db.set_kv(KV_MONITOR_SETTINGS, &raw)?;
    monitor().wake.notify_one();
    Ok(monitor_status(&state.db))
}

/// Checks every registered folder now. Works whether or not automatic monitoring is on.
#[tauri::command]
pub async fn library_monitor_check_now(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<LibraryMonitorStatus, String> {
    let state_arc = Arc::clone(&*state);
    if monitor_pass_and_notify(&app, &state_arc).await.is_none() && !monitor().scanning.load(Ordering::SeqCst) {
        return Err("Folder check failed".into());
    }
    Ok(monitor_status(&state.db))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("synapse_libtools_{tag}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A tiny valid 16-bit mono PCM WAV, readable by lofty.
    fn write_wav(path: &Path) {
        let samples: u32 = 800;
        let data_len = samples * 2;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes()); // PCM
        b.extend_from_slice(&1u16.to_le_bytes()); // mono
        b.extend_from_slice(&8000u32.to_le_bytes());
        b.extend_from_slice(&16000u32.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        b.resize(b.len() + data_len as usize, 0);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b).unwrap();
    }

    #[test]
    fn classify_rejects_remote_and_network_locations() {
        let base = Path::new(r"C:\Lists");
        for bad in [
            "http://evil.example/a.mp3",
            "https://evil.example/a.flac",
            r"\\server\share\a.flac",
            "//server/share/a.flac",
            r"\\?\C:\a.flac",
            r"\\.\pipe\x.flac",
            "file://server/share/a.flac",
            "smb://server/a.flac",
            "javascript:alert(1)",
            "spotify:track:short",
            "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
            "netease:12ab",
            r"C:\Music\cover.jpg",
        ] {
            assert!(
                matches!(classify_location(bad, Some(base)), EntryLocation::Rejected(_)),
                "should reject {bad}"
            );
        }
    }

    #[test]
    fn classify_accepts_paths_and_provider_ids() {
        let base = Path::new(r"C:\Lists");
        assert_eq!(
            classify_location("spotify:track:4uLU6hMCjMI75M1A2tKUQC", Some(base)),
            EntryLocation::Spotify("4uLU6hMCjMI75M1A2tKUQC".into())
        );
        assert_eq!(
            classify_location(
                "https://open.spotify.com/intl-de/track/4uLU6hMCjMI75M1A2tKUQC?si=x",
                Some(base)
            ),
            EntryLocation::Spotify("4uLU6hMCjMI75M1A2tKUQC".into())
        );
        assert_eq!(
            classify_location("netease:186016", Some(base)),
            EntryLocation::Netease("186016".into())
        );
        #[cfg(windows)]
        {
            assert_eq!(
                classify_location(r"..\Music\Album\01 Song.flac", Some(base)),
                EntryLocation::Local(PathBuf::from(r"C:\Music\Album\01 Song.flac"))
            );
            assert_eq!(
                classify_location("file:///C:/Music/My%20Song.mp3", Some(base)),
                EntryLocation::Local(PathBuf::from(r"C:\Music\My Song.mp3"))
            );
            assert!(matches!(
                classify_location(r"C:a.flac", Some(base)),
                EntryLocation::Rejected(_)
            ));
            assert!(matches!(
                classify_location(r"..\..\..\a.flac", Some(base)),
                EntryLocation::Rejected(_)
            ));
        }
        assert!(matches!(
            classify_location("song.flac", None),
            EntryLocation::Rejected(_)
        ));
    }

    #[test]
    fn m3u_parser_reads_extinf_hints() {
        let text = "\u{feff}#EXTM3U\n#PLAYLIST:Late Night\n#EXTINF:215 tvg-name=\"a,b\",Boards - Roygbiv\n#EXTALB:Music Has the Right\nspotify:track:4uLU6hMCjMI75M1A2tKUQC\n\n# comment\nhttps://x.test/a.mp3\n";
        let p = parse_m3u(text, None);
        assert_eq!(p.name.as_deref(), Some("Late Night"));
        assert_eq!(p.entries.len(), 2);
        let h = &p.entries[0].hints;
        assert_eq!(h.artist.as_deref(), Some("Boards"));
        assert_eq!(h.title.as_deref(), Some("Roygbiv"));
        assert_eq!(h.album.as_deref(), Some("Music Has the Right"));
        assert_eq!(h.duration_ms, Some(215_000));
        assert!(matches!(p.entries[1].locations[0], EntryLocation::Rejected(_)));
        // Hints never leak from one entry to the next.
        assert!(p.entries[1].hints.title.is_none());
    }

    #[test]
    fn artwork_urls_are_allowlisted() {
        assert!(sanitize_artwork_url("https://i.scdn.co/image/ab67").is_some());
        assert!(sanitize_artwork_url("https://p1.music.126.net/x.jpg").is_some());
        assert!(sanitize_artwork_url("http://i.scdn.co/image/ab67").is_none());
        assert!(sanitize_artwork_url("https://i.scdn.co.evil.test/x").is_none());
        assert!(sanitize_artwork_url("https://music.126.net.evil.test/x").is_none());
        assert!(sanitize_artwork_url("https://127.0.0.1/x").is_none());
        assert!(sanitize_artwork_url("https://i.scdn.co:8443/x").is_none());
    }

    #[test]
    fn json_relative_path_cannot_smuggle_absolute_paths() {
        let text = r#"{"format":"synapse.playlist","version":1,"name":"X","tracks":[
            {"provider":"local","relativePath":"C:\\Windows\\a.flac","title":"a","artist":"b"},
            {"provider":"deezer","id":"123","title":"c","artist":"d"},
            {"provider":"spotify","id":"spotify:track:4uLU6hMCjMI75M1A2tKUQC","title":"e","artist":"f","artworkUrl":"https://evil.test/x.png"}
        ]}"#;
        let p = parse_json_playlist(text, Some(Path::new(r"C:\Lists"))).unwrap();
        assert!(matches!(p.entries[0].locations[0], EntryLocation::Rejected(_)));
        assert!(matches!(p.entries[1].locations[0], EntryLocation::Rejected(_)));
        assert!(matches!(p.entries[2].locations[0], EntryLocation::Spotify(_)));
        assert!(p.entries[2].hints.artwork_url.is_none());
        assert!(parse_json_playlist(r#"{"format":"other","version":1,"name":"x"}"#, None).is_err());
        assert!(parse_json_playlist(r#"{"format":"synapse.playlist","version":99,"name":"x"}"#, None).is_err());
    }

    #[test]
    fn export_then_import_round_trips_local_and_provider_tracks() {
        let root = temp_dir("roundtrip");
        let db = Database::open(&root.join("data")).unwrap();
        let music = root.join("music");
        let song = music.join("Album").join("01 Song.wav");
        write_wav(&song);

        let (tracks, _) = local::import_files(&db, &[song.clone()]).unwrap();
        assert_eq!(tracks.len(), 1);
        let local_track = tracks[0].clone();
        let spotify = provider_track(
            &EntryLocation::Spotify("4uLU6hMCjMI75M1A2tKUQC".into()),
            &EntryHints {
                title: Some("Roygbiv".into()),
                artist: Some("Boards".into()),
                duration_ms: Some(150_000),
                artwork_url: Some("https://i.scdn.co/image/ab67".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let pl = db.create_playlist("Mix: one/two", None).unwrap();
        assert_eq!(
            db.append_tracks_to_playlist(&pl.id, &[local_track.clone(), spotify.clone(), local_track.clone()])
                .unwrap(),
            2
        );

        for (format, ext) in [(PlaylistFileFormat::M3u8, "m3u8"), (PlaylistFileFormat::Json, "json")] {
            let out = music.join(format!("{}.{ext}", safe_file_stem("Mix: one/two")));
            let rep = export_playlist_to_path(&db, &pl.id, format, &out).unwrap();
            assert_eq!(rep.tracks_written, 2);
            let text = std::fs::read_to_string(&out).unwrap();
            // The local file is written relative to the playlist for portability.
            assert!(text.contains("01 Song.wav"));
            assert!(!text.contains(&music.to_string_lossy().to_string()) || ext == "json");

            let imported = import_playlist_from_path(&db, &out).unwrap();
            assert_eq!(imported.tracks_added, 2, "{ext}");
            assert_eq!(imported.local_tracks, 1);
            assert_eq!(imported.provider_tracks, 1);
            let ids: Vec<String> = imported
                .playlist
                .tracks
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect();
            assert_eq!(ids, vec![local_track.id.clone(), spotify.id.clone()]);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_matches_moved_files_by_tags_and_reports_missing() {
        let root = temp_dir("moved");
        let db = Database::open(&root.join("data")).unwrap();
        let song = root.join("music").join("Real Name.wav");
        write_wav(&song);
        let (tracks, _) = local::import_files(&db, &[song]).unwrap();
        let t = &tracks[0];
        let list = root.join("list.m3u");
        std::fs::write(
            &list,
            format!(
                "#EXTM3U\n#EXTINF:1,{} - {}\nD:\\gone\\elsewhere.wav\n#EXTINF:1,Nobody - Nothing\nnope.flac\n\\\\host\\share\\x.flac\n",
                t.artist_name, t.title
            ),
        )
        .unwrap();
        let rep = import_playlist_from_path(&db, &list).unwrap();
        assert_eq!(rep.tracks_added, 1);
        assert_eq!(rep.local_matched_by_tags, 1);
        assert_eq!(rep.missing_count, 1);
        assert_eq!(rep.missing, vec!["Nobody - Nothing".to_string()]);
        assert_eq!(rep.rejected, 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn monitor_plan_detects_changes_and_protects_missing_folders() {
        let root = temp_dir("monitor");
        let a = root.join("a.flac");
        let b = root.join("sub").join("b.mp3");
        std::fs::write(&a, b"x").unwrap();
        std::fs::create_dir_all(b.parent().unwrap()).unwrap();
        std::fs::write(&b, b"y").unwrap();
        std::fs::write(root.join("notes.txt"), b"z").unwrap();
        let a_mtime = file_mtime_secs(&std::fs::metadata(&a).unwrap());

        let gone = root.join("gone.flac").to_string_lossy().to_string();
        let mut known = HashMap::new();
        known.insert(path_key(&a.to_string_lossy()), (a.to_string_lossy().to_string(), a_mtime));
        known.insert(path_key(&gone), (gone.clone(), 1));
        // A sibling folder with a shared prefix must never be touched.
        let sibling = format!("{}_2\\x.flac", root.to_string_lossy());
        known.insert(path_key(&sibling), (sibling.clone(), 1));

        let plan = plan_folder(&root, &known, &HashMap::new());
        assert!(plan.available && plan.complete);
        assert_eq!(plan.files_seen, 2);
        assert_eq!(plan.changed, vec![b.clone()]);
        assert_eq!(plan.removed, vec![gone.clone()]);

        // Unreadable files with an unchanged mtime are not retried every pass.
        let b_mtime = file_mtime_secs(&std::fs::metadata(&b).unwrap());
        let mut skip = HashMap::new();
        skip.insert(path_key(&b.to_string_lossy()), b_mtime);
        assert!(plan_folder(&root, &known, &skip).changed.is_empty());

        // Missing folder: unavailable, nothing removed.
        let missing = plan_folder(&root.join("nope"), &known, &HashMap::new());
        assert!(!missing.available && missing.removed.is_empty());

        // Folder that suddenly reads empty: nothing removed.
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let ghost = empty.join("ghost.flac").to_string_lossy().to_string();
        let mut known_empty = HashMap::new();
        known_empty.insert(path_key(&ghost), (ghost, 1));
        let p = plan_folder(&empty, &known_empty, &HashMap::new());
        assert!(p.available && !p.complete && p.removed.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn monitor_pass_indexes_new_files_and_removes_deleted_ones() {
        let root = temp_dir("pass");
        let db = Database::open(&root.join("data")).unwrap();
        let music = root.join("music");
        let keep = music.join("keep.wav");
        let drop = music.join("drop.wav");
        write_wav(&keep);
        write_wav(&drop);
        std::fs::write(music.join("broken.flac"), b"not audio").unwrap();
        db.add_local_folder(&music.to_string_lossy()).unwrap();
        db.add_local_folder(&root.join("unplugged").to_string_lossy()).unwrap();
        let unreadable = Mutex::new(HashMap::new());

        let r1 = run_monitor_pass(&db, &unreadable);
        assert_eq!(r1.tracks_updated, 2);
        assert_eq!(r1.unreadable_files, 1);
        assert_eq!(r1.missing_folders.len(), 1);
        assert_eq!(db.get_local_tracks().len(), 2);

        // Nothing changed: no re-indexing, broken file not retried.
        let r2 = run_monitor_pass(&db, &unreadable);
        assert_eq!((r2.tracks_updated, r2.tracks_removed, r2.unreadable_files), (0, 0, 0));

        std::fs::remove_file(&drop).unwrap();
        let r3 = run_monitor_pass(&db, &unreadable);
        assert_eq!(r3.tracks_removed, 1);
        assert_eq!(db.get_local_tracks().len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn safe_file_stem_strips_reserved_characters() {
        assert_eq!(safe_file_stem("a/b:c*?"), "a_b_c__");
        assert_eq!(safe_file_stem("  ..."), "playlist");
    }
}
