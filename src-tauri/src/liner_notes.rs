//! Digital liner notes from MusicBrainz.
//!
//! Matches an album to a MusicBrainz release (MBID, then barcode, then release-group
//! search with an edition pick), then builds a booklet: personnel grouped by section,
//! track-by-track credits with works and writers, recording sessions, release facts,
//! history (Wikipedia via the release group's Wikidata link), scans from the Cover Art
//! Archive, and source links. Contributors open their other records, which resolve to
//! catalog albums the app can play.
//!
//! Requests to MusicBrainz go through the shared 1 req/s limiter with a descriptive
//! User-Agent and back off on 503/429. Every result is cached in `metadata_cache`, and
//! concurrent callers for the same key wait for one fetch instead of repeating it.

mod wikipedia;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::sync::Mutex as AsyncMutex;

use crate::commands::AppState;
use crate::db::Database;
use crate::models::{AlbumSummary, ProviderKind, ReleaseType};
use crate::providers::discovery::MusicBrainzLimiter;

const MB_BASE: &str = "https://musicbrainz.org/ws/2";
const MB_USER_AGENT: &str = "Synapse/0.1.0 (https://github.com/deusalter/synapse)";
const MB_TIMEOUT: Duration = Duration::from_secs(25);
const SIDE_TIMEOUT: Duration = Duration::from_secs(6);

const CACHE_VERSION: &str = "v1";
const TTL_NOTES: i64 = 21 * 24 * 3600;
const TTL_NOT_FOUND: i64 = 2 * 24 * 3600;
const TTL_CONTRIBUTOR: i64 = 14 * 24 * 3600;
const TTL_RESOLVE: i64 = 7 * 24 * 3600;
const TTL_RESOLVE_MISS: i64 = 2 * 24 * 3600;
const TTL_SHARED: i64 = 7 * 24 * 3600;

const RELEASE_INC: &str = "artist-credits+labels+recordings+release-groups+isrcs+annotation+artist-rels+label-rels+url-rels+place-rels+work-rels+recording-level-rels+work-level-rels+release-group-level-rels";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinerTrackHint {
    pub id: Option<String>,
    pub title: String,
    pub isrc: Option<String>,
    pub duration_ms: Option<u64>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinerNotesQuery {
    pub album_id: Option<String>,
    pub title: String,
    pub artist_name: String,
    pub release_year: Option<i32>,
    pub upc: Option<String>,
    pub musicbrainz_id: Option<String>,
    pub track_count: Option<u32>,
    #[serde(default)]
    pub tracks: Vec<LinerTrackHint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinerNotes {
    /// "found" or "not_found".
    pub status: String,
    pub query_title: String,
    pub query_artist: String,
    pub matched_by: Option<String>,
    pub confidence: f32,
    pub release: Option<ReleaseInfo>,
    pub personnel: Vec<PersonnelSection>,
    pub contributors: Vec<Contributor>,
    pub tracks: Vec<TrackNote>,
    pub sessions: Vec<Session>,
    pub history: Option<History>,
    pub images: Vec<BookletImage>,
    pub sources: Vec<SourceLink>,
    /// Note on where release-level credits came from when they were borrowed.
    pub credits_note: Option<String>,
    pub fetched_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub mbid: String,
    pub release_group_mbid: Option<String>,
    pub title: String,
    pub artist_credit: String,
    pub artists: Vec<ArtistRef>,
    pub date: Option<String>,
    pub first_release_date: Option<String>,
    pub country: Option<String>,
    pub status: Option<String>,
    pub barcode: Option<String>,
    pub packaging: Option<String>,
    pub formats: Vec<String>,
    pub labels: Vec<LabelRef>,
    pub rights: Vec<String>,
    pub primary_type: Option<String>,
    pub secondary_types: Vec<String>,
    pub disambiguation: Option<String>,
    pub annotation: Option<String>,
    pub edition_count: Option<u32>,
    pub total_length_ms: u64,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistRef {
    pub mbid: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelRef {
    pub mbid: Option<String>,
    pub name: String,
    pub catalog_number: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonnelSection {
    pub section: String,
    pub people: Vec<PersonnelEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonnelEntry {
    pub mbid: String,
    pub name: String,
    pub roles: Vec<String>,
    /// Track positions ("1", "2-4") the credits apply to; empty = whole release.
    pub tracks: Vec<String>,
    pub all_tracks: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contributor {
    pub mbid: String,
    pub name: String,
    pub disambiguation: Option<String>,
    pub roles: Vec<String>,
    pub sections: Vec<String>,
    pub tracks: Vec<String>,
    pub is_primary_artist: bool,
    pub weight: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credit {
    pub role: String,
    pub section: String,
    pub name: String,
    pub mbid: Option<String>,
    pub credited_as: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkNote {
    pub mbid: String,
    pub title: String,
    pub writers: Vec<Credit>,
    pub iswcs: Vec<String>,
    pub language: Option<String>,
    pub disambiguation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackNote {
    pub position: String,
    pub disc: u32,
    pub number: String,
    pub title: String,
    pub length_ms: Option<u64>,
    pub isrcs: Vec<String>,
    pub recording_mbid: Option<String>,
    pub first_release_date: Option<String>,
    pub disambiguation: Option<String>,
    pub credits: Vec<Credit>,
    pub works: Vec<WorkNote>,
    pub sessions: Vec<Session>,
    pub app_track_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// "Recorded at", "Mixed at", "Recording", ...
    pub role: String,
    pub place: Option<String>,
    pub place_mbid: Option<String>,
    pub area: Option<String>,
    pub person: Option<String>,
    pub begin: Option<String>,
    pub end: Option<String>,
    pub tracks: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub first_release_date: Option<String>,
    pub edition_count: Option<u32>,
    pub summary: Option<String>,
    pub source_title: Option<String>,
    pub source_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookletImage {
    pub types: Vec<String>,
    pub url: String,
    pub thumb: String,
    pub large: String,
    pub comment: Option<String>,
    pub front: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceLink {
    pub label: String,
    pub url: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributorRecords {
    pub mbid: String,
    pub name: String,
    pub disambiguation: Option<String>,
    pub kind: Option<String>,
    pub area: Option<String>,
    pub begin: Option<String>,
    pub end: Option<String>,
    pub url: String,
    pub records: Vec<ContributorRecord>,
    pub fetched_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributorRecord {
    pub release_mbid: Option<String>,
    pub release_group_mbid: Option<String>,
    pub title: String,
    pub artist: Option<String>,
    pub year: Option<i32>,
    pub primary_type: Option<String>,
    pub roles: Vec<String>,
    /// Credited as the main artist (their own record), not a contribution.
    pub own: bool,
    pub cover_url: Option<String>,
    pub url: String,
}

// ---------------------------------------------------------------------------
// Context, HTTP, cache helpers
// ---------------------------------------------------------------------------

pub struct LinerCtx<'a> {
    pub http: &'a reqwest::Client,
    pub limiter: &'a MusicBrainzLimiter,
    pub db: Option<&'a Database>,
}

impl<'a> LinerCtx<'a> {
    fn cache_get<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        let raw = self.db?.get_cached_json(key)?;
        serde_json::from_str(&raw).ok()
    }

    fn cache_put<T: Serialize>(&self, key: &str, value: &T, ttl: i64) {
        if let (Some(db), Ok(raw)) = (self.db, serde_json::to_string(value)) {
            db.set_cached_json(key, &raw, ttl);
        }
    }
}

/// MusicBrainz answers slowly under load, so liner notes use their own client with
/// more patient connect and read timeouts than the catalog client.
pub fn liner_http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(MB_USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(25))
            .pool_idle_timeout(Duration::from_secs(60))
            .gzip(true)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn key_lock(key: &str) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    if guard.len() > 512 {
        guard.retain(|_, v| Arc::strong_count(v) > 1);
    }
    guard
        .entry(key.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

async fn mb_get(ctx: &LinerCtx<'_>, path_and_query: &str) -> Result<Value, String> {
    let sep = if path_and_query.contains('?') { '&' } else { '?' };
    let url = format!("{MB_BASE}/{path_and_query}{sep}fmt=json");
    let mut last_err = String::new();
    const ATTEMPTS: u64 = 4;
    for attempt in 1..=ATTEMPTS {
        ctx.limiter.acquire().await;
        let resp = ctx
            .http
            .get(&url)
            .header(reqwest::header::USER_AGENT, MB_USER_AGENT)
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(MB_TIMEOUT)
            .send()
            .await;
        match resp {
            Ok(r) => {
                let status = r.status();
                if status.as_u16() == 503 || status.as_u16() == 429 {
                    last_err = format!("MusicBrainz is busy (HTTP {status})");
                    if attempt == ATTEMPTS { break; }
                    let retry_after = r.headers().get(reqwest::header::RETRY_AFTER)
                        .and_then(|h| h.to_str().ok()).and_then(|h| h.parse::<u64>().ok()).unwrap_or(0);
                    if retry_after > 60 { break; }
                    tokio::time::sleep(Duration::from_secs(retry_after.max(2 * attempt))).await;
                    continue;
                }
                if status.as_u16() == 404 {
                    return Err("MusicBrainz: not found".into());
                }
                if !status.is_success() {
                    return Err(format!("MusicBrainz returned HTTP {status}"));
                }
                return r
                    .json::<Value>()
                    .await
                    .map_err(|e| format!("MusicBrainz JSON error: {e}"));
            }
            Err(e) => {
                last_err = format!("MusicBrainz request failed: {e}");
                if attempt < ATTEMPTS {
                    tokio::time::sleep(Duration::from_millis(800 * attempt)).await;
                }
            }
        }
    }
    Err(last_err)
}

async fn side_get(http: &reqwest::Client, url: &str) -> Option<Value> {
    let r = http
        .get(url)
        .header(reqwest::header::USER_AGENT, MB_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(SIDE_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    r.json::<Value>().await.ok()
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str).filter(|x| !x.trim().is_empty())
}

fn owned(v: &Value, k: &str) -> Option<String> {
    s(v, k).map(str::to_string)
}

fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn now_ts() -> i64 {
    chrono::Utc::now().timestamp()
}

fn year_of(date: Option<&str>) -> Option<i32> {
    date.and_then(|d| d.get(0..4)).and_then(|y| y.parse().ok())
}

// ---------------------------------------------------------------------------
// Text matching
// ---------------------------------------------------------------------------

const EDITION_WORDS: &[&str] = &[
    "remaster", "deluxe", "edition", "expanded", "anniversary", "legacy", "version",
    "bonus", "reissue", "mono", "stereo", "explicit", "clean", "mix",
];

/// Lowercase, strip bracketed edition notes and " - Remastered 2011" style suffixes,
/// keep letters and digits.
pub fn norm_title(input: &str) -> String {
    let mut t = input.to_lowercase();
    // Drop bracketed segments that describe an edition.
    for (open, close) in [('(', ')'), ('[', ']')] {
        while let (Some(a), Some(b)) = (t.find(open), t.find(close)) {
            if b <= a {
                break;
            }
            let inner = &t[a..=b];
            if EDITION_WORDS.iter().any(|w| inner.contains(w)) || inner.chars().any(|c| c.is_ascii_digit()) {
                t.replace_range(a..=b, " ");
            } else {
                break;
            }
        }
    }
    if let Some(idx) = t.find(" - ") {
        let tail = &t[idx..];
        if EDITION_WORDS.iter().any(|w| tail.contains(w)) {
            t.truncate(idx);
        }
    }
    let t = t.replace('&', " and ").replace('’', "'");
    t.chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn norm_name(input: &str) -> String {
    let n = norm_title(input);
    n.strip_prefix("the ").map(str::to_string).unwrap_or(n)
}

pub fn similarity(a: &str, b: &str) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    if a.contains(b) || b.contains(a) {
        let (short, long) = if a.len() < b.len() { (a, b) } else { (b, a) };
        return 0.6 + 0.3 * (short.len() as f32 / long.len() as f32);
    }
    let ta: HashSet<&str> = a.split(' ').collect();
    let tb: HashSet<&str> = b.split(' ').collect();
    let inter = ta.intersection(&tb).count() as f32;
    let union = ta.union(&tb).count() as f32;
    if union == 0.0 {
        0.0
    } else {
        inter / union * 0.85
    }
}

fn lucene(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '"' | '\\'))
        .collect::<String>()
}

// ---------------------------------------------------------------------------
// Roles and sections
// ---------------------------------------------------------------------------

const SEC_PRODUCTION: &str = "Production";
const SEC_MUSICIANS: &str = "Musicians";
const SEC_WRITING: &str = "Songwriting";
const SEC_ART: &str = "Artwork & Photography";
const SEC_OTHER: &str = "Additional Credits";

const SECTION_ORDER: &[&str] = &[SEC_PRODUCTION, SEC_MUSICIANS, SEC_WRITING, SEC_ART, SEC_OTHER];

fn section_for(rel_type: &str) -> &'static str {
    match rel_type {
        "producer" | "co-producer" | "mix" | "engineer" | "recording" | "audio"
        | "sound" | "mastering" | "programming" | "editor" | "balance" | "remixer"
        | "mix-DJ" | "instrument arranger" | "vocal arranger" | "arranger"
        | "orchestrator" | "audio director" | "recording engineer" | "mixing engineer" => {
            SEC_PRODUCTION
        }
        "instrument" | "vocal" | "performer" | "performing orchestra" | "conductor"
        | "concertmaster" | "chorus master" | "vocal supporting musician"
        | "instrumental supporting musician" => SEC_MUSICIANS,
        "composer" | "lyricist" | "writer" | "librettist" | "translator" | "revised by"
        | "orchestration" => SEC_WRITING,
        "art direction" | "design/illustration" | "design" | "graphic design"
        | "illustration" | "photography" | "artwork" | "booklet editor" | "creative direction"
        | "artists and repertoire" | "liner notes" => SEC_ART,
        _ => SEC_OTHER,
    }
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// Human role label for a relationship, e.g. "Executive producer", "Bass guitar",
/// "Lead vocals", "String arranger".
fn role_label(rel: &Value) -> String {
    let ty = s(rel, "type").unwrap_or("credit");
    let attrs: Vec<String> = arr(rel, "attributes")
        .iter()
        .filter_map(Value::as_str)
        .map(|a| {
            // Prefer the credited instrument name ("attribute-credits").
            rel.get("attribute-credits")
                .and_then(|c| c.get(a))
                .and_then(Value::as_str)
                .filter(|x| !x.is_empty())
                .unwrap_or(a)
                .to_string()
        })
        .collect();
    let modifiers = ["additional", "assistant", "associate", "co", "executive", "guest", "solo", "task", "minor"];
    let (mods, rest): (Vec<String>, Vec<String>) =
        attrs.into_iter().partition(|a| modifiers.contains(&a.as_str()));
    let prefix = if mods.is_empty() {
        String::new()
    } else {
        format!("{} ", mods.join(" "))
    };
    let label = match ty {
        "instrument" => {
            if rest.is_empty() {
                "Instruments".to_string()
            } else {
                rest.join(", ")
            }
        }
        "vocal" => {
            if rest.is_empty() {
                "Vocals".to_string()
            } else {
                rest.join(", ")
            }
        }
        "instrument arranger" => {
            if rest.is_empty() {
                "Arranger".to_string()
            } else {
                format!("{} arranger", rest.join(", "))
            }
        }
        "design/illustration" => "Design & illustration".to_string(),
        "mix" => "Mixing".to_string(),
        "recording" => "Recording engineer".to_string(),
        "mastering" => "Mastering".to_string(),
        "artists and repertoire" => "A&R".to_string(),
        "performing orchestra" => "Orchestra".to_string(),
        "writer" => "Songwriter".to_string(),
        other => {
            if rest.is_empty() {
                other.to_string()
            } else {
                format!("{other} ({})", rest.join(", "))
            }
        }
    };
    capitalize(&clean_instrument(&format!("{prefix}{label}")))
}

fn clean_instrument(text: &str) -> String {
    text.replace("guitar family", "guitars")
        .replace("drums (drum set)", "drums")
        .replace("drum set", "drums")
        .replace("membranophone", "drums")
}

/// Like `role_label`, but an instrument or vocal credit with several attributes
/// becomes one role per instrument, so "Guitar" and "Guitar, organ" don't both show.
fn role_labels(rel: &Value) -> Vec<String> {
    let ty = s(rel, "type").unwrap_or("");
    if ty != "instrument" && ty != "vocal" {
        return vec![role_label(rel)];
    }
    let modifiers = ["additional", "assistant", "associate", "guest", "solo", "minor"];
    let attrs: Vec<&str> = arr(rel, "attributes").iter().filter_map(Value::as_str).collect();
    let mods: Vec<&str> = attrs.iter().copied().filter(|a| modifiers.contains(a)).collect();
    let rest: Vec<&str> = attrs.iter().copied().filter(|a| !modifiers.contains(a)).collect();
    if rest.len() < 2 {
        return vec![role_label(rel)];
    }
    let prefix = if mods.is_empty() { String::new() } else { format!("{} ", mods.join(" ")) };
    let mut out: Vec<String> = Vec::new();
    for a in rest {
        let credited = rel
            .get("attribute-credits")
            .and_then(|c| c.get(a))
            .and_then(Value::as_str)
            .filter(|x| !x.is_empty())
            .unwrap_or(a);
        let label = capitalize(&clean_instrument(&format!("{prefix}{credited}")));
        if !out.iter().any(|x| x.eq_ignore_ascii_case(&label)) {
            out.push(label);
        }
    }
    out
}

fn role_weight(rel_type: &str) -> u32 {
    match rel_type {
        "producer" | "co-producer" => 10,
        "mix" | "arranger" | "instrument arranger" | "conductor" => 6,
        "engineer" | "recording" | "audio" => 4,
        "mastering" | "programming" => 3,
        "instrument" | "vocal" | "performer" | "performing orchestra" => 3,
        "composer" | "lyricist" | "writer" => 3,
        _ => 1,
    }
}

// ---------------------------------------------------------------------------
// Release matching
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct Match {
    release_id: String,
    fallback_id: Option<String>,
    edition_count: Option<u32>,
    matched_by: String,
    confidence: f32,
}

async fn find_release(ctx: &LinerCtx<'_>, q: &LinerNotesQuery) -> Result<Option<Match>, String> {
    if let Some(mbid) = q.musicbrainz_id.as_deref().filter(|m| m.len() == 36) {
        return Ok(Some(Match {
            release_id: mbid.to_string(),
            fallback_id: None,
            edition_count: None,
            matched_by: "musicbrainz id".into(),
            confidence: 1.0,
        }));
    }
    let want_title = norm_title(&q.title);
    let want_artist = norm_name(&q.artist_name);

    if let Some(upc) = q.upc.as_deref().map(str::trim).filter(|u| u.len() >= 8 && u.chars().all(|c| c.is_ascii_digit())) {
        let trimmed = upc.trim_start_matches('0');
        let query = if trimmed != upc {
            format!("barcode:{upc} OR barcode:{trimmed} OR barcode:0{trimmed}")
        } else {
            format!("barcode:{upc} OR barcode:0{upc}")
        };
        let path = format!("release?query={}&limit=5", urlencoding::encode(&query));
        if let Ok(v) = mb_get(ctx, &path).await {
            let hit = arr(&v, "releases").iter().find(|r| {
                similarity(&norm_title(s(r, "title").unwrap_or("")), &want_title) >= 0.55
            });
            if let Some(r) = hit.and_then(|r| owned(r, "id")) {
                return Ok(Some(Match {
                    release_id: r,
                    fallback_id: None,
                    edition_count: None,
                    matched_by: "barcode".into(),
                    confidence: 0.98,
                }));
            }
        }
    }

    if want_title.is_empty() {
        return Ok(None);
    }
    let query = format!(
        "releasegroup:\"{}\" AND artist:\"{}\"",
        lucene(&clean_query_title(&q.title)),
        lucene(&q.artist_name)
    );
    let v = mb_get(ctx, &format!("release-group?query={}&limit=10", urlencoding::encode(&query))).await?;
    let mut best: Option<(f32, String)> = None;
    for rg in arr(&v, "release-groups") {
        let title_sim = similarity(&norm_title(s(rg, "title").unwrap_or("")), &want_title);
        let credit = artist_credit_string(rg);
        let artist_sim = similarity(&norm_name(&credit), &want_artist).max(
            arr(rg, "artist-credit")
                .iter()
                .filter_map(|c| c.get("artist").and_then(|a| s(a, "name")))
                .map(|n| similarity(&norm_name(n), &want_artist))
                .fold(0.0, f32::max),
        );
        let mut score = title_sim * 0.55 + artist_sim * 0.35;
        match s(rg, "primary-type") {
            Some("Album") => score += 0.05,
            Some("EP") => score += 0.03,
            _ => {}
        }
        if !arr(rg, "secondary-types").is_empty() {
            score -= 0.03;
        }
        if let (Some(want), Some(have)) = (q.release_year, year_of(s(rg, "first-release-date"))) {
            if want == have {
                score += 0.04;
            }
        }
        score += rg.get("score").and_then(Value::as_f64).unwrap_or(0.0) as f32 / 100.0 * 0.03;
        if title_sim < 0.5 || artist_sim < 0.45 {
            continue;
        }
        if let Some(id) = owned(rg, "id") {
            if best.as_ref().map_or(true, |(b, _)| score > *b) {
                best = Some((score, id));
            }
        }
    }
    let Some((rg_score, rg_id)) = best else {
        return Ok(None);
    };

    let v = mb_get(ctx, &format!("release?release-group={rg_id}&inc=media&limit=100")).await?;
    let releases = arr(&v, "releases");
    let edition_count = v.get("release-count").and_then(Value::as_u64).map(|n| n as u32);
    let mut ranked: Vec<(f32, String, String)> = releases
        .iter()
        .filter_map(|r| {
            let id = owned(r, "id")?;
            let date = s(r, "date").unwrap_or("9999").to_string();
            let tracks: u64 = arr(r, "media")
                .iter()
                .filter_map(|m| m.get("track-count").and_then(Value::as_u64))
                .sum();
            let mut score = 0.0f32;
            match s(r, "status") {
                Some("Official") => score += 3.0,
                Some("Bootleg") => score -= 4.0,
                _ => {}
            }
            if let Some(want) = q.track_count.filter(|n| *n > 0) {
                let diff = (tracks as i64 - want as i64).abs();
                score += match diff {
                    0 => 4.0,
                    1 | 2 => 1.5,
                    _ => 0.0,
                };
            }
            if date.len() == 10 {
                score += 1.0;
            }
            if matches!(s(r, "country"), Some("US" | "GB" | "XW" | "XE")) {
                score += 1.0;
            }
            if arr(r, "media")
                .iter()
                .any(|m| matches!(s(m, "format"), Some("CD" | "Digital Media" | "12\" Vinyl" | "Vinyl")))
            {
                score += 0.5;
            }
            if q.release_year.is_some() && year_of(Some(&date)) == q.release_year {
                score += 0.75;
            }
            Some((score, date, id))
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(&b.1))
    });
    let mut ids = ranked.into_iter().map(|(_, _, id)| id);
    let Some(release_id) = ids.next() else {
        return Ok(None);
    };
    Ok(Some(Match {
        release_id,
        fallback_id: ids.next(),
        edition_count,
        matched_by: "title and artist".into(),
        confidence: (rg_score / 1.0).clamp(0.4, 0.95),
    }))
}

fn clean_query_title(title: &str) -> String {
    // Keep original words but drop edition brackets, so "Grace (Legacy Edition)" searches "Grace".
    let mut t = title.to_string();
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let (Some(a), Some(b)) = (t.find(open), t.rfind(close)) {
            if b > a {
                let inner = t[a..=b].to_lowercase();
                if EDITION_WORDS.iter().any(|w| inner.contains(w)) || inner.chars().any(|c| c.is_ascii_digit()) {
                    t.replace_range(a..=b, " ");
                }
            }
        }
    }
    if let Some(idx) = t.find(" - ") {
        let tail = t[idx..].to_lowercase();
        if EDITION_WORDS.iter().any(|w| tail.contains(w)) {
            t.truncate(idx);
        }
    }
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn artist_credit_string(v: &Value) -> String {
    arr(v, "artist-credit")
        .iter()
        .map(|c| {
            let name = s(c, "name")
                .or_else(|| c.get("artist").and_then(|a| s(a, "name")))
                .unwrap_or("");
            format!("{name}{}", c.get("joinphrase").and_then(Value::as_str).unwrap_or(""))
        })
        .collect::<String>()
}

// ---------------------------------------------------------------------------
// Building the booklet
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ContribAcc {
    name: String,
    disambiguation: Option<String>,
    roles: Vec<String>,
    role_sections: Vec<(String, &'static str, Option<String>)>, // (role, section, track position)
    sections: Vec<&'static str>,
    tracks: Vec<String>,
    weight: u32,
}

struct Builder {
    contribs: HashMap<String, ContribAcc>,
    order: Vec<String>,
}

impl Builder {
    fn add(&mut self, rel: &Value, track: Option<&str>) -> Option<Credit> {
        let artist = rel.get("artist")?;
        let mbid = owned(artist, "id")?;
        let name = owned(artist, "name")?;
        let ty = s(rel, "type").unwrap_or("");
        let section = section_for(ty);
        let labels = role_labels(rel);
        let role = labels.join(", ");
        let acc = self.contribs.entry(mbid.clone()).or_insert_with(|| {
            self.order.push(mbid.clone());
            ContribAcc {
                name: name.clone(),
                disambiguation: owned(artist, "disambiguation"),
                ..Default::default()
            }
        });
        for label in &labels {
            if !acc.roles.iter().any(|x| x.eq_ignore_ascii_case(label)) {
                acc.roles.push(label.clone());
            }
            acc.role_sections
                .push((label.clone(), section, track.map(str::to_string)));
        }
        if !acc.sections.contains(&section) {
            acc.sections.push(section);
        }
        if let Some(t) = track {
            if !acc.tracks.iter().any(|x| x == t) {
                acc.tracks.push(t.to_string());
            }
        }
        acc.weight += role_weight(ty);
        Some(Credit {
            role,
            section: section.to_string(),
            name,
            mbid: Some(mbid),
            credited_as: owned(rel, "target-credit"),
        })
    }
}

fn session_from(rel: &Value, track: Option<&str>) -> Option<Session> {
    let ty = s(rel, "type")?;
    let tracks = track.map(|t| vec![t.to_string()]).unwrap_or_default();
    if let Some(place) = rel.get("place") {
        return Some(Session {
            role: capitalize(ty),
            place: owned(place, "name"),
            place_mbid: owned(place, "id"),
            area: place.get("area").and_then(|a| owned(a, "name")),
            person: None,
            begin: owned(rel, "begin"),
            end: owned(rel, "end"),
            tracks,
        });
    }
    if let Some(area) = rel.get("area") {
        return Some(Session {
            role: capitalize(ty),
            place: None,
            place_mbid: None,
            area: owned(area, "name"),
            person: None,
            begin: owned(rel, "begin"),
            end: owned(rel, "end"),
            tracks,
        });
    }
    // Dated artist credits (e.g. "recording" 1993-10 → 1993-11) document sessions too.
    let artist = rel.get("artist")?;
    if s(rel, "begin").is_none() && s(rel, "end").is_none() {
        return None;
    }
    Some(Session {
        role: role_label(rel),
        place: None,
        place_mbid: None,
        area: None,
        person: owned(artist, "name"),
        begin: owned(rel, "begin"),
        end: owned(rel, "end"),
        tracks,
    })
}

fn merge_sessions(into: &mut Vec<Session>, item: Session) {
    if let Some(existing) = into.iter_mut().find(|x| {
        x.role == item.role
            && x.place == item.place
            && x.area == item.area
            && x.person == item.person
            && x.begin == item.begin
            && x.end == item.end
    }) {
        for t in item.tracks {
            if !existing.tracks.contains(&t) {
                existing.tracks.push(t);
            }
        }
    } else {
        into.push(item);
    }
}

fn source_label(kind: &str, url: &str) -> String {
    let host = url
        .split("//")
        .nth(1)
        .and_then(|r| r.split('/').next())
        .unwrap_or(url)
        .trim_start_matches("www.");
    match kind {
        "discogs" => "Discogs".into(),
        "allmusic" => "AllMusic".into(),
        "wikidata" => "Wikidata".into(),
        "wikipedia" => "Wikipedia".into(),
        "review" => format!("Review · {host}"),
        "lyrics" => format!("Lyrics · {host}"),
        "secondhandsongs" => "SecondHandSongs".into(),
        _ => match host {
            "rateyourmusic.com" => "Rate Your Music".into(),
            "last.fm" => "Last.fm".into(),
            h => h.to_string(),
        },
    }
}

fn push_source(sources: &mut Vec<SourceLink>, kind: &str, url: &str) {
    let skip = ["amazon asin", "purchase for download", "purchase for mail-order", "free streaming", "streaming", "download for free", "crowdfunding page", "get the music"];
    if skip.contains(&kind) || sources.iter().any(|x| x.url == url) {
        return;
    }
    sources.push(SourceLink {
        label: source_label(kind, url),
        url: url.to_string(),
        kind: kind.to_string(),
    });
}

fn compress_positions(positions: &[String], order: &[String]) -> Vec<String> {
    // Turn ["1","2","3","5"] into ["1–3","5"] using album order.
    let mut idx: Vec<usize> = positions
        .iter()
        .filter_map(|p| order.iter().position(|o| o == p))
        .collect();
    idx.sort_unstable();
    idx.dedup();
    let mut out = Vec::new();
    let mut i = 0;
    while i < idx.len() {
        let start = idx[i];
        let mut end = start;
        while i + 1 < idx.len() && idx[i + 1] == end + 1 {
            i += 1;
            end = idx[i];
        }
        if end > start + 1 {
            out.push(format!("{}–{}", order[start], order[end]));
        } else if end == start + 1 {
            out.push(order[start].clone());
            out.push(order[end].clone());
        } else {
            out.push(order[start].clone());
        }
        i += 1;
    }
    out
}

async fn build_notes(
    ctx: &LinerCtx<'_>,
    q: &LinerNotesQuery,
    m: Match,
) -> Result<LinerNotes, String> {
    let rel = mb_get(ctx, &format!("release/{}?inc={RELEASE_INC}", m.release_id)).await?;
    let rg = rel.get("release-group").cloned().unwrap_or(Value::Null);
    let primary_artists: HashSet<String> = arr(&rel, "artist-credit")
        .iter()
        .filter_map(|c| c.get("artist").and_then(|a| owned(a, "id")))
        .collect();

    let mut b = Builder { contribs: HashMap::new(), order: Vec::new() };
    let mut sessions: Vec<Session> = Vec::new();
    let mut sources: Vec<SourceLink> = Vec::new();
    let mut rights: Vec<String> = Vec::new();

    // Release-level relationships; borrow from a sibling edition when this one has none.
    let mut release_rels: Vec<Value> = arr(&rel, "relations").to_vec();
    let mut credits_note = None;
    let artist_rel_count = release_rels.iter().filter(|r| r.get("artist").is_some()).count();
    if artist_rel_count < 2 {
        if let Some(fallback) = m.fallback_id.as_deref() {
            if let Ok(fb) = mb_get(ctx, &format!("release/{fallback}?inc=artist-rels+place-rels")).await {
                let extra: Vec<Value> = arr(&fb, "relations")
                    .iter()
                    .filter(|r| r.get("artist").is_some() || r.get("place").is_some())
                    .cloned()
                    .collect();
                if extra.len() > artist_rel_count {
                    credits_note = Some(format!(
                        "Release credits from the {}{} edition.",
                        s(&fb, "date").unwrap_or("other"),
                        s(&fb, "country").map(|c| format!(" {c}")).unwrap_or_default()
                    ));
                    release_rels.extend(extra);
                }
            }
        }
    }
    for r in &release_rels {
        match s(r, "target-type") {
            Some("artist") => {
                b.add(r, None);
                if let Some(sess) = session_from(r, None) {
                    merge_sessions(&mut sessions, sess);
                }
            }
            Some("place") | Some("area") => {
                if let Some(sess) = session_from(r, None) {
                    merge_sessions(&mut sessions, sess);
                }
            }
            Some("label") => {
                if let Some(label) = r.get("label").and_then(|l| s(l, "name")) {
                    rights.push(rights_line(r, label));
                }
            }
            Some("url") => {
                if let Some(u) = r.get("url").and_then(|u| s(u, "resource")) {
                    push_source(&mut sources, s(r, "type").unwrap_or(""), u);
                }
            }
            _ => {}
        }
    }
    let mut wikidata: Option<String> = None;
    let mut wikipedia: Option<String> = None;
    for r in arr(&rg, "relations") {
        match s(r, "target-type") {
            Some("url") => {
                let ty = s(r, "type").unwrap_or("");
                if let Some(u) = r.get("url").and_then(|u| s(u, "resource")) {
                    if ty == "wikidata" {
                        wikidata = u.rsplit('/').next().map(str::to_string);
                    }
                    if ty == "wikipedia" && u.contains("en.wikipedia.org") {
                        wikipedia = u.rsplit('/').next().map(str::to_string);
                    }
                    push_source(&mut sources, ty, u);
                }
            }
            Some("artist") => {
                b.add(r, None);
            }
            _ => {}
        }
    }

    // Track order for position ranges.
    let multi_disc = arr(&rel, "media").len() > 1;
    let mut order: Vec<String> = Vec::new();
    let mut tracks: Vec<TrackNote> = Vec::new();
    let mut total_len = 0u64;
    let mut formats: Vec<String> = Vec::new();
    for medium in arr(&rel, "media") {
        let disc = medium.get("position").and_then(Value::as_u64).unwrap_or(1) as u32;
        if let Some(f) = owned(medium, "format") {
            if !formats.contains(&f) {
                formats.push(f);
            }
        }
        for t in arr(medium, "tracks") {
            let number = owned(t, "number").unwrap_or_else(|| {
                t.get("position").and_then(Value::as_u64).unwrap_or(0).to_string()
            });
            let position = if multi_disc { format!("{disc}-{number}") } else { number.clone() };
            order.push(position.clone());
            let rec = t.get("recording").cloned().unwrap_or(Value::Null);
            let length_ms = t
                .get("length")
                .and_then(Value::as_u64)
                .or_else(|| rec.get("length").and_then(Value::as_u64));
            total_len += length_ms.unwrap_or(0);
            let mut credits = Vec::new();
            let mut works = Vec::new();
            let mut t_sessions = Vec::new();
            for r in arr(&rec, "relations") {
                match s(r, "target-type") {
                    Some("artist") => {
                        if let Some(c) = b.add(r, Some(&position)) {
                            credits.push(c);
                        }
                        if let Some(sess) = session_from(r, Some(&position)) {
                            merge_sessions(&mut sessions, sess.clone());
                            t_sessions.push(sess);
                        }
                    }
                    Some("place") | Some("area") => {
                        if let Some(sess) = session_from(r, Some(&position)) {
                            merge_sessions(&mut sessions, sess.clone());
                            t_sessions.push(sess);
                        }
                    }
                    Some("work") => {
                        if let Some(w) = r.get("work") {
                            let mut writers = Vec::new();
                            for wr in arr(w, "relations") {
                                if s(wr, "target-type") == Some("artist") {
                                    if let Some(c) = b.add(wr, Some(&position)) {
                                        writers.push(c);
                                    }
                                }
                            }
                            works.push(WorkNote {
                                mbid: owned(w, "id").unwrap_or_default(),
                                title: owned(w, "title").unwrap_or_default(),
                                writers,
                                iswcs: arr(w, "iswcs").iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
                                language: owned(w, "language"),
                                disambiguation: owned(w, "disambiguation"),
                            });
                        }
                    }
                    Some("label") => {
                        if let Some(label) = r.get("label").and_then(|l| s(l, "name")) {
                            let line = rights_line(r, label);
                            if !rights.contains(&line) {
                                rights.push(line);
                            }
                        }
                    }
                    _ => {}
                }
            }
            tracks.push(TrackNote {
                position,
                disc,
                number,
                title: owned(t, "title").or_else(|| owned(&rec, "title")).unwrap_or_default(),
                length_ms,
                isrcs: arr(&rec, "isrcs").iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
                recording_mbid: owned(&rec, "id"),
                first_release_date: owned(&rec, "first-release-date"),
                disambiguation: owned(&rec, "disambiguation"),
                credits,
                works,
                sessions: t_sessions,
                app_track_id: None,
            });
        }
    }
    match_app_tracks(&mut tracks, &q.tracks);

    // Contributors, heaviest first; personnel grouped by section.
    let mut contributors: Vec<Contributor> = b
        .order
        .iter()
        .filter_map(|id| {
            let acc = b.contribs.get(id)?;
            Some(Contributor {
                mbid: id.clone(),
                name: acc.name.clone(),
                disambiguation: acc.disambiguation.clone(),
                roles: acc.roles.clone(),
                sections: acc.sections.iter().map(|x| x.to_string()).collect(),
                tracks: compress_positions(&acc.tracks, &order),
                is_primary_artist: primary_artists.contains(id),
                weight: acc.weight,
            })
        })
        .collect();
    contributors.sort_by(|a, b| b.weight.cmp(&a.weight));

    let mut personnel = Vec::new();
    for section in SECTION_ORDER {
        let mut people: Vec<PersonnelEntry> = Vec::new();
        for id in &b.order {
            let Some(acc) = b.contribs.get(id) else { continue };
            let mine: Vec<&(String, &'static str, Option<String>)> =
                acc.role_sections.iter().filter(|(_, sec, _)| sec == section).collect();
            if mine.is_empty() {
                continue;
            }
            let mut roles: Vec<String> = Vec::new();
            for (role, _, _) in &mine {
                if !roles.iter().any(|x| x.eq_ignore_ascii_case(role)) {
                    roles.push(role.clone());
                }
            }
            let release_wide = mine.iter().any(|(_, _, t)| t.is_none());
            let positions: Vec<String> = mine.iter().filter_map(|(_, _, t)| t.clone()).collect();
            let mut uniq = positions.clone();
            uniq.sort();
            uniq.dedup();
            let all_tracks = release_wide || (!order.is_empty() && uniq.len() == order.len());
            people.push(PersonnelEntry {
                mbid: id.clone(),
                name: acc.name.clone(),
                roles,
                tracks: if all_tracks { Vec::new() } else { compress_positions(&positions, &order) },
                all_tracks,
            });
        }
        if !people.is_empty() {
            // Primary artists lead the musicians; others keep credit order.
            people.sort_by_key(|p| if primary_artists.contains(&p.mbid) { 0 } else { 1 });
            personnel.push(PersonnelSection { section: section.to_string(), people });
        }
    }
    sessions.sort_by(|a, b| a.begin.cmp(&b.begin));

    // These lookups are independent. Neither needs another MusicBrainz request.
    let caa = rel.get("cover-art-archive");
    let caa_count = caa.and_then(|c| c.get("count")).and_then(Value::as_u64).unwrap_or(0);
    let archive = async {
        if caa_count == 0 { return None; }
        side_get(ctx.http, &format!("https://coverartarchive.org/release/{}", m.release_id)).await
    };
    let summary = async {
        let title = match (wikipedia, wikidata) {
            (Some(t), _) => urlencoding::decode(&t).map(|c| c.into_owned()).unwrap_or(t),
            (None, Some(qid)) => wikidata_enwiki(ctx.http, &qid).await?,
            _ => return None,
        };
        let url = format!(
            "https://en.wikipedia.org/api/rest_v1/page/summary/{}",
            urlencoding::encode(&title.replace(' ', "_"))
        );
        side_get(ctx.http, &url).await
    };
    let (archive, summary) = tokio::join!(archive, summary);
    let mut images = Vec::new();
    if let Some(v) = archive {
        for img in arr(&v, "images") {
            let Some(url) = owned(img, "image") else { continue };
            let thumbs = img.get("thumbnails");
            let pick = |k: &str| {
                thumbs
                    .and_then(|t| t.get(k))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            };
            let https = |u: String| u.replacen("http://", "https://", 1);
            images.push(BookletImage {
                types: arr(img, "types").iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
                thumb: https(pick("250").or_else(|| pick("small")).unwrap_or_else(|| url.clone())),
                large: https(pick("1200").or_else(|| pick("500")).or_else(|| pick("large")).unwrap_or_else(|| url.clone())),
                url: https(url),
                comment: owned(img, "comment"),
                front: img.get("front").and_then(Value::as_bool).unwrap_or(false),
            });
        }
        sources.push(SourceLink {
            label: "Cover Art Archive".into(),
            url: format!("https://coverartarchive.org/release/{}", m.release_id),
            kind: "cover art archive".into(),
        });
    }

    // History: Wikipedia summary through Wikidata (cached with the notes).
    let first_release_date = owned(&rg, "first-release-date");
    let mut history = History {
        first_release_date: first_release_date.clone(),
        edition_count: m.edition_count,
        summary: None,
        source_title: None,
        source_url: None,
    };
    if let Some(v) = summary {
        history.summary = owned(&v, "extract");
        history.source_title = owned(&v, "title").map(|t| format!("Wikipedia — {t}"));
        history.source_url = v
            .get("content_urls")
            .and_then(|c| c.get("desktop"))
            .and_then(|d| owned(d, "page"));
        if let Some(u) = history.source_url.clone() {
            push_source(&mut sources, "wikipedia", &u);
        }
    }

    sources.insert(
        0,
        SourceLink {
            label: "MusicBrainz release".into(),
            url: format!("https://musicbrainz.org/release/{}", m.release_id),
            kind: "musicbrainz".into(),
        },
    );
    if let Some(rg_id) = owned(&rg, "id") {
        sources.insert(
            1,
            SourceLink {
                label: "MusicBrainz release group".into(),
                url: format!("https://musicbrainz.org/release-group/{rg_id}"),
                kind: "musicbrainz".into(),
            },
        );
    }

    let labels = arr(&rel, "label-info")
        .iter()
        .filter_map(|li| {
            let label = li.get("label");
            let name = label.and_then(|l| owned(l, "name"));
            let cat = owned(li, "catalog-number");
            if name.is_none() && cat.is_none() {
                return None;
            }
            Some(LabelRef {
                mbid: label.and_then(|l| owned(l, "id")),
                name: name.unwrap_or_else(|| "[no label]".into()),
                catalog_number: cat,
            })
        })
        .collect();

    let release = ReleaseInfo {
        mbid: m.release_id.clone(),
        release_group_mbid: owned(&rg, "id"),
        title: owned(&rel, "title").unwrap_or_else(|| q.title.clone()),
        artist_credit: artist_credit_string(&rel),
        artists: arr(&rel, "artist-credit")
            .iter()
            .filter_map(|c| {
                let a = c.get("artist")?;
                Some(ArtistRef { mbid: owned(a, "id")?, name: owned(a, "name")? })
            })
            .collect(),
        date: owned(&rel, "date"),
        first_release_date,
        country: owned(&rel, "country"),
        status: owned(&rel, "status"),
        barcode: owned(&rel, "barcode"),
        packaging: owned(&rel, "packaging"),
        formats,
        labels,
        rights,
        primary_type: owned(&rg, "primary-type"),
        secondary_types: arr(&rg, "secondary-types").iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
        disambiguation: owned(&rel, "disambiguation"),
        annotation: owned(&rel, "annotation"),
        edition_count: m.edition_count,
        total_length_ms: total_len,
        language: rel.get("text-representation").and_then(|t| owned(t, "language")),
    };

    Ok(LinerNotes {
        status: "found".into(),
        query_title: q.title.clone(),
        query_artist: q.artist_name.clone(),
        matched_by: Some(m.matched_by),
        confidence: m.confidence,
        release: Some(release),
        personnel,
        contributors,
        tracks,
        sessions,
        history: Some(history),
        images,
        sources,
        credits_note,
        fetched_at: now_ts(),
    })
}

fn rights_line(rel: &Value, label: &str) -> String {
    let year = s(rel, "begin").and_then(|b| b.get(0..4)).map(|y| format!("{y} ")).unwrap_or_default();
    match s(rel, "type").unwrap_or("") {
        "phonographic copyright" => format!("℗ {year}{label}"),
        "copyright" => format!("© {year}{label}"),
        other => format!("{} {label}", capitalize(other)),
    }
}

async fn wikidata_enwiki(http: &reqwest::Client, qid: &str) -> Option<String> {
    let url = format!(
        "https://www.wikidata.org/w/api.php?action=wbgetentities&ids={}&props=sitelinks&sitefilter=enwiki&format=json",
        urlencoding::encode(qid)
    );
    let v = side_get(http, &url).await?;
    v.get("entities")?
        .get(qid)?
        .get("sitelinks")?
        .get("enwiki")?
        .get("title")?
        .as_str()
        .map(str::to_string)
}

fn match_app_tracks(notes: &mut [TrackNote], hints: &[LinerTrackHint]) {
    if hints.is_empty() {
        return;
    }
    let mut used: HashSet<usize> = HashSet::new();
    // ISRC first, then title, then position.
    for t in notes.iter_mut() {
        let hit = hints.iter().enumerate().find(|(i, h)| {
            !used.contains(i)
                && h.isrc
                    .as_deref()
                    .map(|isrc| t.isrcs.iter().any(|x| x.eq_ignore_ascii_case(isrc)))
                    .unwrap_or(false)
        });
        if let Some((i, h)) = hit {
            used.insert(i);
            t.app_track_id = h.id.clone();
        }
    }
    for t in notes.iter_mut().filter(|t| t.app_track_id.is_none()) {
        let nt = norm_title(&t.title);
        let hit = hints
            .iter()
            .enumerate()
            .filter(|(i, _)| !used.contains(i))
            .map(|(i, h)| (i, similarity(&norm_title(&h.title), &nt)))
            .filter(|(_, sim)| *sim >= 0.75)
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        if let Some((i, _)) = hit {
            used.insert(i);
            t.app_track_id = hints[i].id.clone();
        }
    }
}

fn notes_cache_key(q: &LinerNotesQuery) -> String {
    let base = q
        .album_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{}|{}", norm_name(&q.artist_name), norm_title(&q.title)));
    format!("liner:notes:{CACHE_VERSION}:{base}")
}

fn not_found(q: &LinerNotesQuery) -> LinerNotes {
    LinerNotes {
        status: "not_found".into(),
        query_title: q.title.clone(),
        query_artist: q.artist_name.clone(),
        matched_by: None,
        confidence: 0.0,
        release: None,
        personnel: Vec::new(),
        contributors: Vec::new(),
        tracks: Vec::new(),
        sessions: Vec::new(),
        history: None,
        images: Vec::new(),
        sources: Vec::new(),
        credits_note: None,
        fetched_at: now_ts(),
    }
}

fn edition_hit(ctx: &LinerCtx<'_>, q: &LinerNotesQuery, key: &str) -> Option<LinerNotes> {
    let mut hit = ctx.cache_get::<LinerNotes>(key)?;
    // Older clients stored album-only Wikipedia results under the edition key.
    if hit.status == "found" && !hit.release.as_ref().is_some_and(|r| !r.mbid.is_empty()) {
        return None;
    }
    match_app_tracks(&mut hit.tracks, &q.tracks);
    Some(hit)
}

// Album credits are independent of the edition search. In particular a background
// Discover lookup can hold the edition lock for the entire MusicBrainz timeout.
async fn album_notes(ctx: &LinerCtx<'_>, q: &LinerNotesQuery) -> Option<LinerNotes> {
    let key = format!("liner:album:{CACHE_VERSION}:{}|{}", norm_name(&q.artist_name), norm_title(&q.title));
    let lock = key_lock(&key);
    let _guard = lock.lock().await;
    if let Some(hit) = ctx.cache_get::<Option<LinerNotes>>(&key) {
        return hit;
    }
    let notes = wikipedia::fallback(ctx, q).await;
    ctx.cache_put(&key, &notes, if notes.is_some() { 3600 } else { 90 });
    notes
}

async fn quick_notes(ctx: &LinerCtx<'_>, q: &LinerNotesQuery) -> Option<LinerNotes> {
    if let Some(mut hit) = ctx.cache_get::<LinerNotes>(&notes_cache_key(q)) {
        match_app_tracks(&mut hit.tracks, &q.tracks);
        return Some(hit);
    }
    album_notes(ctx, q).await
}

/// Cached liner notes for an album; `refresh` skips the cache.
pub async fn liner_notes_for(
    ctx: &LinerCtx<'_>,
    q: &LinerNotesQuery,
    refresh: bool,
) -> Result<LinerNotes, String> {
    let key = notes_cache_key(q);
    if !refresh {
        if let Some(hit) = edition_hit(ctx, q, &key) {
            return Ok(hit);
        }
    }
    let lock = key_lock(&key);
    let _guard = lock.lock().await;
    if !refresh {
        if let Some(hit) = edition_hit(ctx, q, &key) {
            return Ok(hit);
        }
    }
    let primary = async {
        // A busy release endpoint shouldn't force a repeat of the two searches
        // that identified it. Refresh still rechecks the match from scratch.
        let match_key = format!("liner:match:{key}");
        let cached = if refresh { None } else { ctx.cache_get::<Match>(&match_key) };
        let matched = match cached {
            Some(m) => Some(m),
            None => {
                let found = find_release(ctx, q).await?;
                if let Some(m) = &found {
                    ctx.cache_put(&match_key, m, 86400);
                }
                found
            }
        };
        match matched {
            Some(m) => build_notes(ctx, q, m).await,
            None => Ok(not_found(q)),
        }
    };
    // An edition can need several rate-limited calls. A manual refresh gives
    // the archive extra time when the first lookup returned album-only notes.
    let budget = if refresh { 75 } else { 35 };
    let result = tokio::time::timeout(Duration::from_secs(budget), primary).await
        .unwrap_or_else(|_|Err("MusicBrainz took too long to respond.".into()));
    if !matches!(&result, Ok(notes) if notes.status == "found") {
        if let Some(notes) = album_notes(ctx, q).await {
            return Ok(notes);
        }
    }
    let notes = result?;
    // Keep the last good release on disk when a manual refresh misses.
    if refresh && notes.status != "found" && edition_hit(ctx, q, &key).is_some() {
        return Ok(notes);
    }
    let ttl = if notes.status == "found" { TTL_NOTES } else { TTL_NOT_FOUND };
    ctx.cache_put(&key, &notes, ttl);
    Ok(notes)
}

// ---------------------------------------------------------------------------
// Contributor records
// ---------------------------------------------------------------------------

pub async fn contributor_records(ctx: &LinerCtx<'_>, mbid: &str) -> Result<ContributorRecords, String> {
    if mbid.starts_with("wiki:") { return wikipedia::records(ctx,mbid).await; }
    if mbid.len() != 36 || !mbid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err("Invalid MusicBrainz artist id".into());
    }
    let key = format!("liner:artist:{CACHE_VERSION}:{mbid}");
    if let Some(hit) = ctx.cache_get::<ContributorRecords>(&key) {
        return Ok(hit);
    }
    let lock = key_lock(&key);
    let _guard = lock.lock().await;
    if let Some(hit) = ctx.cache_get::<ContributorRecords>(&key) {
        return Ok(hit);
    }

    let artist = mb_get(ctx, &format!("artist/{mbid}?inc=release-rels+release-group-rels")).await?;
    let name = owned(&artist, "name").unwrap_or_default();

    // Credited releases grouped by title (editions collapse), heaviest roles first.
    struct Cand {
        release_id: String,
        title: String,
        date: String,
        roles: Vec<String>,
        weight: u32,
    }
    let mut by_title: HashMap<String, Cand> = HashMap::new();
    let mut records: Vec<ContributorRecord> = Vec::new();
    for r in arr(&artist, "relations") {
        let role = role_label(r);
        let ty = s(r, "type").unwrap_or("");
        if let Some(rg) = r.get("release_group").or_else(|| r.get("release-group")) {
            let Some(rg_id) = owned(rg, "id") else { continue };
            if let Some(rec) = records.iter_mut().find(|x| x.release_group_mbid.as_deref() == Some(&rg_id)) {
                if !rec.roles.contains(&role) {
                    rec.roles.push(role);
                }
                continue;
            }
            records.push(ContributorRecord {
                release_mbid: None,
                cover_url: Some(format!("https://coverartarchive.org/release-group/{rg_id}/front-250")),
                url: format!("https://musicbrainz.org/release-group/{rg_id}"),
                release_group_mbid: Some(rg_id),
                title: owned(rg, "title").unwrap_or_default(),
                artist: None,
                year: year_of(s(rg, "first-release-date")),
                primary_type: owned(rg, "primary-type"),
                roles: vec![role],
                own: false,
            });
            continue;
        }
        let Some(release) = r.get("release") else { continue };
        let Some(id) = owned(release, "id") else { continue };
        let title = owned(release, "title").unwrap_or_default();
        let date = owned(release, "date").unwrap_or_else(|| "9999".into());
        let entry = by_title.entry(norm_title(&title)).or_insert_with(|| Cand {
            release_id: id.clone(),
            title: title.clone(),
            date: date.clone(),
            roles: Vec::new(),
            weight: 0,
        });
        if date < entry.date {
            entry.date = date;
            entry.release_id = id;
        }
        if !entry.roles.contains(&role) {
            entry.roles.push(role);
            entry.weight += role_weight(ty);
        }
    }
    let mut cands: Vec<Cand> = by_title.into_values().collect();
    cands.sort_by(|a, b| b.weight.cmp(&a.weight).then_with(|| b.date.cmp(&a.date)));
    cands.truncate(25);

    // One search resolves artist credits and release groups for all candidates.
    if !cands.is_empty() {
        let query = cands
            .iter()
            .map(|c| format!("reid:{}", c.release_id))
            .collect::<Vec<_>>()
            .join(" OR ");
        let found = mb_get(ctx, &format!("release?query={}&limit=25", urlencoding::encode(&query)))
            .await
            .unwrap_or(Value::Null);
        let mut info: HashMap<String, &Value> = HashMap::new();
        for r in arr(&found, "releases") {
            if let Some(id) = s(r, "id") {
                info.insert(id.to_string(), r);
            }
        }
        for c in cands {
            let hit = info.get(&c.release_id).copied();
            let rg = hit.and_then(|h| h.get("release-group"));
            let rg_id = rg.and_then(|g| owned(g, "id"));
            if let Some(rg_id) = rg_id.as_deref() {
                if let Some(rec) = records.iter_mut().find(|x| x.release_group_mbid.as_deref() == Some(rg_id)) {
                    for role in c.roles {
                        if !rec.roles.contains(&role) {
                            rec.roles.push(role);
                        }
                    }
                    if rec.artist.is_none() {
                        rec.artist = hit.map(artist_credit_string).filter(|x| !x.is_empty());
                    }
                    continue;
                }
            }
            let artist_credit = hit.map(artist_credit_string).filter(|x| !x.is_empty());
            let own = hit
                .map(|h| {
                    arr(h, "artist-credit")
                        .iter()
                        .any(|ac| ac.get("artist").and_then(|a| s(a, "id")) == Some(mbid))
                })
                .unwrap_or(false);
            records.push(ContributorRecord {
                cover_url: Some(match rg_id.as_deref() {
                    Some(g) => format!("https://coverartarchive.org/release-group/{g}/front-250"),
                    None => format!("https://coverartarchive.org/release/{}/front-250", c.release_id),
                }),
                url: format!("https://musicbrainz.org/release/{}", c.release_id),
                release_mbid: Some(c.release_id),
                release_group_mbid: rg_id,
                title: c.title,
                artist: artist_credit,
                year: year_of(Some(&c.date)),
                primary_type: rg.and_then(|g| owned(g, "primary-type")),
                roles: c.roles,
                own,
            });
        }
    }

    // Their own albums and EPs.
    if let Ok(own) = mb_get(
        ctx,
        &format!("release-group?artist={mbid}&type=album|ep&inc=artist-credits&limit=25"),
    )
    .await
    {
        for g in arr(&own, "release-groups") {
            let Some(rg_id) = owned(g, "id") else { continue };
            if !arr(g, "secondary-types").is_empty() {
                continue; // skip compilations, live bootlegs, interviews
            }
            if let Some(rec) = records.iter_mut().find(|x| x.release_group_mbid.as_deref() == Some(&rg_id)) {
                rec.own = true;
                continue;
            }
            records.push(ContributorRecord {
                release_mbid: None,
                cover_url: Some(format!("https://coverartarchive.org/release-group/{rg_id}/front-250")),
                url: format!("https://musicbrainz.org/release-group/{rg_id}"),
                release_group_mbid: Some(rg_id),
                title: owned(g, "title").unwrap_or_default(),
                artist: Some(artist_credit_string(g)).filter(|x| !x.is_empty()),
                year: year_of(s(g, "first-release-date")),
                primary_type: owned(g, "primary-type"),
                roles: vec!["Artist".into()],
                own: true,
            });
        }
    }
    records.sort_by(|a, b| b.year.unwrap_or(0).cmp(&a.year.unwrap_or(0)));

    let life = artist.get("life-span");
    let out = ContributorRecords {
        mbid: mbid.to_string(),
        name,
        disambiguation: owned(&artist, "disambiguation"),
        kind: owned(&artist, "type"),
        area: artist.get("area").and_then(|a| owned(a, "name")),
        begin: life.and_then(|l| owned(l, "begin")),
        end: life.and_then(|l| owned(l, "end")),
        url: format!("https://musicbrainz.org/artist/{mbid}"),
        records,
        fetched_at: now_ts(),
    };
    ctx.cache_put(&key, &out, TTL_CONTRIBUTOR);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Catalog resolution (Deezer) and shared credits
// ---------------------------------------------------------------------------

fn parse_deezer_album(v: &Value) -> Option<AlbumSummary> {
    let id = v.get("id")?.as_u64()?;
    let artist = v.get("artist");
    let release_date = owned(v, "release_date");
    Some(AlbumSummary {
        id: format!("deezer:album:{id}"),
        provider: ProviderKind::Deezer,
        provider_id: id.to_string(),
        title: owned(v, "title")?,
        artist_name: artist.and_then(|a| owned(a, "name")).unwrap_or_default(),
        artist_id: artist
            .and_then(|a| a.get("id"))
            .and_then(Value::as_u64)
            .map(|n| format!("deezer:artist:{n}")),
        artwork_url: owned(v, "cover_xl").or_else(|| owned(v, "cover_big")).or_else(|| owned(v, "cover_medium")),
        release_year: year_of(release_date.as_deref()),
        release_date,
        release_type: match s(v, "record_type").unwrap_or("album") {
            "ep" => ReleaseType::Ep,
            "single" => ReleaseType::Single,
            "compile" | "compilation" => ReleaseType::Compilation,
            _ => ReleaseType::Album,
        },
        track_count: v.get("nb_tracks").and_then(Value::as_u64).map(|n| n as u32),
        genre: None,
        label: None,
        catalog_number: None,
        is_saved: false,
    })
}

async fn deezer_find(http: &reqwest::Client, title: &str, artist: &str) -> Option<AlbumSummary> {
    let q = format!("artist:\"{}\" album:\"{}\"", lucene(artist), lucene(&clean_query_title(title)));
    let url = format!("https://api.deezer.com/search/album?q={}&limit=8", urlencoding::encode(&q));
    let mut v = side_get(http, &url).await?;
    if arr(&v, "data").is_empty() {
        let loose = format!("{artist} {}", clean_query_title(title));
        v = side_get(http, &format!("https://api.deezer.com/search/album?q={}&limit=8", urlencoding::encode(&loose))).await?;
    }
    let want_t = norm_title(title);
    let want_a = norm_name(artist);
    arr(&v, "data")
        .iter()
        .filter_map(|item| {
            let a = parse_deezer_album(item)?;
            let ts = similarity(&norm_title(&a.title), &want_t);
            let as_ = similarity(&norm_name(&a.artist_name), &want_a);
            (ts >= 0.7 && as_ >= 0.6).then_some((ts + as_, a))
        })
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(_, a)| a)
}

#[derive(Serialize, Deserialize)]
struct ResolveCache {
    album: Option<AlbumSummary>,
}

pub async fn resolve_album(ctx: &LinerCtx<'_>, title: &str, artist: &str) -> Option<AlbumSummary> {
    let key = format!("liner:resolve:{CACHE_VERSION}:{}|{}", norm_name(artist), norm_title(title));
    if let Some(hit) = ctx.cache_get::<ResolveCache>(&key) {
        return hit.album;
    }
    let album = deezer_find(ctx.http, title, artist).await;
    let ttl = if album.is_some() { TTL_RESOLVE } else { TTL_RESOLVE_MISS };
    ctx.cache_put(&key, &ResolveCache { album: album.clone() }, ttl);
    album
}

/// Albums that share producers or musicians with this one, resolved to playable
/// catalog albums. Uses at most three contributors' cached discographies.
pub async fn shared_credits(ctx: &LinerCtx<'_>, q: &LinerNotesQuery) -> Result<Vec<AlbumSummary>, String> {
    let key = format!("liner:shared:{CACHE_VERSION}:{}", notes_cache_key(q));
    if let Some(hit) = ctx.cache_get::<Vec<AlbumSummary>>(&key) {
        return Ok(hit);
    }
    let notes = liner_notes_for(ctx, q, false).await?;
    let Some(release) = notes.release.as_ref() else {
        return Ok(Vec::new());
    };
    let this_rg = release.release_group_mbid.clone();
    let main_artist = norm_name(&release.artist_credit);
    let picks: Vec<&Contributor> = notes
        .contributors
        .iter()
        .filter(|c| !c.is_primary_artist && c.weight >= 4)
        .filter(|c| {
            c.sections
                .iter()
                .any(|s| s == SEC_PRODUCTION || s == SEC_MUSICIANS)
        })
        .take(3)
        .collect();

    // Round-robin across contributors so one prolific engineer doesn't fill the shelf.
    let mut lists: Vec<Vec<(String, String)>> = Vec::new();
    for c in &picks {
        let Ok(recs) = contributor_records(ctx, &c.mbid).await else { continue };
        let mut list: Vec<(String, String)> = recs
            .records
            .iter()
            .filter(|r| r.release_group_mbid.is_none() || r.release_group_mbid != this_rg)
            .filter(|r| matches!(r.primary_type.as_deref(), Some("Album") | Some("EP") | None))
            .filter_map(|r| Some((r.title.clone(), r.artist.clone()?)))
            .filter(|(t, a)| !(norm_name(a) == main_artist && norm_title(t) == norm_title(&release.title)))
            .collect();
        // Other artists' records first: those are the discoveries.
        list.sort_by_key(|(_, a)| if norm_name(a) == main_artist { 1 } else { 0 });
        lists.push(list);
    }
    let mut queue: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for i in 0..12 {
        for list in &lists {
            if let Some((t, a)) = list.get(i) {
                if seen.insert(format!("{}|{}", norm_name(a), norm_title(t))) {
                    queue.push((t.clone(), a.clone()));
                }
            }
        }
        if queue.len() >= 16 {
            break;
        }
    }
    queue.truncate(16);

    // Deezer lookups in parallel (not MusicBrainz, so no rate limiter); cached singly.
    let mut uncached = Vec::new();
    let mut resolved: Vec<(usize, Option<AlbumSummary>)> = Vec::new();
    for (i, (t, a)) in queue.iter().enumerate() {
        let rk = format!("liner:resolve:{CACHE_VERSION}:{}|{}", norm_name(a), norm_title(t));
        match ctx.cache_get::<ResolveCache>(&rk) {
            Some(hit) => resolved.push((i, hit.album)),
            None => uncached.push((i, rk, t.clone(), a.clone())),
        }
    }
    let mut set = tokio::task::JoinSet::new();
    for (i, rk, t, a) in uncached {
        let http = ctx.http.clone();
        set.spawn(async move { (i, rk, deezer_find(&http, &t, &a).await) });
    }
    while let Some(Ok((i, rk, album))) = set.join_next().await {
        let ttl = if album.is_some() { TTL_RESOLVE } else { TTL_RESOLVE_MISS };
        ctx.cache_put(&rk, &ResolveCache { album: album.clone() }, ttl);
        resolved.push((i, album));
    }
    resolved.sort_by_key(|(i, _)| *i);
    let mut ids = HashSet::new();
    let mut artists: HashSet<String> = HashSet::new();
    let out: Vec<AlbumSummary> = resolved
        .into_iter()
        .filter_map(|(_, a)| a)
        // One album per artist keeps the shelf varied.
        .filter(|a| Some(a.id.as_str()) != q.album_id.as_deref() && ids.insert(a.id.clone()))
        .filter(|a| artists.insert(norm_name(&a.artist_name)))
        .take(8)
        .collect();
    ctx.cache_put(&key, &out, TTL_SHARED);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

fn ctx_of(state: &AppState) -> LinerCtx<'_> {
    LinerCtx {
        http: liner_http(),
        limiter: &state.providers.mb_limiter,
        db: Some(&state.db),
    }
}

#[tauri::command]
pub async fn liner_notes_quick(
    state: State<'_, Arc<AppState>>,
    query: LinerNotesQuery,
) -> Result<Option<LinerNotes>, String> {
    Ok(quick_notes(&ctx_of(&state), &query).await)
}

#[tauri::command]
pub async fn liner_notes_get(
    state: State<'_, Arc<AppState>>,
    query: LinerNotesQuery,
    refresh: Option<bool>,
) -> Result<LinerNotes, String> {
    liner_notes_for(&ctx_of(&state), &query, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn liner_notes_contributor(
    state: State<'_, Arc<AppState>>,
    mbid: String,
) -> Result<ContributorRecords, String> {
    contributor_records(&ctx_of(&state), &mbid).await
}

#[tauri::command]
pub async fn liner_notes_resolve_album(
    state: State<'_, Arc<AppState>>,
    title: String,
    artist: String,
) -> Result<Option<AlbumSummary>, String> {
    Ok(resolve_album(&ctx_of(&state), &title, &artist).await)
}

#[tauri::command]
pub async fn liner_notes_shared_credits(
    state: State<'_, Arc<AppState>>,
    query: LinerNotesQuery,
) -> Result<Vec<AlbumSummary>, String> {
    if state.is_private() {return Ok(Vec::new());}
    shared_credits(&ctx_of(&state), &query).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_normalize_editions() {
        assert_eq!(norm_title("Grace (Legacy Edition)"), "grace");
        assert_eq!(norm_title("Abbey Road - Remastered 2019"), "abbey road");
        assert_eq!(norm_title("Lover, You Should’ve Come Over"), "lover you should've come over".replace('\'', " ").split_whitespace().collect::<Vec<_>>().join(" "));
        assert_eq!(clean_query_title("Grace [Remastered 2004]"), "Grace");
        assert!(similarity("grace", "grace") > 0.99);
        assert!(similarity("the bends", "ok computer") < 0.2);
    }

    #[test]
    fn positions_compress_to_ranges() {
        let order: Vec<String> = (1..=10).map(|n| n.to_string()).collect();
        let got = compress_positions(&["1".into(), "2".into(), "3".into(), "5".into(), "6".into(), "9".into()], &order);
        assert_eq!(got, vec!["1–3", "5", "6", "9"]);
    }

    #[test]
    fn role_labels_read_like_a_booklet() {
        let rel: Value = serde_json::json!({"type":"producer","attributes":["executive"]});
        assert_eq!(role_label(&rel), "Executive producer");
        let rel: Value = serde_json::json!({"type":"instrument","attributes":["bass guitar"],"attribute-credits":{}});
        assert_eq!(role_label(&rel), "Bass guitar");
        let rel: Value = serde_json::json!({"type":"instrument arranger","attributes":["strings"]});
        assert_eq!(role_label(&rel), "Strings arranger");
    }

    #[tokio::test]
    async fn album_cache_does_not_block_or_replace_edition() {
        let limiter = MusicBrainzLimiter::new();
        let dir = std::env::temp_dir().join(format!("synapse-quick-{}", uuid::Uuid::new_v4()));
        let db = Database::open(&dir).unwrap();
        let ctx = LinerCtx { http: liner_http(), limiter: &limiter, db: Some(&db) };
        let q = LinerNotesQuery { title: "Grace".into(), artist_name: "Jeff Buckley".into(), ..Default::default() };
        let key = notes_cache_key(&q);
        let lock = key_lock(&key);
        let _busy = lock.lock().await;
        let mut album = not_found(&q);
        album.status = "found".into();
        album.release = Some(ReleaseInfo::default());
        ctx.cache_put("liner:album:v1:jeff buckley|grace", &album, 60);
        let early = tokio::time::timeout(Duration::from_secs(1), quick_notes(&ctx, &q)).await.unwrap().unwrap();
        assert!(early.release.unwrap().mbid.is_empty());
        ctx.cache_put(&key, &album, 60);
        assert!(edition_hit(&ctx, &q, &key).is_none());
        album.release.as_mut().unwrap().mbid = "release".into();
        ctx.cache_put(&key, &album, 60);
        assert_eq!(quick_notes(&ctx, &q).await.unwrap().release.unwrap().mbid, "release");
        assert!(edition_hit(&ctx, &q, &key).is_some());
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore = "live requests to Wikipedia and MusicBrainz"]
    async fn grace_progressive() {
        let limiter = MusicBrainzLimiter::new();
        let dir = std::env::temp_dir().join(format!("synapse-progress-{}", uuid::Uuid::new_v4()));
        let db = Database::open(&dir).unwrap();
        let ctx = LinerCtx { http: liner_http(), limiter: &limiter, db: Some(&db) };
        let q = LinerNotesQuery {
            title: "Grace".into(), artist_name: "Jeff Buckley".into(),
            track_count: Some(11), ..Default::default()
        };
        let start = std::time::Instant::now();
        let (album, edition) = tokio::join!(async {
            let hit = quick_notes(&ctx, &q).await.unwrap();
            println!("First credits in {:?}, {} contributors", start.elapsed(), hit.contributors.len());
            hit
        }, liner_notes_for(&ctx, &q, false));
        assert!(album.contributors.iter().any(|c| c.name == "Andy Wallace"));
        let edition = edition.unwrap();
        println!("Finished in {:?}, {} track credits, {} scans", start.elapsed(), edition.tracks.len(), edition.images.len());
        let reopen = std::time::Instant::now();
        let cached = quick_notes(&ctx, &q).await.unwrap();
        println!("Reopened in {:?}", reopen.elapsed());
        assert_eq!(edition.tracks.len(), cached.tracks.len());
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Live check against MusicBrainz: `cargo test liner_notes::tests::grace -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn grace() {
        let http = liner_http().clone();
        let limiter = MusicBrainzLimiter::new();
        let dir = std::env::temp_dir().join(format!("synapse-liner-test-{}", uuid::Uuid::new_v4()));
        let db = Database::open(&dir).expect("db");
        let ctx = LinerCtx { http: &http, limiter: &limiter, db: Some(&db) };
        let q = LinerNotesQuery {
            title: "Grace (Legacy Edition)".into(),
            artist_name: "Jeff Buckley".into(),
            track_count: Some(10),
            tracks: vec![LinerTrackHint { id: Some("t-halle".into()), title: "Hallelujah".into(), ..Default::default() }],
            ..Default::default()
        };
        // Exercise the MusicBrainz path directly (no overall timeout or Wikipedia fallback),
        // then seed the cache so shared_credits reuses it.
        let m = find_release(&ctx, &q).await.expect("search").expect("match");
        let notes = build_notes(&ctx, &q, m).await.expect("notes");
        ctx.cache_put(&notes_cache_key(&q), &notes, TTL_NOTES);
        assert_eq!(notes.status, "found");
        let rel = notes.release.as_ref().unwrap();
        println!("release {} {:?} {:?} matched by {:?}", rel.mbid, rel.date, rel.country, notes.matched_by);
        assert_eq!(rel.title, "Grace");
        for sec in &notes.personnel {
            println!("== {}", sec.section);
            for p in &sec.people {
                println!("  {} — {} {:?} all={}", p.name, p.roles.join(", "), p.tracks, p.all_tracks);
            }
        }
        let names: Vec<&str> = notes.contributors.iter().map(|c| c.name.as_str()).collect();
        assert!(names.contains(&"Andy Wallace"), "producer credited: {names:?}");
        assert!(names.contains(&"Gary Lucas"), "track musician credited: {names:?}");
        let halle = notes.tracks.iter().find(|t| t.title == "Hallelujah").expect("track");
        assert_eq!(halle.app_track_id.as_deref(), Some("t-halle"));
        assert!(halle.works.iter().any(|w| w.writers.iter().any(|c| c.name == "Leonard Cohen")));
        println!("images {} sources {}", notes.images.len(), notes.sources.len());
        println!("history {:?}", notes.history.as_ref().and_then(|h| h.summary.as_deref()).map(|s| &s[..s.len().min(160)]));
        assert!(notes.history.as_ref().and_then(|h| h.summary.as_ref()).is_some());

        let andy = notes.contributors.iter().find(|c| c.name == "Andy Wallace").unwrap();
        let recs = contributor_records(&ctx, &andy.mbid).await.expect("records");
        println!("Andy Wallace records: {}", recs.records.len());
        for r in recs.records.iter().take(8) {
            println!("  {} — {:?} ({:?}) {:?}", r.title, r.artist, r.year, r.roles);
        }
        assert!(recs.records.len() > 5);

        let shared = shared_credits(&ctx, &q).await.expect("shared");
        println!("shared credits: {}", shared.len());
        for a in &shared {
            println!("  {} — {} [{}]", a.title, a.artist_name, a.id);
        }
        assert!(!shared.is_empty());
    }
}
