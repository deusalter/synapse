//! Playback source selection: decides which concrete source (local file or Spotify track) plays a
//! catalog track from Deezer / MusicBrainz, and refuses unsafe substitutions.
//!
//! Matching order: an exact ISRC wins (with sanity checks against mis-tagged files), otherwise the
//! artist and the normalized base title must agree, the version must be the same (no live, remix,
//! cover, edit, demo... swapped for the studio take), and the duration must agree within a few
//! seconds (or, when a duration is unknown, the album must agree). Among acceptable candidates the
//! same album is preferred, and locally lossless files rank above lossy ones.
//!
//! Everything here is pure and synchronous; network, caching and retries belong to the caller.

use crate::db::Database;
use crate::models::{ProviderKind, Track};
use sha2::{Digest, Sha256};

/// Bump when `title_key` / `isrc_key` normalization changes: the DB recomputes its indexed keys.
pub const LOCAL_MATCH_KEY_VERSION: u32 = 1;

/// Bump when matching rules change, so persisted Spotify resolutions are looked up afresh.
pub const RESOLUTION_KEY_VERSION: u32 = 2;

/// Upper bound on local rows pulled for one lookup (all share the title key or the ISRC).
const LOCAL_CANDIDATE_LIMIT: usize = 64;

// ---- Version tags ---------------------------------------------------------------------------

const TAG_LIVE: u16 = 1 << 0;
const TAG_REMIX: u16 = 1 << 1;
const TAG_EDIT: u16 = 1 << 2;
const TAG_EXTENDED: u16 = 1 << 3;
const TAG_COVER: u16 = 1 << 4;
const TAG_ACOUSTIC: u16 = 1 << 5;
const TAG_INSTRUMENTAL: u16 = 1 << 6;
const TAG_ALTERNATE: u16 = 1 << 7;
const TAG_SPEED: u16 = 1 << 8;
const TAG_REPRISE: u16 = 1 << 9;
const TAG_ACAPELLA: u16 = 1 << 10;

/// Qualifiers that, followed by "version", describe the ordinary recording.
const BENIGN_VERSION_QUALIFIERS: &[&str] = &[
    "album",
    "original",
    "lp",
    "remastered",
    "remaster",
    "explicit",
    "clean",
    "censored",
    "mono",
    "stereo",
    "uncensored",
    "dirty",
    "main",
    "studio",
    "standard",
    "deluxe",
    "bonus",
];

// ---- Public API -----------------------------------------------------------------------------

/// The best local file for `track`, or `None` when nothing in the library is safely the same
/// recording. A track that is already local is returned as is. Lossless beats lossy among
/// equally safe matches; files missing from disk are skipped.
pub fn best_local_match(db: &Database, track: &Track) -> Option<Track> {
    if track.provider == ProviderKind::Local {
        return Some(track.clone());
    }
    let target = Profile::of(track);
    let candidates = db.find_local_match_candidates(
        &target.title_key,
        target.isrc.as_deref(),
        LOCAL_CANDIDATE_LIMIT,
    );
    let mut ranked: Vec<(LocalRank, Track)> = candidates
        .into_iter()
        .filter(|c| c.provider == ProviderKind::Local)
        .filter_map(|c| {
            let m = evaluate(&target, &Profile::of(&c))?;
            let rank = LocalRank {
                strong: m.isrc || m.album,
                lossless: is_lossless(&c),
                score: m.score,
                bitrate: c.bitrate_kbps.unwrap_or(0),
            };
            Some((rank, c))
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    ranked.into_iter().map(|(_, t)| t).find(local_file_present)
}

/// The Spotify candidate that is safely the same recording as `track`, preferring the same album
/// and version. Candidates that are not Spotify tracks are ignored. Ties keep the caller's order
/// (usually search relevance).
pub fn best_spotify_match(candidates: &[Track], track: &Track) -> Option<Track> {
    let target = Profile::of(track);
    let mut best: Option<(i32, &Track)> = None;
    for cand in candidates {
        if cand.provider != ProviderKind::Spotify {
            continue;
        }
        if cand
            .stream_uri
            .as_deref()
            .is_some_and(|uri| !uri.starts_with("spotify:track:"))
        {
            continue;
        }
        let Some(m) = evaluate(&target, &Profile::of(cand)) else {
            continue;
        };
        if best.map_or(true, |(score, _)| m.score > score) {
            best = Some((m.score, cand));
        }
    }
    best.map(|(_, t)| t.clone())
}

/// Persistent cache key for "which source plays this track". It covers ISRC, artist, title,
/// version tags, album and an approximate duration, so different albums or versions of a song
/// never share a resolution. Prefixed with `RESOLUTION_KEY_VERSION`.
pub fn resolution_key(track: &Track) -> String {
    let p = Profile::of(track);
    let identity = format!(
        "{}\u{1f}{}\u{1f}{}\u{1f}{:x}\u{1f}{}\u{1f}{}",
        p.isrc.as_deref().unwrap_or(""),
        p.artist_full,
        p.title_full,
        p.tags,
        p.album_full,
        // 5-second buckets: providers disagree by a second or two on the same recording.
        track.duration_ms.saturating_add(2_500) / 5_000,
    );
    let digest = Sha256::digest(identity.as_bytes());
    format!(
        "playback:resolve:v{RESOLUTION_KEY_VERSION}:{}",
        hex::encode(&digest[..16])
    )
}

/// Whether `local` should be tried before Spotify under the user's source preference:
/// `"local"` puts every local file first, `"spotify"` puts Spotify first, and `"auto"` (also the
/// fallback for unknown values) puts lossless local files first and lossy ones after Spotify.
pub fn local_first(preference: &str, local: &Track) -> bool {
    match preference.trim().to_ascii_lowercase().as_str() {
        "local" => true,
        "spotify" => false,
        _ => is_lossless(local),
    }
}

/// Whether a track is stored losslessly, judged by container/codec and, for ambiguous MP4/M4A
/// (ALAC or AAC), by bitrate.
pub fn is_lossless(track: &Track) -> bool {
    let format = track
        .format
        .as_deref()
        .map(|f| f.trim().trim_start_matches('.').to_ascii_lowercase())
        .unwrap_or_default();
    match format.as_str() {
        "flac" | "alac" | "wav" | "wave" | "aif" | "aiff" | "aifc" | "ape" | "wv" | "tta"
        | "dsf" | "dff" | "tak" | "pcm" => true,
        "m4a" | "mp4" | "caf" => track.bitrate_kbps.is_some_and(|kbps| kbps >= 500),
        _ => false,
    }
}

/// Normalized base title used as the indexed local lookup key: folded case and accents,
/// punctuation dropped, bracketed / dash-suffixed decorations and featured artists removed.
pub fn title_key(title: &str) -> String {
    let parsed = parse_title(title);
    if parsed.base.is_empty() {
        parsed.full
    } else {
        parsed.base
    }
}

/// Normalized ISRC (uppercase, separators dropped), or `None` if it is not a 12-character code.
pub fn isrc_key(raw: &str) -> Option<String> {
    let key: String = raw
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect();
    (key.len() == 12).then_some(key)
}

// ---- Profiles -------------------------------------------------------------------------------

struct Profile {
    isrc: Option<String>,
    title_key: String,
    title_full: String,
    tags: u16,
    artists: Vec<String>,
    artist_full: String,
    album_artists: Vec<String>,
    album_key: String,
    album_full: String,
    album_known: bool,
    compilation: bool,
    duration_ms: u64,
    track_number: Option<u32>,
    disc_number: Option<u32>,
    explicit: bool,
}

impl Profile {
    fn of(track: &Track) -> Self {
        let title = parse_title(&track.title);
        let album = parse_title(&track.album_title);
        let album_padded = format!(" {} ", album.full);
        let album_known = !album.full.is_empty()
            && !matches!(album.full.as_str(), "unknown album" | "unknown" | "single");
        let album_tags = if album_known { album_tags(&album) } else { 0 };
        let album_artists = track
            .album_artist
            .as_deref()
            .map(split_artists)
            .unwrap_or_default()
            .into_iter()
            .filter(|a| !is_various(a))
            .collect();
        Self {
            isrc: track.isrc.as_deref().and_then(isrc_key),
            title_key: if title.base.is_empty() {
                title.full.clone()
            } else {
                title.base.clone()
            },
            title_full: title.full.clone(),
            tags: title.tags | album_tags,
            artists: split_artists(&track.artist_name),
            artist_full: strip_the(&fold(&track.artist_name)).to_string(),
            album_artists,
            album_key: if album.base.is_empty() {
                album.full.clone()
            } else {
                album.base.clone()
            },
            album_full: album.full,
            album_known,
            compilation: album_known && is_compilation(&album_padded),
            duration_ms: track.duration_ms,
            track_number: track.track_number,
            disc_number: track.disc_number,
            explicit: track.explicit,
        }
    }
}

struct ParsedTitle {
    /// Folded title without decorations or featured artists.
    base: String,
    /// Folded title as written.
    full: String,
    tags: u16,
}

fn parse_title(raw: &str) -> ParsedTitle {
    let mut base = String::new();
    let mut decorations: Vec<String> = Vec::new();
    let mut depth = 0usize;
    let mut current = String::new();
    for ch in raw.chars() {
        match ch {
            '(' | '[' | '{' => {
                if depth == 0 {
                    current.clear();
                } else {
                    current.push(ch);
                }
                depth += 1;
            }
            ')' | ']' | '}' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    decorations.push(std::mem::take(&mut current));
                } else {
                    current.push(ch);
                }
            }
            _ if depth > 0 => current.push(ch),
            _ => base.push(ch),
        }
    }
    if depth > 0 && !current.is_empty() {
        decorations.push(current);
    }

    // "Title - 2004 Remaster" / "Title – Live at X": the suffix is a decoration. Only spaced
    // dashes count, so "Re-Make/Re-Model" stays whole.
    for sep in [" - ", " – ", " — ", " -- "] {
        if let Some(idx) = base.find(sep) {
            let suffix = base[idx + sep.len()..].to_string();
            if !base[..idx].trim().is_empty() {
                decorations.push(suffix);
                base.truncate(idx);
            }
            break;
        }
    }

    let mut base_folded = fold(&base);
    // Not " with ": "Dancing with Myself" is a title, not a credit.
    for marker in [" feat ", " ft ", " featuring "] {
        let padded = format!(" {base_folded} ");
        if let Some(idx) = padded.find(marker) {
            if idx > 0 {
                base_folded = padded[..idx].trim().to_string();
            }
        }
    }

    let mut tags = 0u16;
    for deco in &decorations {
        tags |= decoration_tags(&fold(deco));
    }
    ParsedTitle {
        base: base_folded,
        full: fold(raw),
        tags,
    }
}

fn decoration_tags(folded: &str) -> u16 {
    if folded.is_empty() {
        return 0;
    }
    let words: Vec<&str> = folded.split(' ').collect();
    let padded = format!(" {folded} ");
    let has = |w: &str| words.contains(&w);
    let phrase = |p: &str| padded.contains(&format!(" {p} "));
    let mut tags = 0u16;

    if has("live") || has("vivo") || has("directo") || has("concert") || phrase("in concert") {
        tags |= TAG_LIVE;
    }
    if has("unplugged") {
        tags |= TAG_LIVE | TAG_ACOUSTIC;
    }
    if has("remix")
        || has("remixed")
        || has("rmx")
        || has("rework")
        || has("bootleg")
        || has("vip")
        || has("refix")
        || has("dub")
        || has("club")
    {
        tags |= TAG_REMIX;
    }
    if has("mix") {
        let benign_mix = ["original", "album", "main", "stereo", "mono", "single"]
            .iter()
            .any(|q| phrase(&format!("{q} mix")));
        if !benign_mix {
            tags |= TAG_REMIX;
        }
    }
    if has("edit") || phrase("radio version") || phrase("single version") || phrase("short version")
    {
        tags |= TAG_EDIT;
    }
    if has("extended") || phrase("long version") || phrase("12 inch") || phrase("12 version") {
        tags |= TAG_EXTENDED;
    }
    if has("karaoke")
        || has("cover")
        || has("tribute")
        || phrase("in the style of")
        || phrase("made famous")
        || phrase("originally performed")
        || phrase("as performed by")
    {
        tags |= TAG_COVER;
    }
    if has("acoustic") || has("stripped") || phrase("piano version") {
        tags |= TAG_ACOUSTIC;
    }
    if has("instrumental") || phrase("backing track") || phrase("minus one") || has("karaoke") {
        tags |= TAG_INSTRUMENTAL;
    }
    if has("demo")
        || has("alternate")
        || has("alt")
        || has("outtake")
        || has("rehearsal")
        || has("session")
        || has("sessions")
        || has("take")
        || phrase("early version")
        || phrase("rough mix")
        || phrase("work tape")
        || phrase("home recording")
        || phrase("work in progress")
    {
        tags |= TAG_ALTERNATE;
    }
    if has("sped") || has("slowed") || has("nightcore") || has("daycore") || phrase("speed up") {
        tags |= TAG_SPEED;
    }
    if has("reprise") {
        tags |= TAG_REPRISE;
    }
    if has("acapella") || has("cappella") || phrase("vocals only") || phrase("vocal only") {
        tags |= TAG_ACAPELLA;
    }
    // "Spanish Version", "Orchestral Version"... anything but the ordinary recording.
    if tags == 0 {
        for (i, w) in words.iter().enumerate() {
            if *w == "version" {
                let qualifier = if i > 0 { words[i - 1] } else { "" };
                let benign = qualifier.is_empty()
                    || qualifier.chars().all(|c| c.is_ascii_digit())
                    || BENIGN_VERSION_QUALIFIERS.contains(&qualifier);
                if !benign {
                    tags |= TAG_ALTERNATE;
                }
            }
        }
    }
    tags
}

/// Tags implied by the album: live albums and karaoke / tribute releases.
fn album_tags(album: &ParsedTitle) -> u16 {
    let mut tags = 0u16;
    let full = format!(" {} ", album.full);
    if is_live_album_title(&album.base, &full, album.tags) {
        tags |= TAG_LIVE;
    }
    if [
        " karaoke ",
        " tribute ",
        " in the style of ",
        " made famous ",
        " originally performed ",
    ]
    .iter()
    .any(|p| full.contains(p))
    {
        tags |= TAG_COVER;
    }
    tags
}

/// Narrows the live-album heuristic: "Live at Sin-é" is live, "Live Through This" is not.
fn is_live_album_title(base: &str, full: &str, deco_tags: u16) -> bool {
    if deco_tags & TAG_LIVE != 0 {
        return true;
    }
    if [" unplugged ", " in concert ", " en vivo ", " ao vivo "]
        .iter()
        .any(|p| full.contains(p))
    {
        return true;
    }
    if base == "live" || base.ends_with(" live") {
        return true;
    }
    let mut words = base.split(' ');
    if words.next() != Some("live") {
        return false;
    }
    match words.next() {
        Some("at" | "in" | "from" | "on") => true,
        Some(w) => w.chars().all(|c| c.is_ascii_digit()),
        None => true,
    }
}

fn is_compilation(padded_album: &str) -> bool {
    [
        " greatest hits ",
        " best of ",
        " the essential ",
        " essential ",
        " collection ",
        " anthology ",
        " the very best ",
        " hits ",
        " gold ",
    ]
    .iter()
    .any(|p| padded_album.contains(p))
}

fn is_various(folded_artist: &str) -> bool {
    matches!(
        folded_artist,
        "various artists" | "various" | "va" | "verschiedene interpreten" | "artistes divers"
    )
}

fn split_artists(raw: &str) -> Vec<String> {
    let folded_pieces: Vec<String> = {
        // Split on punctuation separators before folding drops them.
        raw.split([',', ';', '/', '&', '+', '×'])
            .map(fold)
            .filter(|s| !s.is_empty())
            .collect()
    };
    let mut out = Vec::new();
    for piece in folded_pieces {
        let padded = format!(" {piece} ");
        let mut parts = vec![padded];
        for sep in [
            " feat ",
            " ft ",
            " featuring ",
            " with ",
            " x ",
            " vs ",
            " and ",
        ] {
            parts = parts
                .into_iter()
                .flat_map(|p| {
                    p.split(sep)
                        .map(|s| format!(" {} ", s.trim()))
                        .collect::<Vec<_>>()
                })
                .collect();
        }
        for p in parts {
            let name = strip_the(p.trim()).to_string();
            if !name.is_empty() && !out.contains(&name) {
                out.push(name);
            }
        }
    }
    out
}

fn strip_the(s: &str) -> &str {
    s.strip_prefix("the ").unwrap_or(s)
}

// ---- Matching -------------------------------------------------------------------------------

struct MatchQuality {
    isrc: bool,
    album: bool,
    score: i32,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct LocalRank {
    strong: bool,
    lossless: bool,
    score: i32,
    bitrate: u32,
}

/// Duration tolerance: 2.5% of the longer track, between 6 and 10 seconds.
fn duration_tolerance_ms(a: u64, b: u64) -> u64 {
    (a.max(b) / 40).clamp(6_000, 10_000)
}

fn artists_match(target: &Profile, cand: &Profile) -> (bool, bool) {
    if !target.artist_full.is_empty() && target.artist_full == cand.artist_full {
        return (true, true);
    }
    let overlaps = |a: &[String], b: &[String]| {
        a.first().is_some_and(|p| b.contains(p)) || b.first().is_some_and(|p| a.contains(p))
    };
    let matched = overlaps(&target.artists, &cand.artists)
        || overlaps(&target.artists, &cand.album_artists)
        || overlaps(&target.album_artists, &cand.artists);
    (matched, false)
}

fn evaluate(target: &Profile, cand: &Profile) -> Option<MatchQuality> {
    let durations_known = target.duration_ms > 0 && cand.duration_ms > 0;
    let duration_diff = target.duration_ms.abs_diff(cand.duration_ms);
    let title_match = !target.title_key.is_empty() && target.title_key == cand.title_key;
    let (artist_match, artist_exact) = artists_match(target, cand);
    let album_match = target.album_known && cand.album_known && target.album_key == cand.album_key;
    let isrc_match = target.isrc.is_some() && target.isrc == cand.isrc;

    if isrc_match {
        // Same recording code. Guard against garbage tags (one ISRC copied onto a whole album):
        // the title must agree, or the artist and a near-identical duration.
        let duration_sane = !durations_known || duration_diff <= 20_000;
        let identity = title_match || (artist_match && durations_known && duration_diff <= 2_000);
        if !(duration_sane && identity) {
            return None;
        }
    } else {
        if !(title_match && artist_match) {
            return None;
        }
        if target.tags != cand.tags {
            return None;
        }
        if durations_known {
            if duration_diff > duration_tolerance_ms(target.duration_ms, cand.duration_ms) {
                return None;
            }
        } else if !album_match {
            return None;
        }
    }

    let mut score = 0i32;
    if isrc_match {
        score += 300;
    } else if target.isrc.is_some() && cand.isrc.is_some() {
        score -= 10;
    }
    if album_match {
        score += 120;
        // Different masters may differ by a few seconds. Prefer the requested
        // edition over a deluxe copy that's marginally closer in duration.
        if target.album_full == cand.album_full {
            score += 60;
        }
        if target.track_number.is_some()
            && target.track_number == cand.track_number
            && target.disc_number.unwrap_or(1) == cand.disc_number.unwrap_or(1)
        {
            score += 10;
        }
    } else if cand.compilation && !target.compilation {
        score -= 20;
    }
    if title_match && target.title_full == cand.title_full {
        score += 20;
    }
    if artist_match {
        score += if artist_exact { 30 } else { 15 };
    }
    if durations_known {
        score += match duration_diff {
            0..=1_000 => 40,
            1_001..=3_000 => 30,
            _ => 10,
        };
    }
    if target.explicit == cand.explicit {
        score += 5;
    }
    Some(MatchQuality {
        isrc: isrc_match,
        album: album_match,
        score,
    })
}

fn local_file_present(track: &Track) -> bool {
    track
        .stream_uri
        .as_deref()
        .is_some_and(|p| std::path::Path::new(p).is_file())
}

// ---- Text folding ---------------------------------------------------------------------------

/// Lowercase, strip common Latin accents, turn "&" into "and", keep letters and digits of any
/// script, collapse everything else to single spaces. Apostrophes vanish ("Don't" == "Dont").
fn fold(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pending_space = false;
    let push_word = |out: &mut String, s: &str, pending: &mut bool| {
        if *pending && !out.is_empty() {
            out.push(' ');
        }
        *pending = false;
        out.push_str(s);
    };
    for ch in input.chars() {
        if matches!(ch, '\'' | '’' | '‘' | '`' | '´') {
            continue;
        }
        if ch == '&' {
            pending_space = true;
            push_word(&mut out, "and", &mut pending_space);
            pending_space = true;
            continue;
        }
        if ch.is_alphanumeric() {
            let mut buf = String::new();
            for lc in ch.to_lowercase() {
                match fold_accent(lc) {
                    Some(r) => buf.push_str(r),
                    None => buf.push(lc),
                }
            }
            push_word(&mut out, &buf, &mut pending_space);
        } else {
            pending_space = true;
        }
    }
    out
}

fn fold_accent(c: char) -> Option<&'static str> {
    Some(match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => "a",
        'æ' => "ae",
        'ç' | 'ć' | 'č' | 'ĉ' | 'ċ' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => "e",
        'ğ' | 'ĝ' | 'ġ' | 'ģ' => "g",
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'ĭ' | 'į' | 'ı' => "i",
        'ł' | 'ľ' | 'ĺ' | 'ļ' => "l",
        'ñ' | 'ń' | 'ň' | 'ņ' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => "o",
        'œ' => "oe",
        'ř' | 'ŕ' => "r",
        'ś' | 'š' | 'ş' | 'ș' => "s",
        'ß' => "ss",
        'ť' | 'ţ' | 'ț' => "t",
        'þ' => "th",
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' | 'ų' => "u",
        'ý' | 'ÿ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn track(provider: ProviderKind, title: &str, artist: &str, album: &str, secs: u64) -> Track {
        let id = format!("{provider:?}:{title}:{album}:{secs}");
        Track {
            id: id.clone(),
            provider,
            provider_id: id,
            title: title.to_string(),
            artist_name: artist.to_string(),
            artist_id: None,
            album_title: album.to_string(),
            album_id: None,
            album_artist: None,
            track_number: None,
            disc_number: None,
            duration_ms: secs * 1000,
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

    fn deezer(title: &str, artist: &str, album: &str, secs: u64) -> Track {
        track(ProviderKind::Deezer, title, artist, album, secs)
    }

    fn spotify(id: &str, title: &str, artist: &str, album: &str, secs: u64) -> Track {
        let mut t = track(ProviderKind::Spotify, title, artist, album, secs);
        t.id = format!("spotify:track:{id}");
        t.stream_uri = Some(format!("spotify:track:{id}"));
        t
    }

    struct TempLibrary {
        dir: std::path::PathBuf,
        db: Database,
    }

    impl TempLibrary {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("synapse_playback_test_{}", Uuid::new_v4()));
            let db = Database::open(&dir).unwrap();
            Self { dir, db }
        }

        /// Adds a local file (an empty placeholder on disk) and returns its track id.
        fn add(&self, name: &str, mut t: Track, format: &str, kbps: u32) -> String {
            let path = self
                .dir
                .join(format!("{name}.{}", format.to_ascii_lowercase()));
            std::fs::write(&path, b"").unwrap();
            let path_str = path.to_string_lossy().to_string();
            t.provider = ProviderKind::Local;
            t.id = format!("local:track:{name}");
            t.provider_id = t.id.clone();
            t.stream_uri = Some(path_str.clone());
            t.format = Some(format.to_string());
            t.bitrate_kbps = Some(kbps);
            t.album_id = Some(format!("local:album:{}", t.album_title));
            let id = t.id.clone();
            self.db.upsert_local_tracks(&[(t, path_str, 1)]).unwrap();
            id
        }
    }

    impl Drop for TempLibrary {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn title_key_strips_decorations_but_not_inner_hyphens() {
        assert_eq!(title_key("Hallelujah"), "hallelujah");
        assert_eq!(title_key("Hallelujah - 2004 Remaster"), "hallelujah");
        assert_eq!(title_key("Hallelujah (Live at Sin-é)"), "hallelujah");
        assert_eq!(
            title_key("Lover, You Should've Come Over"),
            "lover you shouldve come over"
        );
        assert_eq!(title_key("Re-Make/Re-Model"), "re make re model");
        assert_eq!(title_key("Crazy in Love (feat. Jay-Z)"), "crazy in love");
        assert_eq!(title_key("Crazy in Love feat. Jay-Z"), "crazy in love");
        assert_eq!(title_key("Beyoncé & Me"), "beyonce and me");
        assert_eq!(title_key("(Untitled)"), "untitled");
        assert_eq!(isrc_key("us-sm1-94-01234").as_deref(), Some("USSM19401234"));
        assert_eq!(isrc_key("n/a"), None);
    }

    #[test]
    fn version_tags_separate_studio_from_live_remix_and_edits() {
        assert_eq!(parse_title("Hallelujah").tags, 0);
        assert_eq!(parse_title("Hallelujah - Remastered 2011").tags, 0);
        assert_eq!(parse_title("Song (Album Version)").tags, 0);
        assert_eq!(parse_title("Song (Original Mix)").tags, 0);
        assert_eq!(parse_title("Live Forever").tags, 0);
        assert_ne!(parse_title("Hallelujah (Live)").tags & TAG_LIVE, 0);
        assert_ne!(parse_title("Song - Radio Edit").tags & TAG_EDIT, 0);
        assert_ne!(parse_title("Song (Skrillex Remix)").tags & TAG_REMIX, 0);
        assert_ne!(parse_title("Song (2022 Mix)").tags & TAG_REMIX, 0);
        assert_ne!(parse_title("Song [Karaoke Version]").tags & TAG_COVER, 0);
        assert_ne!(parse_title("Song (Demo)").tags & TAG_ALTERNATE, 0);
        assert_ne!(
            parse_title("Song (Spanish Version)").tags & TAG_ALTERNATE,
            0
        );
        assert_ne!(parse_title("Song (Sped Up)").tags & TAG_SPEED, 0);

        let live_album = |a: &str| album_tags(&parse_title(a)) & TAG_LIVE != 0;
        assert!(live_album("Live at Sin-é (Legacy Edition)"));
        assert!(live_album("MTV Unplugged in New York"));
        assert!(live_album("Grace (Live)"));
        assert!(!live_album("Live Through This"));
        assert!(!live_album("Grace (Legacy Edition)"));
        assert!(!live_album("Alive"));
    }

    #[test]
    fn spotify_match_prefers_grace_studio_take_and_rejects_versions() {
        let target = deezer("Hallelujah", "Jeff Buckley", "Grace", 413);
        let candidates = vec![
            spotify(
                "live",
                "Hallelujah - Live at Sin-é",
                "Jeff Buckley",
                "Live at Sin-é (Legacy Edition)",
                547,
            ),
            spotify("live2", "Hallelujah", "Jeff Buckley", "Live at Sin-é", 411),
            spotify(
                "cover",
                "Hallelujah",
                "Jeff Buckley Tribute Band",
                "Grace",
                413,
            ),
            spotify(
                "karaoke",
                "Hallelujah (Karaoke Version)",
                "Jeff Buckley",
                "Karaoke Hits",
                413,
            ),
            spotify(
                "cohen",
                "Hallelujah",
                "Leonard Cohen",
                "Various Positions",
                279,
            ),
            spotify(
                "best",
                "Hallelujah",
                "Jeff Buckley",
                "So Real: Songs from Jeff Buckley",
                414,
            ),
            spotify("studio", "Hallelujah", "Jeff Buckley", "Grace", 416),
            spotify(
                "alt",
                "Hallelujah - Alternate Take",
                "Jeff Buckley",
                "Grace (Legacy Edition)",
                412,
            ),
        ];
        let best = best_spotify_match(&candidates, &target).expect("studio take should match");
        assert_eq!(best.id, "spotify:track:studio");

        // Without the album, the compilation copy of the same studio recording is acceptable.
        let only_comp = vec![candidates[0].clone(), candidates[5].clone()];
        assert_eq!(
            best_spotify_match(&only_comp, &target).unwrap().id,
            "spotify:track:best"
        );

        // Only wrong versions available: nothing, so playback can fall back honestly.
        let wrong: Vec<Track> = [0usize, 1, 2, 3, 4, 7]
            .iter()
            .map(|&i| candidates[i].clone())
            .collect();
        assert!(best_spotify_match(&wrong, &target).is_none());
    }

    #[test]
    fn original_edition_wins_over_a_closer_duration() {
        let target = deezer("So Real", "Jeff Buckley", "Grace", 279);
        let legacy = spotify(
            "legacy",
            "So Real",
            "Jeff Buckley",
            "Grace (Legacy Edition)",
            279,
        );
        let original = spotify("original", "So Real", "Jeff Buckley", "Grace", 284);
        assert_ne!(resolution_key(&legacy), resolution_key(&target));
        let best = best_spotify_match(&[legacy, original], &target).unwrap();
        assert_eq!(best.id, "spotify:track:original");
    }

    #[test]
    fn duration_tolerance_is_a_few_seconds() {
        let target = deezer("Mojo Pin", "Jeff Buckley", "Grace", 342);
        let within = spotify("a", "Mojo Pin", "Jeff Buckley", "Grace", 349);
        let beyond = spotify("b", "Mojo Pin", "Jeff Buckley", "Grace", 360);
        assert!(best_spotify_match(&[within], &target).is_some());
        assert!(best_spotify_match(&[beyond], &target).is_none());

        // Unknown duration (MusicBrainz) only matches when the album agrees.
        let mut mb = target.clone();
        mb.provider = ProviderKind::Musicbrainz;
        mb.duration_ms = 0;
        let same_album = spotify("c", "Mojo Pin", "Jeff Buckley", "Grace", 342);
        let other_album = spotify("d", "Mojo Pin", "Jeff Buckley", "So Real", 342);
        assert!(best_spotify_match(&[same_album], &mb).is_some());
        assert!(best_spotify_match(&[other_album], &mb).is_none());
    }

    #[test]
    fn isrc_wins_but_guards_against_copied_tags() {
        let mut target = deezer("Last Goodbye", "Jeff Buckley", "Grace", 275);
        target.isrc = Some("USSM19400358".to_string());

        // Matching ISRC with a different artist spelling still resolves.
        let mut by_isrc = spotify("isrc", "Last Goodbye", "ジェフ・バックリィ", "Grace", 276);
        by_isrc.isrc = Some("US-SM1-94-00358".to_string());
        let plain = spotify("plain", "Last Goodbye", "Jeff Buckley", "So Real", 275);
        assert_eq!(
            best_spotify_match(&[plain.clone(), by_isrc], &target)
                .unwrap()
                .id,
            "spotify:track:isrc"
        );

        // An ISRC copied onto another song of the album is not trusted.
        let mut wrong_song = spotify("wrong", "Lilac Wine", "Jeff Buckley", "Grace", 272);
        wrong_song.isrc = target.isrc.clone();
        assert!(best_spotify_match(&[wrong_song], &target).is_none());
    }

    #[test]
    fn local_match_ranks_lossless_and_skips_missing_files() {
        let lib = TempLibrary::new();
        let target = deezer("Grace", "Jeff Buckley", "Grace", 322);

        let mp3 = lib.add(
            "grace_mp3",
            deezer("Grace", "Jeff Buckley", "Grace", 322),
            "MP3",
            320,
        );
        let flac = lib.add(
            "grace_flac",
            deezer(
                "Grace (2004 Remaster)",
                "Jeff Buckley",
                "Grace (Legacy Edition)",
                323,
            ),
            "FLAC",
            1_000,
        );
        lib.add(
            "grace_live",
            deezer("Grace (Live)", "Jeff Buckley", "Mystery White Boy", 330),
            "FLAC",
            1_000,
        );
        lib.add(
            "eternal",
            deezer("Eternal Life", "Jeff Buckley", "Grace", 292),
            "FLAC",
            1_000,
        );

        let best = best_local_match(&lib.db, &target).expect("local match");
        assert_eq!(best.id, flac);
        assert!(local_first("auto", &best));

        // FLAC deleted from disk: the MP3 is next, and under "auto" Spotify goes first.
        std::fs::remove_file(best.stream_uri.as_deref().unwrap()).unwrap();
        let fallback = best_local_match(&lib.db, &target).expect("mp3 fallback");
        assert_eq!(fallback.id, mp3);
        assert!(!local_first("auto", &fallback));
        assert!(local_first("local", &fallback));
        assert!(!local_first("spotify", &best));

        // Different song or only a live copy: no match.
        assert!(best_local_match(
            &lib.db,
            &deezer("Dream Brother", "Jeff Buckley", "Grace", 326)
        )
        .is_none());
        assert!(best_local_match(&lib.db, &deezer("Grace", "Wire", "Pink Flag", 120)).is_none());
    }

    #[test]
    fn local_lookup_uses_isrc_even_when_titles_differ() {
        let lib = TempLibrary::new();
        let mut local = deezer("Hallelujah [Remastered]", "Buckley, Jeff", "Grace", 414);
        local.isrc = Some("USSM19400353".to_string());
        let id = lib.add("hallelujah", local, "FLAC", 900);

        let mut target = deezer("Hallelujah", "Jeff Buckley", "Grace", 413);
        target.isrc = Some("USSM19400353".to_string());
        assert_eq!(best_local_match(&lib.db, &target).unwrap().id, id);

        let candidates =
            lib.db
                .find_local_match_candidates("no such title", Some("USSM19400353"), 10);
        assert_eq!(candidates.len(), 1);
    }

    #[test]
    fn match_keys_are_backfilled_for_existing_rows() {
        let lib = TempLibrary::new();
        lib.add(
            "song",
            deezer("So Real", "Jeff Buckley", "Grace", 283),
            "FLAC",
            900,
        );
        // Simulate a library written before the key columns and a reopen of the database.
        {
            let raw = rusqlite::Connection::open(lib.dir.join("synapse.db")).unwrap();
            raw.execute(
                "UPDATE local_tracks SET title_key = NULL, isrc_key = NULL",
                [],
            )
            .unwrap();
        }
        assert!(lib
            .db
            .find_local_match_candidates("so real", None, 10)
            .is_empty());
        let reopened = Database::open(&lib.dir).unwrap();
        assert_eq!(
            reopened
                .find_local_match_candidates("so real", None, 10)
                .len(),
            1
        );
    }

    #[test]
    fn resolution_key_is_stable_and_version_specific() {
        let studio = deezer("Hallelujah", "Jeff Buckley", "Grace", 413);
        let mut same = studio.clone();
        same.provider = ProviderKind::Musicbrainz;
        same.duration_ms = 414_000;
        same.title = "Hallelujah".into();
        same.artist_name = "JEFF BUCKLEY".into();
        let live = deezer("Hallelujah (Live)", "Jeff Buckley", "Grace", 413);
        let comp = deezer("Hallelujah", "Jeff Buckley", "So Real", 413);

        let key = resolution_key(&studio);
        assert!(key.starts_with(&format!("playback:resolve:v{RESOLUTION_KEY_VERSION}:")));
        assert_eq!(key, resolution_key(&same));
        assert_ne!(key, resolution_key(&live));
        assert_ne!(key, resolution_key(&comp));
    }

    #[test]
    fn lossless_detection() {
        let mut t = deezer("x", "y", "z", 1);
        for (format, kbps, expected) in [
            ("FLAC", 900, true),
            ("wav", 1411, true),
            ("M4A", 1_000, true),
            ("M4A", 256, false),
            ("MP3", 320, false),
            ("OGG", 500, false),
        ] {
            t.format = Some(format.into());
            t.bitrate_kbps = Some(kbps);
            assert_eq!(is_lossless(&t), expected, "{format} @ {kbps}");
        }
    }
}
