use crate::db::Database;
use crate::models::{LyricLine, LyricSyllable, LyricsAttribution, LyricsDocument, ProviderKind, Track};
use lofty::prelude::{Accessor, ItemKey, TaggedFileExt};
use pinyin::ToPinyin;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Semaphore;
use tracing::{debug, warn};
use wana_kana::ConvertJapanese;

static ALIGN_SEMAPHORE: Semaphore = Semaphore::const_new(1);
static ACTIVE_ALIGN_CANCEL: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
static BETTER_LYRICS_COOLDOWN: ProviderCooldown = ProviderCooldown::new();
static UNISON_COOLDOWN: ProviderCooldown = ProviderCooldown::new();

const LRCLIB_USER_AGENT: &str = "SYNAPSE/0.1.0 (https://synapse.local)";
const BETTER_LYRICS_USER_AGENT: &str = "SYNAPSE/0.1.0 (https://synapse.local)";
const NETEASE_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const BETTER_LYRICS_API_BASE: &str = "https://lyrics-api.boidu.dev";
const UNISON_API_BASE: &str = "https://unison.betterlyrics.org";
const BETTER_LYRICS_REQUEST_TIMEOUT_MS: u64 = 2_500;
const UNISON_REQUEST_TIMEOUT_MS: u64 = 2_000;
const BETTER_LYRICS_WATERFALL_TIMEOUT_MS: u64 = 3_800;
const BETTER_LYRICS_DEFAULT_COOLDOWN_SECS: u64 = 60;
const BETTER_LYRICS_MIN_COOLDOWN_SECS: u64 = 15;
const BETTER_LYRICS_MAX_COOLDOWN_SECS: u64 = 300;
const NO_LYRICS_SENTINEL: &str = "__NO_LYRICS__";

/// Lock-free per-provider rate-limit cooldown guard (Unix epoch seconds).
pub struct ProviderCooldown {
    until_epoch_secs: AtomicU64,
}

impl ProviderCooldown {
    pub const fn new() -> Self {
        Self {
            until_epoch_secs: AtomicU64::new(0),
        }
    }

    pub fn is_cooling_down(&self) -> bool {
        let until = self.until_epoch_secs.load(Ordering::Relaxed);
        until > 0 && now_epoch_secs() < until
    }

    pub fn set_cooldown_secs(&self, secs: u64) {
        let clamped = secs.clamp(BETTER_LYRICS_MIN_COOLDOWN_SECS, BETTER_LYRICS_MAX_COOLDOWN_SECS);
        let target = now_epoch_secs().saturating_add(clamped);
        self.until_epoch_secs.fetch_max(target, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub fn clear(&self) {
        self.until_epoch_secs.store(0, Ordering::Relaxed);
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Multi-source synchronized lyrics waterfall with SQLite caching, word-by-word timing,
/// translations, and script-aware CJK romanization fallback.
///
/// Waterfall order:
/// 1. SQLite cache (`lyrics_cache`, keyed by `lyrics:v5:...`)
/// 2. Local sidecar `.ttml` / `.lrc` + embedded tags via `lofty`
/// 3. For NetEase tracks: NetEase first (direct song ID match), falling back concurrently
///    to Better Lyrics / Unison and LRCLIB.
/// 4. For Spotify / Local / Deezer / MusicBrainz tracks: concurrent lookup across
///    Better Lyrics (`lyrics-api.boidu.dev` keyless cache -> `unison.betterlyrics.org`),
///    LRCLIB, and NetEase, preferring validated syllable-synced TTML, then LRCLIB (+ aligned
///    NetEase YRC word timing), then synced Better Lyrics / Unison / NetEase, then plain text.
pub async fn fetch_lyrics(
    db: &Database,
    client: &reqwest::Client,
    track: &Track,
) -> LyricsDocument {
    let cache_key = lyrics_cache_key(track);
    if let Some(cached) = db.get_cached_lyrics(&cache_key) {
        debug!("Lyrics cache hit for {} (source={})", track.id, cached.source);
        return cached;
    }

    // 1. Local sidecar (.lrc / .ttml) & embedded audio tags via lofty
    //    Local sidecars are user-supplied or authored for this exact file — return immediately
    //    without acoustic rewriting.
    if track.provider == ProviderKind::Local {
        if let Some(stream_uri) = track.stream_uri.as_deref() {
            let path = PathBuf::from(stream_uri);
            if path.is_file() {
                if let Some(mut doc) = load_local_lyrics(&track.id, &path) {
                    finalize_document(&mut doc);
                    db.set_cached_lyrics(&cache_key, &doc);
                    return doc;
                }
            }
        }
    }

    // 2. Provider-appropriate waterfall:
    //    - NetEase tracks have an exact song ID on NetEase, so query NetEase first.
    //    - All other tracks query Better Lyrics/Unison, LRCLIB, and NetEase concurrently
    //      so syllable-synced TTML never adds latency on top of LRCLIB/NetEase.
    if track.provider == ProviderKind::Netease {
        if let Some(mut doc) = fetch_netease_lyrics(client, track).await {
            finalize_document(&mut doc);
            db.set_cached_lyrics(&cache_key, &doc);
            return doc;
        }
        let (better_doc, lrc_doc) = tokio::join!(
            async {
                tokio::time::timeout(
                    std::time::Duration::from_millis(BETTER_LYRICS_WATERFALL_TIMEOUT_MS),
                    fetch_better_lyrics_chain(client, track),
                )
                .await
                .ok()
                .flatten()
            },
            fetch_lrclib_lyrics(client, track),
        );
        if let Some(mut doc) = resolve_waterfall_candidates(track, better_doc, lrc_doc, None) {
            finalize_document(&mut doc);
            db.set_cached_lyrics(&cache_key, &doc);
            return doc;
        }
    } else {
        let (better_doc, lrc_doc, netease_doc) = tokio::join!(
            async {
                tokio::time::timeout(
                    std::time::Duration::from_millis(BETTER_LYRICS_WATERFALL_TIMEOUT_MS),
                    fetch_better_lyrics_chain(client, track),
                )
                .await
                .ok()
                .flatten()
            },
            fetch_lrclib_lyrics(client, track),
            async {
                tokio::time::timeout(
                    std::time::Duration::from_millis(5_000),
                    fetch_netease_lyrics(client, track),
                )
                .await
                .ok()
                .flatten()
            }
        );

        if let Some(mut doc) =
            resolve_waterfall_candidates(track, better_doc, lrc_doc, netease_doc)
        {
            finalize_document(&mut doc);
            db.set_cached_lyrics(&cache_key, &doc);
            return doc;
        }
    }

    LyricsDocument {
        track_id: track.id.clone(),
        source: "none".to_string(),
        has_word_sync: false,
        has_line_sync: false,
        is_instrumental: false,
        language: None,
        lines: Vec::new(),
        plain_text: None,
        attribution: None,
    }
}

/// Deterministic waterfall selector combining concurrent Better Lyrics / Unison, LRCLIB,
/// and NetEase candidates with edition, instrumental, and cross-provider lexical guards.
pub fn resolve_waterfall_candidates(
    track: &Track,
    mut better_doc: Option<LyricsDocument>,
    lrc_doc: Option<LyricsDocument>,
    netease_doc: Option<LyricsDocument>,
) -> Option<LyricsDocument> {
    // Defense-in-depth cross-check when LRCLIB also resolved the same track:
    // 1. If the track is explicitly marked instrumental and LRCLIB confirms instrumental,
    //    do not serve vocal TTML from a loose cache hit.
    // 2. If Better Lyrics (which returns only `{"ttml": ...}` without JSON title/artist metadata)
    //    strongly disagrees lexically with LRCLIB's synced lines, reject the collision.
    if let (Some(ref better), Some(ref lrc)) = (&better_doc, &lrc_doc) {
        let target_is_inst =
            (extract_edition_tags(&track.title, &track.album_title) & ED_INSTRUMENTAL) != 0;
        if target_is_inst && lrc.is_instrumental {
            better_doc = None;
        } else if better.source == "betterlyrics"
            && lrc.has_line_sync
            && !lrc.is_instrumental
            && !lyrics_documents_text_compatible(better, lrc)
        {
            debug!(
                "Rejecting Better Lyrics candidate for {} due to low lexical overlap with LRCLIB master",
                track.id
            );
            better_doc = None;
        }
    }

    // 1. Prefer validated syllable/word-synced TTML from Better Lyrics or Unison
    if let Some(ref better) = better_doc {
        if better.has_word_sync && !better.lines.is_empty() {
            return better_doc;
        }
    }

    // 2. Prefer LRCLIB when synced or instrumental (adopting aligned NetEase YRC word timing if possible)
    if let Some(mut doc) = lrc_doc.clone() {
        if doc.has_line_sync && !doc.has_word_sync && !doc.is_instrumental {
            if let Some(netease_ref) = netease_doc.as_ref() {
                adopt_aligned_word_timing(&mut doc, netease_ref);
            }
        }
        if doc.is_instrumental || doc.has_line_sync || doc.has_word_sync {
            return Some(doc);
        }
    }

    // 3. Fall back to line-synced Better Lyrics / Unison if LRCLIB had no synced lyrics
    if let Some(ref better) = better_doc {
        if better.has_line_sync && !better.lines.is_empty() {
            return better_doc;
        }
    }

    // 4. Fall back to NetEase synced / instrumental lyrics
    let mut netease_plain_fallback: Option<LyricsDocument> = None;
    if let Some(doc) = netease_doc {
        if doc.has_line_sync || doc.has_word_sync || doc.is_instrumental {
            return Some(doc);
        }
        if !doc.lines.is_empty()
            || doc
                .plain_text
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        {
            netease_plain_fallback = Some(doc);
        }
    }

    // 5. Plain text fallback (LRCLIB -> Better Lyrics / Unison -> NetEase)
    let better_plain = better_doc.filter(|doc| {
        !doc.lines.is_empty()
            || doc
                .plain_text
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    });
    lrc_doc.or(better_plain).or(netease_plain_fallback)
}

/// Cancels any currently running local-audio alignment job (e.g., on rapid track skip).
pub fn cancel_active_audio_alignment() {
    if let Ok(mut guard) = ACTIVE_ALIGN_CANCEL.lock() {
        if let Some(prev) = guard.take() {
            prev.store(true, Ordering::Relaxed);
        }
    }
}

/// Schedules non-blocking, serialized (`Semaphore(1)`), cancellable acoustic alignment for a
/// local track whose lyrics came from an online provider (LRCLIB / NetEase).
///
/// - Never blocks initial lyrics delivery.
/// - Never rewrites user-supplied local sidecar (`.lrc`/`.ttml`) or embedded lyrics (`source == "local"`).
/// - Cancels any older in-flight alignment when a newer track is requested.
/// - Persists aligned results to SQLite (marked via KV so each track is aligned at most once)
///   and invokes `on_updated` so the UI refreshes seamlessly.
pub fn schedule_local_audio_alignment<F>(
    db: Arc<Database>,
    track: Track,
    doc: LyricsDocument,
    on_updated: F,
) where
    F: FnOnce(LyricsDocument) + Send + 'static,
{
    if track.provider != ProviderKind::Local
        || doc.source == "local"
        || doc.is_instrumental
        || (!doc.has_line_sync && !doc.has_word_sync)
        || doc.lines.len() < 4
    {
        return;
    }
    let Some(path) = track.stream_uri.as_deref().map(PathBuf::from) else {
        return;
    };
    if !path.is_file() {
        return;
    }

    let cache_key = lyrics_cache_key(&track);
    let align_marker_key = format!("lyrics_aligned:v5:{}", cache_key);
    if db.get_kv(&align_marker_key).is_some() {
        return;
    }

    // Cancel any previously running alignment job before starting a new one
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut guard) = ACTIVE_ALIGN_CANCEL.lock() {
        if let Some(prev) = guard.replace(Arc::clone(&cancel)) {
            prev.store(true, Ordering::Relaxed);
        }
    }

    tokio::spawn(async move {
        let Ok(_permit) = ALIGN_SEMAPHORE.acquire().await else {
            return;
        };
        if cancel.load(Ordering::Relaxed) {
            return;
        }

        let mut cloned = doc;
        let cancel_bg = Arc::clone(&cancel);
        let res = tokio::task::spawn_blocking(move || {
            let rep = crate::integrations::lyric_align::align_document_with_audio_file_cancellable(
                &mut cloned,
                &path,
                Some(&cancel_bg),
            );
            (cloned, rep)
        })
        .await;

        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let Ok((aligned_doc, report)) = res else {
            return;
        };

        // Record that we already analyzed this track so cache hits don't re-decode on every play
        let _ = db.set_kv(&align_marker_key, if report.applied { "1" } else { "0" });

        if report.applied {
            debug!(
                "Async audio-aligned lyrics for {} (offset={}ms, scale={:.5}, z={:.2}, q_refined={})",
                track.id, report.offset_ms, report.scale, report.z_score, report.quantized_refined
            );
            db.set_cached_lyrics(&cache_key, &aligned_doc);
            on_updated(aligned_doc);
        }
    });
}

pub fn lyrics_cache_key(track: &Track) -> String {
    if !track.id.is_empty() {
        format!("lyrics:v5:{}", track.id)
    } else {
        format!(
            "lyrics:v5:{}:{}",
            normalize_for_match(&track.artist_name),
            normalize_for_match(&track.title)
        )
    }
}

// ============================================================================
// 1. Local Sidecar (.lrc / .ttml) & Embedded Tags (lofty)
// ============================================================================

fn load_local_lyrics(track_id: &str, audio_path: &Path) -> Option<LyricsDocument> {
    // 1a. Sibling .ttml (word-level XML) and .lrc (standard/enhanced)
    for ext in ["ttml", "TTML"] {
        let candidate = audio_path.with_extension(ext);
        if candidate.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&candidate) {
                let lines = parse_ttml(&raw);
                if !lines.is_empty() {
                    return Some(build_doc(track_id, "local", lines, None, false));
                }
            }
        }
    }

    for ext in ["lrc", "LRC"] {
        let candidate = audio_path.with_extension(ext);
        if candidate.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&candidate) {
                let lines = parse_lrc(&raw);
                if !lines.is_empty() {
                    return Some(build_doc(track_id, "local", lines, None, false));
                }
            }
        }
    }

    // 1b. Embedded tags via lofty (USLT / LYRICS / ©lyr)
    let tagged_file = match lofty::read_from_path(audio_path) {
        Ok(f) => f,
        Err(e) => {
            debug!("lofty could not read {:?}: {}", audio_path, e);
            return None;
        }
    };

    let mut embedded_raw: Option<String> = None;
    let mut tags_to_check = Vec::new();
    if let Some(primary) = tagged_file.primary_tag() {
        tags_to_check.push(primary);
    }
    for tag in tagged_file.tags() {
        tags_to_check.push(tag);
    }

    'outer: for tag in tags_to_check {
        if let Some(item) = tag.get_string(&ItemKey::Lyrics) {
            let trimmed = item.trim();
            if !trimmed.is_empty() {
                embedded_raw = Some(trimmed.to_string());
                break 'outer;
            }
        }
        // Check custom Vorbis/APE/ID3 TXXX synced lyrics fields
        for item in tag.items() {
            if let ItemKey::Unknown(key_name) = item.key() {
                let upper = key_name.to_ascii_uppercase();
                if upper.contains("LYRIC") || upper == "UNSYNCEDLYRICS" || upper == "SYNCEDLYRICS" {
                    if let Some(text) = item.value().text() {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            embedded_raw = Some(trimmed.to_string());
                            break 'outer;
                        }
                    }
                }
            }
        }
        // Fallback: ignore comment unless clearly LRC? Better not pollute with comments.
        let _ = tag.title();
    }

    let raw = embedded_raw?;
    let parsed_lrc = parse_lrc(&raw);
    if !parsed_lrc.is_empty() {
        return Some(build_doc(track_id, "local", parsed_lrc, None, false));
    }

    // Unsynced plain embedded lyrics
    let plain_lines = plain_text_to_lines(&raw);
    if !plain_lines.is_empty() {
        return Some(LyricsDocument {
            track_id: track_id.to_string(),
            source: "local".to_string(),
            has_word_sync: false,
            has_line_sync: false,
            is_instrumental: false,
            language: None,
            lines: plain_lines,
            plain_text: Some(raw),
            attribution: None,
        });
    }

    None
}

// ============================================================================
// 1b. Better Lyrics (lyrics-api.boidu.dev) & Unison (unison.betterlyrics.org)
// ============================================================================

async fn fetch_better_lyrics_chain(
    client: &reqwest::Client,
    track: &Track,
) -> Option<LyricsDocument> {
    if let Some(doc) =
        fetch_better_lyrics_from(client, BETTER_LYRICS_API_BASE, &BETTER_LYRICS_COOLDOWN, track)
            .await
    {
        return Some(doc);
    }
    fetch_unison_lyrics_from(client, UNISON_API_BASE, &UNISON_COOLDOWN, track).await
}

/// Fetches word/syllable-synced TTML from Better Lyrics' public keyless cache endpoint
/// (`GET /getLyrics?s=...&a=...&al=...&d=...`).
///
/// Keyless requests are cache-only (`x-auth-mode: cache`): cache hits return `200 {"ttml": ...}`,
/// uncached queries return `401`, negative cache returns `404`, and rate-limited requests return
/// `429` with `Retry-After`. No API key is ever hardcoded.
pub async fn fetch_better_lyrics_from(
    client: &reqwest::Client,
    base_url: &str,
    cooldown: &ProviderCooldown,
    track: &Track,
) -> Option<LyricsDocument> {
    if cooldown.is_cooling_down() {
        return None;
    }

    let raw_title = track.title.trim();
    let raw_artist = track.artist_name.trim();
    if raw_title.is_empty() || raw_artist.is_empty() {
        return None;
    }

    let raw_album = track.album_title.trim();
    let duration_secs = (track.duration_ms > 0).then(|| (track.duration_ms + 500) / 1000);
    let base = base_url.trim_end_matches('/');

    let (status, rl_remaining, body) = query_better_lyrics_once(
        client,
        base,
        raw_title,
        raw_artist,
        raw_album,
        duration_secs,
        cooldown,
    )
    .await?;

    if status == reqwest::StatusCode::OK {
        if let Some(json) = body {
            if let Some(doc) = parse_better_lyrics_payload(track, &json) {
                return Some(doc);
            }
        }
        return None;
    }

    // On a keyless cache miss (401/404) for a plain studio track (edition == 0), try ONE
    // album-less lookup that only strips benign mastering/release markers (e.g. "(2011 Remaster)",
    // "(Deluxe Edition)") while preserving guest features (`(feat. ...)`) and full artist credits,
    // ONLY when rate-limit headroom is healthy.
    let is_miss =
        status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::NOT_FOUND;
    let target_edition = extract_edition_tags(raw_title, raw_album);
    let rl_healthy = rl_remaining.map(|n| n >= 5).unwrap_or(true);
    if is_miss && target_edition == 0 && rl_healthy && !cooldown.is_cooling_down() {
        let benign_title = strip_benign_release_markers(raw_title);
        let differs = !benign_title.eq_ignore_ascii_case(raw_title) || !raw_album.is_empty();
        if differs && !benign_title.is_empty() {
            if let Some((fb_status, _, fb_body)) = query_better_lyrics_once(
                client,
                base,
                &benign_title,
                raw_artist,
                "",
                duration_secs,
                cooldown,
            )
            .await
            {
                if fb_status == reqwest::StatusCode::OK {
                    if let Some(json) = fb_body {
                        return parse_better_lyrics_payload(track, &json);
                    }
                }
            }
        }
    }

    None
}

/// Strips ONLY benign mastering/release suffixes (Remaster, Deluxe, Anniversary, Bonus, Explicit,
/// Mono/Stereo) from a track title, deliberately preserving collaboration credits (`feat.`, `with`)
/// and structural edition tags so Better Lyrics fallback queries never substitute solo cuts for
/// featured remixes.
fn strip_benign_release_markers(raw: &str) -> String {
    let is_benign_only = |segment: &str| -> bool {
        let padded = format!(" {} ", normalize_alnum_words(segment));
        let has_word = |w: &str| padded.contains(&format!(" {w} "));
        let has_benign = [
            "remaster",
            "remastered",
            "deluxe",
            "bonus",
            "anniversary",
            "mono",
            "stereo",
            "explicit",
            "reissue",
            "expanded",
            "special edition",
            "super deluxe",
            "digital edition",
            "standard edition",
            "album version",
        ]
        .iter()
        .any(|m| has_word(m));
        let has_protected = [
            "feat",
            "ft",
            "featuring",
            "with",
            "remix",
            "remixed",
            "rmx",
            "live",
            "acoustic",
            "unplugged",
            "edit",
            "extended",
            "demo",
            "sped",
            "slowed",
            "instrumental",
            "inst",
            "acapella",
            "cappella",
            "karaoke",
            "mix",
            "cover",
        ]
        .iter()
        .any(|m| has_word(m));
        has_benign && !has_protected
    };

    let mut s = raw.trim();
    loop {
        let trimmed = s.trim_end();
        let mut next: Option<&str> = None;
        for (open, close) in [('(', ')'), ('[', ']')] {
            if trimmed.ends_with(close) {
                if let Some(idx) = trimmed.rfind(open) {
                    if is_benign_only(&trimmed[idx + 1..trimmed.len() - 1]) {
                        next = Some(trimmed[..idx].trim_end());
                        break;
                    }
                }
            }
        }
        if let Some(n) = next {
            s = n;
            continue;
        }
        for sep in [" - ", " – ", " — "] {
            if let Some(idx) = trimmed.rfind(sep) {
                if is_benign_only(&trimmed[idx + sep.len()..]) {
                    next = Some(trimmed[..idx].trim_end());
                    break;
                }
            }
        }
        if let Some(n) = next {
            s = n;
        } else {
            break;
        }
    }
    let res = s.trim();
    if res.is_empty() {
        raw.trim().to_string()
    } else {
        res.to_string()
    }
}

async fn query_better_lyrics_once(
    client: &reqwest::Client,
    base: &str,
    title: &str,
    artist: &str,
    album: &str,
    duration_secs: Option<u64>,
    cooldown: &ProviderCooldown,
) -> Option<(reqwest::StatusCode, Option<u64>, Option<Value>)> {
    let mut url = format!(
        "{}/getLyrics?s={}&a={}",
        base,
        urlencoding::encode(title),
        urlencoding::encode(artist),
    );
    if !album.is_empty() {
        url.push_str(&format!("&al={}", urlencoding::encode(album)));
    }
    if let Some(d) = duration_secs {
        url.push_str(&format!("&d={}", d));
    }

    let resp = match client
        .get(&url)
        .header("User-Agent", BETTER_LYRICS_USER_AGENT)
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_millis(
            BETTER_LYRICS_REQUEST_TIMEOUT_MS,
        ))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            debug!("Better Lyrics request failed: {}", e);
            return None;
        }
    };

    let status = resp.status();
    let rl_remaining = resp
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let retry_secs = parse_retry_after_secs(resp.headers());
        cooldown.set_cooldown_secs(retry_secs);
        warn!(
            "Better Lyrics rate-limited (429); backing off for {}s",
            retry_secs
        );
        return None;
    }

    if status == reqwest::StatusCode::OK {
        let json = resp.json::<Value>().await.ok();
        return Some((status, rl_remaining, json));
    }

    Some((status, rl_remaining, None))
}

/// Parses and validates a Better Lyrics `/getLyrics` JSON payload (`{"ttml": "..."}`).
pub fn parse_better_lyrics_payload(track: &Track, json: &Value) -> Option<LyricsDocument> {
    let raw_ttml = json
        .get("ttml")
        .or_else(|| json.get("lyrics"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != NO_LYRICS_SENTINEL)?;

    let meta = parse_ttml_metadata(raw_ttml);
    let mut lines = parse_ttml(raw_ttml);
    if lines.is_empty() {
        return None;
    }

    if meta
        .timing_mode
        .as_deref()
        .is_some_and(|m| m.eq_ignore_ascii_case("none"))
    {
        for line in &mut lines {
            line.start_ms = 0;
            line.end_ms = 0;
            line.syllables = None;
        }
    }

    if !validate_ttml_duration_for_track(track.duration_ms, meta.body_duration_ms, &lines) {
        debug!(
            "Rejected Better Lyrics TTML for {} due to duration mismatch (track={}ms, body_dur={:?})",
            track.id, track.duration_ms, meta.body_duration_ms
        );
        return None;
    }

    let mut doc = build_doc(&track.id, "betterlyrics", lines, None, false);
    if doc.language.is_none() {
        doc.language = meta.language;
    }
    doc.attribution = Some(LyricsAttribution {
        provider_name: "Better Lyrics".to_string(),
        provider_url: Some("https://betterlyrics.org".to_string()),
        submitter_name: None,
        submitter_url: None,
    });
    Some(doc)
}

/// Fetches community-curated synced TTML/LRC lyrics from Unison (`GET /lyrics`).
///
/// Keyless and open for personal / MIT open-source projects with required attribution
/// (`Lyrics from Unison` + submitter link populated into `LyricsDocument::attribution`).
pub async fn fetch_unison_lyrics_from(
    client: &reqwest::Client,
    base_url: &str,
    cooldown: &ProviderCooldown,
    track: &Track,
) -> Option<LyricsDocument> {
    if cooldown.is_cooling_down() {
        return None;
    }

    let title = track.title.trim();
    let artist = track.artist_name.trim();
    if title.is_empty() || artist.is_empty() {
        return None;
    }

    let base = base_url.trim_end_matches('/');
    let mut url = format!(
        "{}/lyrics?song={}&artist={}",
        base,
        urlencoding::encode(title),
        urlencoding::encode(artist),
    );
    let album = track.album_title.trim();
    if !album.is_empty() {
        url.push_str(&format!("&album={}", urlencoding::encode(album)));
    }
    if track.duration_ms > 0 {
        url.push_str(&format!("&duration={}", (track.duration_ms + 500) / 1000));
    }
    if let Some(isrc) = track.isrc.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str(&format!("&isrc={}", urlencoding::encode(isrc)));
    }

    let resp = match client
        .get(&url)
        .header("User-Agent", BETTER_LYRICS_USER_AGENT)
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_millis(UNISON_REQUEST_TIMEOUT_MS))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            debug!("Unison lyrics request failed: {}", e);
            return None;
        }
    };

    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let retry_secs = parse_retry_after_secs(resp.headers());
        cooldown.set_cooldown_secs(retry_secs);
        warn!("Unison rate-limited (429); backing off for {}s", retry_secs);
        return None;
    }
    if !status.is_success() {
        return None;
    }

    let json = resp.json::<Value>().await.ok()?;
    parse_unison_payload(track, &json)
}

/// Parses and strictly validates a Unison `/lyrics` JSON response against edition,
/// collaboration/remix, artist/title, and duration guards.
pub fn parse_unison_payload(track: &Track, json: &Value) -> Option<LyricsDocument> {
    if !json.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    let data = json.get("data")?;
    let cand_song = data.get("song").and_then(|v| v.as_str()).unwrap_or("");
    let cand_artist = data.get("artist").and_then(|v| v.as_str()).unwrap_or("");
    let cand_album = data.get("album").and_then(|v| v.as_str()).unwrap_or("");
    let cand_duration_sec = data.get("duration").and_then(|v| v.as_f64());

    if !unison_candidate_matches_track(track, cand_song, cand_artist, cand_album, cand_duration_sec)
    {
        debug!(
            "Rejected Unison candidate '{}' by '{}' for track '{}' by '{}'",
            cand_song, cand_artist, track.title, track.artist_name
        );
        return None;
    }

    let format = data
        .get("format")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let raw_lyrics = data
        .get("lyrics")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != NO_LYRICS_SENTINEL)?;

    let (mut lines, meta_lang, body_dur_ms) = match format.as_str() {
        "ttml" => {
            let meta = parse_ttml_metadata(raw_lyrics);
            let mut parsed = parse_ttml(raw_lyrics);
            if meta
                .timing_mode
                .as_deref()
                .is_some_and(|m| m.eq_ignore_ascii_case("none"))
            {
                for line in &mut parsed {
                    line.start_ms = 0;
                    line.end_ms = 0;
                    line.syllables = None;
                }
            }
            (parsed, meta.language, meta.body_duration_ms)
        }
        "lrc" => (parse_lrc(raw_lyrics), None, None),
        _ => return None,
    };

    if data
        .get("syncType")
        .and_then(|v| v.as_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("plain"))
    {
        for line in &mut lines {
            line.start_ms = 0;
            line.end_ms = 0;
            line.syllables = None;
        }
    }

    if lines.is_empty() {
        return None;
    }
    if !validate_ttml_duration_for_track(track.duration_ms, body_dur_ms, &lines) {
        debug!(
            "Rejected Unison {} payload for {} due to duration mismatch (track={}ms, body_dur={:?})",
            format, track.id, track.duration_ms, body_dur_ms
        );
        return None;
    }

    let mut doc = build_doc(&track.id, "unison", lines, None, false);
    doc.language = data
        .get("language")
        .and_then(|v| v.as_str())
        .and_then(normalize_lang_code)
        .or(meta_lang);

    let video_id = data
        .get("videoId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let provider_url = video_id
        .map(|vid| format!("https://unison.betterlyrics.org/song/{}", urlencoding::encode(vid)))
        .or_else(|| Some("https://unison.betterlyrics.org".to_string()));

    let submitter = data.get("submitter");
    let submitter_name = submitter
        .and_then(|s| s.get("displayName"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let submitter_url = submitter
        .and_then(|s| s.get("keyId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|kid| {
            format!(
                "https://unison.betterlyrics.org/curator/{}",
                urlencoding::encode(kid)
            )
        });

    doc.attribution = Some(LyricsAttribution {
        provider_name: "Unison".to_string(),
        provider_url,
        submitter_name,
        submitter_url,
    });
    Some(doc)
}

fn parse_retry_after_secs(headers: &reqwest::header::HeaderMap) -> u64 {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(BETTER_LYRICS_DEFAULT_COOLDOWN_SECS)
        .clamp(BETTER_LYRICS_MIN_COOLDOWN_SECS, BETTER_LYRICS_MAX_COOLDOWN_SECS)
}

fn ttml_duration_tolerance_ms(track_duration_ms: u64) -> u64 {
    ((track_duration_ms as f64 * 0.03).round() as u64).clamp(6_000, 12_000)
}

/// Validates parsed TTML/LRC timing against the target track duration using `<body dur>`
/// (when present) and the furthest lyric timestamp.
pub fn validate_ttml_duration_for_track(
    track_duration_ms: u64,
    body_duration_ms: Option<u64>,
    lines: &[LyricLine],
) -> bool {
    if track_duration_ms == 0 {
        return true;
    }
    let tol = ttml_duration_tolerance_ms(track_duration_ms);
    if let Some(body_dur) = body_duration_ms {
        if body_dur > 0 && body_dur.abs_diff(track_duration_ms) > tol {
            return false;
        }
    }
    let max_end = lines
        .iter()
        .map(|l| l.end_ms.max(l.start_ms))
        .max()
        .unwrap_or(0);
    if max_end > track_duration_ms.saturating_add(tol) {
        return false;
    }
    true
}

/// Validates a Unison candidate's title, artist, edition tags, featured-artist remixes,
/// and duration against the target track.
pub fn unison_candidate_matches_track(
    track: &Track,
    cand_song: &str,
    cand_artist: &str,
    cand_album: &str,
    cand_duration_sec: Option<f64>,
) -> bool {
    if cand_song.trim().is_empty() || cand_artist.trim().is_empty() {
        return false;
    }

    // 1. Structural edition check (Live, Remix, Acoustic, Radio Edit, Extended, Demo, Speed, Cover, Inst)
    let target_ed = extract_edition_tags(&track.title, &track.album_title);
    let cand_ed = extract_edition_tags(cand_song, cand_album);
    if !editions_compatible_for_sync(target_ed, cand_ed) {
        return false;
    }

    // 2. Reject unexpected featured-artist / collaboration editions in either direction
    //    (e.g., "Bad Guy" by Billie Eilish must NOT match "bad guy (with Justin Bieber)").
    if has_unexpected_collab_tag(&track.title, &track.artist_name, cand_song)
        || has_unexpected_collab_tag(cand_song, cand_artist, &track.title)
    {
        return false;
    }

    // 3. Title match (normalized base or cleaned title)
    let target_title_norm = normalize_for_match(&clean_track_title_for_lyrics(&track.title));
    let cand_title_norm = normalize_for_match(&clean_track_title_for_lyrics(cand_song));
    if target_title_norm.is_empty() || cand_title_norm.is_empty() {
        return false;
    }
    let title_ok = target_title_norm == cand_title_norm
        || (target_title_norm.chars().count() >= 4
            && cand_title_norm.chars().count() >= 4
            && (target_title_norm.contains(&cand_title_norm)
                || cand_title_norm.contains(&target_title_norm))
            && {
                let min_len = target_title_norm.len().min(cand_title_norm.len());
                let max_len = target_title_norm.len().max(cand_title_norm.len());
                min_len * 100 >= max_len * 65
            });
    if !title_ok {
        return false;
    }

    // 4. Primary artist match with word-boundary safety (avoids "IU" matching "Julius" or "Nas" matching "Kansas")
    let target_artist_full = normalize_alnum_words(&track.artist_name);
    let target_artist_prim = normalize_alnum_words(&primary_artist_for_lyrics(&track.artist_name));
    let cand_artist_full = normalize_alnum_words(cand_artist);
    let cand_artist_prim = normalize_alnum_words(&primary_artist_for_lyrics(cand_artist));
    let word_boundary_contains = |haystack: &str, needle: &str| -> bool {
        if haystack.is_empty() || needle.is_empty() {
            return false;
        }
        if haystack == needle {
            return true;
        }
        if needle.chars().count() < 2 {
            return false;
        }
        format!(" {haystack} ").contains(&format!(" {needle} "))
    };
    let artist_ok = !target_artist_prim.is_empty()
        && !cand_artist_prim.is_empty()
        && (target_artist_prim == cand_artist_prim
            || word_boundary_contains(&cand_artist_full, &target_artist_prim)
            || word_boundary_contains(&target_artist_full, &cand_artist_prim));
    if !artist_ok {
        return false;
    }

    // 5. Duration match (when both track and candidate report durations)
    if track.duration_ms > 0 {
        if let Some(sec) = cand_duration_sec {
            if sec > 0.0 && sec.is_finite() {
                let cand_ms = (sec * 1000.0).round() as u64;
                if cand_ms.abs_diff(track.duration_ms)
                    > ttml_duration_tolerance_ms(track.duration_ms)
                {
                    return false;
                }
            }
        }
    }

    true
}

/// Returns true if `tagged_title` carries a parenthetical/bracketed guest collaboration tag
/// like `(with Justin Bieber)` or `(feat. Drake)` whose guest artist is NOT mentioned in
/// `reference_title` or `reference_artist`.
fn has_unexpected_collab_tag(
    reference_title: &str,
    reference_artist: &str,
    tagged_title: &str,
) -> bool {
    let ref_haystack = format!(
        " {} {} ",
        normalize_alnum_words(reference_title),
        normalize_alnum_words(reference_artist)
    );
    let mut depth = 0usize;
    let mut seg = String::new();
    let mut segments = Vec::new();
    for ch in tagged_title.chars() {
        match ch {
            '(' | '[' | '（' | '【' => {
                if depth == 0 {
                    seg.clear();
                } else {
                    seg.push(ch);
                }
                depth += 1;
            }
            ')' | ']' | '）' | '】' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    segments.push(std::mem::take(&mut seg));
                } else {
                    seg.push(ch);
                }
            }
            _ if depth > 0 => seg.push(ch),
            _ => {}
        }
    }

    for raw_seg in segments {
        let norm = normalize_alnum_words(&raw_seg);
        let collab_rest = norm
            .strip_prefix("with ")
            .or_else(|| norm.strip_prefix("feat "))
            .or_else(|| norm.strip_prefix("ft "))
            .or_else(|| norm.strip_prefix("featuring "));
        if let Some(guest) = collab_rest {
            let guest_words: Vec<&str> = guest
                .split_whitespace()
                .filter(|w| w.len() >= 2 && !matches!(*w, "and" | "the" | "version" | "mix"))
                .collect();
            if !guest_words.is_empty()
                && !guest_words
                    .iter()
                    .any(|w| ref_haystack.contains(&format!(" {w} ")))
            {
                return true;
            }
        }
    }
    false
}

fn normalize_alnum_words(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Cross-provider lexical sanity check between a Better Lyrics TTML document and a synced
/// LRCLIB reference. Returns `true` when both sheets clearly represent the same song (or when
/// there is insufficient comparable same-script text to decide).
pub fn lyrics_documents_text_compatible(
    candidate: &LyricsDocument,
    reference: &LyricsDocument,
) -> bool {
    let cand_lines: Vec<&LyricLine> = candidate.lines.iter().filter(|l| !l.is_background).collect();
    let ref_lines: Vec<&LyricLine> = reference.lines.iter().filter(|l| !l.is_background).collect();
    if cand_lines.len() < 6 || ref_lines.len() < 6 {
        return true;
    }

    // Skip cross-script comparisons (e.g. CJK native vs romanized Latin)
    let cand_cjk = lines_contain_cjk(&candidate.lines);
    let ref_cjk = lines_contain_cjk(&reference.lines);
    if cand_cjk != ref_cjk {
        return true;
    }

    let extract_tokens = |lines: &[&LyricLine]| -> HashSet<String> {
        let mut set = HashSet::new();
        for line in lines {
            if cand_cjk {
                for ch in line.text.chars().filter(|c| c.is_alphanumeric()) {
                    set.insert(ch.to_string());
                }
            } else {
                for w in normalize_alnum_words(&line.text).split_whitespace() {
                    if w.chars().count() >= 2 {
                        set.insert(w.to_string());
                    }
                }
            }
        }
        set
    };

    let cand_set = extract_tokens(&cand_lines);
    let ref_set = extract_tokens(&ref_lines);
    let denom = cand_set.len().min(ref_set.len());
    if denom < 8 {
        return true;
    }
    let overlap = cand_set.intersection(&ref_set).count();
    overlap * 100 >= denom * 25
}

fn normalize_lang_code(raw: &str) -> Option<String> {
    let primary = raw
        .trim()
        .split(['-', '_'])
        .next()
        .map(|s| s.to_ascii_lowercase())?;
    if primary.len() >= 2 && primary.len() <= 3 && primary.chars().all(|c| c.is_ascii_alphabetic())
    {
        Some(primary)
    } else {
        None
    }
}

// ============================================================================
// 2. NetEase Cloud Music (/api/song/lyric + Public Search)
// ============================================================================

async fn fetch_netease_lyrics(
    client: &reqwest::Client,
    track: &Track,
) -> Option<LyricsDocument> {
    let song_id = if track.provider == ProviderKind::Netease {
        extract_numeric_id(&track.provider_id)
    } else {
        search_netease_song_id(client, track).await
    }?;

    let url = format!(
        "https://interface.music.163.com/api/song/lyric?id={}&lv=1&tv=1&rv=1&yv=1&ytv=1&yrv=1",
        song_id
    );

    let resp = match client
        .get(&url)
        .header("Referer", "https://music.163.com/")
        .header("User-Agent", NETEASE_USER_AGENT)
        .timeout(std::time::Duration::from_millis(4500))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            debug!("NetEase lyric status {} for song {}", r.status(), song_id);
            return None;
        }
        Err(e) => {
            debug!("NetEase lyric request failed: {}", e);
            return None;
        }
    };

    let json: Value = resp.json().await.ok()?;

    // Check instrumental flag
    let pure_music = json
        .get("pureMusic")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let no_lyric = json
        .get("nolyric")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let yrc_raw = json
        .pointer("/yrc/lyric")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let lrc_raw = json
        .pointer("/lrc/lyric")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let tlyric_raw = json
        .pointer("/ytlrc/lyric")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            json.pointer("/tlyric/lyric")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        });

    let romalrc_raw = json
        .pointer("/yromalrc/lyric")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            json.pointer("/romalrc/lyric")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        });

    let mut lines = if !yrc_raw.trim().is_empty() {
        parse_yrc(yrc_raw)
    } else {
        Vec::new()
    };

    if lines.is_empty() && !lrc_raw.trim().is_empty() {
        lines = parse_lrc(lrc_raw);
    }

    // Strip NetEase credit metadata lines (e.g. "作曲 : ...", "作词 : ...", "纯音乐，请欣赏")
    lines.retain(|l| !is_cjk_credit_line(&l.text));
    // Sanitize broken NetEase word-syllable timings (e.g., 5-second single-word spans)
    sanitize_syllables(&mut lines);

    if lines.is_empty() {
        if pure_music || no_lyric {
            return Some(LyricsDocument {
                track_id: track.id.clone(),
                source: "netease".to_string(),
                has_word_sync: false,
                has_line_sync: false,
                is_instrumental: true,
                language: None,
                lines: Vec::new(),
                plain_text: None,
                attribution: None,
            });
        }
        return None;
    }

    // Never attach Chinese (CJK) translations onto English/Latin songs!
    // Only merge `tlyric` when either the primary lyrics are CJK/non-Latin OR the translation itself is non-CJK.
    let primary_is_cjk = lines_contain_cjk(&lines);
    if let Some(tlyric) = tlyric_raw {
        let tlyric_has_cjk = text_contains_cjk(tlyric);
        if primary_is_cjk || !tlyric_has_cjk {
            merge_auxiliary_lrc(&mut lines, tlyric, true);
        }
    }
    if primary_is_cjk {
        if let Some(romalrc) = romalrc_raw {
            merge_auxiliary_lrc(&mut lines, romalrc, false);
        }
    }

    Some(build_doc(&track.id, "netease", lines, None, false))
}

async fn search_netease_song_id(client: &reqwest::Client, track: &Track) -> Option<String> {
    let clean_title = clean_track_title_for_lyrics(&track.title);
    let primary_artist = primary_artist_for_lyrics(&track.artist_name);
    let query_title = clean_title.split(" / ").next().unwrap_or(&clean_title).trim();
    let artist_query = format!("{} {}", primary_artist.trim(), query_title);
    // Title-only search catches songs NetEase files under a native-language artist name
    // (e.g. 최유리 for "Choi Yu Ree") where the romanized artist confuses the search.
    let queries = [artist_query.trim().to_string(), query_title.to_string()];

    let mut endpoints: Vec<String> = Vec::new();
    for q in queries.iter().filter(|q| !q.is_empty()) {
        let encoded_q = urlencoding::encode(q);
        endpoints.push(format!(
            "https://music.163.com/api/search/get/web?s={}&type=1&offset=0&total=true&limit=10",
            encoded_q
        ));
        endpoints.push(format!(
            "https://interface.music.163.com/api/search/get?s={}&type=1&offset=0&limit=10",
            encoded_q
        ));
    }

    let target_title = normalize_for_match(&clean_title);
    let target_artist = normalize_for_match(&primary_artist);
    let target_dur = track.duration_ms;
    let target_is_inst = is_instrumental_variant(&track.title);

    for endpoint in &endpoints {
        let resp = match client
            .get(endpoint)
            .header("Referer", "https://music.163.com/")
            .header("User-Agent", NETEASE_USER_AGENT)
            .timeout(std::time::Duration::from_millis(4000))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => continue,
        };

        let json: Value = match resp.json().await {
            Ok(v) => v,
            Err(_) => continue,
        };

        let songs = match json.pointer("/result/songs").and_then(|v| v.as_array()) {
            Some(arr) if !arr.is_empty() => arr,
            _ => continue,
        };

        let mut best: Option<(i32, String)> = None;

        for song in songs {
            let id = match song.get("id").and_then(|v| v.as_u64().or_else(|| v.as_i64().map(|x| x as u64))) {
                Some(id) => id.to_string(),
                None => continue,
            };

            let name = song.get("name").and_then(|v| v.as_str()).unwrap_or("");
            // NetEase keeps the native title in `name` and English/romanized titles in
            // `transNames` / `alias` (`tns` / `alia` on newer endpoints). Match any of them.
            let mut raw_titles: Vec<String> = vec![name.to_string()];
            raw_titles.extend(json_str_list(song, &["transNames", "tns", "alias", "alia"]));
            let target_ed = extract_edition_tags(&track.title, &track.album_title);
            let cand_album = song
                .pointer("/album/name")
                .or_else(|| song.pointer("/al/name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let cand_ed = extract_edition_tags(name, cand_album);
            if !editions_compatible_for_sync(target_ed, cand_ed) {
                continue;
            }
            if !target_is_inst && raw_titles.iter().any(|t| is_instrumental_variant(t)) {
                continue;
            }
            let cand_titles: Vec<String> = raw_titles
                .iter()
                .map(|t| normalize_for_match(t))
                .filter(|t| !t.is_empty())
                .collect();

            let artists_arr = song
                .get("artists")
                .or_else(|| song.get("ar"))
                .and_then(|v| v.as_array());
            let cand_artists: Vec<String> = artists_arr
                .map(|arr| {
                    arr.iter()
                        .flat_map(|a| {
                            let mut names: Vec<String> = a
                                .get("name")
                                .and_then(|n| n.as_str())
                                .map(|n| vec![n.to_string()])
                                .unwrap_or_default();
                            names.extend(json_str_list(a, &["alias", "alia", "trans", "tns"]));
                            names
                        })
                        .map(|n| normalize_for_match(&n))
                        .filter(|n| !n.is_empty())
                        .collect()
                })
                .unwrap_or_default();

            let cand_dur = song
                .get("duration")
                .or_else(|| song.get("dt"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            let title_exact = !target_title.is_empty() && cand_titles.iter().any(|t| t == &target_title);
            let title_contains = !target_title.is_empty()
                && cand_titles
                    .iter()
                    .any(|t| t.contains(&target_title) || target_title.contains(t.as_str()));
            let artist_exact = !target_artist.is_empty()
                && cand_artists
                    .iter()
                    .any(|a| a == &target_artist || a.contains(&target_artist) || target_artist.contains(a));

            let dur_close = target_dur > 0 && cand_dur > 0 && target_dur.abs_diff(cand_dur) <= 4_000;

            let accepted = (title_exact && artist_exact)
                || (dur_close && (title_contains || title_exact) && artist_exact)
                || (dur_close && title_exact);

            if !accepted {
                continue;
            }

            let mut score = 0i32;
            if title_exact {
                score += 50;
            } else if title_contains {
                score += 20;
            }
            if artist_exact {
                score += 40;
            }
            if dur_close {
                let diff = target_dur.abs_diff(cand_dur);
                score += 30 - (diff / 200) as i32;
            }

            if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                best = Some((score, id));
            }
        }

        if let Some((_, best_id)) = best {
            return Some(best_id);
        }
    }

    None
}

/// Collects string values from the first present array fields (or a lone string) on a JSON object.
fn json_str_list(obj: &Value, keys: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for key in keys {
        match obj.get(*key) {
            Some(Value::Array(arr)) => out.extend(
                arr.iter()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            ),
            Some(Value::String(s)) if !s.trim().is_empty() => out.push(s.trim().to_string()),
            _ => {}
        }
    }
    out
}

/// "Inst.", "Instrumental", "MR", "Karaoke", "Off Vocal" cuts carry no lyrics.
fn is_instrumental_variant(title: &str) -> bool {
    let t = title.to_lowercase();
    ["(inst", "inst.)", "instrumental", "karaoke", "off vocal", "(mr)", "(mr ", " mr)"]
        .iter()
        .any(|needle| t.contains(needle))
}

fn extract_numeric_id(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches("netease:")
        .trim_start_matches("song:");
    if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

// ============================================================================
// 3. LRCLIB (/api/get + /api/search fallback + instrumental handling)
// ============================================================================

/// Strips Spotify/edition suffixes like `- 2021 Remaster`, `(feat. ...)`, `(Live)`, `[Deluxe]`, etc.
fn clean_track_title_for_lyrics(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Strip trailing parenthetical/bracketed edition or feat tags
    for (open, close) in [('(', ')'), ('[', ']')] {
        loop {
            let Some(start) = s.rfind(open) else { break };
            let Some(rel_end) = s[start..].find(close) else { break };
            let end = start + rel_end + close.len_utf8();
            if end < s.len() && !s[end..].trim().is_empty() {
                break;
            }
            let inner = s[start + open.len_utf8()..end - close.len_utf8()].to_ascii_lowercase();
            let is_noise = inner.contains("feat")
                || inner.contains("ft.")
                || inner.contains("remaster")
                || inner.contains("live")
                || inner.contains("deluxe")
                || inner.contains("bonus")
                || inner.contains("version")
                || inner.contains("edit")
                || inner.contains("mix")
                || inner.contains("demo")
                || inner.contains("mono")
                || inner.contains("stereo")
                || inner.contains("acoustic")
                || inner.contains("anniversary")
                || inner.contains("explicit");
            if is_noise && start > 0 {
                s = s[..start].trim().to_string();
            } else {
                break;
            }
        }
    }
    // Strip trailing ` - Remaster...` / ` - Live...` / ` - 2021 Mix...`
    if let Some(idx) = s.find(" - ") {
        let tail = s[idx + 3..].to_ascii_lowercase();
        let is_noise = tail.contains("remaster")
            || tail.contains("live")
            || tail.contains("version")
            || tail.contains("mix")
            || tail.contains("edit")
            || tail.contains("demo")
            || tail.contains("bonus")
            || tail.contains("deluxe")
            || tail.contains("acoustic")
            || tail.contains("mono")
            || tail.contains("stereo")
            || tail.contains("single")
            || tail.contains("album")
            || tail.contains("anniversary");
        if is_noise && idx > 0 {
            s = s[..idx].trim().to_string();
        }
    }
    // If title has dual-language slash `English / 한국어`, keep first non-empty half as fallback variant
    s
}

/// Extracts primary artist from multi-artist strings (`"Parannoul, Asian Glow"` -> `"Parannoul"`).
fn primary_artist_for_lyrics(raw: &str) -> String {
    let trimmed = raw.trim();
    for sep in [", ", " & ", " feat. ", " ft. ", " x ", " / "] {
        if let Some(pos) = trimmed.to_ascii_lowercase().find(sep) {
            let head = trimmed[..pos].trim();
            if !head.is_empty() {
                return head.to_string();
            }
        }
    }
    trimmed.to_string()
}

async fn lrclib_search_candidates(
    client: &reqwest::Client,
    params: &[(&str, &str)],
) -> Vec<Value> {
    match client
        .get("https://lrclib.net/api/search")
        .header("User-Agent", LRCLIB_USER_AGENT)
        .query(params)
        .timeout(std::time::Duration::from_millis(4500))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json::<Vec<Value>>().await.unwrap_or_default(),
        Ok(r) => {
            warn!("LRCLIB search HTTP {}", r.status());
            Vec::new()
        }
        Err(e) => {
            debug!("LRCLIB search failed: {}", e);
            Vec::new()
        }
    }
}

// ============================================================================
// Edition / Recording Compatibility Guards (prevents live/remix/edit mismatches)
// ============================================================================

const ED_LIVE: u16 = 1 << 0;
const ED_REMIX: u16 = 1 << 1;
const ED_EDIT: u16 = 1 << 2;
const ED_EXTENDED: u16 = 1 << 3;
const ED_ACOUSTIC: u16 = 1 << 4;
const ED_DEMO: u16 = 1 << 5;
const ED_SPEED: u16 = 1 << 6;
const ED_COVER: u16 = 1 << 7;
const ED_INSTRUMENTAL: u16 = 1 << 8;
const ED_ACAPELLA: u16 = 1 << 9;

/// Extracts timing-altering edition tags from a track title and album title.
/// Benign mastering/release markers (Remaster, Deluxe, Mono, Stereo, Explicit, Bonus)
/// return 0 because they preserve the studio recording's structure.
pub fn extract_edition_tags(title: &str, album: &str) -> u16 {
    let mut tags = scan_edition_text(title, false);
    if !album.trim().is_empty() {
        let a = scan_edition_text(album, true);
        // Album-level live/cover/instrumental markers imply every track on the disc shares them.
        tags |= a & (ED_LIVE | ED_COVER | ED_INSTRUMENTAL);
    }
    tags
}

fn scan_edition_text(raw: &str, is_album: bool) -> u16 {
    let lower = raw.to_ascii_lowercase();
    // Collect `(segment, is_full_album_text)`: for albums, scan full album text conservatively
    // (requiring explicit live-release phrasing) while scanning parenthetical/dash suffixes strictly.
    let mut segments: Vec<(String, bool)> = Vec::new();
    if is_album {
        segments.push((lower.clone(), true));
    }
    let mut depth = 0usize;
    let mut cur = String::new();
    let mut base = String::new();
    for ch in lower.chars() {
        match ch {
            '(' | '[' | '{' | '（' | '【' => {
                if depth == 0 {
                    cur.clear();
                } else {
                    cur.push(ch);
                }
                depth += 1;
            }
            ')' | ']' | '}' | '）' | '】' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    segments.push((std::mem::take(&mut cur), false));
                } else {
                    cur.push(ch);
                }
            }
            _ if depth > 0 => cur.push(ch),
            _ => base.push(ch),
        }
    }
    if depth > 0 && !cur.is_empty() {
        segments.push((cur, false));
    }
    for sep in [" - ", " – ", " — ", " -- "] {
        if let Some(idx) = base.find(sep) {
            if idx > 0 {
                segments.push((base[idx + sep.len()..].to_string(), false));
            }
        }
    }

    let mut tags = 0u16;
    for (seg, is_full_album) in segments {
        let clean: String = seg
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { ' ' })
            .collect();
        let words: Vec<&str> = clean.split_whitespace().collect();
        let padded = format!(" {} ", words.join(" "));
        let has = |w: &str| words.contains(&w);
        let phrase = |p: &str| padded.contains(&format!(" {p} "));

        let live_match = if is_full_album {
            // Require explicit live-release phrasing on full album titles so studio albums like
            // "Long.Live.A$AP" or "Live Forever" are never misclassified as live recordings.
            phrase("live at")
                || phrase("live in")
                || phrase("live from")
                || phrase("live on")
                || phrase("in concert")
                || phrase("en vivo")
                || phrase("ao vivo")
                || has("concert")
                || words.as_slice() == ["live"]
        } else {
            has("live")
                || has("concert")
                || phrase("in concert")
                || phrase("en vivo")
                || phrase("ao vivo")
        };
        if live_match {
            tags |= ED_LIVE;
        }
        if has("unplugged") {
            tags |= ED_LIVE | ED_ACOUSTIC;
        }
        if has("acoustic") || has("stripped") || phrase("piano version") {
            tags |= ED_ACOUSTIC;
        }
        if has("remix")
            || has("remixed")
            || has("rmx")
            || has("rework")
            || has("dub")
            || phrase("club mix")
            || phrase("club edit")
            || phrase("club version")
            || phrase("club remix")
            || has("bootleg")
            || has("vip")
        {
            tags |= ED_REMIX;
        }
        if has("mix") {
            let benign = ["original", "album", "main", "stereo", "mono", "single"]
                .iter()
                .any(|q| phrase(&format!("{q} mix")));
            if !benign {
                tags |= ED_REMIX;
            }
        }
        if has("edit")
            || phrase("radio edit")
            || phrase("radio version")
            || phrase("single version")
            || phrase("short version")
        {
            tags |= ED_EDIT;
        }
        if has("extended") || phrase("long version") || phrase("12 inch") {
            tags |= ED_EXTENDED;
        }
        if has("demo")
            || has("outtake")
            || has("rehearsal")
            || has("alternate")
            || phrase("early version")
            || phrase("rough mix")
        {
            tags |= ED_DEMO;
        }
        if has("sped")
            || has("slowed")
            || has("nightcore")
            || has("daycore")
            || phrase("speed up")
            || phrase("slowed down")
            || phrase("reverb") && (has("slowed") || has("sped"))
        {
            tags |= ED_SPEED;
        }
        if has("karaoke")
            || has("cover")
            || has("tribute")
            || phrase("in the style of")
            || phrase("made famous")
        {
            tags |= ED_COVER;
        }
        if has("instrumental")
            || has("inst")
            || phrase("off vocal")
            || phrase("backing track")
            || has("karaoke")
        {
            tags |= ED_INSTRUMENTAL;
        }
        if has("acapella") || has("cappella") || phrase("vocals only") {
            tags |= ED_ACAPELLA;
        }
    }
    tags
}

/// True when two recordings belong to the same structural edition so their synced
/// timestamps can safely align (Remaster/Deluxe/Explicit match ordinary studio cuts;
/// Live/Acoustic/Remix/Edit/Extended/Demo/Speed/Cover/Instrumental must agree).
pub fn editions_compatible_for_sync(target_tags: u16, cand_tags: u16) -> bool {
    if target_tags == cand_tags {
        return true;
    }
    // An acoustic track from an Unplugged album (`ED_LIVE | ED_ACOUSTIC`) can safely match
    // a candidate tagged simply `ED_ACOUSTIC` (duration gate still guards different takes).
    (target_tags ^ cand_tags) == ED_LIVE
        && (target_tags & ED_ACOUSTIC) != 0
        && (cand_tags & ED_ACOUSTIC) != 0
}

/// Maximum duration difference (seconds) tolerated for synced lyrics of a track of length `dur_sec`.
fn synced_duration_tolerance_sec(dur_sec: i64) -> i64 {
    ((dur_sec as f64 * 0.04).round() as i64).clamp(10, 18)
}

/// Scores an LRCLIB JSON candidate against `track`. Returns `Some((score, allow_synced))`,
/// where `allow_synced == false` means the candidate's edition or duration is incompatible
/// for synchronized timestamps (though its plain text may still be used as a fallback).
pub fn score_lrclib_candidate(track: &Track, item: &Value) -> Option<(i32, bool)> {
    let clean_title = clean_track_title_for_lyrics(&track.title);
    let primary_artist = primary_artist_for_lyrics(&track.artist_name);
    let target_title_raw = normalize_for_match(&track.title);
    let target_title = normalize_for_match(&clean_title);
    let target_title_alt = clean_title
        .split(" / ")
        .nth(1)
        .map(normalize_for_match)
        .unwrap_or_default();
    let target_artist_raw = normalize_for_match(&track.artist_name);
    let target_artist = normalize_for_match(&primary_artist);
    let target_album = normalize_for_match(&track.album_title);
    let target_dur_sec = (track.duration_ms / 1000) as i64;
    let target_ed = extract_edition_tags(&track.title, &track.album_title);

    let name = item.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
    let artist = item.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
    let album = item.get("albumName").and_then(|v| v.as_str()).unwrap_or("");
    let dur_sec = item
        .get("duration")
        .and_then(|v| v.as_f64())
        .map(|d| d.round() as i64)
        .unwrap_or(0);

    let has_synced = item
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let has_plain = item
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let is_inst = item
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !has_synced && !has_plain && !is_inst {
        return None;
    }

    let norm_t = normalize_for_match(name);
    let norm_t_clean = normalize_for_match(&clean_track_title_for_lyrics(name));
    let norm_a = normalize_for_match(artist);
    let norm_alb = normalize_for_match(album);
    let cand_ed = extract_edition_tags(name, album);

    let mut score = 0i32;
    if norm_t == target_title_raw
        || norm_t_clean == target_title
        || (!target_title_alt.is_empty() && norm_t == target_title_alt)
    {
        score += 55;
    } else if (!target_title.is_empty()
        && (norm_t_clean.contains(&target_title) || target_title.contains(&norm_t_clean)))
        || (!target_title_alt.is_empty()
            && (norm_t.contains(&target_title_alt) || target_title_alt.contains(&norm_t)))
    {
        score += 28;
    } else {
        return None;
    }

    if norm_a == target_artist_raw
        || norm_a == target_artist
        || (!target_artist.is_empty()
            && (norm_a.contains(&target_artist) || target_artist.contains(&norm_a)))
    {
        score += 45;
    } else {
        return None;
    }

    let edition_ok = editions_compatible_for_sync(target_ed, cand_ed);
    let mut duration_ok_for_sync = true;

    if target_dur_sec > 0 && dur_sec > 0 {
        let diff = (target_dur_sec - dur_sec).abs();
        let tol = synced_duration_tolerance_sec(target_dur_sec);
        if diff <= 2 {
            score += 38;
        } else if diff <= 5 {
            score += 32 - (diff as i32 * 2);
        } else if diff <= tol {
            score += 14 - diff as i32;
        } else {
            duration_ok_for_sync = false;
            score -= 30;
        }
    }

    if !target_album.is_empty()
        && !norm_alb.is_empty()
        && (norm_alb == target_album || norm_alb.contains(&target_album) || target_album.contains(&norm_alb))
    {
        score += 25;
    }

    let allow_synced = edition_ok && duration_ok_for_sync;
    if !edition_ok {
        // Wrong edition (e.g. Live/Acoustic/Remix/Sped-Up vs Studio): never trust its timestamps!
        score -= 40;
    }

    if has_synced && allow_synced {
        score += 35;
    } else if has_plain {
        score += 10;
    } else if is_inst && edition_ok {
        score += 15;
    }

    if score >= 60 && (allow_synced || has_plain) {
        Some((score, allow_synced))
    } else {
        None
    }
}

async fn fetch_lrclib_lyrics(client: &reqwest::Client, track: &Track) -> Option<LyricsDocument> {
    let clean_title = clean_track_title_for_lyrics(&track.title);
    let primary_artist = primary_artist_for_lyrics(&track.artist_name);
    let target_ed = extract_edition_tags(&track.title, &track.album_title);
    let mut plain_fallback: Option<LyricsDocument> = None;

    // 3a. Exact lookup: /api/get (raw first, then cleaned if different)
    let mut exact_attempts: Vec<(&str, &str)> = vec![(&track.title, &track.artist_name)];
    if clean_title != track.title || primary_artist != track.artist_name {
        exact_attempts.push((&clean_title, &primary_artist));
    }
    for (t_name, a_name) in exact_attempts {
        let mut query_params: Vec<(&str, String)> = vec![
            ("track_name", t_name.to_string()),
            ("artist_name", a_name.to_string()),
        ];
        if !track.album_title.trim().is_empty() && t_name == track.title {
            query_params.push(("album_name", track.album_title.clone()));
        }
        if track.duration_ms > 0 {
            let dur_sec = ((track.duration_ms + 500) / 1000).max(1);
            query_params.push(("duration", dur_sec.to_string()));
        }

        if let Ok(resp) = client
            .get("https://lrclib.net/api/get")
            .header("User-Agent", LRCLIB_USER_AGENT)
            .query(&query_params)
            .timeout(std::time::Duration::from_millis(4500))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<Value>().await {
                    let c_name = json.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
                    let c_album = json.get("albumName").and_then(|v| v.as_str()).unwrap_or("");
                    let ed_ok = editions_compatible_for_sync(
                        target_ed,
                        extract_edition_tags(c_name, c_album),
                    );
                    if let Some(doc) = parse_lrclib_entry(&track.id, &json, ed_ok) {
                        if doc.has_line_sync || doc.has_word_sync || doc.is_instrumental {
                            return Some(doc);
                        }
                        // Plain-only hit on /api/get: keep as fallback, still search for synced!
                        if plain_fallback.is_none() {
                            plain_fallback = Some(doc);
                        }
                    }
                }
            }
        }
    }

    // 3b. Search fallback: /api/search with cleaned title + primary artist, then broad `?q=` query!
    let mut candidates = lrclib_search_candidates(
        client,
        &[
            ("track_name", clean_title.as_str()),
            ("artist_name", primary_artist.as_str()),
        ],
    )
    .await;

    if candidates.is_empty() {
        let q_title = clean_title
            .split(" / ")
            .next()
            .unwrap_or(&clean_title)
            .trim();
        let broad_q = format!("{primary_artist} {q_title}");
        candidates = lrclib_search_candidates(client, &[("q", broad_q.as_str())]).await;
    }
    if candidates.is_empty() && clean_title.contains(" / ") {
        if let Some(alt_title) = clean_title.split(" / ").nth(1).map(str::trim) {
            if !alt_title.is_empty() {
                let broad_q = format!("{primary_artist} {alt_title}");
                candidates = lrclib_search_candidates(client, &[("q", broad_q.as_str())]).await;
            }
        }
    }

    if let Some((entry, allow_synced)) = select_best_lrclib_candidate(track, &candidates) {
        if let Some(doc) = parse_lrclib_entry(&track.id, entry, allow_synced) {
            if doc.has_line_sync || doc.has_word_sync || doc.is_instrumental {
                return Some(doc);
            }
            if plain_fallback.is_none() {
                plain_fallback = Some(doc);
            }
        }
    }

    plain_fallback
}

/// Selects the best LRCLIB search candidate, strictly preferring any valid synced/instrumental
/// candidate over plain-only entries (even if a plain-only entry has a slightly higher album score).
pub fn select_best_lrclib_candidate<'a>(
    track: &Track,
    candidates: &'a [Value],
) -> Option<(&'a Value, bool)> {
    let mut best_synced: Option<(i32, &'a Value)> = None;
    let mut best_plain: Option<(i32, &'a Value)> = None;

    for item in candidates {
        let Some((score, allow_synced)) = score_lrclib_candidate(track, item) else {
            continue;
        };
        let has_synced = allow_synced
            && (item
                .get("syncedLyrics")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
                || item
                    .get("instrumental")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false));
        let has_plain = item
            .get("plainLyrics")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty());

        if has_synced {
            if best_synced.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                best_synced = Some((score, item));
            }
        } else if has_plain {
            if best_plain.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                best_plain = Some((score, item));
            }
        }
    }

    if let Some((_, entry)) = best_synced {
        Some((entry, true))
    } else {
        best_plain.map(|(_, entry)| (entry, false))
    }
}

fn parse_lrclib_entry(track_id: &str, json: &Value, allow_synced: bool) -> Option<LyricsDocument> {
    let instrumental = json
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if instrumental && allow_synced {
        return Some(LyricsDocument {
            track_id: track_id.to_string(),
            source: "lrclib".to_string(),
            has_word_sync: false,
            has_line_sync: false,
            is_instrumental: true,
            language: None,
            lines: Vec::new(),
            plain_text: None,
            attribution: None,
        });
    }

    let plain = json
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if allow_synced {
        if let Some(synced) = json
            .get("syncedLyrics")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            let lines = parse_lrc(synced);
            if !lines.is_empty() {
                return Some(build_doc(track_id, "lrclib", lines, plain, false));
            }
        }
    }

    if let Some(plain_str) = plain {
        let lines = plain_text_to_lines(&plain_str);
        if !lines.is_empty() {
            return Some(LyricsDocument {
                track_id: track_id.to_string(),
                source: "lrclib".to_string(),
                has_word_sync: false,
                has_line_sync: false,
                is_instrumental: false,
                language: None,
                lines,
                plain_text: Some(plain_str),
                attribution: None,
            });
        }
    }

    None
}

// ============================================================================
// Parsers: YRC (NetEase Word-by-Word), LRC / Enhanced LRC, TTML, Auxiliary Merge
// ============================================================================

/// Parses NetEase Cloud Music word-by-word YRC format:
/// `[lineStart,lineDur](wordStart,wordDur,0)word(wordStart2,wordDur2,0)word2`
pub fn parse_yrc(yrc: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();

    for raw_line in yrc.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('{') {
            // Skip empty lines and JSON credit metadata lines
            continue;
        }

        if !line.starts_with('[') {
            continue;
        }
        let Some(bracket_end) = line.find(']') else {
            continue;
        };
        let header = &line[1..bracket_end];
        let mut header_parts = header.split(',');
        let Some(start_ms) = header_parts.next().and_then(|s| s.trim().parse::<u64>().ok()) else {
            continue;
        };
        let dur_ms = header_parts
            .next()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);

        let body = &line[bracket_end + 1..];
        let mut syllables: Vec<LyricSyllable> = Vec::new();
        let mut full_text = String::new();

        let bytes = body.as_bytes();
        let mut idx = 0usize;
        while idx < bytes.len() {
            if bytes[idx] == b'(' {
                if let Some(close_rel) = body[idx + 1..].find(')') {
                    let meta = &body[idx + 1..idx + 1 + close_rel];
                    let meta_parts: Vec<&str> = meta.split(',').collect();
                    if meta_parts.len() >= 2 {
                        if let (Ok(w_start), Ok(w_dur)) = (
                            meta_parts[0].trim().parse::<u64>(),
                            meta_parts[1].trim().parse::<u64>(),
                        ) {
                            let text_start = idx + 1 + close_rel + 1;
                            // Advance until the next '(' that starts a valid `(num,num` tuple
                            let mut text_end = text_start;
                            while text_end < bytes.len() {
                                if bytes[text_end] == b'(' && looks_like_yrc_word_tuple(&body[text_end..]) {
                                    break;
                                }
                                text_end += 1;
                            }
                            let word_text = &body[text_start..text_end];
                            if !word_text.is_empty() {
                                full_text.push_str(word_text);
                                syllables.push(LyricSyllable {
                                    start_ms: w_start,
                                    end_ms: w_start.saturating_add(w_dur.max(50)),
                                    text: word_text.to_string(),
                                });
                            }
                            idx = text_end;
                            continue;
                        }
                    }
                }
            }
            idx += 1;
        }

        let trimmed_text = full_text.trim().to_string();
        if trimmed_text.is_empty() {
            continue;
        }

        let end_ms = if dur_ms > 0 {
            start_ms.saturating_add(dur_ms)
        } else {
            syllables
                .last()
                .map(|s| s.end_ms)
                .unwrap_or(start_ms + 3_000)
        };

        lines.push(LyricLine {
            start_ms,
            end_ms,
            text: trimmed_text,
            translation: None,
            romanization: None,
            syllables: if syllables.is_empty() {
                None
            } else {
                Some(syllables)
            },
            is_background: false,
        });
    }

    lines.sort_by_key(|l| l.start_ms);
    fill_line_end_times_and_bg(&mut lines);
    lines
}

fn looks_like_yrc_word_tuple(slice: &str) -> bool {
    if !slice.starts_with('(') {
        return false;
    }
    let Some(close) = slice.find(')') else {
        return false;
    };
    let inner = &slice[1..close];
    let mut parts = inner.split(',');
    let p0 = parts.next().map(|s| s.trim());
    let p1 = parts.next().map(|s| s.trim());
    matches!((p0, p1), (Some(a), Some(b)) if a.parse::<u64>().is_ok() && b.parse::<u64>().is_ok())
}

/// Parses standard LRC (`[mm:ss.xx]`) AND Enhanced LRC (`<mm:ss.xx>word`) syllable timestamps.
pub fn parse_lrc(lrc: &str) -> Vec<LyricLine> {
    let mut offset_ms: i64 = 0;
    let mut lines: Vec<LyricLine> = Vec::new();

    for raw_line in lrc.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Check for case-insensitive [offset:+/-ms]
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let inner = &trimmed[1..trimmed.len() - 1];
            if let Some(colon) = inner.find(':') {
                if inner[..colon].trim().eq_ignore_ascii_case("offset") {
                    if let Ok(val) = inner[colon + 1..].trim().parse::<i64>() {
                        offset_ms = val;
                    }
                    continue;
                }
            }
        }

        // Collect all leading [mm:ss.xx] timestamps on this line
        let mut timestamps: Vec<u64> = Vec::new();
        let mut cursor = trimmed;

        while cursor.starts_with('[') {
            let Some(close) = cursor.find(']') else {
                break;
            };
            let tag_inner = &cursor[1..close];
            if let Some(ms) = parse_timestamp_ms(tag_inner) {
                let adjusted = (ms as i64 - offset_ms).max(0) as u64;
                timestamps.push(adjusted);
                cursor = &cursor[close + 1..];
            } else {
                // Metadata tag like [ti:...], [ar:...], etc.
                if timestamps.is_empty() {
                    cursor = "";
                }
                break;
            }
        }

        if timestamps.is_empty() {
            continue;
        }

        let body = cursor.trim();
        if body.is_empty() {
            continue;
        }

        // Parse Enhanced LRC inline `<mm:ss.xx>word` timestamps if present.
        // Leading untagged text uses the line's first timestamp so `[00:10.50]Wake <00:11.00>up`
        // preserves `"Wake "` instead of dropping the first word!
        let (clean_text, parsed_syllables) =
            parse_enhanced_lrc_body(body, offset_ms, timestamps[0]);
        if clean_text.is_empty() {
            continue;
        }

        for ts in timestamps {
            let syllables = parsed_syllables.as_ref().map(|syls| {
                // If multiple line timestamps existed, shift syllables relative to line start
                if let Some(first_syl) = syls.first() {
                    let delta = ts as i64 - first_syl.start_ms as i64;
                    if delta.abs() > 2_000 {
                        syls.iter()
                            .map(|s| LyricSyllable {
                                start_ms: (s.start_ms as i64 + delta).max(0) as u64,
                                end_ms: (s.end_ms as i64 + delta).max(0) as u64,
                                text: s.text.clone(),
                            })
                            .collect()
                    } else {
                        syls.clone()
                    }
                } else {
                    syls.clone()
                }
            });

            lines.push(LyricLine {
                start_ms: ts,
                end_ms: ts,
                text: clean_text.clone(),
                translation: None,
                romanization: None,
                syllables,
                is_background: false,
            });
        }
    }

    lines.sort_by_key(|l| l.start_ms);
    fill_line_end_times_and_bg(&mut lines);
    lines
}

/// Parses inline Enhanced LRC tags `<mm:ss.xx>word` into clean text + `Option<Vec<LyricSyllable>>`.
fn parse_enhanced_lrc_body(
    body: &str,
    offset_ms: i64,
    line_start_ms: u64,
) -> (String, Option<Vec<LyricSyllable>>) {
    if !body.contains('<') {
        return (body.trim().to_string(), None);
    }

    let mut segments: Vec<(Option<u64>, String)> = Vec::new();
    let mut cursor = body;
    let mut current_ts: Option<u64> = None;

    while let Some(open) = cursor.find('<') {
        let before = &cursor[..open];
        if !before.is_empty() {
            segments.push((current_ts, before.to_string()));
        }
        let after_open = &cursor[open + 1..];
        if let Some(close) = after_open.find('>') {
            let tag = &after_open[..close];
            if let Some(ms) = parse_timestamp_ms(tag) {
                current_ts = Some((ms as i64 - offset_ms).max(0) as u64);
                cursor = &after_open[close + 1..];
                continue;
            }
        }
        // Not a valid timestamp tag; keep literal '<'
        segments.push((current_ts, "<".to_string()));
        cursor = after_open;
    }
    if !cursor.is_empty() {
        segments.push((current_ts, cursor.to_string()));
    }

    let has_any_ts = segments.iter().any(|(ts, _)| ts.is_some());
    if !has_any_ts {
        return (body.trim().to_string(), None);
    }

    let mut clean = String::new();
    let mut syllables: Vec<LyricSyllable> = Vec::new();
    let mut timed_items: Vec<(u64, String)> = Vec::new();

    for (ts, text) in segments {
        clean.push_str(&text);
        if let Some(t) = ts {
            if !text.is_empty() {
                timed_items.push((t, text));
            }
        } else if !text.trim().is_empty() {
            // Prefix text before the first inline `<ts>` belongs to the line's `[mm:ss.xx]` start!
            timed_items.push((line_start_ms, text));
        }
    }

    for i in 0..timed_items.len() {
        let (start_ms, ref text) = timed_items[i];
        let end_ms = timed_items
            .get(i + 1)
            .map(|(next_start, _)| (*next_start).max(start_ms + 50))
            .unwrap_or(start_ms + 400);
        syllables.push(LyricSyllable {
            start_ms,
            end_ms,
            text: text.clone(),
        });
    }

    (
        clean.trim().to_string(),
        if syllables.is_empty() {
            None
        } else {
            Some(syllables)
        },
    )
}

/// Metadata extracted from a TTML document's `<tt>` and `<body>` elements.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TtmlMetadata {
    pub body_duration_ms: Option<u64>,
    pub language: Option<String>,
    pub timing_mode: Option<String>,
}

/// Extracts document-level metadata (`<body dur>`, `<tt xml:lang>`, `itunes:timing`/`composer:timing`)
/// from a TTML XML payload.
pub fn parse_ttml_metadata(ttml: &str) -> TtmlMetadata {
    let cleaned = strip_xml_comments(ttml);
    let src = cleaned.as_ref();
    let mut meta = TtmlMetadata::default();

    if let Some(tt_start) = find_tag_start(src, "tt") {
        if let Some(open_end) = src[tt_start..].find('>') {
            let open_tag = &src[tt_start..=tt_start + open_end];
            meta.language = extract_xml_attr(open_tag, "xml:lang")
                .or_else(|| extract_xml_attr(open_tag, "lang"))
                .and_then(|raw| normalize_lang_code(&raw));
            meta.timing_mode = extract_xml_attr(open_tag, "itunes:timing")
                .or_else(|| extract_xml_attr(open_tag, "composer:timing"));
        }
    }

    if let Some(body_start) = find_tag_start(src, "body") {
        if let Some(open_end) = src[body_start..].find('>') {
            let open_tag = &src[body_start..=body_start + open_end];
            meta.body_duration_ms =
                extract_xml_attr(open_tag, "dur").and_then(|raw| parse_ttml_time(&raw));
        }
    }

    meta
}

fn strip_xml_comments<'a>(s: &'a str) -> std::borrow::Cow<'a, str> {
    if !s.contains("<!--") {
        return std::borrow::Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            return std::borrow::Cow::Owned(out);
        }
    }
    out.push_str(rest);
    std::borrow::Cow::Owned(out)
}

fn slice_ttml_body(src: &str) -> &str {
    let Some(body_start) = find_tag_start(src, "body") else {
        return src;
    };
    let after_body = &src[body_start..];
    let Some(open_end) = after_body.find('>') else {
        return src;
    };
    let open_tag = &after_body[..=open_end];
    if open_tag.ends_with("/>") {
        return "";
    }
    let inner_start = &after_body[open_end + 1..];
    if let Some(close_idx) = inner_start.rfind("</body>") {
        &inner_start[..close_idx]
    } else {
        inner_start
    }
}

/// Parses TTML / Apple Music / Better Lyrics / Unison XML lyrics (`<p begin="..." end="...">`
/// with word/syllable `<span>` children, preserving inter-span spaces vs intra-word syllables,
/// splitting nested `<span ttm:role="x-bg">` background vocals, and isolating inline
/// `x-roman` / `x-translation` spans).
pub fn parse_ttml(ttml: &str) -> Vec<LyricLine> {
    let cleaned = strip_xml_comments(ttml);
    let mut lines = Vec::new();
    let mut has_any_timing = false;
    let mut rest = slice_ttml_body(cleaned.as_ref());

    while let Some(p_start) = find_tag_start(rest, "p") {
        let after_p = &rest[p_start..];
        let Some(open_end) = after_p.find('>') else {
            break;
        };
        let open_tag = &after_p[..open_end + 1];
        let after_open = &after_p[open_end + 1..];

        // Skip self-closing `<p .../>` safely without swallowing subsequent paragraphs
        if open_tag.ends_with("/>") {
            rest = after_open;
            continue;
        }

        let Some(close_idx) = after_open.find("</p>") else {
            rest = after_open;
            continue;
        };
        let inner = &after_open[..close_idx];
        rest = &after_open[close_idx + 4..];

        let begin = extract_xml_attr(open_tag, "begin").and_then(|s| parse_ttml_time(&s));
        let end = extract_xml_attr(open_tag, "end")
            .and_then(|s| parse_ttml_time(&s))
            .or_else(|| {
                let b = begin?;
                let d = extract_xml_attr(open_tag, "dur").and_then(|s| parse_ttml_time(&s))?;
                Some(b.saturating_add(d))
            });
        let p_role = extract_xml_attr(open_tag, "ttm:role")
            .or_else(|| extract_xml_attr(open_tag, "role"));
        let p_is_bg = p_role
            .as_deref()
            .is_some_and(|r| r.eq_ignore_ascii_case("x-bg"));

        // Split nested `<span ttm:role="x-bg|x-roman|x-translation">` blocks cleanly out of lead XML
        // (including inside top-level `<p ttm:role="x-bg">` so inline annotations never leak into text
        // and redundant nested `x-bg` spans are still emitted as background lines)
        let (lead_xml, bg_blocks, inline_roman, inline_trans) =
            split_ttml_auxiliary_blocks(inner);

        let mut syllables = Vec::new();
        collect_ttml_spans(&lead_xml, &mut syllables);

        let clean_text = unescape_xml(&strip_xml_tags(&lead_xml))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");

        if !clean_text.is_empty() {
            let p_has_timing = begin.is_some() || !syllables.is_empty();
            if p_has_timing {
                has_any_timing = true;
            }
            let start_ms = begin
                .or_else(|| syllables.first().map(|s| s.start_ms))
                .unwrap_or(0);
            let end_ms = if p_has_timing {
                end.or_else(|| syllables.last().map(|s| s.end_ms))
                    .unwrap_or_else(|| start_ms.saturating_add(3_000))
            } else {
                0
            };

            lines.push(LyricLine {
                start_ms,
                end_ms,
                text: clean_text,
                translation: inline_trans,
                romanization: inline_roman,
                syllables: if syllables.is_empty() {
                    None
                } else {
                    Some(syllables)
                },
                is_background: p_is_bg,
            });
        }

        for (bg_open, bg_inner) in bg_blocks {
            let bg_begin = extract_xml_attr(&bg_open, "begin").and_then(|s| parse_ttml_time(&s));
            let bg_end = extract_xml_attr(&bg_open, "end")
                .and_then(|s| parse_ttml_time(&s))
                .or_else(|| {
                    let b = bg_begin?;
                    let d = extract_xml_attr(&bg_open, "dur").and_then(|s| parse_ttml_time(&s))?;
                    Some(b.saturating_add(d))
                });
            let (bg_lead_xml, _, bg_roman, bg_trans) = split_ttml_auxiliary_blocks(&bg_inner);
            let mut bg_syls = Vec::new();
            collect_ttml_spans(&bg_lead_xml, &mut bg_syls);
            let bg_text = unescape_xml(&strip_xml_tags(&bg_lead_xml))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if bg_text.is_empty() {
                continue;
            }
            let bg_has_timing = !bg_syls.is_empty() || bg_begin.is_some() || begin.is_some();
            if bg_has_timing {
                has_any_timing = true;
            }
            let bg_start_ms = bg_syls
                .first()
                .map(|s| s.start_ms)
                .or(bg_begin)
                .or(begin)
                .unwrap_or(0);
            let bg_end_ms = if bg_has_timing {
                bg_syls
                    .last()
                    .map(|s| s.end_ms)
                    .or(bg_end)
                    .or(end)
                    .unwrap_or_else(|| bg_start_ms.saturating_add(1_500))
                    .max(bg_start_ms.saturating_add(80))
            } else {
                0
            };
            lines.push(LyricLine {
                start_ms: bg_start_ms,
                end_ms: bg_end_ms,
                text: bg_text,
                translation: bg_trans,
                romanization: bg_roman,
                syllables: if bg_syls.is_empty() {
                    None
                } else {
                    Some(bg_syls)
                },
                is_background: true,
            });
        }
    }

    if has_any_timing {
        lines.sort_by_key(|l| (l.start_ms, l.is_background));
        fill_line_end_times_and_bg(&mut lines);
        sanitize_syllables(&mut lines);
    }
    lines
}

/// Extracts top-level `<span ttm:role="x-bg">`, `x-roman`, and `x-translation` blocks out of a
/// `<p>`'s inner XML so overlapping background vocals and inline annotations never corrupt lead text.
fn split_ttml_auxiliary_blocks(
    xml: &str,
) -> (String, Vec<(String, String)>, Option<String>, Option<String>) {
    let mut lead = String::with_capacity(xml.len());
    let mut bgs: Vec<(String, String)> = Vec::new();
    let mut romans: Vec<String> = Vec::new();
    let mut translations: Vec<String> = Vec::new();
    let mut cursor = xml;

    while let Some(s_start) = find_tag_start(cursor, "span") {
        let after_s = &cursor[s_start..];
        let Some(s_open_end) = after_s.find('>') else {
            lead.push_str(cursor);
            return (
                lead,
                bgs,
                join_non_empty(&romans),
                join_non_empty(&translations),
            );
        };
        let s_open_tag = &after_s[..s_open_end + 1];
        let body_start = &after_s[s_open_end + 1..];

        if s_open_tag.ends_with("/>") {
            lead.push_str(&cursor[..s_start + s_open_end + 1]);
            cursor = body_start;
            continue;
        }

        let Some((inner_end, after_close)) = find_matching_close_span(body_start) else {
            lead.push_str(cursor);
            return (
                lead,
                bgs,
                join_non_empty(&romans),
                join_non_empty(&translations),
            );
        };

        let role = extract_xml_attr(s_open_tag, "ttm:role")
            .or_else(|| extract_xml_attr(s_open_tag, "role"));
        let role_lc = role.as_deref().map(|r| r.to_ascii_lowercase());

        match role_lc.as_deref() {
            Some("x-bg") => {
                lead.push_str(&cursor[..s_start]);
                bgs.push((
                    s_open_tag.to_string(),
                    body_start[..inner_end].to_string(),
                ));
            }
            Some("x-roman") => {
                lead.push_str(&cursor[..s_start]);
                let txt = unescape_xml(&strip_xml_tags(&body_start[..inner_end]))
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !txt.is_empty() {
                    romans.push(txt);
                }
            }
            Some("x-translation") => {
                lead.push_str(&cursor[..s_start]);
                let txt = unescape_xml(&strip_xml_tags(&body_start[..inner_end]))
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !txt.is_empty() {
                    translations.push(txt);
                }
            }
            _ => {
                let full_end = s_start + s_open_end + 1 + after_close;
                lead.push_str(&cursor[..full_end]);
            }
        }
        cursor = &body_start[after_close..];
    }

    lead.push_str(cursor);
    (
        lead,
        bgs,
        join_non_empty(&romans),
        join_non_empty(&translations),
    )
}

fn join_non_empty(parts: &[String]) -> Option<String> {
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" "))
    }
}

/// Recursively collects timed `<span>` leaves from TTML `<p>` inner XML, preserving
/// inter-span spaces for word boundaries while keeping adjacent syllable spans joined.
fn collect_ttml_spans(xml: &str, out: &mut Vec<LyricSyllable>) {
    let mut cursor = xml;
    while let Some(s_start) = find_tag_start(cursor, "span") {
        let gap_before = &cursor[..s_start];
        if !gap_before.is_empty() && gap_before.chars().any(char::is_whitespace) {
            if let Some(prev) = out.last_mut() {
                if !prev.text.ends_with(char::is_whitespace) {
                    prev.text.push(' ');
                }
            }
        }
        let after_s = &cursor[s_start..];
        let Some(s_open_end) = after_s.find('>') else {
            break;
        };
        let s_open_tag = &after_s[..s_open_end + 1];
        let body_start = &after_s[s_open_end + 1..];

        // Self-closing `<span .../>`
        if s_open_tag.ends_with("/>") {
            cursor = body_start;
            continue;
        }

        let Some((inner_end, after_close)) = find_matching_close_span(body_start) else {
            break;
        };
        let span_inner = &body_start[..inner_end];
        cursor = &body_start[after_close..];

        let sb = extract_xml_attr(s_open_tag, "begin").and_then(|s| parse_ttml_time(&s));
        let se = extract_xml_attr(s_open_tag, "end")
            .and_then(|s| parse_ttml_time(&s))
            .or_else(|| {
                let b = sb?;
                let d = extract_xml_attr(s_open_tag, "dur").and_then(|s| parse_ttml_time(&s))?;
                Some(b.saturating_add(d))
            });

        // If this span wraps nested timed `<span>` children, descend into its children
        // instead of flattening them!
        if find_tag_start(span_inner, "span").is_some() {
            let before_len = out.len();
            collect_ttml_spans(span_inner, out);
            if out.len() > before_len {
                continue;
            }
        }

        if let Some(sb) = sb {
            let s_text = unescape_xml(&strip_xml_tags(span_inner));
            if s_text.trim().is_empty() {
                if !s_text.is_empty() {
                    if let Some(prev) = out.last_mut() {
                        if !prev.text.ends_with(char::is_whitespace) {
                            prev.text.push(' ');
                        }
                    }
                }
            } else {
                let end_ms = se
                    .unwrap_or_else(|| sb.saturating_add(250))
                    .max(sb.saturating_add(40));
                out.push(LyricSyllable {
                    start_ms: sb,
                    end_ms,
                    text: s_text,
                });
            }
        }
    }
}

/// Finds the matching `</span>` for an already-opened `<span>`, respecting nested `<span>` depth.
fn find_matching_close_span(s: &str) -> Option<(usize, usize)> {
    let mut depth = 1usize;
    let mut idx = 0usize;
    let bytes = s.as_bytes();
    while idx < bytes.len() {
        let Some(rel) = s[idx..].find('<') else {
            return None;
        };
        let pos = idx + rel;
        let tail = &s[pos..];
        if tail.starts_with("</span>") {
            depth -= 1;
            if depth == 0 {
                return Some((pos, pos + 7));
            }
            idx = pos + 7;
        } else if tail.starts_with("<span")
            && matches!(
                tail[5..].chars().next(),
                Some(' ' | '\t' | '\n' | '\r' | '>' | '/')
            )
        {
            if let Some(gt) = tail.find('>') {
                if !tail[..=gt].ends_with("/>") {
                    depth += 1;
                }
                idx = pos + gt + 1;
            } else {
                return None;
            }
        } else {
            idx = pos + 1;
        }
    }
    None
}

/// Aligns auxiliary translation (`tlyric`) or romanization (`romalrc`) lines onto primary `lines`
/// by nearest timestamp within ±350ms.
pub fn merge_auxiliary_lrc(lines: &mut [LyricLine], aux_lrc: &str, is_translation: bool) {
    if lines.is_empty() || aux_lrc.trim().is_empty() {
        return;
    }

    // Auxiliary text from NetEase can be standard LRC or YRC-like `[start,dur]` lines
    let mut aux_lines = parse_lrc(aux_lrc);
    if aux_lines.is_empty() {
        aux_lines = parse_yrc(aux_lrc);
    }
    if aux_lines.is_empty() {
        return;
    }

    const MAX_DELTA_MS: u64 = 350;

    for aux in aux_lines {
        let aux_text = aux.text.trim();
        if aux_text.is_empty() {
            continue;
        }

        // Find nearest unassigned line within ±350ms (or nearest line if already assigned)
        let mut best_idx: Option<(usize, u64)> = None;
        for (idx, line) in lines.iter().enumerate() {
            let delta = line.start_ms.abs_diff(aux.start_ms);
            if delta > MAX_DELTA_MS {
                continue;
            }
            let already_filled = if is_translation {
                line.translation.is_some()
            } else {
                line.romanization.is_some()
            };
            // Prefer unfilled slots strongly
            let weighted = if already_filled { delta + 1_000 } else { delta };
            if best_idx.map(|(_, d)| weighted < d).unwrap_or(true) {
                best_idx = Some((idx, weighted));
            }
        }

        if let Some((idx, weighted)) = best_idx {
            if weighted < 1_000 {
                if is_translation {
                    lines[idx].translation = Some(aux_text.to_string());
                } else {
                    lines[idx].romanization = Some(aux_text.to_string());
                }
            }
        }
    }
}

// ============================================================================
// Offline Script-Aware CJK Romanization Fallback
// ============================================================================

/// Generates offline romanization for Japanese (Hiragana/Katakana via `wana_kana`),
/// Korean (mathematical Hangul decomposition -> Revised Romanization of Korean),
/// or Chinese (Hanzi -> toned Hanyu Pinyin via `pinyin`).
/// Returns `None` for purely Latin/non-CJK lines.
pub fn romanize_line(text: &str) -> Option<String> {
    let has_kana = text.chars().any(is_kana);
    let has_hangul = text.chars().any(is_hangul_syllable);
    let has_hanzi = text.chars().any(is_cjk_ideograph);

    if has_kana {
        let rom = text.to_romaji();
        let cleaned = rom.trim();
        if !cleaned.is_empty() && cleaned != text.trim() {
            return Some(cleaned.to_string());
        }
        return None;
    }

    if has_hangul {
        let rom = romanize_korean(text);
        let cleaned = rom.trim();
        if !cleaned.is_empty() && cleaned != text.trim() {
            return Some(cleaned.to_string());
        }
        return None;
    }

    if has_hanzi {
        let rom = romanize_chinese(text);
        let cleaned = rom.trim();
        if !cleaned.is_empty() && cleaned != text.trim() {
            return Some(cleaned.to_string());
        }
        return None;
    }

    None
}

fn is_kana(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}')
}

fn is_hangul_syllable(c: char) -> bool {
    matches!(c, '\u{AC00}'..='\u{D7A3}')
}

fn is_cjk_ideograph(c: char) -> bool {
    matches!(c, '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}')
}

fn text_contains_cjk(text: &str) -> bool {
    text.chars()
        .any(|c| is_kana(c) || is_hangul_syllable(c) || is_cjk_ideograph(c))
}

fn lines_contain_cjk(lines: &[LyricLine]) -> bool {
    let total = lines.len().max(1);
    let cjk_lines = lines.iter().filter(|l| text_contains_cjk(&l.text)).count();
    cjk_lines * 5 >= total // >= 20% of lines contain CJK script
}

/// Filters out Chinese/CJK production credit lines that NetEase injects into LRC/YRC headers
/// (e.g. `作曲 : Daughters`, `作词 : ...`, `编曲 : ...`, `纯音乐，请欣赏`).
pub fn is_cjk_credit_line(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "作词",
        "作曲",
        "编曲",
        "制作人",
        "制作",
        "混音",
        "母带",
        "录音",
        "和声",
        "监制",
        "出品",
        "统筹",
        "词：",
        "曲：",
        "词:",
        "曲:",
        "词/",
        "曲/",
        "纯音乐",
        "发行",
        "企划",
        "音乐总监",
        "吉他",
        "贝斯",
        "鼓手",
        "键盘",
        "演唱",
        "原唱",
        "翻唱",
        "OP",
        "SP",
    ];
    for p in PREFIXES {
        if let Some(rest) = t.strip_prefix(p) {
            let next = rest.trim_start().chars().next();
            if matches!(next, Some(':' | '：' | '/' | '·' | '-' | '，' | ',') | None)
                || *p == "纯音乐"
            {
                return true;
            }
        }
    }
    t.contains("纯音乐，请欣赏") || t.contains("纯音乐,请欣赏")
}

/// Validates per-syllable word timestamps, repairs minor non-monotonicity, and strips
/// broken syllables (such as NetEase YRC anomalies where an interior short word spans 5+ seconds),
/// while preserving legitimate final-syllable held notes / melismas in TTML (up to 10s).
fn sanitize_syllables(lines: &mut [LyricLine]) {
    let mut bad_lines = 0usize;
    let mut word_lines = 0usize;
    for line in lines.iter_mut() {
        if let Some(ref mut syls) = line.syllables {
            word_lines += 1;
            let last_idx = syls.len().saturating_sub(1);
            let suspicious = syls.len() > 1
                && syls.iter().enumerate().any(|(idx, s)| {
                    let dur = s.end_ms.saturating_sub(s.start_ms);
                    let short_word = s.text.trim().chars().count() <= 12;
                    let limit_ms = if idx == last_idx { 10_000 } else { 4_500 };
                    short_word && dur > limit_ms
                });
            if suspicious {
                bad_lines += 1;
                line.syllables = None;
                continue;
            }
            // Enforce monotonic starts and sane minimum duration
            let mut prev_start = line.start_ms;
            for (idx, s) in syls.iter_mut().enumerate() {
                if idx > 0 && s.start_ms < prev_start {
                    s.start_ms = prev_start;
                }
                if s.end_ms <= s.start_ms {
                    s.end_ms = s.start_ms.saturating_add(50);
                }
                prev_start = s.start_ms;
            }
        }
    }
    // If more than a third of word-synced lines have corrupt durations, drop word-sync cleanly
    if word_lines > 0 && bad_lines * 3 >= word_lines {
        for line in lines.iter_mut() {
            line.syllables = None;
        }
    }
}

/// Detects whether a lyric sheet's line timestamps are quantized to whole seconds (`*.00`),
/// a common artifact in community LRC repositories that introduces ±500 ms rounding error.
pub fn is_quantized_1s(lines: &[LyricLine]) -> bool {
    if lines.len() < 6 {
        return false;
    }
    let whole_sec = lines.iter().filter(|l| l.start_ms % 1000 == 0).count();
    whole_sec * 100 >= lines.len() * 85
}

/// Revised Romanization of Korean via mathematical Hangul syllable decomposition
/// (`\u{AC00}..=\u{D7A3}` -> 19 initials × 21 medials × 28 finals) with natural
/// inter-syllabic liaison & phonetic assimilation rules.
pub fn romanize_korean(input: &str) -> String {
    // 19 Choseong (Initial consonants)
    const INITIALS: [&str; 19] = [
        "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t",
        "p", "h",
    ];
    // 21 Jungseong (Medial vowels)
    const MEDIALS: [&str; 21] = [
        "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo",
        "we", "wi", "yu", "eu", "ui", "i",
    ];
    // 28 Jongseong (Final consonants, 0 = none)
    const FINALS: [&str; 28] = [
        "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "p", "l", "l", "p", "l", "m", "p",
        "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t",
    ];
    // When followed by a vowel-initial syllable (initial == 11, ㅇ), finals resyllabify:
    const FINALS_BEFORE_VOWEL: [&str; 28] = [
        "", "g", "kk", "ks", "n", "nj", "nh", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "lh",
        "m", "b", "bs", "s", "ss", "ng", "j", "ch", "k", "t", "p", "h",
    ];

    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len() * 2);

    for i in 0..chars.len() {
        let ch = chars[i];
        if !is_hangul_syllable(ch) {
            out.push(ch);
            continue;
        }

        let s = (ch as u32) - 0xAC00;
        let ini = (s / 588) as usize;
        let med = ((s % 588) / 28) as usize;
        let fin = (s % 28) as usize;

        // Inspect previous & next Hangul syllable for natural RR transitions
        let prev_final = i.checked_sub(1).and_then(|p| {
            let pc = chars[p];
            if is_hangul_syllable(pc) {
                Some((((pc as u32) - 0xAC00) % 28) as usize)
            } else {
                None
            }
        });
        let next_initial = chars.get(i + 1).and_then(|&nc| {
            if is_hangul_syllable(nc) {
                Some((((nc as u32) - 0xAC00) / 588) as usize)
            } else {
                None
            }
        });

        // Initial consonant (ㄹ after final ㄹ becomes 'l' instead of 'r')
        if ini == 5 && prev_final == Some(8) {
            out.push('l');
        } else {
            out.push_str(INITIALS[ini]);
        }

        // Medial vowel
        out.push_str(MEDIALS[med]);

        // Final consonant with liaison/assimilation
        if fin != 0 {
            if next_initial == Some(11) {
                // Next syllable begins with silent ㅇ -> resyllabify final
                out.push_str(FINALS_BEFORE_VOWEL[fin]);
            } else if fin == 8 && next_initial == Some(5) {
                // ㄹ + ㄹ -> ll
                out.push('l');
            } else if matches!(fin, 1 | 2 | 24) && matches!(next_initial, Some(2) | Some(6)) {
                // ㄱ/ㄲ/ㅋ before ㄴ/ㅁ -> ng (nasalization)
                out.push_str("ng");
            } else if matches!(fin, 17 | 26) && matches!(next_initial, Some(2) | Some(6)) {
                // ㅂ/ㅍ before ㄴ/ㅁ -> m (nasalization)
                out.push('m');
            } else {
                out.push_str(FINALS[fin]);
            }
        }
    }

    out
}

/// Converts Chinese Hanzi into toned Hanyu Pinyin via `pinyin::ToPinyin`,
/// preserving Latin words and punctuation with clean spacing.
fn romanize_chinese(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    let mut prev_was_hanzi = false;

    for ch in input.chars() {
        if let Some(py) = ch.to_pinyin() {
            if prev_was_hanzi || out.chars().last().map(|c| c.is_alphanumeric()).unwrap_or(false) {
                out.push(' ');
            }
            out.push_str(py.with_tone());
            prev_was_hanzi = true;
        } else {
            if prev_was_hanzi && ch.is_alphanumeric() {
                out.push(' ');
            }
            out.push(ch);
            prev_was_hanzi = false;
        }
    }

    out
}

// ============================================================================
// Document Finalization & Utility Helpers
// ============================================================================

/// Lowercased alphanumeric-only fingerprint of a lyric line (keeps parenthesized backing vocals).
fn lyric_fingerprint(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Groups syllables into whitespace-delimited words, returning `(start_ms, end_ms)` per word.
fn group_syllables_into_words(syls: &[LyricSyllable]) -> Vec<(u64, u64)> {
    let mut out = Vec::new();
    let mut current: Option<(u64, u64)> = None;
    for syl in syls {
        if syl.text.starts_with(char::is_whitespace) {
            if let Some(c) = current.take() {
                out.push(c);
            }
        }
        if !syl.text.trim().is_empty() {
            current = Some(match current {
                Some((s, _)) => (s, syl.end_ms),
                None => (syl.start_ms, syl.end_ms),
            });
        }
        if syl.text.ends_with(char::is_whitespace) {
            if let Some(c) = current.take() {
                out.push(c);
            }
        }
    }
    if let Some(c) = current {
        out.push(c);
    }
    out
}

/// Similarity in `[0.0, 1.0]` between two fingerprinted lyric lines using exact match or
/// character-bigram Dice coefficient (fast, script-agnostic, robust to contractions/typos).
fn lyric_similarity(a: &str, b: &str) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    let len_ratio = ca.len().min(cb.len()) as f32 / ca.len().max(cb.len()) as f32;
    if len_ratio < 0.65 {
        return 0.0;
    }
    if ca.len() < 2 || cb.len() < 2 {
        return 0.0;
    }
    let mut ba: Vec<(char, char)> = ca.windows(2).map(|w| (w[0], w[1])).collect();
    let mut bb: Vec<(char, char)> = cb.windows(2).map(|w| (w[0], w[1])).collect();
    ba.sort_unstable();
    bb.sort_unstable();
    let (mut i, mut j, mut matches) = (0usize, 0usize, 0usize);
    while i < ba.len() && j < bb.len() {
        match ba[i].cmp(&bb[j]) {
            std::cmp::Ordering::Equal => {
                matches += 1;
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }
    (2.0 * matches as f32) / (ba.len() + bb.len()) as f32
}

/// Copies word-by-word timing from `source` (NetEase YRC) onto the line-synced `target` (LRCLIB)
/// using:
/// 1. Monotonic DP sequence alignment with fuzzy bigram similarity (handles spelling/contraction
///    differences and repeated short refrains without double-pairing).
/// 2. Robust Theil-Sen linear fit (`t_target = scale * t_source + offset`) to correct both
///    global intro offsets and subtle remaster clock/speed drift (`|scale - 1| <= 1.5%`).
/// 3. Line-to-syllable start/end reconciliation (upgrading 1-second quantized target timestamps
///    to millisecond precision and preventing line/first-word desync).
///
/// Strictly rejects mismatched masters (inlier ratio < 75%, excessive drift, or excessive offset).
pub fn adopt_aligned_word_timing(target: &mut LyricsDocument, source: &LyricsDocument) -> usize {
    const PAIR_WINDOW_MS: i64 = 5_000;
    const MAX_OFFSET_MS: f64 = 3_500.0;
    const MAX_DRIFT_RATIO: f64 = 0.015; // ±1.5% max speed difference between masters
    const MIN_SIMILARITY: f32 = 0.78;

    if !source.has_word_sync || target.lines.is_empty() || source.lines.is_empty() {
        return 0;
    }
    let target_quantized = is_quantized_1s(&target.lines);
    let consistency_ms: f64 = if target_quantized { 650.0 } else { 450.0 };

    let tgt_prints: Vec<String> = target.lines.iter().map(|l| lyric_fingerprint(&l.text)).collect();
    let src_prints: Vec<String> = source.lines.iter().map(|l| lyric_fingerprint(&l.text)).collect();
    let text_lines = tgt_prints.iter().filter(|p| !p.is_empty()).count();
    if text_lines < 3 {
        return 0;
    }

    // 1. Monotonic DP sequence alignment (prevents repeated refrains from colliding on one source line)
    let nt = target.lines.len();
    let ns = source.lines.len();
    let cols = ns + 1;
    let mut dp = vec![0.0_f32; (nt + 1) * cols];
    let mut bt = vec![0u8; (nt + 1) * cols]; // 1 = skip target, 2 = skip source, 3 = match

    for ti in 0..nt {
        let tfp = &tgt_prints[ti];
        let t_ms = target.lines[ti].start_ms as i64;
        for si in 0..ns {
            let idx = (ti + 1) * cols + (si + 1);
            let mut best_val = dp[ti * cols + (si + 1)];
            let mut best_dir = 1u8;

            let skip_s = dp[(ti + 1) * cols + si];
            if skip_s > best_val {
                best_val = skip_s;
                best_dir = 2;
            }

            let s_has_syls = source.lines[si]
                .syllables
                .as_ref()
                .is_some_and(|s| !s.is_empty());
            if s_has_syls && !tfp.is_empty() && !src_prints[si].is_empty() {
                let delta = t_ms - source.lines[si].start_ms as i64;
                if delta.abs() <= PAIR_WINDOW_MS {
                    let sim = lyric_similarity(tfp, &src_prints[si]);
                    if sim >= MIN_SIMILARITY {
                        // Slight tie-breaker favoring closer timestamps
                        let prox = 1.0 - (delta.abs() as f32 / (PAIR_WINDOW_MS as f32 * 4.0));
                        let cand = dp[ti * cols + si] + sim + 0.15 * prox;
                        if cand > best_val {
                            best_val = cand;
                            best_dir = 3;
                        }
                    }
                }
            }
            dp[idx] = best_val;
            bt[idx] = best_dir;
        }
    }

    let mut pairs: Vec<(usize, usize, f64, f64)> = Vec::new(); // (ti, si, src_ms, tgt_ms)
    let (mut ti, mut si) = (nt, ns);
    while ti > 0 && si > 0 {
        match bt[ti * cols + si] {
            3 => {
                pairs.push((
                    ti - 1,
                    si - 1,
                    source.lines[si - 1].start_ms as f64,
                    target.lines[ti - 1].start_ms as f64,
                ));
                ti -= 1;
                si -= 1;
            }
            1 => ti -= 1,
            _ => si -= 1,
        }
    }
    pairs.reverse();

    if pairs.len() < 3 || pairs.len() * 2 < text_lines {
        return 0;
    }

    // 2. Robust Theil-Sen linear fit: t_target = scale * t_source + offset
    let iqr_mean = |vals: &mut [f64]| -> f64 {
        vals.sort_by(|a, b| a.total_cmp(b));
        if vals.len() >= 4 {
            let lo = vals.len() / 4;
            let hi = (vals.len() - lo).max(lo + 1);
            vals[lo..hi].iter().sum::<f64>() / (hi - lo) as f64
        } else if vals.len() % 2 == 0 {
            0.5 * (vals[vals.len() / 2 - 1] + vals[vals.len() / 2])
        } else {
            vals[vals.len() / 2]
        }
    };

    let mut unit_intercepts: Vec<f64> = pairs.iter().map(|p| p.3 - p.2).collect();
    let unit_offset = iqr_mean(&mut unit_intercepts);
    let unit_mad = {
        let mut r: Vec<f64> = pairs.iter().map(|p| (p.3 - (p.2 + unit_offset)).abs()).collect();
        r.sort_by(|a, b| a.total_cmp(b));
        r[r.len() / 2]
    };

    let min_dx = if target_quantized { 20_000.0 } else { 8_000.0 };
    let total_span = pairs.last().unwrap().2 - pairs.first().unwrap().2;
    let mut slopes: Vec<f64> = Vec::new();
    if !target_quantized || (pairs.len() >= 8 && total_span >= 45_000.0) {
        for i in 0..pairs.len() {
            for j in (i + 1)..pairs.len() {
                let dx = pairs[j].2 - pairs[i].2;
                if dx >= min_dx {
                    slopes.push((pairs[j].3 - pairs[i].3) / dx);
                }
            }
        }
    }

    let mut scale = 1.0_f64;
    let mut offset = unit_offset;
    if slopes.len() >= 3 {
        slopes.sort_by(|a, b| a.total_cmp(b));
        let cand_scale = slopes[slopes.len() / 2];
        if (cand_scale - 1.0).abs() >= 0.0008 && (cand_scale - 1.0).abs() <= MAX_DRIFT_RATIO {
            let mut lin_intercepts: Vec<f64> =
                pairs.iter().map(|p| p.3 - cand_scale * p.2).collect();
            let cand_offset = iqr_mean(&mut lin_intercepts);
            let lin_mad = {
                let mut r: Vec<f64> = pairs
                    .iter()
                    .map(|p| (p.3 - (cand_scale * p.2 + cand_offset)).abs())
                    .collect();
                r.sort_by(|a, b| a.total_cmp(b));
                r[r.len() / 2]
            };
            let improves = if target_quantized {
                lin_mad + 25.0 < unit_mad * 0.72
            } else {
                lin_mad + 5.0 < unit_mad
            };
            if improves {
                scale = cand_scale;
                offset = cand_offset;
            }
        } else if (cand_scale - 1.0).abs() > MAX_DRIFT_RATIO {
            return 0;
        }
    }
    if offset.abs() > MAX_OFFSET_MS {
        return 0;
    }

    let residuals: Vec<f64> = pairs
        .iter()
        .map(|p| p.3 - (scale * p.2 + offset))
        .collect();
    let consistent = residuals
        .iter()
        .filter(|r| r.abs() <= consistency_ms)
        .count();
    if consistent * 4 < residuals.len() * 3 {
        return 0;
    }

    // 3. Transform source word timings onto target timeline and reconcile line bounds
    let transform = |ms: u64| ((ms as f64 * scale + offset).round()).max(0.0) as u64;
    let mut adopted = 0usize;

    for (&(ti, si, _, _), &res) in pairs.iter().zip(residuals.iter()) {
        if res.abs() > consistency_ms {
            continue;
        }
        let Some(src_syls) = source.lines[si].syllables.as_ref() else {
            continue;
        };
        let line = &mut target.lines[ti];
        let words: Vec<&str> = line.text.split_whitespace().collect();
        let groups = group_syllables_into_words(src_syls);
        let new_syls: Vec<LyricSyllable> = if words.len() > 1 && groups.len() == words.len() {
            words
                .iter()
                .zip(groups.iter())
                .enumerate()
                .map(|(i, (word, &(start, end)))| {
                    let ns = transform(start);
                    let ne = transform(end).max(ns + 40);
                    LyricSyllable {
                        start_ms: ns,
                        end_ms: ne,
                        text: if i + 1 < words.len() {
                            format!("{word} ")
                        } else {
                            (*word).to_string()
                        },
                    }
                })
                .collect()
        } else {
            src_syls
                .iter()
                .map(|s| {
                    let ns = transform(s.start_ms);
                    let ne = transform(s.end_ms).max(ns + 40);
                    LyricSyllable {
                        start_ms: ns,
                        end_ms: ne,
                        text: s.text.clone(),
                    }
                })
                .collect()
        };

        if let (Some(first), Some(last)) = (new_syls.first(), new_syls.last()) {
            // Reconcile line start/end with high-resolution syllable bounds so line activation
            // and first-word sweep never disagree (and 1s-quantized targets get ms precision!).
            line.start_ms = first.start_ms;
            line.end_ms = last.end_ms.max(first.start_ms + 80);
        }
        line.syllables = Some(new_syls);
        adopted += 1;
    }

    if adopted > 0 {
        target.lines.sort_by_key(|l| l.start_ms);
        fill_line_end_times_and_bg(&mut target.lines);
        target.has_word_sync = true;
    }
    adopted
}

fn build_doc(
    track_id: &str,
    source: &str,
    lines: Vec<LyricLine>,
    plain_text: Option<String>,
    is_instrumental: bool,
) -> LyricsDocument {
    let has_word_sync = lines
        .iter()
        .any(|l| l.syllables.as_ref().map(|s| !s.is_empty()).unwrap_or(false));
    let has_line_sync = has_word_sync || lines.iter().any(|l| l.start_ms > 0 || l.end_ms > 0);

    LyricsDocument {
        track_id: track_id.to_string(),
        source: source.to_string(),
        has_word_sync,
        has_line_sync,
        is_instrumental,
        language: None,
        lines,
        plain_text,
        attribution: None,
    }
}

fn finalize_document(doc: &mut LyricsDocument) {
    if doc.is_instrumental {
        return;
    }

    // Remove any remaining CJK credit header lines
    doc.lines.retain(|l| !is_cjk_credit_line(&l.text));

    // Detect primary script language
    let mut ja_count = 0usize;
    let mut ko_count = 0usize;
    let mut zh_count = 0usize;

    for line in &doc.lines {
        let has_kana = line.text.chars().any(is_kana);
        let has_hangul = line.text.chars().any(is_hangul_syllable);
        let has_hanzi = line.text.chars().any(is_cjk_ideograph);

        if has_kana {
            ja_count += 1;
        } else if has_hangul {
            ko_count += 1;
        } else if has_hanzi {
            zh_count += 1;
        }
    }

    let primary_is_cjk = lines_contain_cjk(&doc.lines);
    for line in &mut doc.lines {
        // Strip unwanted CJK translations from non-CJK songs
        if !primary_is_cjk {
            if let Some(ref tr) = line.translation {
                if text_contains_cjk(tr) {
                    line.translation = None;
                }
            }
        }
        // Only apply offline romanization to genuine CJK lines
        if line.romanization.is_none() && text_contains_cjk(&line.text) {
            line.romanization = romanize_line(&line.text);
        }
    }

    if doc.language.is_none() {
        if ja_count > 0 {
            doc.language = Some("ja".to_string());
        } else if ko_count > 0 {
            doc.language = Some("ko".to_string());
        } else if zh_count > 0 {
            doc.language = Some("zh".to_string());
        }
    }

    doc.has_word_sync = doc
        .lines
        .iter()
        .any(|l| l.syllables.as_ref().map(|s| !s.is_empty()).unwrap_or(false));
    doc.has_line_sync = doc.lines.iter().any(|l| l.start_ms > 0 || l.end_ms > 0);

    if doc.plain_text.is_none() && !doc.lines.is_empty() {
        let plain = doc
            .lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        doc.plain_text = Some(plain);
    }
}

fn fill_line_end_times_and_bg(lines: &mut [LyricLine]) {
    let len = lines.len();
    for i in 0..len {
        let next_start = lines.get(i + 1).map(|l| l.start_ms);
        if lines[i].end_ms <= lines[i].start_ms {
            lines[i].end_ms = next_start
                .filter(|&ns| ns > lines[i].start_ms)
                .unwrap_or(lines[i].start_ms.saturating_add(4_000));
        }

        // Clamp trailing syllable end_ms cleanly within line window
        let line_end = lines[i].end_ms;
        if let Some(syls) = lines[i].syllables.as_mut() {
            if let Some(last) = syls.last_mut() {
                if last.end_ms <= last.start_ms {
                    last.end_ms = line_end.max(last.start_ms + 100);
                }
            }
        }

        // Detect parenthesized background vocal lines overlapping previous active line
        if i > 0 {
            let trimmed = lines[i].text.trim();
            let is_parens = (trimmed.starts_with('(') && trimmed.ends_with(')'))
                || (trimmed.starts_with('（') && trimmed.ends_with('）'));
            if is_parens && lines[i].start_ms < lines[i - 1].end_ms {
                lines[i].is_background = true;
            }
        }
    }
}

fn plain_text_to_lines(raw: &str) -> Vec<LyricLine> {
    raw.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|text| LyricLine {
            start_ms: 0,
            end_ms: 0,
            text: text.to_string(),
            translation: None,
            romanization: None,
            syllables: None,
            is_background: false,
        })
        .collect()
}

/// Parses LRC timestamp `mm:ss.xx`, `mm:ss.xxx`, `mm:ss:xx`, or `mm:ss` into milliseconds.
fn parse_timestamp_ms(s: &str) -> Option<u64> {
    let s = s.trim();
    let colon = s.find(':')?;
    let mins: u64 = s[..colon].trim().parse().ok()?;
    let rest = &s[colon + 1..];

    let (secs_str, frac_str) = if let Some(dot) = rest.find('.') {
        (&rest[..dot], Some(&rest[dot + 1..]))
    } else if let Some(c2) = rest.find(':') {
        (&rest[..c2], Some(&rest[c2 + 1..]))
    } else {
        (rest, None)
    };

    let secs: u64 = secs_str.trim().parse().ok()?;
    let frac_ms: u64 = match frac_str {
        None => 0,
        Some(f) => {
            let digits: String = f.chars().take_while(|c| c.is_ascii_digit()).collect();
            match digits.len() {
                0 => 0,
                1 => digits.parse::<u64>().ok()? * 100,
                2 => digits.parse::<u64>().ok()? * 10,
                _ => digits[..3].parse::<u64>().ok()?,
            }
        }
    };

    mins.checked_mul(60_000)?
        .checked_add(secs.checked_mul(1_000)?)?
        .checked_add(frac_ms)
}

/// Parses TTML clock time (`HH:MM:SS.mmm`, `MM:SS.mmm`, `SS.mmm`, `12.34s`, `1234ms`, `1.5m`, `0.5h`).
/// Rejects non-finite, negative, or absurdly large (> 24h) values.
fn parse_ttml_time(raw: &str) -> Option<u64> {
    const MAX_TTML_MS: f64 = 86_400_000.0; // 24 hours
    let finite_ms = |ms: f64| -> Option<u64> {
        if ms.is_finite() && (0.0..=MAX_TTML_MS).contains(&ms) {
            Some(ms.round() as u64)
        } else {
            None
        }
    };

    let s = raw.trim();
    if let Some(ms_str) = s.strip_suffix("ms") {
        let v = ms_str.trim().parse::<f64>().ok()?;
        return finite_ms(v);
    }
    if let Some(s_str) = s.strip_suffix('s') {
        let v = s_str.trim().parse::<f64>().ok()?;
        return finite_ms(v * 1000.0);
    }
    if let Some(m_str) = s.strip_suffix('m') {
        let v = m_str.trim().parse::<f64>().ok()?;
        return finite_ms(v * 60_000.0);
    }
    if let Some(h_str) = s.strip_suffix('h') {
        let v = h_str.trim().parse::<f64>().ok()?;
        return finite_ms(v * 3_600_000.0);
    }
    let parts: Vec<&str> = s.split(':').collect();
    match parts.len() {
        3 => {
            let h: u64 = parts[0].parse().ok()?;
            let m: u64 = parts[1].parse().ok()?;
            let sec: f64 = parts[2].parse().ok()?;
            let sec_ms = finite_ms(sec * 1000.0)?;
            let total = h
                .checked_mul(3_600_000)?
                .checked_add(m.checked_mul(60_000)?)?
                .checked_add(sec_ms)?;
            if total <= MAX_TTML_MS as u64 {
                Some(total)
            } else {
                None
            }
        }
        2 => parse_timestamp_ms(s).filter(|&ms| ms <= MAX_TTML_MS as u64),
        1 => {
            let v = s.parse::<f64>().ok()?;
            finite_ms(v * 1000.0)
        }
        _ => None,
    }
}

fn find_tag_start(haystack: &str, tag_name: &str) -> Option<usize> {
    let pattern = format!("<{}", tag_name);
    let mut offset = 0usize;
    while let Some(pos) = haystack[offset..].find(&pattern) {
        let abs = offset + pos;
        let next_idx = abs + pattern.len();
        let boundary = haystack[next_idx..].chars().next();
        if matches!(boundary, Some(' ' | '\t' | '\n' | '\r' | '>' | '/')) {
            return Some(abs);
        }
        offset = abs + 1;
    }
    None
}

fn extract_xml_attr(open_tag: &str, attr_name: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let pat = format!("{}={}", attr_name, quote);
        let mut offset = 0usize;
        while let Some(rel) = open_tag[offset..].find(&pat) {
            let pos = offset + rel;
            let boundary_ok = pos == 0
                || open_tag[..pos]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_whitespace);
            if boundary_ok {
                let val_start = pos + pat.len();
                if let Some(val_end) = open_tag[val_start..].find(quote) {
                    return Some(open_tag[val_start..val_start + val_end].to_string());
                }
                return None;
            }
            offset = pos + 1;
        }
    }
    None
}

fn strip_xml_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after_lt = &rest[lt + 1..];
        let Some(gt) = after_lt.find('>') else {
            return out;
        };
        let tag_body = after_lt[..gt].trim();
        let bytes = tag_body.as_bytes();
        let is_br = tag_body.eq_ignore_ascii_case("br")
            || tag_body.eq_ignore_ascii_case("br/")
            || (bytes.len() >= 3
                && bytes[..2].eq_ignore_ascii_case(b"br")
                && matches!(bytes[2], b' ' | b'/' | b'\t'));
        if is_br && !out.ends_with(char::is_whitespace) {
            out.push(' ');
        }
        rest = &after_lt[gt + 1..];
    }
    out.push_str(rest);
    out
}

fn unescape_xml(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';').filter(|&i| i <= 12) {
            let entity = &after[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with('#') => {
                    let num = &entity[1..];
                    let code = if let Some(hex) =
                        num.strip_prefix('x').or_else(|| num.strip_prefix('X'))
                    {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        num.parse::<u32>().ok()
                    };
                    code.and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn normalize_for_match(s: &str) -> String {
    let lower = s.to_lowercase();
    // Strip common trailing edition/featuring tags in parentheses or brackets
    let mut cleaned = String::with_capacity(lower.len());
    let mut depth_paren = 0usize;
    let mut depth_bracket = 0usize;
    for ch in lower.chars() {
        match ch {
            '(' | '（' => depth_paren += 1,
            ')' | '）' => depth_paren = depth_paren.saturating_sub(1),
            '[' | '【' => depth_bracket += 1,
            ']' | '】' => depth_bracket = depth_bracket.saturating_sub(1),
            _ if depth_paren == 0 && depth_bracket == 0 => {
                if ch.is_alphanumeric() || ch.is_whitespace() {
                    cleaned.push(ch);
                }
            }
            _ => {}
        }
    }
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "hits the live NetEase API"]
    async fn live_matches_korean_ost_by_translated_title() {
        let track: crate::models::Track = serde_json::from_value(serde_json::json!({
            "id": "t", "provider": "spotify", "providerId": "x",
            "title": "On a Gentle Breeze", "artistName": "Choi Yu Ree",
            "albumTitle": "We Are All Trying Here (Original Soundtrack) Special",
            "durationMs": 239_000u64
        }))
        .unwrap();
        let client = reqwest::Client::new();
        let id = search_netease_song_id(&client, &track).await;
        assert!(matches!(id.as_deref(), Some("3376490991") | Some("3384434495")), "got {:?}", id);
    }

    #[test]
    fn test_instrumental_variant_detection() {
        assert!(is_instrumental_variant("바람이 참 좋은 날에 (Inst.)"));
        assert!(is_instrumental_variant("On a Gentle Breeze (Instrumental)"));
        assert!(!is_instrumental_variant("On a Gentle Breeze"));
        assert!(!is_instrumental_variant("Mr. Brightside"));
    }

    #[test]
    fn test_parse_yrc_word_by_word() {
        let yrc = r#"{"t":0,"c":[{"tx":"作词: Test"}]}
[12340,2500](12340,400,0)Hel(12740,500,0)lo (13240,900,0)world
[16000,1800](16000,800,0)Syn(16800,1000,0)apse"#;
        let lines = parse_yrc(yrc);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].start_ms, 12340);
        assert_eq!(lines[0].end_ms, 14840);
        assert_eq!(lines[0].text, "Hello world");
        let syls = lines[0].syllables.as_ref().unwrap();
        assert_eq!(syls.len(), 3);
        assert_eq!(syls[0].text, "Hel");
        assert_eq!(syls[0].start_ms, 12340);
        assert_eq!(syls[0].end_ms, 12740);
    }

    #[test]
    fn test_parse_lrc_standard_and_enhanced() {
        let lrc = "[ti:Test]\n[00:10.50]<00:10.50>Wake <00:11.00>up\n[00:15.00]Standard line\n";
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].start_ms, 10_500);
        assert_eq!(lines[0].text, "Wake up");
        assert_eq!(lines[0].syllables.as_ref().unwrap().len(), 2);
        assert_eq!(lines[1].start_ms, 15_000);
        assert!(lines[1].syllables.is_none());
    }

    #[test]
    fn test_merge_auxiliary_lrc_within_350ms() {
        let mut lines = parse_lrc("[00:10.00]こんにちは\n[00:20.00]さようなら\n");
        let tlyric = "[00:10.25]Hello\n[00:20.80]Too far\n";
        merge_auxiliary_lrc(&mut lines, tlyric, true);
        assert_eq!(lines[0].translation.as_deref(), Some("Hello"));
        assert_eq!(lines[1].translation, None);
    }

    #[test]
    fn test_offline_cjk_romanization() {
        assert_eq!(romanize_line("ひらがな").as_deref(), Some("hiragana"));
        assert_eq!(romanize_korean("안녕하세요"), "annyeonghaseyo");
        assert_eq!(romanize_korean("사랑해"), "saranghae");
        assert_eq!(romanize_line("你好").as_deref(), Some("nǐ hǎo"));
        assert_eq!(romanize_line("Hello world"), None);
    }

    #[test]
    fn test_strips_cjk_credits_and_chinese_tlyric_on_english_songs() {
        let mut lines = parse_lrc(
            "[00:00.00]作曲 : Daughters\n[01:23.50]This city is an empty glass\n[01:29.70]Words do nothing\n",
        );
        merge_auxiliary_lrc(
            &mut lines,
            "[01:23.50]这座城市是个空杯\n[01:29.70]言语一事无成\n",
            true,
        );
        let mut doc = build_doc("test:1", "netease", lines, None, false);
        finalize_document(&mut doc);
        assert_eq!(doc.lines.len(), 2);
        assert_eq!(doc.lines[0].text, "This city is an empty glass");
        assert_eq!(doc.lines[0].translation, None);
        assert_eq!(doc.lines[1].translation, None);
        assert_eq!(doc.language, None);
    }

    #[test]
    fn test_adopts_aligned_netease_word_timing_onto_lrclib_lines() {
        // LRCLIB master (line-only) and a NetEase YRC that runs 300ms early
        let lrc = parse_lrc(
            "[00:10.30]Hello there world\n[00:14.30]Second line here\n[00:18.30]Third line now\n[00:22.30]Only on lrclib\n",
        );
        let mut target = build_doc("t:1", "lrclib", lrc, None, false);
        let yrc = "[10000,3000](10000,500,0)hello (10500,600,0)there (11100,900,0)world\n\
                   [14000,3000](14000,400,0)Second (14400,400,0)line (14800,800,0)here\n\
                   [18000,3000](18000,700,0)Third (18700,300,0)line (19000,900,0)now";
        let source = build_doc("t:1", "netease", parse_yrc(yrc), None, false);

        let adopted = adopt_aligned_word_timing(&mut target, &source);
        assert_eq!(adopted, 3);
        assert!(target.has_word_sync);
        let syls = target.lines[0].syllables.as_ref().unwrap();
        assert_eq!(syls.len(), 3);
        // LRCLIB spelling kept, NetEase timing shifted +300ms onto the LRCLIB timeline
        assert_eq!(syls[0].text, "Hello ");
        assert_eq!(syls[0].start_ms, 10_300);
        assert_eq!(syls[2].text, "world");
        assert_eq!(syls[2].end_ms, 12_300);
        assert!(target.lines[3].syllables.is_none());
    }

    #[test]
    fn test_rejects_misaligned_netease_word_timing() {
        let lrc = parse_lrc("[00:10.00]Alpha beta\n[00:20.00]Gamma delta\n[00:30.00]Epsilon zeta\n");
        let mut target = build_doc("t:2", "lrclib", lrc, None, false);
        // Offsets disagree wildly line to line -> different master / bad match
        let yrc = "[7000,2000](7000,500,0)Alpha (7500,500,0)beta\n\
                   [20000,2000](20000,500,0)Gamma (20500,500,0)delta\n\
                   [33500,2000](33500,500,0)Epsilon (34000,500,0)zeta";
        let source = build_doc("t:2", "netease", parse_yrc(yrc), None, false);
        assert_eq!(adopt_aligned_word_timing(&mut target, &source), 0);
        assert!(!target.has_word_sync);
    }

    #[test]
    fn test_sanitizes_corrupt_yrc_syllables() {
        let yrc = "[78090,8070](78090,5820,0)This (83910,630,0)city (84540,210,0)is";
        let mut lines = parse_yrc(yrc);
        sanitize_syllables(&mut lines);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].syllables.is_none());
    }

    #[test]
    fn test_edition_tags_avoid_false_positives_on_studio_albums_and_titles() {
        // Studio albums containing the word "live" or soundtrack "(From Fight Club)"
        assert_eq!(extract_edition_tags("Goldie", "Long.Live.A$AP"), 0);
        assert_eq!(extract_edition_tags("Live Forever", "Live Forever"), 0);
        assert_eq!(extract_edition_tags("Where Is My Mind? (From Fight Club)", "Surfer Rosa"), 0);
        assert!(editions_compatible_for_sync(
            extract_edition_tags("Goldie", "Long.Live.A$AP"),
            extract_edition_tags("Goldie", "Goldie - Single")
        ));
        // Genuine live & club-mix markers still detected cleanly
        assert_ne!(extract_edition_tags("Creep", "Live at Astoria") & ED_LIVE, 0);
        assert_ne!(extract_edition_tags("Dreams (Club Mix)", "Rumours") & ED_REMIX, 0);
        assert!(!editions_compatible_for_sync(
            extract_edition_tags("Creep", "Live at Astoria"),
            extract_edition_tags("Creep", "Pablo Honey")
        ));
    }

    #[test]
    fn test_lrclib_search_prefers_synced_over_higher_scoring_plain_entry() {
        let track = Track {
            id: "tr-dreams".into(),
            provider: ProviderKind::Local,
            provider_id: "local-dreams".into(),
            title: "Dreams".into(),
            artist_name: "Fleetwood Mac".into(),
            artist_id: None,
            album_title: "Rumours".into(),
            album_id: None,
            album_artist: None,
            duration_ms: 257_000,
            track_number: None,
            disc_number: None,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: None,
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        };
        let candidates = vec![
            serde_json::json!({
                "trackName": "Dreams",
                "artistName": "Fleetwood Mac",
                "albumName": "Rumours",
                "duration": 257.0,
                "syncedLyrics": null,
                "plainLyrics": "Now here you go again...",
                "instrumental": false
            }),
            serde_json::json!({
                "trackName": "Dreams",
                "artistName": "Fleetwood Mac",
                "albumName": "Greatest Hits",
                "duration": 254.0,
                "syncedLyrics": "[00:10.00]Now here you go again\n",
                "plainLyrics": "Now here you go again",
                "instrumental": false
            }),
        ];
        let (picked, allow_synced) =
            select_best_lrclib_candidate(&track, &candidates).expect("must pick candidate");
        assert!(allow_synced);
        assert!(picked.get("syncedLyrics").and_then(|v| v.as_str()).is_some());
    }

    #[test]
    fn test_parse_ttml_splits_overlapping_nested_xbg_into_background_line() {
        let ttml = r#"<tt><body><div>
          <p begin="00:10.000" end="00:12.500">
            <span begin="00:10.000" end="00:11.000">Hold</span>
            <span begin="00:11.000" end="00:12.500">on</span>
            <span ttm:role="x-bg">(<span begin="00:10.800" end="00:12.000">yeah</span>)</span>
          </p>
        </div></body></tt>"#;
        let lines = parse_ttml(ttml);
        assert_eq!(lines.len(), 2, "nested x-bg must become a separate background line");
        let lead = &lines[0];
        let bg = &lines[1];
        assert!(!lead.is_background);
        assert_eq!(lead.text, "Hold on");
        let lead_syls = lead.syllables.as_ref().unwrap();
        assert_eq!(lead_syls.len(), 2);
        assert_eq!(lead_syls[0].start_ms, 10_000);
        assert_eq!(lead_syls[1].start_ms, 11_000);

        assert!(bg.is_background);
        assert_eq!(bg.text, "(yeah)");
        assert_eq!(bg.start_ms, 10_800);
        let bg_syls = bg.syllables.as_ref().unwrap();
        assert_eq!(bg_syls.len(), 1);
        assert_eq!(bg_syls[0].start_ms, 10_800);
        assert_eq!(bg_syls[0].end_ms, 12_000);
    }

    #[test]
    fn test_parse_lrc_uppercase_offset_and_leading_untagged_enhanced_word() {
        let lrc = "[OFFSET:+250]\n[00:10.50]Wake <00:11.00>up <00:11.60>now\n";
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].start_ms, 10_250);
        assert_eq!(lines[0].text, "Wake up now");
        let syls = lines[0].syllables.as_ref().unwrap();
        assert_eq!(syls.len(), 3);
        assert_eq!(syls[0].text.trim(), "Wake");
        assert_eq!(syls[0].start_ms, 10_250);
        assert_eq!(syls[1].start_ms, 10_750);
    }

    fn sample_track(title: &str, artist: &str, album: &str, duration_ms: u64) -> Track {
        Track {
            id: format!("tr-{}", normalize_for_match(title)),
            provider: ProviderKind::Spotify,
            provider_id: "sp-123".into(),
            title: title.into(),
            artist_name: artist.into(),
            artist_id: None,
            album_title: album.into(),
            album_id: None,
            album_artist: None,
            duration_ms,
            track_number: None,
            disc_number: None,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: None,
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        }
    }

    #[test]
    fn test_lyrics_cache_key_uses_v5() {
        let tr = sample_track("Blinding Lights", "The Weeknd", "After Hours", 200_000);
        assert!(lyrics_cache_key(&tr).starts_with("lyrics:v5:"));
    }

    #[test]
    fn test_parse_ttml_syllable_words_melisma_and_metadata() {
        let ttml = r#"<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" itunes:timing="Word" xml:lang="en-US">
        <head><metadata><iTunesMetadata><translations><translation><text for="L1"><p>Should not be parsed</p></text></translation></translations></iTunesMetadata></metadata></head>
        <!-- comment with <p begin="0.000">ignored</p> -->
        <body dur="5:54.320"><div>
          <p begin="3.725" end="6.373" ttm:agent="v1"><span begin="3.725" end="4.140">Is</span> <span begin="4.140" end="4.526">this</span> <span begin="4.526" end="4.891">just</span> <span begin="4.891" end="5.274">fan</span><span begin="5.274" end="5.527">ta</span><span begin="5.527" end="6.373">sy?</span></p>
          <p begin="17.660" end="26.500" ttm:agent="v1"><span begin="17.660" end="18.078">Look</span> <span begin="18.078" end="19.361">up</span> <span begin="19.361" end="26.500">see&#x27;n&#8217;</span></p>
          <p begin="25.052" end="28.314" ttm:agent="v1"><span begin="25.394" end="25.812">just</span> <span begin="27.144" end="28.314">boy</span> <span ttm:role="x-bg"><span begin="25.052" end="27.549">(Ooh,</span> <span begin="27.549" end="28.418">poor)</span></span></p>
          <p begin="30.000" end="32.000"/>
        </div></body></tt>"#;

        let meta = parse_ttml_metadata(ttml);
        assert_eq!(meta.body_duration_ms, Some(354_320));
        assert_eq!(meta.language.as_deref(), Some("en"));
        assert_eq!(meta.timing_mode.as_deref(), Some("Word"));

        let lines = parse_ttml(ttml);
        // 3 lead lines + 1 split x-bg line (head <p>, comment <p>, and self-closing <p/> ignored)
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].text, "Is this just fantasy?");
        let syls0 = lines[0].syllables.as_ref().unwrap();
        assert_eq!(syls0.len(), 6);
        assert_eq!(syls0[3].text, "fan");
        assert_eq!(syls0[4].text, "ta");
        assert_eq!(syls0[5].text, "sy?");

        // Held final melisma (7.14s) must NOT be stripped by sanitize_syllables
        assert_eq!(lines[1].text, "Look up see'n\u{2019}");
        assert!(lines[1].syllables.is_some());

        // Overlapping x-bg split cleanly
        let bg = lines.iter().find(|l| l.is_background).expect("x-bg line");
        assert_eq!(bg.text, "(Ooh, poor)");
        assert_eq!(bg.start_ms, 25_052);
        assert_eq!(bg.syllables.as_ref().unwrap().len(), 2);
    }

    #[test]
    fn test_parse_ttml_isolates_x_roman_and_x_translation_and_attr_boundaries() {
        let ttml = r#"<tt xml:lang="ja"><body dur="1:30.000"><div>
          <p data-end="99:00.000" begin="00:10.000" end="00:13.000">
            <span begin="00:10.000" end="00:11.200">夜に</span><span begin="00:11.200" end="00:13.000">駆ける</span>
            <span ttm:role="x-roman">Yoru ni kakeru</span>
            <span ttm:role="x-translation">Racing into the night</span>
          </p>
        </div></body></tt>"#;
        let lines = parse_ttml(ttml);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].end_ms, 13_000, "data-end must not shadow end");
        assert_eq!(lines[0].text, "夜に駆ける");
        assert_eq!(lines[0].romanization.as_deref(), Some("Yoru ni kakeru"));
        assert_eq!(
            lines[0].translation.as_deref(),
            Some("Racing into the night")
        );
        assert_eq!(lines[0].syllables.as_ref().unwrap().len(), 2);
    }

    #[test]
    fn test_unison_candidate_rejects_guest_remix_and_edition_mismatches() {
        // Real live failure observed on unison.betterlyrics.org: solo "Bad Guy" returned Justin Bieber remix
        let bad_guy = sample_track("Bad Guy", "Billie Eilish", "WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?", 194_000);
        assert!(
            !unison_candidate_matches_track(
                &bad_guy,
                "bad guy (with Justin Bieber)",
                "Billie Eilish, Justin Bieber",
                "bad guy (with Justin Bieber)",
                Some(195.0),
            ),
            "must reject guest-collab remix for solo track"
        );
        assert!(
            unison_candidate_matches_track(
                &bad_guy,
                "bad guy",
                "Billie Eilish",
                "WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",
                Some(194.0),
            ),
            "exact solo track must pass"
        );

        // Live vs studio mismatch
        let live = sample_track("Blinding Lights (Live)", "The Weeknd", "", 230_000);
        assert!(!unison_candidate_matches_track(
            &live,
            "Blinding Lights",
            "The Weeknd",
            "After Hours",
            Some(200.0),
        ));

        // Duration mismatch (>12s)
        let bohrap = sample_track("Bohemian Rhapsody", "Queen", "A Night at the Opera", 354_000);
        assert!(!unison_candidate_matches_track(
            &bohrap,
            "Bohemian Rhapsody",
            "Queen",
            "Greatest Hits",
            Some(320.0),
        ));
    }

    #[test]
    fn test_waterfall_prefers_better_lyrics_word_sync_and_rejects_text_collision() {
        let track = sample_track("Blinding Lights", "The Weeknd", "After Hours", 200_000);
        let lrc_lines = parse_lrc(
            "[00:27.39]I been tryna call\n[00:30.20]I been on my own for long enough\n\
             [00:33.10]Maybe you can show me how to love maybe\n[00:38.50]I am going through withdrawals\n\
             [00:41.50]You don't even have to do too much\n[00:44.40]You can turn me on with just a touch baby\n",
        );
        let lrc_doc = build_doc(&track.id, "lrclib", lrc_lines, None, false);

        // Matching Better Lyrics word-synced doc MUST win over LRCLIB line-only
        let good_ttml = r#"<tt xml:lang="en"><body dur="3:20.000"><div>
          <p begin="27.395" end="29.000"><span begin="27.395" end="27.600">I</span> <span begin="27.600" end="28.100">been</span> <span begin="28.100" end="28.500">tryna</span> <span begin="28.500" end="29.000">call</span></p>
          <p begin="30.200" end="32.500"><span begin="30.200" end="30.500">I</span> <span begin="30.500" end="31.000">been</span> <span begin="31.000" end="31.500">on</span> <span begin="31.500" end="32.500">my own for long enough</span></p>
          <p begin="33.100" end="37.000"><span begin="33.100" end="34.000">Maybe</span> <span begin="34.000" end="37.000">you can show me how to love maybe</span></p>
          <p begin="38.500" end="41.000"><span begin="38.500" end="41.000">I am going through withdrawals</span></p>
          <p begin="41.500" end="44.000"><span begin="41.500" end="44.000">You don't even have to do too much</span></p>
          <p begin="44.400" end="48.000"><span begin="44.400" end="48.000">You can turn me on with just a touch baby</span></p>
        </div></body></tt>"#;
        let good_bl = parse_better_lyrics_payload(&track, &serde_json::json!({ "ttml": good_ttml }))
            .expect("valid better lyrics doc");
        let picked = resolve_waterfall_candidates(&track, Some(good_bl), Some(lrc_doc.clone()), None)
            .expect("must pick");
        assert_eq!(picked.source, "betterlyrics");
        assert!(picked.has_word_sync);

        // Completely wrong song returned by Better Lyrics MUST be rejected via LRCLIB lexical cross-check
        let wrong_ttml = r#"<tt xml:lang="en"><body dur="3:20.000"><div>
          <p begin="10.000" end="12.000"><span begin="10.000" end="12.000">Yesterday all my troubles seemed far</span></p>
          <p begin="13.000" end="15.000"><span begin="13.000" end="15.000">Now looks as though they stay</span></p>
          <p begin="16.000" end="18.000"><span begin="16.000" end="18.000">Oh I believe in yesterday</span></p>
          <p begin="19.000" end="21.000"><span begin="19.000" end="21.000">Suddenly am half the man used</span></p>
          <p begin="22.000" end="24.000"><span begin="22.000" end="24.000">Shadow hanging over me today</span></p>
          <p begin="25.000" end="27.000"><span begin="25.000" end="27.000">Yesterday came suddenly away</span></p>
        </div></body></tt>"#;
        let wrong_bl = parse_better_lyrics_payload(&track, &serde_json::json!({ "ttml": wrong_ttml }))
            .expect("parsed wrong song");
        let picked_safe =
            resolve_waterfall_candidates(&track, Some(wrong_bl), Some(lrc_doc), None).expect("fallback");
        assert_eq!(picked_safe.source, "lrclib");
    }

    async fn spawn_mock_http_server(
        responses: Vec<(&'static str, &'static str, &'static str)>,
    ) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits = Arc::clone(&hit_count);
        tokio::spawn(async move {
            let mut idx = 0usize;
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                hits.fetch_add(1, Ordering::SeqCst);
                let (status, extra_headers, body) = responses
                    .get(idx)
                    .copied()
                    .unwrap_or(("404 Not Found", "", "{}"));
                idx += 1;
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), hit_count)
    }

    #[tokio::test]
    async fn test_better_lyrics_http_429_triggers_cooldown_and_skips_followup_requests() {
        let (base, hits) = spawn_mock_http_server(vec![(
            "429 Too Many Requests",
            "Retry-After: 45\r\n",
            r#"{"error":"rate limited"}"#,
        )])
        .await;
        let client = reqwest::Client::new();
        let cooldown = ProviderCooldown::new();
        let track = sample_track("Blinding Lights", "The Weeknd", "After Hours", 200_000);

        assert!(fetch_better_lyrics_from(&client, &base, &cooldown, &track).await.is_none());
        assert!(cooldown.is_cooling_down());
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Subsequent call during cooldown MUST short-circuit locally with zero network hits
        assert!(fetch_better_lyrics_from(&client, &base, &cooldown, &track).await.is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        cooldown.clear();
    }

    #[tokio::test]
    async fn test_better_lyrics_401_fallback_strips_deluxe_for_studio_but_never_for_live() {
        let ttml_body = r#"{"ttml":"<tt xml:lang=\"en\"><body dur=\"3:20.000\"><div><p begin=\"10.000\" end=\"12.000\"><span begin=\"10.000\" end=\"11.000\">Hold</span> <span begin=\"11.000\" end=\"12.000\">on</span></p></div></body></tt>"}"#;
        let (base, hits) = spawn_mock_http_server(vec![
            ("401 Unauthorized", "x-ratelimit-remaining: 10\r\n", r#"{"error":"API key required"}"#),
            ("200 OK", "x-ratelimit-remaining: 9\r\n", ttml_body),
        ])
        .await;
        let client = reqwest::Client::new();
        let cooldown = ProviderCooldown::new();
        let studio = sample_track("Blinding Lights", "The Weeknd", "After Hours (Deluxe)", 200_000);

        let doc = fetch_better_lyrics_from(&client, &base, &cooldown, &studio)
            .await
            .expect("studio track should retry without album on 401");
        assert_eq!(doc.source, "betterlyrics");
        assert!(doc.has_word_sync);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // Live track MUST NOT retry stripped on 401
        let (base_live, hits_live) = spawn_mock_http_server(vec![
            ("401 Unauthorized", "x-ratelimit-remaining: 10\r\n", r#"{"error":"API key required"}"#),
            ("200 OK", "x-ratelimit-remaining: 9\r\n", ttml_body),
        ])
        .await;
        let live = sample_track("Blinding Lights (Live)", "The Weeknd", "Live at SoFi", 230_000);
        assert!(fetch_better_lyrics_from(&client, &base_live, &cooldown, &live).await.is_none());
        assert_eq!(hits_live.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn test_strip_xml_tags_handles_multibyte_utf8_angle_tags_without_panic() {
        assert_eq!(strip_xml_tags("Hello <♪> world <日本語> <aé> <♡>"), "Hello  world   ");
        assert_eq!(strip_xml_tags("Line one<br/>Line two<BR />Line three"), "Line one Line two Line three");

        let ttml = r#"<tt><body><div>
          <p begin="1.000" end="3.000"><span begin="1.000" end="2.000">Hi <♪></span> <span begin="2.000" end="3.000"><日本語>there<aé></span></p>
        </div></body></tt>"#;
        let lines = parse_ttml(ttml);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "Hi there");
    }

    #[test]
    fn test_untimed_ttml_stays_unsynced_and_yields_to_synced_fallback() {
        let track = sample_track("Static Song", "Artist", "Album", 200_000);
        let static_ttml = r#"<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="None" xml:lang="en">
          <body dur="3:20.000"><div>
            <p>First static line</p>
            <p>Second static line</p>
          </div></body>
        </tt>"#;
        let bl_static = parse_better_lyrics_payload(&track, &serde_json::json!({ "ttml": static_ttml }))
            .expect("should parse as plain fallback");
        assert!(!bl_static.has_line_sync, "itunes:timing=None must NOT be flagged as line-synced");
        assert!(!bl_static.has_word_sync);
        assert_eq!(bl_static.lines[0].start_ms, 0);
        assert_eq!(bl_static.lines[0].end_ms, 0);

        // Synced NetEase MUST beat untimed Better Lyrics TTML when LRCLIB misses
        let netease_synced = build_doc(
            &track.id,
            "netease",
            parse_lrc("[00:10.00]First static line\n[00:15.00]Second static line\n"),
            None,
            false,
        );
        let picked = resolve_waterfall_candidates(&track, Some(bl_static.clone()), None, Some(netease_synced))
            .expect("should pick synced NetEase");
        assert_eq!(picked.source, "netease");
        assert!(picked.has_line_sync);

        // Without any synced fallback, untimed Better Lyrics still works as plain fallback
        let plain_only = resolve_waterfall_candidates(&track, Some(bl_static), None, None)
            .expect("should fall back to plain");
        assert_eq!(plain_only.source, "betterlyrics");
        assert!(!plain_only.has_line_sync);
    }

    #[test]
    fn test_strip_benign_release_markers_preserves_features_and_editions() {
        assert_eq!(
            strip_benign_release_markers("Bohemian Rhapsody - 2011 Remaster"),
            "Bohemian Rhapsody"
        );
        assert_eq!(
            strip_benign_release_markers("Blinding Lights (Deluxe Edition)"),
            "Blinding Lights"
        );
        // MUST preserve featured artist credits and structural editions
        assert_eq!(
            strip_benign_release_markers("Levitating (feat. DaBaby)"),
            "Levitating (feat. DaBaby)"
        );
        assert_eq!(
            strip_benign_release_markers("bad guy (with Justin Bieber)"),
            "bad guy (with Justin Bieber)"
        );
        assert_eq!(
            strip_benign_release_markers("Dreams (Club Remix)"),
            "Dreams (Club Remix)"
        );
    }

    #[test]
    fn test_top_level_xbg_paragraph_isolates_inline_roman_and_translation() {
        let ttml = r#"<tt xml:lang="ja"><body dur="1:00.000"><div>
          <p begin="10.000" end="13.000" ttm:role="x-bg">
            <span begin="10.000" end="13.000">夜に</span>
            <span ttm:role="x-roman">Yoru ni</span>
            <span ttm:role="x-translation">In the night</span>
          </p>
        </div></body></tt>"#;
        let lines = parse_ttml(ttml);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].is_background);
        assert_eq!(lines[0].text, "夜に");
        assert_eq!(lines[0].romanization.as_deref(), Some("Yoru ni"));
        assert_eq!(lines[0].translation.as_deref(), Some("In the night"));
    }

    #[test]
    fn test_unison_artist_matching_enforces_word_boundaries() {
        let iu = sample_track("Palette", "IU", "Palette", 217_000);
        assert!(!unison_candidate_matches_track(&iu, "Palette", "Julius", "Palette", Some(217.0)));

        let sia = sample_track("Chandelier", "Sia", "1000 Forms of Fear", 216_000);
        assert!(!unison_candidate_matches_track(&sia, "Chandelier", "Asia", "Alpha", Some(216.0)));

        let nas = sample_track("Memory Lane", "Nas", "Illmatic", 248_000);
        assert!(!unison_candidate_matches_track(&nas, "Memory Lane", "Kansas", "Kansas", Some(248.0)));
        assert!(!unison_candidate_matches_track(&nas, "Memory Lane", "Jonas Brothers", "Lines", Some(248.0)));

        let m = sample_track("Pop Muzik", "M", "New York", 200_000);
        assert!(!unison_candidate_matches_track(&m, "Pop Muzik", "Metallica", "Load", Some(200.0)));

        let queen = sample_track("Bohemian Rhapsody", "Queen", "A Night at the Opera", 354_000);
        assert!(unison_candidate_matches_track(&queen, "Bohemian Rhapsody", "Queen - Topic", "Bohemian Rhapsody", Some(354.0)));
    }

    #[test]
    fn test_parse_ttml_time_rejects_non_finite_negative_and_overflow() {
        assert_eq!(parse_ttml_time("NaN"), None);
        assert_eq!(parse_ttml_time("NaNs"), None);
        assert_eq!(parse_ttml_time("NaNms"), None);
        assert_eq!(parse_ttml_time("inf"), None);
        assert_eq!(parse_ttml_time("-1.5s"), None);
        assert_eq!(parse_ttml_time("1e300"), None);
        assert_eq!(parse_ttml_time("99999999999999:00:00"), None);
        assert_eq!(parse_ttml_time("999999999999999:00"), None);
        assert_eq!(parse_ttml_time("0:99999999999999999"), None);
        assert_eq!(parse_ttml_time("01:02:03.456"), Some(3_723_456));
        assert_eq!(parse_ttml_time("1.5m"), Some(90_000));
        assert_eq!(parse_ttml_time("0.5h"), Some(1_800_000));
    }

    #[test]
    fn test_redundant_nested_xbg_inside_xbg_paragraph_is_preserved() {
        let ttml = r#"<tt><body><div>
          <p begin="10.000" end="12.000" ttm:role="x-bg">
            <span ttm:role="x-bg"><span begin="10.000" end="12.000">(ooh)</span></span>
          </p>
        </div></body></tt>"#;
        let lines = parse_ttml(ttml);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].is_background);
        assert_eq!(lines[0].text, "(ooh)");
    }
}
