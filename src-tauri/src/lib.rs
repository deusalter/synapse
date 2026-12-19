pub mod audio;
pub mod commands;
pub mod db;
pub mod integrations;
pub mod models;
pub mod providers;
mod updates;
mod library_tools;
mod liner_notes;
mod similarity;

use commands::AppState;
use db::Database;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::http::{header, Response as HttpResponse, StatusCode};
use tauri::{Manager, RunEvent, WindowEvent};
use tracing::{info, warn};

const MAX_PROXY_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const ART_MEM_CACHE_MAX_ENTRIES: usize = 240;
const ART_MEM_CACHE_MAX_BYTES: usize = 20 * 1024 * 1024;
const ART_MEM_CACHE_MAX_SINGLE_BYTES: usize = 4 * 1024 * 1024;

struct ArtMemEntry {
    mime: String,
    bytes: Arc<[u8]>,
    last_used: u64,
}

struct ArtMemCache {
    entries: HashMap<String, ArtMemEntry>,
    total_bytes: usize,
    clock: u64,
    max_entries: usize,
    max_bytes: usize,
}

impl ArtMemCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            clock: 0,
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1),
        }
    }

    fn get(&mut self, key: &str) -> Option<(String, Arc<[u8]>)> {
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        let entry = self.entries.get_mut(key)?;
        entry.last_used = tick;
        Some((entry.mime.clone(), Arc::clone(&entry.bytes)))
    }

    fn insert(&mut self, key: String, mime: String, bytes: Arc<[u8]>) {
        if bytes.is_empty()
            || bytes.len() > self.max_bytes
            || bytes.len() > ART_MEM_CACHE_MAX_SINGLE_BYTES
        {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
        }
        while self.entries.len() >= self.max_entries
            || self.total_bytes.saturating_add(bytes.len()) > self.max_bytes
        {
            let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&lru_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
        self.clock = self.clock.wrapping_add(1);
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        self.entries.insert(
            key,
            ArtMemEntry {
                mime,
                bytes,
                last_used: self.clock,
            },
        );
    }
}

/// Validates that a URL requested via `art/proxy` is a genuine public `https://` URL
/// and does not target loopback, RFC1918 private, link-local, unique-local, or `.local`/`.localhost` hosts.
fn is_safe_proxy_url(raw: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw) else {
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
        || host.starts_with("127.")
        || host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.starts_with("169.254.")
        || host == "::1"
        || (host.contains(':') && (host.starts_with("fc") || host.starts_with("fd") || host.starts_with("fe80:")))
    {
        return false;
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => is_public_ipv4(v4),
            IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    return is_public_ipv4(mapped);
                }
                let seg0 = v6.segments()[0];
                let is_ula = (seg0 & 0xfe00) == 0xfc00; // fc00::/7
                let is_link_local = (seg0 & 0xffc0) == 0xfe80; // fe80::/10
                !(v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || is_ula
                    || is_link_local)
            }
        };
    }

    true
}

fn is_public_ipv4(v4: std::net::Ipv4Addr) -> bool {
    let octets = v4.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 0b0100_0000;
    !(v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || is_cgnat)
}

fn resolve_data_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("SYNAPSE")
}

fn mime_for_ext(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else {
        "image/jpeg"
    }
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,librespot=warn")),
        )
        .try_init();

    let data_dir = resolve_data_dir();
    let db = Arc::new(Database::open(&data_dir).expect("Failed to initialize SYNAPSE database"));
    let art_cache_dir = db.art_cache_dir.clone();
    if let Err(e) = std::fs::create_dir_all(&art_cache_dir) {
        warn!("Failed to ensure art cache directory exists: {e}");
    }
    let art_mem_cache = Arc::new(Mutex::new(ArtMemCache::new(
        ART_MEM_CACHE_MAX_ENTRIES,
        ART_MEM_CACHE_MAX_BYTES,
    )));
    let app_state = AppState::new(Arc::clone(&db));

    let proxy_http = app_state.providers.http.clone();

    let app_state_setup = Arc::clone(&app_state);
    let app_state_exit = Arc::clone(&app_state);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol("synapse", move |_ctx, request, responder| {
            let uri = request.uri().to_string();
            let cache_dir = art_cache_dir.clone();
            let mem_cache = Arc::clone(&art_mem_cache);
            let http = proxy_http.clone();

            tauri::async_runtime::spawn(async move {
                let make_resp = |status: StatusCode, mime: &str, body: Vec<u8>| {
                    let cache_ctrl = if status == StatusCode::OK {
                        "public, max-age=31536000, immutable"
                    } else {
                        "no-store"
                    };
                    HttpResponse::builder()
                        .status(status)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .header(header::CACHE_CONTROL, cache_ctrl)
                        .body(body)
                        .unwrap()
                };

                // Handle synapse://art/local/<filename> or http(s)://synapse.localhost/art/local/<filename>
                // (Windows/WebView2), and synapse://localhost/art/local/<filename> (macOS/WKWebView).
                if let Some(rest) = uri
                    .strip_prefix("http://synapse.localhost/art/local/")
                    .or_else(|| uri.strip_prefix("https://synapse.localhost/art/local/"))
                    .or_else(|| uri.strip_prefix("synapse://art/local/"))
                    .or_else(|| uri.strip_prefix("synapse://localhost/art/local/"))
                {
                    let clean = rest
                        .split('?')
                        .next()
                        .unwrap_or(rest)
                        .replace("..", "")
                        .replace(['/', '\\'], "");
                    if !clean.is_empty() {
                        let mem_key = format!("local:{clean}");
                        if let Some((mime, bytes)) =
                            mem_cache.lock().ok().and_then(|mut c| c.get(&mem_key))
                        {
                            responder.respond(make_resp(StatusCode::OK, &mime, bytes.to_vec()));
                            return;
                        }
                        let file_path = cache_dir.join(&clean);
                        if let Ok(bytes) = tokio::fs::read(&file_path).await {
                            let mime = mime_for_ext(&clean);
                            let shared: Arc<[u8]> = Arc::from(bytes.as_slice());
                            if let Ok(mut c) = mem_cache.lock() {
                                c.insert(mem_key, mime.to_string(), shared);
                            }
                            responder.respond(make_resp(StatusCode::OK, mime, bytes));
                            return;
                        }
                    }
                    responder.respond(make_resp(StatusCode::NOT_FOUND, "text/plain", b"not found".to_vec()));
                    return;
                }

                // Handle hardened art/proxy?url=<encoded> (HTTPS only, no private/loopback hosts, image/* only, <= 8 MB)
                if let Some(query_pos) = uri.find("url=") {
                    let encoded = &uri[query_pos + 4..];
                    let encoded = encoded.split('&').next().unwrap_or(encoded);
                    if let Ok(target_url) = urlencoding::decode(encoded) {
                        let target_url = target_url.into_owned();
                        if !is_safe_proxy_url(&target_url) {
                            responder.respond(make_resp(
                                StatusCode::FORBIDDEN,
                                "text/plain",
                                b"blocked proxy url".to_vec(),
                            ));
                            return;
                        }

                        let mut hasher = Sha256::new();
                        hasher.update(target_url.as_bytes());
                        let hash = hex::encode(hasher.finalize());
                        let mem_key = format!("proxy:{hash}");

                        // 1. Ultra-fast in-memory LRU cache check before any disk or network I/O
                        if let Some((mime, bytes)) =
                            mem_cache.lock().ok().and_then(|mut c| c.get(&mem_key))
                        {
                            responder.respond(make_resp(StatusCode::OK, &mime, bytes.to_vec()));
                            return;
                        }

                        let cached_path = cache_dir.join(format!("proxy_{hash}.img"));

                        // 2. Disk cache check
                        if let Ok(bytes) = tokio::fs::read(&cached_path).await {
                            if bytes.len() <= MAX_PROXY_IMAGE_BYTES {
                                let mime = if bytes.starts_with(b"\x89PNG") {
                                    "image/png"
                                } else if bytes.starts_with(b"RIFF") {
                                    "image/webp"
                                } else if bytes.starts_with(b"GIF8") {
                                    "image/gif"
                                } else {
                                    "image/jpeg"
                                };
                                let shared: Arc<[u8]> = Arc::from(bytes.as_slice());
                                if let Ok(mut c) = mem_cache.lock() {
                                    c.insert(mem_key, mime.to_string(), shared);
                                }
                                responder.respond(make_resp(StatusCode::OK, mime, bytes));
                                return;
                            }
                        }

                        if let Ok(mut resp) = http
                            .get(&target_url)
                            .timeout(std::time::Duration::from_secs(6))
                            .send()
                            .await
                        {
                            // Re-validate final URL after any redirects
                            if !is_safe_proxy_url(resp.url().as_str()) {
                                responder.respond(make_resp(
                                    StatusCode::FORBIDDEN,
                                    "text/plain",
                                    b"blocked redirect target".to_vec(),
                                ));
                                return;
                            }
                            if resp.status().is_success() {
                                let mime = resp
                                    .headers()
                                    .get(header::CONTENT_TYPE)
                                    .and_then(|v| v.to_str().ok())
                                    .map(|s| s.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
                                    .unwrap_or_default();
                                if !mime.starts_with("image/") {
                                    responder.respond(make_resp(
                                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                                        "text/plain",
                                        b"non-image content-type".to_vec(),
                                    ));
                                    return;
                                }
                                if let Some(cl) = resp.content_length() {
                                    if cl as usize > MAX_PROXY_IMAGE_BYTES {
                                        responder.respond(make_resp(
                                            StatusCode::PAYLOAD_TOO_LARGE,
                                            "text/plain",
                                            b"image exceeds 8MB limit".to_vec(),
                                        ));
                                        return;
                                    }
                                }
                                let mut vec = Vec::new();
                                let mut exceeded = false;
                                let mut read_ok = true;
                                loop {
                                    match resp.chunk().await {
                                        Ok(Some(chunk)) => {
                                            if vec.len().saturating_add(chunk.len())
                                                > MAX_PROXY_IMAGE_BYTES
                                            {
                                                exceeded = true;
                                                break;
                                            }
                                            vec.extend_from_slice(&chunk);
                                        }
                                        Ok(None) => break,
                                        Err(_) => {
                                            read_ok = false;
                                            break;
                                        }
                                    }
                                }
                                if exceeded {
                                    responder.respond(make_resp(
                                        StatusCode::PAYLOAD_TOO_LARGE,
                                        "text/plain",
                                        b"image exceeds 8MB limit".to_vec(),
                                    ));
                                    return;
                                }
                                if read_ok && !vec.is_empty() {
                                    let shared: Arc<[u8]> = Arc::from(vec.as_slice());
                                    if let Ok(mut c) = mem_cache.lock() {
                                        c.insert(mem_key, mime.clone(), Arc::clone(&shared));
                                    }
                                    let cache_path = cached_path;
                                    tauri::async_runtime::spawn(async move {
                                        let _ = tokio::fs::write(&cache_path, &*shared).await;
                                    });
                                    responder.respond(make_resp(StatusCode::OK, &mime, vec));
                                    return;
                                }
                            }
                        }
                    }
                }

                responder.respond(make_resp(StatusCode::NOT_FOUND, "text/plain", b"art not found".to_vec()));
            });
        })
        .manage(Arc::clone(&app_state))
        .setup(move |app| {
            let handle = app.handle().clone();
            library_tools::start_library_monitor(handle.clone(), Arc::clone(&app_state_setup));
            app_state_setup.attach_app(handle);

            // Attach native Windows WinRT SMTC to main window HWND (binds asynchronously on MTA thread)
            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(hwnd) = window.hwnd() {
                    let st_smtc = Arc::clone(&app_state_setup);
                    let st_ready = Arc::clone(&app_state_setup);
                    let _ = app_state_setup.integrations.attach_smtc_with_ready(
                        hwnd.0 as isize,
                        move |cmd| {
                            st_smtc.handle_smtc_command(cmd);
                        },
                        move |active| {
                            if active {
                                tauri::async_runtime::spawn(async move {
                                    st_ready.emit_provider_status().await;
                                });
                            }
                        },
                    );
                    info!("Windows WinRT SMTC attachment scheduled for main window");
                }
            }

            // macOS: Now Playing + MPRemoteCommandCenter (media keys, Control Center, AirPods)
            #[cfg(target_os = "macos")]
            {
                let st_np = Arc::clone(&app_state_setup);
                let active = app_state_setup
                    .integrations
                    .attach_now_playing(app.handle().clone(), move |cmd| {
                        st_np.handle_smtc_command(cmd);
                    });
                if !active {
                    warn!("macOS Now Playing unavailable; continuing without media keys");
                }
            }

            // Automatically sync registered local music folders in the background on startup
            // (deferred 2.5s so cold-start first paint & initial IPCs never contend with WalkDir/SQLite).
            if !app_state_setup.db.get_local_folders().is_empty() {
                let state_bg = Arc::clone(&app_state_setup);
                let db_bg = Arc::clone(&app_state_setup.db);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                    match tokio::task::spawn_blocking(move || {
                        providers::local::rescan_library(&db_bg, None)
                    })
                    .await
                    {
                        Ok(Ok(report)) => {
                            info!(
                                "Startup local library sync complete: {} tracks, {} albums ({} folders)",
                                report.tracks_indexed, report.albums_indexed, report.folders_scanned
                            );
                            state_bg.emit_provider_status().await;
                        }
                        Ok(Err(e)) => warn!("Startup local library sync failed: {e}"),
                        Err(e) => warn!("Startup local library sync task failed: {e}"),
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            updates::check_release,
            updates::install_release,
            audio::commands::audio_get_settings,
            audio::commands::audio_set_settings,
            audio::commands::audio_list_output_devices,
            audio::commands::audio_get_status,
            audio::commands::audio_save_eq_profile,
            audio::commands::audio_delete_eq_profile,
            audio::commands::audio_load_eq_profile,
            library_tools::library_import_playlist,
            library_tools::library_export_playlist,
            library_tools::library_monitor_status,
            library_tools::library_monitor_configure,
            library_tools::library_monitor_check_now,
            liner_notes::liner_notes_get,
            liner_notes::liner_notes_quick,
            liner_notes::liner_notes_contributor,
            liner_notes::liner_notes_resolve_album,
            liner_notes::liner_notes_shared_credits,
            similarity::acoustic_similar_tracks,
            similarity::acoustic_index_library,
            commands::queue::queue_add_next_many,
            commands::queue::queue_add_end_many,
            commands::queue::queue_undo,
            commands::queue::queue_clear_priority,
            commands::queue::set_shuffle_mode,
            commands::queue::queue_reshuffle,
            commands::queue::queue_clear_history,
            commands::listening::listening_history,
            commands::listening::set_private_listening,
            commands::listening::desktop_status,
            commands::listening::clear_playback_errors,
            commands::listening::sleep_timer,
            commands::discover_home,
            commands::spotify_home,
            commands::search_catalog,
            commands::get_album_detail,
            commands::get_artist_detail,
            commands::get_playback_state,
            commands::play_track,
            commands::play_preview,
            commands::spotify_playback_diagnostics,
            commands::preload_track,
            commands::play_album,
            commands::toggle_play_pause,
            commands::next_track,
            commands::prev_track,
            commands::seek_to,
            commands::set_volume,
            commands::toggle_mute,
            commands::toggle_shuffle,
            commands::cycle_repeat,
            commands::queue_add_next,
            commands::queue_add_end,
            commands::queue_remove,
            commands::queue_move,
            commands::queue_jump,
            commands::queue_clear,
            commands::subscribe_audio_analysis,
            commands::set_audio_capture_mode,
            commands::add_local_folder,
            commands::remove_local_folder,
            commands::rescan_local_library,
            commands::get_local_albums,
            commands::get_local_tracks,
            commands::import_local_paths,
            commands::pick_local_files,
            commands::detect_music_folders,
            commands::reveal_in_explorer,
            commands::toggle_save_album,
            commands::get_saved_album_alias_ids,
            commands::get_spotify_report_plays,
            commands::set_spotify_report_plays,
            commands::translate_lyrics,
            commands::get_saved_albums,
            commands::toggle_favorite_track,
            commands::get_favorite_tracks,
            commands::get_playlists,
            commands::create_playlist,
            commands::rename_playlist,
            commands::delete_playlist,
            commands::add_track_to_playlist,
            commands::remove_track_from_playlist,
            commands::refresh_playlist,
            commands::get_playlist_detail,
            commands::get_listening_history,
            commands::get_lyrics,
            commands::get_settings,
            commands::save_settings,
            commands::get_provider_status,
            commands::spotify_start_oauth,
            commands::sync_spotify_library,
            commands::spotify_disconnect,
            commands::netease_qr_init,
            commands::netease_qr_poll,
            commands::netease_disconnect,
            commands::lastfm_start_auth,
            commands::lastfm_complete_auth,
            commands::lastfm_connect_browser,
            commands::lastfm_cancel_connect,
            commands::lastfm_connect_status,
            commands::lastfm_disconnect,
            commands::lastfm_flush_scrobbles,
            commands::discord_set_enabled,
        ])
        .build(tauri::generate_context!())
        .expect("error while building SYNAPSE");

    app.run(move |_app_handle, event| match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { .. },
            ..
        } => {
            app_state_exit.flush_session();
        }
        RunEvent::Exit => {
            app_state_exit.shutdown();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_safe_proxy_url_blocks_ssrf_and_non_https() {
        assert!(is_safe_proxy_url("https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg"));
        assert!(is_safe_proxy_url("https://p1.music.126.net/abc/123.jpg"));
        assert!(is_safe_proxy_url("https://i.scdn.co/image/abc123"));
        assert!(is_safe_proxy_url("https://fcdn.example.com/cover.jpg"));

        // Must reject non-HTTPS
        assert!(!is_safe_proxy_url("http://e-cdns-images.dzcdn.net/images/cover/abc.jpg"));
        assert!(!is_safe_proxy_url("file:///C:/Windows/System32/drivers/etc/hosts"));

        // Must reject loopback, private, link-local, unique-local, and .local/.localhost
        for blocked in [
            "https://localhost/secret",
            "https://synapse.localhost/art/local/a.jpg",
            "https://127.0.0.1/admin",
            "https://10.0.0.1/internal",
            "https://192.168.1.1/router",
            "https://169.254.169.254/latest/meta-data/",
            "https://172.16.0.1/internal",
            "https://[::1]/secret",
            "https://[fc00::1]/secret",
            "https://[fd12:3456::1]/secret",
            "https://[fe80::1]/secret",
            "https://[::ffff:127.0.0.1]/secret",
            "https://printer.local/img.png",
        ] {
            assert!(!is_safe_proxy_url(blocked), "expected blocked: {blocked}");
        }
    }

    #[test]
    fn test_art_mem_cache_lru_eviction_and_byte_budget() {
        let mut cache = ArtMemCache::new(2, 10);
        cache.insert("a".into(), "image/jpeg".into(), Arc::from([1u8, 2, 3, 4].as_slice()));
        cache.insert("b".into(), "image/png".into(), Arc::from([5u8, 6, 7, 8].as_slice()));
        assert_eq!(cache.total_bytes, 8);

        // Touch 'a' so 'b' becomes LRU
        assert!(cache.get("a").is_some());
        cache.insert("c".into(), "image/webp".into(), Arc::from([9u8, 10, 11, 12].as_slice()));

        assert!(cache.get("b").is_none(), "LRU entry 'b' should be evicted");
        assert!(cache.get("a").is_some());
        assert!(cache.get("c").is_some());
        assert_eq!(cache.total_bytes, 8);
    }
}
