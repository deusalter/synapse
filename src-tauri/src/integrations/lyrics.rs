use crate::db::Database;
use crate::models::{LyricLine, LyricSyllable, LyricsDocument, ProviderKind, Track};
use lofty::prelude::{Accessor, ItemKey, TaggedFileExt};
use pinyin::ToPinyin;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tracing::{debug, warn};
use wana_kana::ConvertJapanese;

const LRCLIB_USER_AGENT: &str = "SYNAPSE/0.1.0 (https://synapse.local)";
const NETEASE_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// Multi-source synchronized lyrics waterfall with SQLite caching, word-by-word timing,
/// translations, and script-aware CJK romanization fallback.
///
/// Waterfall order:
/// 1. SQLite cache (`lyrics_cache`)
/// 2. Local sidecar `.lrc` / `.ttml` + embedded tags via `lofty`
/// 3. For non-NetEase tracks: LRCLIB first (exact album + duration match to Spotify/Western masters),
///    falling back to NetEase only if LRCLIB has no synced lyrics.
///    For NetEase tracks: NetEase first (direct song ID match), falling back to LRCLIB.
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
    //    - Spotify / Local / Deezer / MusicBrainz tracks match LRCLIB's exact album+duration
    //      database far more accurately (avoiding NetEase regional offsets & Chinese credits/translations).
    if track.provider == ProviderKind::Netease {
        if let Some(mut doc) = fetch_netease_lyrics(client, track).await {
            finalize_document(&mut doc);
            db.set_cached_lyrics(&cache_key, &doc);
            return doc;
        }
        if let Some(mut doc) = fetch_lrclib_lyrics(client, track).await {
            finalize_document(&mut doc);
            db.set_cached_lyrics(&cache_key, &doc);
            return doc;
        }
    } else {
        // Query both concurrently so the NetEase lookup never adds latency on top of LRCLIB.
        // NetEase is capped so an unreachable region can't stall lyrics for long.
        let (lrc_doc, netease_doc) = tokio::join!(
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

        if let Some(mut doc) = lrc_doc.clone() {
            if doc.has_line_sync && !doc.has_word_sync && !doc.is_instrumental {
                // LRCLIB only carries line timing. Borrow real word-by-word timing from
                // NetEase YRC when (and only when) its lines line up with LRCLIB's master.
                if let Some(netease_doc) = netease_doc.as_ref() {
                    adopt_aligned_word_timing(&mut doc, netease_doc);
                }
            }
            if doc.is_instrumental || doc.has_line_sync || doc.has_word_sync {
                finalize_document(&mut doc);
                db.set_cached_lyrics(&cache_key, &doc);
                return doc;
            }
        }

        // Fall back to NetEase only if LRCLIB had no synced lyrics
        let mut netease_plain_fallback: Option<LyricsDocument> = None;
        if let Some(mut doc) = netease_doc {
            if doc.has_line_sync || doc.has_word_sync || doc.is_instrumental {
                finalize_document(&mut doc);
                db.set_cached_lyrics(&cache_key, &doc);
                return doc;
            }
            if !doc.lines.is_empty() || doc.plain_text.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                netease_plain_fallback = Some(doc);
            }
        }

        // Otherwise return unsynced plain lyrics from LRCLIB or NetEase if available
        if let Some(mut doc) = lrc_doc.or(netease_plain_fallback) {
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
    }
}

fn lyrics_cache_key(track: &Track) -> String {
    if !track.id.is_empty() {
        format!("lyrics:v3:{}", track.id)
    } else {
        format!(
            "lyrics:v3:{}:{}",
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
        });
    }

    None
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

async fn fetch_lrclib_lyrics(client: &reqwest::Client, track: &Track) -> Option<LyricsDocument> {
    let clean_title = clean_track_title_for_lyrics(&track.title);
    let primary_artist = primary_artist_for_lyrics(&track.artist_name);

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
                    if let Some(doc) = parse_lrclib_entry(&track.id, &json) {
                        return Some(doc);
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
        // Dual-language titles like "Autumn: Nebulous You / 겨울: 대나무꽃" -> try first part + primary artist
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

    let target_title_raw = normalize_for_match(&track.title);
    let target_title = normalize_for_match(&clean_title);
    let target_title_alt = clean_title
        .split(" / ")
        .nth(1)
        .map(normalize_for_match)
        .unwrap_or_default();
    let target_artist_raw = normalize_for_match(&track.artist_name);
    let target_artist = normalize_for_match(&primary_artist);
    let target_dur_sec = (track.duration_ms / 1000) as i64;

    let mut best: Option<(i32, &Value)> = None;
    for item in &candidates {
        let name = item.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
        let artist = item.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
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
            continue;
        }

        let norm_t = normalize_for_match(name);
        let norm_t_clean = normalize_for_match(&clean_track_title_for_lyrics(name));
        let norm_a = normalize_for_match(artist);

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
            score += 30;
        } else {
            continue;
        }

        if norm_a == target_artist_raw
            || norm_a == target_artist
            || (!target_artist.is_empty()
                && (norm_a.contains(&target_artist) || target_artist.contains(&norm_a)))
        {
            score += 45;
        }

        if target_dur_sec > 0 && dur_sec > 0 {
            let diff = (target_dur_sec - dur_sec).abs();
            if diff <= 6 {
                score += 30 - (diff as i32 * 3);
            } else if diff <= 20 {
                score += 8;
            } else if diff > 45 {
                score -= 25;
            }
        }

        if has_synced {
            score += 25;
        } else if has_plain {
            score += 10;
        }

        if score >= 50 && best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, item));
        }
    }

    if let Some((_, entry)) = best {
        return parse_lrclib_entry(&track.id, entry);
    }

    None
}

fn parse_lrclib_entry(track_id: &str, json: &Value) -> Option<LyricsDocument> {
    let instrumental = json
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if instrumental {
        return Some(LyricsDocument {
            track_id: track_id.to_string(),
            source: "lrclib".to_string(),
            has_word_sync: false,
            has_line_sync: false,
            is_instrumental: true,
            language: None,
            lines: Vec::new(),
            plain_text: None,
        });
    }

    let plain = json
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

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

        // Check for [offset:+/-ms]
        if let Some(rest) = trimmed
            .strip_prefix("[offset:")
            .and_then(|s| s.strip_suffix(']'))
        {
            if let Ok(val) = rest.trim().parse::<i64>() {
                offset_ms = val;
            }
            continue;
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

        // Parse Enhanced LRC inline `<mm:ss.xx>word` timestamps if present
        let (clean_text, parsed_syllables) = parse_enhanced_lrc_body(body, offset_ms);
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
fn parse_enhanced_lrc_body(body: &str, offset_ms: i64) -> (String, Option<Vec<LyricSyllable>>) {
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
            // Prefix text before first `<ts>` — attach to first known timestamp if any
            if let Some((first_t, _)) = timed_items.first() {
                timed_items.push((*first_t, text));
            }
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

/// Parses TTML sidecar files (`<p begin="..." end="...">` with optional word `<span>` children).
pub fn parse_ttml(ttml: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    let mut rest = ttml;

    while let Some(p_start) = find_tag_start(rest, "p") {
        let after_p = &rest[p_start..];
        let Some(open_end) = after_p.find('>') else {
            break;
        };
        let open_tag = &after_p[..open_end + 1];
        let after_open = &after_p[open_end + 1..];

        let Some(close_idx) = after_open.find("</p>") else {
            rest = after_open;
            continue;
        };
        let inner = &after_open[..close_idx];
        rest = &after_open[close_idx + 4..];

        let begin = extract_xml_attr(open_tag, "begin").and_then(|s| parse_ttml_time(&s));
        let end = extract_xml_attr(open_tag, "end").and_then(|s| parse_ttml_time(&s));

        let mut syllables = Vec::new();
        let mut span_rest = inner;
        while let Some(s_start) = find_tag_start(span_rest, "span") {
            let after_s = &span_rest[s_start..];
            let Some(s_open_end) = after_s.find('>') else {
                break;
            };
            let s_open_tag = &after_s[..s_open_end + 1];
            let s_after = &after_s[s_open_end + 1..];
            let Some(s_close) = s_after.find("</span>") else {
                break;
            };
            let s_text = unescape_xml(&strip_xml_tags(&s_after[..s_close]));
            span_rest = &s_after[s_close + 7..];

            if let Some(sb) = extract_xml_attr(s_open_tag, "begin").and_then(|s| parse_ttml_time(&s))
            {
                let se = extract_xml_attr(s_open_tag, "end")
                    .and_then(|s| parse_ttml_time(&s))
                    .unwrap_or(sb + 250);
                if !s_text.is_empty() {
                    syllables.push(LyricSyllable {
                        start_ms: sb,
                        end_ms: se.max(sb + 40),
                        text: s_text,
                    });
                }
            }
        }

        let clean_text = unescape_xml(&strip_xml_tags(inner))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");

        if clean_text.is_empty() {
            continue;
        }

        let start_ms = begin
            .or_else(|| syllables.first().map(|s| s.start_ms))
            .unwrap_or(0);
        let end_ms = end
            .or_else(|| syllables.last().map(|s| s.end_ms))
            .unwrap_or(start_ms + 3_000);

        lines.push(LyricLine {
            start_ms,
            end_ms,
            text: clean_text,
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

/// Validates per-syllable word timestamps and strips broken syllables (such as NetEase YRC
/// anomalies where a single short word is given a 5-second duration across an intro).
fn sanitize_syllables(lines: &mut [LyricLine]) {
    let mut bad_lines = 0usize;
    let mut word_lines = 0usize;
    for line in lines.iter_mut() {
        if let Some(ref syls) = line.syllables {
            word_lines += 1;
            let suspicious = syls.len() > 1
                && syls.iter().any(|s| {
                    let dur = s.end_ms.saturating_sub(s.start_ms);
                    dur > 4_500 && s.text.trim().chars().count() <= 12
                });
            if suspicious {
                bad_lines += 1;
                line.syllables = None;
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

/// Copies word-by-word timing from `source` (NetEase YRC) onto the line-synced `target` (LRCLIB),
/// but only after verifying both timelines agree on one consistent offset. The target's text and
/// line timing stay authoritative; word timing is shifted onto its timeline.
/// Returns the number of lines that received word timing.
fn adopt_aligned_word_timing(target: &mut LyricsDocument, source: &LyricsDocument) -> usize {
    const PAIR_WINDOW_MS: i64 = 4_000;
    const MAX_OFFSET_MS: i64 = 2_500;
    const CONSISTENCY_MS: i64 = 450;

    if !source.has_word_sync || target.lines.is_empty() || source.lines.is_empty() {
        return 0;
    }
    let src_prints: Vec<String> = source.lines.iter().map(|l| lyric_fingerprint(&l.text)).collect();

    // 1. Pair lines with identical text inside a generous window, collecting timeline offsets
    let mut pairs: Vec<(usize, usize, i64)> = Vec::new();
    let mut text_lines = 0usize;
    for (ti, line) in target.lines.iter().enumerate() {
        let fp = lyric_fingerprint(&line.text);
        if fp.is_empty() {
            continue;
        }
        text_lines += 1;
        let mut best: Option<(usize, i64)> = None;
        for (si, sfp) in src_prints.iter().enumerate() {
            if *sfp != fp
                || source.lines[si].syllables.as_ref().map_or(true, |s| s.is_empty())
            {
                continue;
            }
            let delta = line.start_ms as i64 - source.lines[si].start_ms as i64;
            if delta.abs() <= PAIR_WINDOW_MS && best.map_or(true, |(_, d)| delta.abs() < d.abs()) {
                best = Some((si, delta));
            }
        }
        if let Some((si, delta)) = best {
            pairs.push((ti, si, delta));
        }
    }
    if pairs.len() < 3 || pairs.len() * 2 < text_lines {
        return 0;
    }

    // 2. Both timelines must agree on a single offset (regional masters may be shifted)
    let mut deltas: Vec<i64> = pairs.iter().map(|p| p.2).collect();
    deltas.sort_unstable();
    let median = deltas[deltas.len() / 2];
    if median.abs() > MAX_OFFSET_MS {
        return 0;
    }
    let consistent = deltas
        .iter()
        .filter(|d| (**d - median).abs() <= CONSISTENCY_MS)
        .count();
    if consistent * 4 < deltas.len() * 3 {
        return 0;
    }

    // 3. Transfer word timing onto the target timeline
    let shift = |ms: u64| (ms as i64 + median).max(0) as u64;
    let mut adopted = 0usize;
    for (ti, si, delta) in pairs {
        if (delta - median).abs() > CONSISTENCY_MS {
            continue;
        }
        let Some(src_syls) = source.lines[si].syllables.as_ref() else {
            continue;
        };
        let line = &mut target.lines[ti];
        let words: Vec<&str> = line.text.split_whitespace().collect();
        let groups = group_syllables_into_words(src_syls);
        let new_syls: Vec<LyricSyllable> = if words.len() > 1 && groups.len() == words.len() {
            // Same word count: keep the target's spelling, take source timing per word
            words
                .iter()
                .zip(groups.iter())
                .enumerate()
                .map(|(i, (word, &(start, end)))| LyricSyllable {
                    start_ms: shift(start),
                    end_ms: shift(end).max(shift(start) + 40),
                    text: if i + 1 < words.len() {
                        format!("{word} ")
                    } else {
                        (*word).to_string()
                    },
                })
                .collect()
        } else {
            src_syls
                .iter()
                .map(|s| LyricSyllable {
                    start_ms: shift(s.start_ms),
                    end_ms: shift(s.end_ms).max(shift(s.start_ms) + 40),
                    text: s.text.clone(),
                })
                .collect()
        };
        line.syllables = Some(new_syls);
        adopted += 1;
    }
    if adopted > 0 {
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
    let has_line_sync = !lines.is_empty();

    LyricsDocument {
        track_id: track_id.to_string(),
        source: source.to_string(),
        has_word_sync,
        has_line_sync,
        is_instrumental,
        language: None,
        lines,
        plain_text,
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

    Some(mins * 60_000 + secs * 1_000 + frac_ms)
}

/// Parses TTML clock time (`HH:MM:SS.mmm`, `MM:SS.mmm`, `SS.mmm`, `12.34s`, `1234ms`).
fn parse_ttml_time(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if let Some(ms_str) = s.strip_suffix("ms") {
        return ms_str.trim().parse::<f64>().ok().map(|v| v.max(0.0).round() as u64);
    }
    if let Some(s_str) = s.strip_suffix('s') {
        return s_str
            .trim()
            .parse::<f64>()
            .ok()
            .map(|v| (v.max(0.0) * 1000.0).round() as u64);
    }
    let parts: Vec<&str> = s.split(':').collect();
    match parts.len() {
        3 => {
            let h: u64 = parts[0].parse().ok()?;
            let m: u64 = parts[1].parse().ok()?;
            let sec: f64 = parts[2].parse().ok()?;
            Some(h * 3_600_000 + m * 60_000 + (sec.max(0.0) * 1000.0).round() as u64)
        }
        2 => parse_timestamp_ms(s),
        1 => s
            .parse::<f64>()
            .ok()
            .map(|v| (v.max(0.0) * 1000.0).round() as u64),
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
        if let Some(pos) = open_tag.find(&pat) {
            let val_start = pos + pat.len();
            if let Some(val_end) = open_tag[val_start..].find(quote) {
                return Some(open_tag[val_start..val_start + val_end].to_string());
            }
        }
    }
    None
}

fn strip_xml_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn unescape_xml(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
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
}
