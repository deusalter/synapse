use crate::db::Database;
use crate::models::{
    AlbumDetail, AlbumSummary, DetectedMusicFolder, ProviderKind, ReleaseType, ScanReport, Track,
};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Instant, UNIX_EPOCH};
use tracing::{debug, warn};
use walkdir::WalkDir;

const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "mp3", "wav", "ogg", "m4a", "aac", "aiff", "aif",
];

const FOLDER_ART_NAMES: &[&str] = &[
    "cover.jpg",
    "cover.jpeg",
    "cover.png",
    "cover.webp",
    "folder.jpg",
    "folder.jpeg",
    "folder.png",
    "front.jpg",
    "front.jpeg",
    "front.png",
    "album.jpg",
    "album.png",
    "artwork.jpg",
    "artwork.png",
];

pub fn is_supported_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn canonical_album_id(album_artist: &str, album_title: &str) -> String {
    let mut hasher = Sha256::new();
    let norm = format!(
        "{}|{}",
        album_artist.trim().to_lowercase(),
        album_title.trim().to_lowercase()
    );
    hasher.update(norm.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("local:album:{}", &digest[..24])
}

pub fn canonical_track_id(path: &Path) -> String {
    let mut hasher = Sha256::new();
    let norm = path.to_string_lossy().replace('\\', "/").to_lowercase();
    hasher.update(norm.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("local:track:{}", &digest[..32])
}

fn sniff_image_ext(bytes: &[u8], mime: Option<&MimeType>) -> &'static str {
    if let Some(m) = mime {
        if let Some(ext) = m.ext() {
            return match ext {
                "png" => "png",
                "jpg" | "jpeg" => "jpg",
                "gif" => "gif",
                "bmp" => "bmp",
                "tif" | "tiff" => "tif",
                _ => "jpg",
            };
        }
        if let MimeType::Unknown(raw) = m {
            if raw.to_ascii_lowercase().contains("webp") {
                return "webp";
            }
        }
    }
    if bytes.len() >= 4 && bytes[0..4] == [0x89, b'P', b'N', b'G'] {
        "png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else if bytes.len() >= 3 && &bytes[0..3] == b"GIF" {
        "gif"
    } else {
        "jpg"
    }
}

fn cache_art_bytes(
    art_cache_dir: &Path,
    bytes: &[u8],
    ext: &str,
    seen_art: Option<&Mutex<HashSet<String>>>,
) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let hash = hex::encode(hasher.finalize());
    let filename = format!("{}.{ext}", &hash[..32]);

    let already_known = seen_art
        .and_then(|m| m.lock().ok().map(|s| s.contains(&filename)))
        .unwrap_or(false);
    if !already_known {
        let target = art_cache_dir.join(&filename);
        if !target.exists() {
            // Atomic temp-file + rename so parallel scanner workers never race on the same
            // embedded cover hash (avoids Windows ERROR_SHARING_VIOLATION and 0-byte reads).
            static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp_path = art_cache_dir.join(format!(".{filename}.{}.{seq}.tmp", std::process::id()));
            if let Err(e) = std::fs::write(&tmp_path, bytes) {
                warn!("Failed to stage cached album art {}: {e}", tmp_path.display());
                return None;
            }
            if let Err(e) = std::fs::rename(&tmp_path, &target) {
                let _ = std::fs::remove_file(&tmp_path);
                if !target.exists() {
                    warn!("Failed to commit cached album art {}: {e}", target.display());
                    return None;
                }
            }
        }
        if let Some(m) = seen_art {
            if let Ok(mut s) = m.lock() {
                s.insert(filename.clone());
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        Some(format!("http://synapse.localhost/art/local/{filename}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Some(format!("synapse://art/local/{filename}"))
    }
}

fn extract_embedded_art(
    tagged_file: &lofty::file::TaggedFile,
    art_cache_dir: &Path,
    seen_art: Option<&Mutex<HashSet<String>>>,
) -> Option<String> {
    let mut best_pic: Option<&Picture> = None;

    for tag in tagged_file.tags() {
        for pic in tag.pictures() {
            if pic.pic_type() == PictureType::CoverFront {
                best_pic = Some(pic);
                break;
            }
            if best_pic.is_none() {
                best_pic = Some(pic);
            }
        }
        if let Some(p) = best_pic {
            if p.pic_type() == PictureType::CoverFront {
                break;
            }
        }
    }

    let pic = best_pic?;
    let bytes = pic.data();
    let ext = sniff_image_ext(bytes, pic.mime_type());
    cache_art_bytes(art_cache_dir, bytes, ext, seen_art)
}

fn find_folder_art(
    dir: &Path,
    art_cache_dir: &Path,
    folder_art_cache: &mut HashMap<PathBuf, Option<String>>,
    seen_art: Option<&Mutex<HashSet<String>>>,
) -> Option<String> {
    if let Some(cached) = folder_art_cache.get(dir) {
        return cached.clone();
    }

    let mut found_path: Option<PathBuf> = None;
    if let Ok(entries) = std::fs::read_dir(dir) {
        let mut candidates: Vec<(usize, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                let lower = name.to_ascii_lowercase();
                if let Some(rank) = FOLDER_ART_NAMES.iter().position(|&c| c == lower) {
                    candidates.push((rank, p));
                }
            }
        }
        candidates.sort_by_key(|(rank, _)| *rank);
        found_path = candidates.into_iter().next().map(|(_, p)| p);
    }

    let result = found_path.and_then(|img_path| {
        let bytes = std::fs::read(&img_path).ok()?;
        let ext = img_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| match e.to_ascii_lowercase().as_str() {
                "png" => "png",
                "webp" => "webp",
                "gif" => "gif",
                _ => "jpg",
            })
            .unwrap_or_else(|| sniff_image_ext(&bytes, None));
        cache_art_bytes(art_cache_dir, &bytes, ext, seen_art)
    });

    folder_art_cache.insert(dir.to_path_buf(), result.clone());
    result
}

fn read_audio_track(
    path: &Path,
    known_mtime: Option<i64>,
    art_cache_dir: &Path,
    folder_art_cache: &mut HashMap<PathBuf, Option<String>>,
    seen_art: Option<&Mutex<HashSet<String>>>,
) -> Option<(Track, String, i64)> {
    let tagged_file = Probe::open(path)
        .ok()
        .and_then(|p| p.guess_file_type().ok())
        .and_then(|p| p.read().ok())
        .or_else(|| lofty::read_from_path(path).ok())?;

    let properties = tagged_file.properties();
    let duration_ms = properties.duration().as_millis() as u64;
    let bitrate_kbps = properties
        .audio_bitrate()
        .or_else(|| properties.overall_bitrate());

    let primary_tag = tagged_file
        .primary_tag()
        .or_else(|| tagged_file.first_tag());

    let fallback_title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();

    let fallback_album = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("Unknown Album")
        .to_string();

    let title = primary_tag
        .and_then(|t| t.title().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_title);

    let artist_name = primary_tag
        .and_then(|t| t.artist().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());

    let album_title = primary_tag
        .and_then(|t| t.album().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_album);

    let album_artist = primary_tag
        .and_then(|t| t.get_string(&ItemKey::AlbumArtist).map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| artist_name.clone());

    let track_number = primary_tag.and_then(|t| t.track());
    let disc_number = primary_tag.and_then(|t| t.disk());
    let release_year = primary_tag.and_then(|t| t.year()).map(|y| y as i32);
    let isrc = primary_tag
        .and_then(|t| t.get_string(&ItemKey::Isrc).map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty());

    let artwork_url = extract_embedded_art(&tagged_file, art_cache_dir, seen_art).or_else(|| {
        path.parent()
            .and_then(|dir| find_folder_art(dir, art_cache_dir, folder_art_cache, seen_art))
    });

    let format = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_uppercase());

    let id = canonical_track_id(path);
    let album_id = canonical_album_id(&album_artist, &album_title);
    let path_str = path.to_string_lossy().to_string();

    let mtime = known_mtime.unwrap_or_else(|| {
        std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    });

    let track = Track {
        id: id.clone(),
        provider: ProviderKind::Local,
        provider_id: id,
        title,
        artist_name,
        artist_id: None,
        album_title,
        album_id: Some(album_id),
        album_artist: Some(album_artist),
        track_number,
        disc_number,
        duration_ms,
        artwork_url,
        public_artwork_url: None,
        preview_url: None,
        stream_uri: Some(path_str.clone()),
        isrc,
        release_year,
        explicit: false,
        bitrate_kbps,
        format,
        is_favorite: false,
        is_preview_only: false,
    };

    Some((track, path_str, mtime))
}

/// Scans a single folder recursively, persists indexed local tracks to SQLite, and returns a `ScanReport`.
pub fn scan_folder(
    db: &Database,
    folder: &Path,
    on_progress: Option<&(dyn Fn(usize, usize, &str) + Send + Sync)>,
) -> Result<ScanReport, String> {
    let folder_str = folder.to_string_lossy().to_string();
    scan_folders(db, &[folder_str], on_progress)
}

/// Scans a single folder recursively, persists indexed local tracks to SQLite,
/// and returns both the `ScanReport` and the sorted list of imported tracks.
pub fn scan_folder_with_tracks(
    db: &Database,
    folder: &Path,
    on_progress: Option<&(dyn Fn(usize, usize, &str) + Send + Sync)>,
) -> Result<(ScanReport, Vec<Track>), String> {
    let folder_str = folder.to_string_lossy().to_string();
    scan_folders_internal(db, &[folder_str], on_progress, true)
}

/// Scans multiple folders recursively, persists all indexed local tracks, and returns a `ScanReport`.
pub fn scan_folders(
    db: &Database,
    folders: &[String],
    on_progress: Option<&(dyn Fn(usize, usize, &str) + Send + Sync)>,
) -> Result<ScanReport, String> {
    let (report, _) = scan_folders_internal(db, folders, on_progress, false)?;
    Ok(report)
}

fn norm_path_key(path: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        path.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.to_string()
    }
}

fn path_is_inside_folder(file_path: &str, folder: &str) -> bool {
    let fp = norm_path_key(file_path);
    #[cfg(target_os = "windows")]
    let root = norm_path_key(folder).trim_end_matches('\\').to_string();
    #[cfg(not(target_os = "windows"))]
    let root = folder.trim_end_matches('/').to_string();
    if root.is_empty() {
        return false;
    }
    if fp == root {
        return true;
    }
    if let Some(rest) = fp.strip_prefix(&root) {
        return rest.starts_with('/') || rest.starts_with('\\');
    }
    false
}

const KV_FOLDER_ART_MTIMES: &str = "local_folder_art_mtimes_v1";

fn scan_folders_internal(
    db: &Database,
    folders: &[String],
    on_progress: Option<&(dyn Fn(usize, usize, &str) + Send + Sync)>,
    collect_tracks: bool,
) -> Result<(ScanReport, Vec<Track>), String> {
    let started = Instant::now();
    let mut discovered: Vec<(PathBuf, String, i64)> = Vec::new();
    let mut folder_art_mtimes: HashMap<String, i64> = HashMap::new();
    // Only roots that walked with zero I/O errors AND saw at least one audio file may prune
    // missing rows — mirroring `library_tools::plan_folder`'s offline-drive / empty-mount guard.
    let mut prunable_roots: Vec<String> = Vec::new();
    let mut folders_scanned = 0usize;

    for folder in folders {
        let root = Path::new(folder);
        if !root.exists() {
            warn!("Local library folder does not exist: {folder}");
            continue;
        }
        folders_scanned += 1;
        let mut root_had_error = false;
        let mut root_files_seen = 0usize;
        for entry_res in WalkDir::new(root).follow_links(true) {
            let entry = match entry_res {
                Ok(e) => e,
                Err(e) => {
                    root_had_error = true;
                    warn!("Local scan skipped unreadable entry under {folder}: {e}");
                    continue;
                }
            };
            if !entry.file_type().is_file() {
                continue;
            }
            let p = entry.path();
            if is_supported_audio_file(p) {
                let mtime = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                let path_str = p.to_string_lossy().to_string();
                discovered.push((p.to_path_buf(), path_str, mtime));
                root_files_seen += 1;
            } else if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                let lower = name.to_ascii_lowercase();
                if FOLDER_ART_NAMES.iter().any(|&c| c == lower) {
                    if let (Some(parent), Some(art_mtime)) = (
                        p.parent(),
                        entry
                            .metadata()
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64),
                    ) {
                        let dir_key = norm_path_key(&parent.to_string_lossy());
                        let slot = folder_art_mtimes.entry(dir_key).or_insert(0);
                        if art_mtime > *slot {
                            *slot = art_mtime;
                        }
                    }
                }
            }
        }
        if !root_had_error && root_files_seen > 0 {
            prunable_roots.push(folder.clone());
        }
    }

    // Track folder-art mtime changes separately in KV so `local_tracks.mtime` always stays equal
    // to the raw audio file mtime (preventing any mtime ping-pong with `library_tools::plan_folder`).
    let prev_art_mtimes: HashMap<String, i64> = db
        .get_kv(KV_FOLDER_ART_MTIMES)
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();

    // Incremental diff against previously indexed (file_path, mtime) using normalized path keys.
    let existing_rows = db.local_track_file_mtimes();
    let existing_mtimes: HashMap<String, i64> = existing_rows
        .iter()
        .map(|(p, m)| (norm_path_key(p), *m))
        .collect();
    let mut seen_path_keys: HashSet<String> = HashSet::with_capacity(discovered.len());
    let mut to_parse: Vec<(PathBuf, i64)> = Vec::new();
    let mut unchanged_count = 0usize;

    for (path, path_str, mtime) in discovered {
        let key = norm_path_key(&path_str);
        if !seen_path_keys.insert(key.clone()) {
            continue; // deduplicate overlapping folders or symlinks
        }
        let dir_art_changed = path
            .parent()
            .map(|d| {
                let dk = norm_path_key(&d.to_string_lossy());
                let cur = folder_art_mtimes.get(&dk).copied().unwrap_or(0);
                let prev = prev_art_mtimes.get(&dk).copied().unwrap_or(0);
                cur != prev
            })
            .unwrap_or(false);
        if !dir_art_changed
            && existing_mtimes
                .get(&key)
                .copied()
                .is_some_and(|prev| prev == mtime && mtime != 0)
        {
            unchanged_count += 1;
        } else {
            to_parse.push((path, mtime));
        }
    }

    // Prune tracks deleted from disk ONLY for roots that completed cleanly and were non-empty.
    if !existing_rows.is_empty() && !prunable_roots.is_empty() {
        let deleted_paths: Vec<String> = existing_rows
            .iter()
            .filter(|(existing_path, _)| {
                let key = norm_path_key(existing_path);
                !seen_path_keys.contains(&key)
                    && prunable_roots
                        .iter()
                        .any(|root| path_is_inside_folder(existing_path, root))
            })
            .map(|(p, _)| p.clone())
            .collect();
        if !deleted_paths.is_empty() {
            let _ = db.delete_local_tracks_by_paths(&deleted_paths);
        }
    }

    let total_parse = to_parse.len();
    let seen_art = Mutex::new(HashSet::<String>::new());
    let art_cache_dir = &db.art_cache_dir;

    let indexed: Vec<(Track, String, i64)> = if total_parse == 0 {
        if let Some(cb) = on_progress {
            cb(unchanged_count, unchanged_count, "");
        }
        Vec::new()
    } else if total_parse <= 16 {
        let mut folder_art_cache: HashMap<PathBuf, Option<String>> = HashMap::new();
        let mut out = Vec::with_capacity(total_parse);
        for (idx, (path, mtime)) in to_parse.iter().enumerate() {
            if let Some(cb) = on_progress {
                let display = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                cb(unchanged_count + idx + 1, unchanged_count + total_parse, display);
            }
            match read_audio_track(path, Some(*mtime), art_cache_dir, &mut folder_art_cache, Some(&seen_art)) {
                Some(row) => out.push(row),
                None => debug!("Skipped unreadable audio file: {}", path.display()),
            }
        }
        out
    } else {
        // Parallel metadata parsing across CPU workers; WalkDir yields files grouped by directory
        // so contiguous chunks keep per-thread folder_art_cache hit rates near 100%.
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8)
            .min(total_parse);
        let chunk_size = total_parse.div_ceil(workers);
        let progress = AtomicUsize::new(unchanged_count);
        let total_files = unchanged_count + total_parse;
        let seen_art_ref = &seen_art;

        let mut merged = Vec::with_capacity(total_parse);
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(workers);
            for chunk in to_parse.chunks(chunk_size) {
                let progress_ref = &progress;
                handles.push(scope.spawn(move || {
                    let mut folder_art_cache: HashMap<PathBuf, Option<String>> = HashMap::new();
                    let mut local_out = Vec::with_capacity(chunk.len());
                    for (path, mtime) in chunk {
                        let done = progress_ref.fetch_add(1, Ordering::Relaxed) + 1;
                        if let Some(cb) = on_progress {
                            let display = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                            cb(done, total_files, display);
                        }
                        match read_audio_track(
                            path,
                            Some(*mtime),
                            art_cache_dir,
                            &mut folder_art_cache,
                            Some(seen_art_ref),
                        ) {
                            Some(row) => local_out.push(row),
                            None => debug!("Skipped unreadable audio file: {}", path.display()),
                        }
                    }
                    local_out
                }));
            }
            for h in handles {
                if let Ok(part) = h.join() {
                    merged.extend(part);
                }
            }
        });
        merged
    };

    if !indexed.is_empty() {
        db.upsert_local_tracks(&indexed)?;
    }

    // Persist updated folder-art mtimes only if anything changed (zero write on warm unchanged scan).
    if folder_art_mtimes != prev_art_mtimes {
        let mut merged_art = prev_art_mtimes;
        // Remove entries under scanned folders that no longer have folder art
        merged_art.retain(|dir_key, _| {
            folder_art_mtimes.contains_key(dir_key)
                || !prunable_roots
                    .iter()
                    .any(|root| path_is_inside_folder(dir_key, root))
        });
        for (dk, m) in folder_art_mtimes {
            merged_art.insert(dk, m);
        }
        if let Ok(raw) = serde_json::to_string(&merged_art) {
            let _ = db.set_kv(KV_FOLDER_ART_MTIMES, &raw);
        }
    }

    let newly_parsed_count = indexed.len();
    let tracks_indexed = unchanged_count + newly_parsed_count;
    let albums_indexed = if unchanged_count == 0 {
        let mut album_ids: HashSet<&str> = HashSet::new();
        for (t, _, _) in &indexed {
            if let Some(ref aid) = t.album_id {
                album_ids.insert(aid.as_str());
            }
        }
        album_ids.len()
    } else {
        db.local_counts().1
    };

    let tracks: Vec<Track> = if collect_tracks {
        let mut list: Vec<Track> = if unchanged_count == 0 {
            indexed.into_iter().map(|(t, _, _)| t).collect()
        } else {
            db.get_local_tracks()
                .into_iter()
                .filter(|t| {
                    t.stream_uri
                        .as_deref()
                        .is_some_and(|p| seen_path_keys.contains(&norm_path_key(p)))
                })
                .collect()
        };
        list.sort_by(|a, b| {
            let disc_a = a.disc_number.unwrap_or(1);
            let disc_b = b.disc_number.unwrap_or(1);
            let trk_a = a.track_number.unwrap_or(u32::MAX);
            let trk_b = b.track_number.unwrap_or(u32::MAX);
            (
                a.album_title.to_lowercase(),
                disc_a,
                trk_a,
                a.title.to_lowercase(),
            )
                .cmp(&(
                    b.album_title.to_lowercase(),
                    disc_b,
                    trk_b,
                    b.title.to_lowercase(),
                ))
        });
        list
    } else {
        Vec::new()
    };

    let report = ScanReport {
        folders_scanned,
        tracks_indexed,
        albums_indexed,
        duration_ms: started.elapsed().as_millis() as u64,
    };

    Ok((report, tracks))
}

/// Imports individual supported audio files directly into SQLite (reusing lofty + art cache + folder cover art)
/// and returns `(imported_tracks, albums_count)`.
pub fn import_files(db: &Database, paths: &[PathBuf]) -> Result<(Vec<Track>, usize), String> {
    let mut folder_art_cache: HashMap<PathBuf, Option<String>> = HashMap::new();
    let seen_art = Mutex::new(HashSet::<String>::new());
    let mut indexed: Vec<(Track, String, i64)> = Vec::new();
    let mut album_ids: HashSet<String> = HashSet::new();

    for path in paths {
        if !path.is_file() || !is_supported_audio_file(path) {
            continue;
        }
        match read_audio_track(path, None, &db.art_cache_dir, &mut folder_art_cache, Some(&seen_art)) {
            Some((track, path_str, mtime)) => {
                if let Some(ref aid) = track.album_id {
                    album_ids.insert(aid.clone());
                }
                indexed.push((track, path_str, mtime));
            }
            None => {
                debug!("Skipped unreadable audio file during import: {}", path.display());
            }
        }
    }

    if !indexed.is_empty() {
        db.upsert_local_tracks(&indexed)?;
    }

    let tracks: Vec<Track> = indexed.into_iter().map(|(t, _, _)| t).collect();
    Ok((tracks, album_ids.len()))
}

fn normalize_folder_key(path: &str) -> String {
    path.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn dir_has_audio_within_depth_2(dir: &Path) -> bool {
    WalkDir::new(dir)
        .max_depth(2)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .any(|entry| {
            let p = entry.path();
            p.is_file() && is_supported_audio_file(p)
        })
}

/// Label for `<home>/Music` in the folder picker.
#[cfg(target_os = "windows")]
const HOME_MUSIC_LABEL: &str = "Windows Music";
#[cfg(not(target_os = "windows"))]
const HOME_MUSIC_LABEL: &str = "Music";

fn detect_music_folders_from_root(
    user_root: &Path,
    existing_folders: &[String],
) -> Vec<DetectedMusicFolder> {
    let existing_keys: HashSet<String> = existing_folders
        .iter()
        .map(|f| normalize_folder_key(f))
        .filter(|k| !k.is_empty())
        .collect();

    let candidates: Vec<(PathBuf, &str, bool)> = vec![
        (user_root.join("Music"), HOME_MUSIC_LABEL, false),
        (
            user_root.join("OneDrive").join("Music"),
            "OneDrive Music",
            false,
        ),
        (
            user_root.join("Downloads").join("Music"),
            "Downloads / Music",
            false,
        ),
        (
            user_root.join("Desktop").join("Music"),
            "Desktop / Music",
            false,
        ),
        (user_root.join("Downloads"), "Downloads", true),
    ];
    // macOS privacy (TCC) guards ~/Downloads and ~/Desktop: even probing inside them pops a
    // "would like to access files in your Downloads folder" prompt. Detection only offers
    // ~/Music there; other folders are added through the folder picker, which grants access.
    #[cfg(target_os = "macos")]
    let candidates: Vec<(PathBuf, &str, bool)> = candidates
        .into_iter()
        .filter(|(path, _, _)| {
            !path.starts_with(user_root.join("Downloads"))
                && !path.starts_with(user_root.join("Desktop"))
        })
        .collect();

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut detected = Vec::new();

    for (candidate_path, label, require_audio) in candidates {
        if !candidate_path.is_dir() {
            continue;
        }
        if require_audio && !dir_has_audio_within_depth_2(&candidate_path) {
            continue;
        }
        let path_str = candidate_path.to_string_lossy().to_string();
        let norm_key = normalize_folder_key(&path_str);
        if norm_key.is_empty() || !seen_keys.insert(norm_key.clone()) {
            continue;
        }
        let already_added = existing_keys.contains(&norm_key);
        detected.push(DetectedMusicFolder {
            path: path_str,
            label: label.to_string(),
            already_added,
        });
    }

    detected
}

/// Detects standard user music folders on disk and marks which ones are already indexed in SYNAPSE.
pub fn detect_default_music_folders(existing_folders: &[String]) -> Vec<DetectedMusicFolder> {
    #[cfg(target_os = "windows")]
    let root = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    // macOS / Linux: the home directory (`~/Music` is the standard music folder).
    #[cfg(not(target_os = "windows"))]
    let root = dirs::home_dir().filter(|p| !p.as_os_str().is_empty());

    let Some(user_root) = root else {
        return Vec::new();
    };

    detect_music_folders_from_root(&user_root, existing_folders)
}

/// Rescans every folder registered in `db.get_local_folders()`.
pub fn rescan_library(
    db: &Database,
    on_progress: Option<&(dyn Fn(usize, usize, &str) + Send + Sync)>,
) -> Result<ScanReport, String> {
    let folders = db.get_local_folders();
    scan_folders(db, &folders, on_progress)
}

/// Builds a full `AlbumDetail` for a canonical `local:album:...` ID with proper disc/track ordering.
pub fn get_local_album_detail(db: &Database, album_id: &str) -> Result<AlbumDetail, String> {
    let mut tracks = db.get_local_album_tracks(album_id);
    if tracks.is_empty() {
        return Err(format!("Local album not found: {album_id}"));
    }

    tracks.sort_by(|a, b| {
        let disc_a = a.disc_number.unwrap_or(1);
        let disc_b = b.disc_number.unwrap_or(1);
        let trk_a = a.track_number.unwrap_or(u32::MAX);
        let trk_b = b.track_number.unwrap_or(u32::MAX);
        (disc_a, trk_a, a.title.to_lowercase()).cmp(&(disc_b, trk_b, b.title.to_lowercase()))
    });

    let favorite_ids = db.favorite_track_id_set();
    for t in &mut tracks {
        t.is_favorite = favorite_ids.contains(&t.id);
    }

    let first = &tracks[0];
    let title = first.album_title.clone();
    let artist_name = first
        .album_artist
        .clone()
        .unwrap_or_else(|| first.artist_name.clone());
    let artwork_url = tracks.iter().find_map(|t| t.artwork_url.clone());
    let release_year = tracks.iter().find_map(|t| t.release_year);
    let duration_ms: u64 = tracks.iter().map(|t| t.duration_ms).sum();
    let track_count = tracks.len() as u32;

    let format_summary = first.format.clone().unwrap_or_else(|| "AUDIO".to_string());
    let avg_bitrate = {
        let rates: Vec<u32> = tracks.iter().filter_map(|t| t.bitrate_kbps).collect();
        if rates.is_empty() {
            None
        } else {
            Some(rates.iter().map(|&r| r as u64).sum::<u64>() / rates.len() as u64)
        }
    };
    let catalog_number = match avg_bitrate {
        Some(br) => Some(format!("{format_summary} · {br} KBPS")),
        None => Some(format_summary),
    };

    let summary = AlbumSummary {
        id: album_id.to_string(),
        provider: ProviderKind::Local,
        provider_id: album_id.to_string(),
        title,
        artist_name: artist_name.clone(),
        artist_id: None,
        artwork_url,
        release_date: release_year.map(|y| y.to_string()),
        release_year,
        release_type: ReleaseType::Album,
        track_count: Some(track_count),
        genre: None,
        label: Some("LOCAL ARCHIVE".to_string()),
        catalog_number,
        is_saved: true,
    };

    let more_by_artist = db.get_local_albums_by_artist(&artist_name, album_id, 12);

    Ok(AlbumDetail {
        summary,
        duration_ms,
        tracks,
        copyright: None,
        upc: None,
        musicbrainz_id: None,
        description: Some("Indexed from local audio library.".to_string()),
        more_by_artist,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_supported_audio_extensions_exclude_opus_and_wv() {
        assert!(is_supported_audio_file(Path::new("track.flac")));
        assert!(is_supported_audio_file(Path::new("track.MP3")));
        assert!(is_supported_audio_file(Path::new("track.wav")));
        assert!(is_supported_audio_file(Path::new("track.ogg")));
        assert!(is_supported_audio_file(Path::new("track.m4a")));
        assert!(is_supported_audio_file(Path::new("track.aac")));
        assert!(is_supported_audio_file(Path::new("track.aiff")));
        assert!(!is_supported_audio_file(Path::new("track.opus")));
        assert!(!is_supported_audio_file(Path::new("track.wv")));
        assert!(!is_supported_audio_file(Path::new("cover.jpg")));
    }

    #[test]
    fn test_cache_art_bytes_emits_platform_protocol_url() {
        let dir = std::env::temp_dir().join(format!("synapse_local_art_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = cache_art_bytes(&dir, b"\x89PNG\r\n\x1a\ntest", "png", None).unwrap();
        #[cfg(target_os = "windows")]
        assert!(url.starts_with("http://synapse.localhost/art/local/"));
        #[cfg(not(target_os = "windows"))]
        assert!(url.starts_with("synapse://art/local/"));
        assert!(url.ends_with(".png"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_detect_default_music_folders_normalizes_already_added() {
        let root =
            std::env::temp_dir().join(format!("synapse_detect_music_{}", uuid::Uuid::new_v4()));
        let music_dir = root.join("Music");
        let onedrive_music = root.join("OneDrive").join("Music");
        let downloads_dir = root.join("Downloads");
        let downloads_sub = downloads_dir.join("AlbumRip");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::create_dir_all(&onedrive_music).unwrap();
        std::fs::create_dir_all(&downloads_sub).unwrap();

        // Initially Downloads has no audio files, so it should NOT be included
        let existing = vec![format!(
            "{}/",
            music_dir.to_string_lossy().replace('\\', "/").to_uppercase()
        )];
        let detected = detect_music_folders_from_root(&root, &existing);
        assert_eq!(detected.len(), 2);

        let win_music = detected
            .iter()
            .find(|d| d.label == HOME_MUSIC_LABEL)
            .expect("home Music folder detected");
        assert!(
            win_music.already_added,
            "Normalized case + slash mismatch should mark already_added=true"
        );

        let od_music = detected
            .iter()
            .find(|d| d.label == "OneDrive Music")
            .expect("OneDrive Music detected");
        assert!(!od_music.already_added);
        assert!(detected.iter().all(|d| d.label != "Downloads"));

        // Add a supported audio file 1 level deep in Downloads; now Downloads should appear
        std::fs::write(downloads_sub.join("01_track.flac"), b"dummy").unwrap();
        let existing_with_dl = vec![
            music_dir.to_string_lossy().to_string(),
            format!("{}\\", downloads_dir.to_string_lossy().to_lowercase()),
        ];
        let detected_after = detect_music_folders_from_root(&root, &existing_with_dl);
        #[cfg(not(target_os = "macos"))]
        {
            let dl_entry = detected_after
                .iter()
                .find(|d| d.label == "Downloads")
                .expect("Downloads detected once audio file exists at depth 2");
            assert!(dl_entry.already_added);
        }
        // macOS never probes TCC-protected ~/Downloads during detection.
        #[cfg(target_os = "macos")]
        assert!(detected_after.iter().all(|d| d.label != "Downloads"));

        // Also smoke-test the public detect_default_music_folders normalization against USERPROFILE/HOME
        if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            let music_candidate = PathBuf::from(&profile).join("Music");
            if music_candidate.is_dir() {
                let normalized_existing = vec![format!(
                    "{}/",
                    music_candidate
                        .to_string_lossy()
                        .replace('\\', "/")
                        .to_uppercase()
                )];
                let live = detect_default_music_folders(&normalized_existing);
                let live_music = live
                    .iter()
                    .find(|d| d.label == HOME_MUSIC_LABEL)
                    .expect("Live home Music folder detected");
                assert!(live_music.already_added);
            }
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
