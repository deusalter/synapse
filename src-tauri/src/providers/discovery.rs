use crate::db::Database;
use crate::models::{
    AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, DiscoverPayload, EditorialShelf,
    Playlist, ProviderKind, ReleaseType, SearchResults, Track,
};
use crate::providers::local;
use crate::providers::netease::NeteaseClient;
use crate::providers::spotify::SpotifyManager;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

pub const SYNAPSE_USER_AGENT: &str = "SYNAPSE/0.1.0 (https://synapse.local)";

const TTL_DISCOVER_HOME_SECS: i64 = 6 * 3600; // 6 hours
const TTL_SEARCH_SECS: i64 = 15 * 60; // 15 minutes
pub(crate) const TTL_ALBUM_DETAIL_SECS: i64 = 12 * 3600; // 12 hours
pub(crate) const TTL_ARTIST_DETAIL_SECS: i64 = 12 * 3600; // 12 hours
const TTL_PUBLIC_ART_SECS: i64 = 7 * 24 * 3600; // 7 days

const SEARCH_REMOTE_TIMEOUT: Duration = Duration::from_millis(4500);
const SEARCH_FALLBACK_TIMEOUT: Duration = Duration::from_secs(4);
const DEEZER_REQUEST_TIMEOUT: Duration = Duration::from_millis(3500);
const DEEZER_MORE_BY_ARTIST_TIMEOUT: Duration = Duration::from_millis(1200);
const ITUNES_ARTWORK_FALLBACK_TIMEOUT: Duration = Duration::from_millis(1500);

pub fn build_http_client() -> reqwest::Client {
    http_client_builder()
        .user_agent(SYNAPSE_USER_AGENT)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

pub(super) fn http_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(4))
        .tcp_nodelay(true)
        .pool_max_idle_per_host(12)
        .pool_idle_timeout(Duration::from_secs(90))
        .gzip(true)
}

/// Strict 1 req/sec rate limiter for MusicBrainz & Cover Art Archive APIs.
pub struct MusicBrainzLimiter {
    last_request: AsyncMutex<Instant>,
}

impl MusicBrainzLimiter {
    pub fn new() -> Self {
        // Initialize 2 seconds in the past so the first request proceeds immediately
        let initial = Instant::now()
            .checked_sub(Duration::from_secs(2))
            .unwrap_or_else(Instant::now);
        Self {
            last_request: AsyncMutex::new(initial),
        }
    }

    pub async fn acquire(&self) {
        let mut last = self.last_request.lock().await;
        let elapsed = last.elapsed();
        let min_gap = Duration::from_millis(1100);
        if elapsed < min_gap {
            tokio::time::sleep(min_gap - elapsed).await;
        }
        *last = Instant::now();
    }
}

impl Default for MusicBrainzLimiter {
    fn default() -> Self {
        Self::new()
    }
}

// ---- Editorial Shelf Curations (Cached 6 hours) ----

struct ShelfDefinition {
    id: &'static str,
    code: &'static str,
    title: &'static str,
    subtitle: &'static str,
    queries: &'static [&'static str],
}

const EDITORIAL_SHELVES: &[ShelfDefinition] = &[
    ShelfDefinition {
        id: "shelf-idm",
        code: "ARC-01",
        title: "IDM / ELECTRONIC ARCHITECTURE",
        subtitle: "Algorithmic percussion, modular synthesis, and post-club spatial studies",
        queries: &[
            "Aphex Twin Selected Ambient Works",
            "Autechre Tri Repetae",
            "Boards of Canada Music Has the Right to Children",
            "Oneohtrix Point Never Replica",
            "Four Tet Rounds",
            "Burial Untrue",
            "Floating Points Crush",
            "Arca Kick",
        ],
    },
    ShelfDefinition {
        id: "shelf-ambient",
        code: "ARC-02",
        title: "AMBIENT & TEXTURAL WORKS",
        subtitle: "Generative tape loops, electroacoustic drift, and deep-listening monographs",
        queries: &[
            "Brian Eno Ambient 1",
            "Tim Hecker Virgins",
            "Ryuichi Sakamoto async",
            "Hiroshi Yoshimura Green",
            "Stars of the Lid Tired Sounds",
            "Grouper Dragging a Dead Deer",
            "Midori Takada Through the Looking Glass",
            "William Basinski Disintegration Loops",
        ],
    },
    ShelfDefinition {
        id: "shelf-modern",
        code: "ARC-03",
        title: "CONTEMPORARY CLASSICAL & JAZZ",
        subtitle: "Avant-chamber ensembles, spiritual brass, and kinetic post-bop monographs",
        queries: &[
            "Nils Frahm Spaces",
            "Floating Points Promises Pharoah Sanders",
            "Kamasi Washington Heaven and Earth",
            "Nala Sinephro Space 1.8",
            "Max Richter Sleep",
            "GoGo Penguin v2.0",
            "Johann Johannsson Orphee",
            "BADBADNOTGOOD Talk Memory",
        ],
    },
];

#[derive(Clone, Serialize, Deserialize)]
struct CachedDiscoverRemote {
    featured_albums: Vec<AlbumSummary>,
    chart_albums: Vec<AlbumSummary>,
    chart_tracks: Vec<Track>,
    editorial_shelves: Vec<EditorialShelf>,
}

/// Fetches the album-first Discover Home payload: User's saved Spotify/library albums, Deezer charts,
/// 3 curated Editorial Shelves (6h SQLite cache), and fresh local library albums.
pub async fn discover_home(
    http: &reqwest::Client,
    db: &Database,
    spotify: &SpotifyManager,
) -> Result<DiscoverPayload, String> {
    discover_home_with_db_arc(http, db, None, spotify).await
}

pub(crate) async fn discover_home_with_db_arc(
    http: &reqwest::Client,
    db: &Database,
    db_arc: Option<Arc<Database>>,
    _spotify: &SpotifyManager,
) -> Result<DiscoverPayload, String> {
    let cache_key = "discover:home:v1";

    let mut remote = if let Some(cached) = db.get_cached_json(cache_key) {
        serde_json::from_str::<CachedDiscoverRemote>(&cached).ok()
    } else {
        None
    };

    if remote.is_none() {
        let (chart_albums_res, chart_tracks_res, shelf0, shelf1, shelf2) = tokio::join!(
            fetch_deezer_chart_albums(http, 24),
            fetch_deezer_chart_tracks(http, 24),
            build_editorial_shelf(http, &EDITORIAL_SHELVES[0]),
            build_editorial_shelf(http, &EDITORIAL_SHELVES[1]),
            build_editorial_shelf(http, &EDITORIAL_SHELVES[2]),
        );

        let mut chart_albums = chart_albums_res.unwrap_or_default();
        let mut chart_tracks = chart_tracks_res.unwrap_or_default();

        // iTunes fallback if Deezer chart is unreachable
        if chart_albums.is_empty() {
            chart_albums = itunes_search_albums(http, "electronic ambient jazz", 16)
                .await
                .unwrap_or_default();
        }
        if chart_tracks.is_empty() {
            chart_tracks = itunes_search_tracks(http, "electronic ambient", 16)
                .await
                .unwrap_or_default();
        }

        let editorial_shelves: Vec<EditorialShelf> = [shelf0, shelf1, shelf2]
            .into_iter()
            .filter(|s| !s.albums.is_empty())
            .collect();

        // Build curated featured albums showcase: top picks from editorial shelves + top chart albums
        let mut featured_albums: Vec<AlbumSummary> = Vec::new();
        let mut seen = HashSet::new();
        for shelf in &editorial_shelves {
            for alb in shelf.albums.iter().take(2) {
                if seen.insert(alb.id.clone()) {
                    featured_albums.push(alb.clone());
                }
            }
        }
        for alb in chart_albums.iter().take(6) {
            if seen.insert(alb.id.clone()) && featured_albums.len() < 10 {
                featured_albums.push(alb.clone());
            }
        }

        let built = CachedDiscoverRemote {
            featured_albums,
            chart_albums,
            chart_tracks,
            editorial_shelves,
        };

        if !built.chart_albums.is_empty() || !built.editorial_shelves.is_empty() {
            if let Some(db_bg) = db_arc {
                let to_persist = built.clone();
                let key = cache_key.to_string();
                tokio::task::spawn_blocking(move || {
                    if let Ok(raw) = serde_json::to_string(&to_persist) {
                        db_bg.set_cached_json(&key, &raw, TTL_DISCOVER_HOME_SECS);
                    }
                });
            } else if let Ok(raw) = serde_json::to_string(&built) {
                db.set_cached_json(cache_key, &raw, TTL_DISCOVER_HOME_SECS);
            }
        }
        remote = Some(built);
    }

    let mut payload_remote = remote.unwrap_or(CachedDiscoverRemote {
        featured_albums: Vec::new(),
        chart_albums: Vec::new(),
        chart_tracks: Vec::new(),
        editorial_shelves: Vec::new(),
    });

    // Hydrate saved/favorite flags in a single batch from SQLite, then exclude albums already in the user's Library
    // so Discover always focuses on NEW music rather than repeating saved library records.
    let saved_albums = db.get_saved_albums();
    let saved_ids: HashSet<String> = saved_albums.iter().map(|a| a.id.clone()).collect();
    let fav_ids = db.favorite_track_id_set();
    hydrate_albums_with_set(&saved_ids, &mut payload_remote.featured_albums);
    hydrate_albums_with_set(&saved_ids, &mut payload_remote.chart_albums);
    hydrate_tracks_with_set(&fav_ids, &mut payload_remote.chart_tracks);
    for shelf in &mut payload_remote.editorial_shelves {
        hydrate_albums_with_set(&saved_ids, &mut shelf.albums);
    }

    let saved_keys: HashSet<String> = saved_albums
        .iter()
        .map(|a| {
            format!(
                "{}|{}",
                a.artist_name.trim().to_ascii_lowercase(),
                a.title.trim().to_ascii_lowercase()
            )
        })
        .collect();

    let is_already_in_library = |alb: &AlbumSummary| -> bool {
        if alb.is_saved || saved_ids.contains(&alb.id) {
            return true;
        }
        let key = format!(
            "{}|{}",
            alb.artist_name.trim().to_ascii_lowercase(),
            alb.title.trim().to_ascii_lowercase()
        );
        saved_keys.contains(&key)
    };

    let filter_new = |list: Vec<AlbumSummary>| -> Vec<AlbumSummary> {
        let filtered: Vec<AlbumSummary> = list
            .iter()
            .filter(|a| !is_already_in_library(a))
            .cloned()
            .collect();
        if filtered.is_empty() { list } else { filtered }
    };

    let featured_albums = filter_new(payload_remote.featured_albums);
    let chart_albums = filter_new(payload_remote.chart_albums);
    let editorial_shelves: Vec<EditorialShelf> = payload_remote
        .editorial_shelves
        .into_iter()
        .map(|mut s| {
            s.albums = filter_new(s.albums);
            s
        })
        .collect();

    Ok(DiscoverPayload {
        featured_albums,
        chart_albums,
        chart_tracks: payload_remote.chart_tracks,
        editorial_shelves,
        recent_local_albums: Vec::new(),
    })
}

async fn build_editorial_shelf(http: &reqwest::Client, def: &ShelfDefinition) -> EditorialShelf {
    let mut albums = Vec::new();
    let mut seen = HashSet::new();

    // Run up to 8 targeted searches concurrently in two small waves to respect Deezer rate limits
    for chunk in def.queries.chunks(4) {
        let f0 = search_top_album_for_shelf(http, chunk.first().copied());
        let f1 = search_top_album_for_shelf(http, chunk.get(1).copied());
        let f2 = search_top_album_for_shelf(http, chunk.get(2).copied());
        let f3 = search_top_album_for_shelf(http, chunk.get(3).copied());
        let (r0, r1, r2, r3) = tokio::join!(f0, f1, f2, f3);
        for maybe_alb in [r0, r1, r2, r3].into_iter().flatten() {
            if seen.insert(maybe_alb.id.clone()) {
                albums.push(maybe_alb);
            }
        }
    }

    EditorialShelf {
        id: def.id.to_string(),
        code: def.code.to_string(),
        title: def.title.to_string(),
        subtitle: def.subtitle.to_string(),
        albums,
    }
}

async fn search_top_album_for_shelf(
    http: &reqwest::Client,
    query: Option<&str>,
) -> Option<AlbumSummary> {
    let q = query?;
    if let Ok(mut list) = deezer_search_albums(http, q, 2).await {
        if let Some(alb) = list.drain(..).next() {
            return Some(alb);
        }
    }
    itunes_search_albums(http, q, 1)
        .await
        .ok()
        .and_then(|mut v| v.drain(..).next())
}

/// Album-first multilingual catalog search across Spotify (native Pathfinder), Deezer, Local Library,
/// optional NetEase, and iTunes fallback.
pub async fn search(
    http: &reqwest::Client,
    db: &Database,
    netease: &NeteaseClient,
    spotify: &SpotifyManager,
    query: &str,
    provider_filter: Option<&str>,
) -> Result<SearchResults, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(SearchResults {
            query: String::new(),
            albums: Vec::new(),
            artists: Vec::new(),
            tracks: Vec::new(),
            playlists: Vec::new(),
        });
    }

    let filter = provider_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "all".to_string());

    // Local-only shortcut
    if filter == "local" {
        let (mut albums, mut tracks) = db.search_local(trimmed);
        hydrate_albums(db, &mut albums);
        hydrate_tracks(db, &mut tracks);
        return Ok(SearchResults {
            query: trimmed.to_string(),
            albums,
            artists: Vec::new(),
            tracks,
            playlists: Vec::new(),
        });
    }

    // Spotify-only mode via native Pathfinder
    if filter == "spotify" {
        if !spotify.is_connected_fast() {
            return Ok(empty_search(trimmed));
        }
        let mut results = tokio::time::timeout(
            SEARCH_REMOTE_TIMEOUT,
            spotify.pathfinder_search(trimmed, 20),
        )
        .await
        .map_err(|_| "Spotify search timed out".to_string())??;
        hydrate_albums(db, &mut results.albums);
        hydrate_tracks(db, &mut results.tracks);
        return Ok(results);
    }

    // NetEase-only mode
    if filter == "netease" {
        let (ne_albums_res, ne_songs_res) = tokio::join!(
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, netease.search_albums(trimmed, 20)),
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, netease.search_songs(trimmed, 30)),
        );
        let mut albums = ne_albums_res.ok().and_then(Result::ok).unwrap_or_default();
        let mut tracks = ne_songs_res.ok().and_then(Result::ok).unwrap_or_default();
        hydrate_albums(db, &mut albums);
        hydrate_tracks(db, &mut tracks);
        return Ok(SearchResults {
            query: trimmed.to_string(),
            albums,
            artists: Vec::new(),
            tracks,
            playlists: Vec::new(),
        });
    }

    let spotify_connected = spotify.is_connected_fast();
    let should_query_spotify = spotify_connected && filter == "all";
    let (ne_connected, _) = netease.status();
    let should_query_netease = filter == "all" && (ne_connected || contains_cjk(trimmed));

    let spotify_fut = async {
        if should_query_spotify {
            tokio::time::timeout(
                SEARCH_REMOTE_TIMEOUT,
                spotify.pathfinder_search(trimmed, 20),
            )
            .await
            .ok()
            .and_then(Result::ok)
        } else {
            None
        }
    };

    let deezer_fut = async {
        let remote_cache_key = format!("search:deezer:v1:{}", trimmed.to_lowercase());
        if let Some(cached) = db.get_cached_json(&remote_cache_key) {
            return serde_json::from_str::<SearchResults>(&cached)
                .unwrap_or_else(|_| empty_search(trimmed));
        }

        let (dz_albums, dz_artists, dz_tracks, dz_playlists) = tokio::join!(
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, deezer_search_albums(http, trimmed, 24)),
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, deezer_search_artists(http, trimmed, 16)),
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, deezer_search_tracks(http, trimmed, 30)),
            tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, deezer_search_playlists(http, trimmed, 12)),
        );

        let mut albums = dz_albums.ok().and_then(Result::ok).unwrap_or_default();
        let artists = dz_artists.ok().and_then(Result::ok).unwrap_or_default();
        let mut tracks = dz_tracks.ok().and_then(Result::ok).unwrap_or_default();
        let playlists = dz_playlists.ok().and_then(Result::ok).unwrap_or_default();

        // iTunes Search API fallback when Deezer returns nothing
        if albums.is_empty() && tracks.is_empty() {
            let (it_albums, it_tracks) = tokio::join!(
                tokio::time::timeout(SEARCH_FALLBACK_TIMEOUT, itunes_search_albums(http, trimmed, 18)),
                tokio::time::timeout(SEARCH_FALLBACK_TIMEOUT, itunes_search_tracks(http, trimmed, 24)),
            );
            albums = it_albums.ok().and_then(Result::ok).unwrap_or_default();
            tracks = it_tracks.ok().and_then(Result::ok).unwrap_or_default();
        }

        let built = SearchResults {
            query: trimmed.to_string(),
            albums,
            artists,
            tracks,
            playlists,
        };
        if !built.albums.is_empty() || !built.tracks.is_empty() || !built.artists.is_empty() {
            if let Ok(raw) = serde_json::to_string(&built) {
                db.set_cached_json(&remote_cache_key, &raw, TTL_SEARCH_SECS);
            }
        }
        built
    };

    let netease_fut = async {
        if should_query_netease {
            let (ne_albums, ne_tracks) = tokio::join!(
                tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, netease.search_albums(trimmed, 8)),
                tokio::time::timeout(SEARCH_REMOTE_TIMEOUT, netease.search_songs(trimmed, 10)),
            );
            (
                ne_albums.ok().and_then(Result::ok).unwrap_or_default(),
                ne_tracks.ok().and_then(Result::ok).unwrap_or_default(),
            )
        } else {
            (Vec::new(), Vec::new())
        }
    };

    let (spotify_results, deezer_results, (ne_albums, ne_tracks)) =
        tokio::join!(spotify_fut, deezer_fut, netease_fut);

    let mut combined = empty_search(trimmed);

    // Put Spotify's full-length 320kbps results FIRST when connected
    if let Some(sp) = spotify_results {
        merge_albums(&mut combined.albums, sp.albums);
        merge_artists(&mut combined.artists, sp.artists);
        merge_tracks(&mut combined.tracks, sp.tracks);
        merge_playlists(&mut combined.playlists, sp.playlists);
    }

    // Merge local library matches when filter == "all"
    if filter == "all" {
        let (local_albums, local_tracks) = db.search_local(trimmed);
        merge_albums(&mut combined.albums, local_albums);
        merge_tracks(&mut combined.tracks, local_tracks);
    }

    // Merge Deezer/iTunes results
    merge_albums(&mut combined.albums, deezer_results.albums);
    merge_artists(&mut combined.artists, deezer_results.artists);
    merge_tracks(&mut combined.tracks, deezer_results.tracks);
    merge_playlists(&mut combined.playlists, deezer_results.playlists);

    // Merge optional NetEase results
    if !ne_albums.is_empty() {
        merge_albums(&mut combined.albums, ne_albums);
    }
    if !ne_tracks.is_empty() {
        merge_tracks(&mut combined.tracks, ne_tracks);
    }

    hydrate_albums(db, &mut combined.albums);
    hydrate_tracks(db, &mut combined.tracks);

    Ok(combined)
}

/// Fetches remote album detail across NetEase, Spotify, iTunes, or Deezer without touching
/// RAM or SQLite caches (orchestrated by `ProviderHub`).
pub(crate) async fn fetch_album_detail_remote(
    http: &reqwest::Client,
    netease: &NeteaseClient,
    spotify: &SpotifyManager,
    album_id: &str,
) -> Result<AlbumDetail, String> {
    // NetEase albums
    if album_id.starts_with("netease:album:") {
        return netease.get_album(album_id).await;
    }

    // Spotify albums (native librespot metadata)
    if album_id.starts_with("spotify:album:") {
        return spotify.get_album_via_librespot(album_id).await;
    }

    // iTunes fallback albums
    if let Some(itunes_id) = album_id.strip_prefix("itunes:album:") {
        return itunes_get_album_detail(http, itunes_id).await;
    }

    // Deezer albums (default for `deezer:album:<id>` or bare numeric id)
    let dz_id = album_id
        .strip_prefix("deezer:album:")
        .unwrap_or(album_id)
        .trim();
    fetch_deezer_album_detail(http, dz_id).await
}

/// Resolves complete album metadata, tracklist, and `more_by_artist` across all providers.
pub async fn get_album_detail(
    http: &reqwest::Client,
    db: &Database,
    netease: &NeteaseClient,
    spotify: &SpotifyManager,
    _mb_limiter: &MusicBrainzLimiter,
    album_id: &str,
) -> Result<AlbumDetail, String> {
    // 1. Local library albums (always live from SQLite)
    if album_id.starts_with("local:album:") {
        return local::get_local_album_detail(db, album_id);
    }

    let cache_key = format!("album:detail:v1:{album_id}");
    if let Some(cached) = db.get_cached_json(&cache_key) {
        if let Ok(mut detail) = serde_json::from_str::<AlbumDetail>(&cached) {
            hydrate_album_detail(db, &mut detail);
            return Ok(detail);
        }
    }

    let mut detail = fetch_album_detail_remote(http, netease, spotify, album_id).await?;
    if let Ok(raw) = serde_json::to_string(&detail) {
        db.set_cached_json(&cache_key, &raw, TTL_ALBUM_DETAIL_SECS);
    }
    hydrate_album_detail(db, &mut detail);
    Ok(detail)
}

/// Fetches remote artist detail from Spotify (native `librespot`) or Deezer without touching
/// RAM or SQLite caches (orchestrated by `ProviderHub`).
pub(crate) async fn fetch_artist_detail_remote(
    http: &reqwest::Client,
    spotify: &SpotifyManager,
    artist_id: &str,
) -> Result<ArtistDetail, String> {
    if artist_id.starts_with("spotify:artist:") {
        return spotify.get_artist_via_librespot(artist_id).await;
    }

    let dz_id = artist_id
        .strip_prefix("deezer:artist:")
        .unwrap_or(artist_id)
        .trim();

    let artist_url = format!("https://api.deezer.com/artist/{dz_id}");
    let albums_url = format!("https://api.deezer.com/artist/{dz_id}/albums?limit=100");
    let top_url = format!("https://api.deezer.com/artist/{dz_id}/top?limit=10");
    let related_url = format!("https://api.deezer.com/artist/{dz_id}/related?limit=10");

    let (artist_res, albums_res, top_res, related_res) = tokio::join!(
        fetch_deezer_json(http, &artist_url),
        fetch_deezer_json(http, &albums_url),
        fetch_deezer_json(http, &top_url),
        fetch_deezer_json(http, &related_url),
    );

    let artist_val = artist_res?;
    let summary = parse_deezer_artist(&artist_val)
        .ok_or_else(|| format!("Deezer artist not found: {artist_id}"))?;

    let mut albums = Vec::new();
    let mut eps_and_singles = Vec::new();
    let mut compilations = Vec::new();

    if let Ok(albums_val) = albums_res {
        if let Some(arr) = albums_val.get("data").and_then(Value::as_array) {
            for item in arr {
                if let Some(mut alb) = parse_deezer_album_summary(item, Some(&summary.name), Some(&summary.id)) {
                    if alb.artist_name.is_empty() || alb.artist_name == "Unknown Artist" {
                        alb.artist_name = summary.name.clone();
                    }
                    match alb.release_type {
                        ReleaseType::Album => albums.push(alb),
                        ReleaseType::Ep | ReleaseType::Single => eps_and_singles.push(alb),
                        ReleaseType::Compilation | ReleaseType::Live | ReleaseType::Other => {
                            compilations.push(alb)
                        }
                    }
                }
            }
        }
    }

    // Sort discography sections newest-first
    let sort_newest = |list: &mut Vec<AlbumSummary>| {
        list.sort_by(|a, b| {
            b.release_date
                .as_deref()
                .unwrap_or("")
                .cmp(a.release_date.as_deref().unwrap_or(""))
        });
    };
    sort_newest(&mut albums);
    sort_newest(&mut eps_and_singles);
    sort_newest(&mut compilations);

    let top_tracks: Vec<Track> = top_res
        .ok()
        .and_then(|v| v.get("data").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(parse_deezer_track)
        .collect();

    let related_artists: Vec<ArtistSummary> = related_res
        .ok()
        .and_then(|v| v.get("data").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(parse_deezer_artist)
        .collect();

    Ok(ArtistDetail {
        summary,
        bio: None,
        albums,
        eps_and_singles,
        compilations,
        top_tracks,
        related_artists,
    })
}

/// Fetches artist biography/stats, split discography (`albums`, `eps_and_singles`, `compilations`),
/// top tracks, and related artists from Spotify (native `librespot`) or Deezer.
pub async fn get_artist_detail(
    http: &reqwest::Client,
    db: &Database,
    spotify: &SpotifyManager,
    artist_id: &str,
) -> Result<ArtistDetail, String> {
    let cache_key = format!("artist:detail:v1:{artist_id}");
    if let Some(cached) = db.get_cached_json(&cache_key) {
        if let Ok(mut detail) = serde_json::from_str::<ArtistDetail>(&cached) {
            hydrate_artist_detail(db, &mut detail);
            return Ok(detail);
        }
    }

    let mut detail = fetch_artist_detail_remote(http, spotify, artist_id).await?;
    if let Ok(raw) = serde_json::to_string(&detail) {
        db.set_cached_json(&cache_key, &raw, TTL_ARTIST_DETAIL_SECS);
    }

    hydrate_artist_detail(db, &mut detail);
    Ok(detail)
}

/// Resolves a public HTTPS album artwork URL for local tracks (used by Discord Rich Presence).
pub async fn resolve_public_artwork_url(
    http: &reqwest::Client,
    db: &Database,
    artist: &str,
    album: &str,
) -> Option<String> {
    let a = artist.trim();
    let al = album.trim();
    if a.is_empty() && al.is_empty() {
        return None;
    }

    let cache_key = format!("pubart:v1:{}|{}", a.to_lowercase(), al.to_lowercase());
    if let Some(cached) = db.get_cached_json(&cache_key) {
        return if cached == "NONE" { None } else { Some(cached) };
    }

    let query = format!("{a} {al}");
    let mut resolved: Option<String> = None;

    // 1. Try Deezer first
    if let Ok(albums) = deezer_search_albums(http, &query, 3).await {
        resolved = albums.into_iter().find_map(|x| x.artwork_url);
    }

    // 2. Fallback to iTunes Search API
    if resolved.is_none() {
        if let Ok(albums) = itunes_search_albums(http, &query, 2).await {
            resolved = albums.into_iter().find_map(|x| x.artwork_url);
        }
    }

    if let Some(ref url) = resolved {
        db.set_cached_json(&cache_key, url, TTL_PUBLIC_ART_SECS);
    } else {
        db.set_cached_json(&cache_key, "NONE", 24 * 3600);
    }

    resolved
}

// ---- Deezer API Internals ----

async fn fetch_deezer_json(http: &reqwest::Client, url: &str) -> Result<Value, String> {
    let resp = http
        .get(url)
        .timeout(DEEZER_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Deezer HTTP request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Deezer returned HTTP {}", resp.status()));
    }

    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Deezer JSON parse error: {e}"))?;

    if let Some(err_obj) = val.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Unknown Deezer API error");
        return Err(format!("Deezer API error: {msg}"));
    }

    Ok(val)
}

/// Deezer signs preview links for ~15 minutes; this fetches a fresh one for a track id.
pub async fn fresh_deezer_preview_url(http: &reqwest::Client, track_id: &str) -> Option<String> {
    if track_id.is_empty() || !track_id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let val = fetch_deezer_json(http, &format!("https://api.deezer.com/track/{track_id}"))
        .await
        .ok()?;
    val.get("preview")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty())
        .map(str::to_string)
}

async fn fetch_deezer_chart_albums(
    http: &reqwest::Client,
    limit: usize,
) -> Result<Vec<AlbumSummary>, String> {
    let url = format!("https://api.deezer.com/chart/0/albums?limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items
        .iter()
        .filter_map(|v| parse_deezer_album_summary(v, None, None))
        .collect())
}

async fn fetch_deezer_chart_tracks(
    http: &reqwest::Client,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let url = format!("https://api.deezer.com/chart/0/tracks?limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items.iter().filter_map(parse_deezer_track).collect())
}

async fn deezer_search_albums(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<AlbumSummary>, String> {
    let q = urlencoding::encode(query);
    let url = format!("https://api.deezer.com/search/album?q={q}&limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items
        .iter()
        .filter_map(|v| parse_deezer_album_summary(v, None, None))
        .collect())
}

async fn deezer_search_artists(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<ArtistSummary>, String> {
    let q = urlencoding::encode(query);
    let url = format!("https://api.deezer.com/search/artist?q={q}&limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items.iter().filter_map(parse_deezer_artist).collect())
}

async fn deezer_search_tracks(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let q = urlencoding::encode(query);
    let url = format!("https://api.deezer.com/search/track?q={q}&limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items.iter().filter_map(parse_deezer_track).collect())
}

async fn deezer_search_playlists(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<Playlist>, String> {
    let q = urlencoding::encode(query);
    let url = format!("https://api.deezer.com/search/playlist?q={q}&limit={limit}");
    let val = fetch_deezer_json(http, &url).await?;
    let items = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(items.iter().filter_map(parse_deezer_playlist).collect())
}

async fn fetch_deezer_album_detail(
    http: &reqwest::Client,
    dz_id: &str,
) -> Result<AlbumDetail, String> {
    let album_val = fetch_deezer_json(http, &format!("https://api.deezer.com/album/{dz_id}")).await?;

    let mut summary = parse_deezer_album_summary(&album_val, None, None)
        .ok_or_else(|| format!("Failed to parse Deezer album {dz_id}"))?;

    // Extract genre & label from full album response
    if summary.genre.is_none() {
        summary.genre = album_val
            .pointer("/genres/data/0/name")
            .and_then(Value::as_str)
            .map(String::from);
    }
    if summary.label.is_none() {
        summary.label = album_val
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from);
    }

    let upc = album_val
        .get("upc")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let duration_secs = album_val.get("duration").and_then(Value::as_u64).unwrap_or(0);

    let raw_tracks = album_val
        .pointer("/tracks/data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut tracks: Vec<Track> = raw_tracks
        .iter()
        .enumerate()
        .filter_map(|(i, t)| {
            let mut parsed = parse_deezer_track(t)?;
            if parsed.track_number.is_none() {
                parsed.track_number = Some((i + 1) as u32);
            }
            if parsed.disc_number.is_none() {
                parsed.disc_number = Some(1);
            }
            if parsed.album_id.is_none() {
                parsed.album_id = Some(summary.id.clone());
            }
            if parsed.album_title.is_empty() {
                parsed.album_title = summary.title.clone();
            }
            parsed.album_artist = Some(summary.artist_name.clone());
            if parsed.artwork_url.is_none() {
                parsed.artwork_url = summary.artwork_url.clone();
                parsed.public_artwork_url = summary.artwork_url.clone();
            }
            if parsed.release_year.is_none() {
                parsed.release_year = summary.release_year;
            }
            Some(parsed)
        })
        .collect();

    tracks.sort_by_key(|t| (t.disc_number.unwrap_or(1), t.track_number.unwrap_or(u32::MAX)));

    let total_duration_ms = if duration_secs > 0 {
        duration_secs * 1000
    } else {
        tracks.iter().map(|t| t.duration_ms).sum()
    };

    // Fetch `more_by_artist` with a strict 1,200ms cap so a slow secondary call never delays
    // the album tracklist; only run an iTunes artwork fallback (1,500ms cap) if artwork is missing.
    let artist_numeric_id = album_val
        .pointer("/artist/id")
        .and_then(Value::as_u64)
        .map(|id| id.to_string());

    let more_fut = tokio::time::timeout(DEEZER_MORE_BY_ARTIST_TIMEOUT, async {
        let Some(aid) = artist_numeric_id.as_deref() else {
            return Vec::new();
        };
        let url = format!("https://api.deezer.com/artist/{aid}/albums?limit=24");
        match fetch_deezer_json(http, &url).await {
            Ok(v) => v
                .get("data")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            parse_deezer_album_summary(
                                item,
                                Some(&summary.artist_name),
                                summary.artist_id.as_deref(),
                            )
                        })
                        .filter(|a| a.id != summary.id)
                        .take(12)
                        .collect()
                })
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    });

    let missing_artwork = summary.artwork_url.is_none();
    let art_fallback_query = if missing_artwork {
        Some(format!("{} {}", summary.artist_name, summary.title))
    } else {
        None
    };

    let art_fallback_fut = async {
        let query = art_fallback_query.as_deref()?;
        tokio::time::timeout(
            ITUNES_ARTWORK_FALLBACK_TIMEOUT,
            itunes_search_albums(http, query, 1),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|mut it| it.drain(..).next())
        .and_then(|first| first.artwork_url)
    };

    let (more_res, fallback_art) = tokio::join!(more_fut, art_fallback_fut);
    let more_by_artist = more_res.unwrap_or_default();

    if summary.artwork_url.is_none() {
        if let Some(art_url) = fallback_art {
            summary.artwork_url = Some(art_url.clone());
            for trk in &mut tracks {
                if trk.artwork_url.is_none() {
                    trk.artwork_url = Some(art_url.clone());
                    trk.public_artwork_url = Some(art_url.clone());
                }
            }
        }
    }

    Ok(AlbumDetail {
        summary,
        duration_ms: total_duration_ms,
        tracks,
        copyright: None,
        upc,
        musicbrainz_id: None,
        description: None,
        more_by_artist,
    })
}

// ---- iTunes Search API Fallback ----

fn upgrade_itunes_art(url: &str) -> String {
    url.replace("100x100bb", "1000x1000bb")
        .replace("60x60bb", "1000x1000bb")
        .replace("http://", "https://")
}

pub async fn itunes_search_albums(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<AlbumSummary>, String> {
    let encoded = urlencoding::encode(query.trim());
    let url = format!(
        "https://itunes.apple.com/search?term={encoded}&media=music&entity=album&limit={limit}"
    );
    let resp = http
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("iTunes album search failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("iTunes HTTP {}", resp.status()));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("iTunes JSON error: {e}"))?;
    let items = val
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok(items
        .iter()
        .filter_map(|item| {
            let cid = item.get("collectionId")?.as_u64()?;
            let title = item.get("collectionName")?.as_str()?.to_string();
            let artist_name = item
                .get("artistName")
                .and_then(Value::as_str)
                .unwrap_or("Unknown Artist")
                .to_string();
            let artwork_url = item
                .get("artworkUrl100")
                .and_then(Value::as_str)
                .map(upgrade_itunes_art);
            let release_date = item
                .get("releaseDate")
                .and_then(Value::as_str)
                .and_then(|s| s.get(0..10))
                .map(String::from);
            let release_year = release_date
                .as_deref()
                .and_then(|d| d.get(0..4))
                .and_then(|y| y.parse::<i32>().ok());

            Some(AlbumSummary {
                id: format!("itunes:album:{cid}"),
                provider: ProviderKind::Deezer,
                provider_id: cid.to_string(),
                title,
                artist_name,
                artist_id: None,
                artwork_url,
                release_date,
                release_year,
                release_type: ReleaseType::Album,
                track_count: item
                    .get("trackCount")
                    .and_then(Value::as_u64)
                    .map(|n| n as u32),
                genre: item
                    .get("primaryGenreName")
                    .and_then(Value::as_str)
                    .map(String::from),
                label: None,
                catalog_number: None,
                is_saved: false,
            })
        })
        .collect())
}

pub async fn itunes_search_tracks(
    http: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let encoded = urlencoding::encode(query.trim());
    let url = format!(
        "https://itunes.apple.com/search?term={encoded}&media=music&entity=song&limit={limit}"
    );
    let resp = http
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("iTunes track search failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("iTunes HTTP {}", resp.status()));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("iTunes JSON error: {e}"))?;
    let items = val
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok(items.iter().filter_map(parse_itunes_track).collect())
}

async fn itunes_get_album_detail(
    http: &reqwest::Client,
    collection_id: &str,
) -> Result<AlbumDetail, String> {
    let url = format!("https://itunes.apple.com/lookup?id={collection_id}&entity=song");
    let resp = http
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("iTunes lookup failed: {e}"))?;
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("iTunes lookup JSON error: {e}"))?;
    let results = val
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let album_item = results
        .iter()
        .find(|r| r.get("wrapperType").and_then(Value::as_str) == Some("collection"))
        .ok_or_else(|| format!("iTunes album not found: {collection_id}"))?;

    let title = album_item
        .get("collectionName")
        .and_then(Value::as_str)
        .unwrap_or("Unknown Album")
        .to_string();
    let artist_name = album_item
        .get("artistName")
        .and_then(Value::as_str)
        .unwrap_or("Unknown Artist")
        .to_string();
    let artwork_url = album_item
        .get("artworkUrl100")
        .and_then(Value::as_str)
        .map(upgrade_itunes_art);
    let release_date = album_item
        .get("releaseDate")
        .and_then(Value::as_str)
        .and_then(|s| s.get(0..10))
        .map(String::from);
    let release_year = release_date
        .as_deref()
        .and_then(|d| d.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());

    let tracks: Vec<Track> = results
        .iter()
        .filter(|r| r.get("wrapperType").and_then(Value::as_str) == Some("track"))
        .filter_map(parse_itunes_track)
        .collect();

    let duration_ms: u64 = tracks.iter().map(|t| t.duration_ms).sum();

    let summary = AlbumSummary {
        id: format!("itunes:album:{collection_id}"),
        provider: ProviderKind::Deezer,
        provider_id: collection_id.to_string(),
        title,
        artist_name,
        artist_id: None,
        artwork_url,
        release_date,
        release_year,
        release_type: ReleaseType::Album,
        track_count: Some(tracks.len() as u32),
        genre: album_item
            .get("primaryGenreName")
            .and_then(Value::as_str)
            .map(String::from),
        label: None,
        catalog_number: None,
        is_saved: false,
    };

    Ok(AlbumDetail {
        summary,
        duration_ms,
        tracks,
        copyright: album_item
            .get("copyright")
            .and_then(Value::as_str)
            .map(String::from),
        upc: None,
        musicbrainz_id: None,
        description: None,
        more_by_artist: Vec::new(),
    })
}

fn parse_itunes_track(item: &Value) -> Option<Track> {
    let tid = item.get("trackId")?.as_u64()?;
    let title = item.get("trackName")?.as_str()?.to_string();
    let artist_name = item
        .get("artistName")
        .and_then(Value::as_str)
        .unwrap_or("Unknown Artist")
        .to_string();
    let album_title = item
        .get("collectionName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let album_id = item
        .get("collectionId")
        .and_then(Value::as_u64)
        .map(|cid| format!("itunes:album:{cid}"));
    let artwork_url = item
        .get("artworkUrl100")
        .and_then(Value::as_str)
        .map(upgrade_itunes_art);
    let preview_url = item
        .get("previewUrl")
        .and_then(Value::as_str)
        .map(|u| u.replace("http://", "https://"));
    let release_year = item
        .get("releaseDate")
        .and_then(Value::as_str)
        .and_then(|s| s.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());

    Some(Track {
        id: format!("itunes:track:{tid}"),
        provider: ProviderKind::Deezer,
        provider_id: tid.to_string(),
        title,
        artist_name,
        artist_id: None,
        album_title,
        album_id,
        album_artist: None,
        track_number: item
            .get("trackNumber")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        disc_number: item
            .get("discNumber")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        duration_ms: item
            .get("trackTimeMillis")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        artwork_url: artwork_url.clone(),
        public_artwork_url: artwork_url,
        preview_url: preview_url.clone(),
        stream_uri: preview_url,
        isrc: None,
        release_year,
        explicit: item
            .get("trackExplicitness")
            .and_then(Value::as_str)
            .map(|s| s == "explicit")
            .unwrap_or(false),
        bitrate_kbps: Some(256),
        format: Some("AAC PREVIEW".to_string()),
        is_favorite: false,
        is_preview_only: true,
    })
}

// ---- Deezer JSON Parsers ----

fn pick_deezer_cover(v: &Value) -> Option<String> {
    for key in ["cover_xl", "cover_big", "cover_medium", "cover"] {
        if let Some(u) = v.get(key).and_then(Value::as_str) {
            if !u.is_empty() {
                return Some(u.replace("http://", "https://"));
            }
        }
    }
    if let Some(md5) = v.get("md5_image").and_then(Value::as_str) {
        if !md5.is_empty() {
            return Some(format!(
                "https://e-cdns-images.dzcdn.net/images/cover/{md5}/1000x1000-000000-80-0-0.jpg"
            ));
        }
    }
    None
}

fn pick_deezer_picture(v: &Value) -> Option<String> {
    for key in ["picture_xl", "picture_big", "picture_medium", "picture"] {
        if let Some(u) = v.get(key).and_then(Value::as_str) {
            if !u.is_empty() {
                return Some(u.replace("http://", "https://"));
            }
        }
    }
    None
}

fn parse_release_type(record_type: Option<&str>) -> ReleaseType {
    match record_type
        .unwrap_or("album")
        .to_ascii_lowercase()
        .as_str()
    {
        "album" => ReleaseType::Album,
        "ep" => ReleaseType::Ep,
        "single" => ReleaseType::Single,
        "compile" | "compilation" => ReleaseType::Compilation,
        "live" => ReleaseType::Live,
        _ => ReleaseType::Other,
    }
}

fn parse_deezer_album_summary(
    v: &Value,
    fallback_artist: Option<&str>,
    fallback_artist_id: Option<&str>,
) -> Option<AlbumSummary> {
    let id_num = v.get("id")?.as_u64()?;
    let title = v.get("title")?.as_str()?.to_string();

    let artist_name = v
        .pointer("/artist/name")
        .and_then(Value::as_str)
        .or(fallback_artist)
        .unwrap_or("Unknown Artist")
        .to_string();

    let artist_id = v
        .pointer("/artist/id")
        .and_then(Value::as_u64)
        .map(|id| format!("deezer:artist:{id}"))
        .or_else(|| fallback_artist_id.map(String::from));

    let artwork_url = pick_deezer_cover(v);
    let release_date = v
        .get("release_date")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && *s != "0000-00-00")
        .map(String::from);
    let release_year = release_date
        .as_deref()
        .and_then(|d| d.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());

    let release_type = parse_release_type(v.get("record_type").and_then(Value::as_str));
    let track_count = v.get("nb_tracks").and_then(Value::as_u64).map(|n| n as u32);
    let label = v
        .get("label")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Some(AlbumSummary {
        id: format!("deezer:album:{id_num}"),
        provider: ProviderKind::Deezer,
        provider_id: id_num.to_string(),
        title,
        artist_name,
        artist_id,
        artwork_url,
        release_date,
        release_year,
        release_type,
        track_count,
        genre: None,
        label,
        catalog_number: None,
        is_saved: false,
    })
}

fn parse_deezer_artist(v: &Value) -> Option<ArtistSummary> {
    let id_num = v.get("id")?.as_u64()?;
    let name = v.get("name")?.as_str()?.to_string();
    let image_url = pick_deezer_picture(v);
    let followers = v.get("nb_fan").and_then(Value::as_u64);
    let album_count = v.get("nb_album").and_then(Value::as_u64).map(|n| n as u32);

    Some(ArtistSummary {
        id: format!("deezer:artist:{id_num}"),
        provider: ProviderKind::Deezer,
        provider_id: id_num.to_string(),
        name,
        image_url,
        followers,
        album_count,
        genres: Vec::new(),
    })
}

fn parse_deezer_track(v: &Value) -> Option<Track> {
    let id_num = v.get("id")?.as_u64()?;
    let title = v
        .get("title")
        .or_else(|| v.get("title_short"))
        .and_then(Value::as_str)?
        .to_string();

    let artist_name = v
        .pointer("/artist/name")
        .and_then(Value::as_str)
        .unwrap_or("Unknown Artist")
        .to_string();
    let artist_id = v
        .pointer("/artist/id")
        .and_then(Value::as_u64)
        .map(|id| format!("deezer:artist:{id}"));

    let album_obj = v.get("album");
    let album_title = album_obj
        .and_then(|a| a.get("title").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let album_id = album_obj
        .and_then(|a| a.get("id").and_then(Value::as_u64))
        .map(|id| format!("deezer:album:{id}"));
    let artwork_url = album_obj
        .and_then(pick_deezer_cover)
        .or_else(|| pick_deezer_cover(v));

    let duration_ms = v.get("duration").and_then(Value::as_u64).unwrap_or(0) * 1000;
    let preview_url = v
        .get("preview")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|u| u.replace("http://", "https://"));
    let track_number = v
        .get("track_position")
        .and_then(Value::as_u64)
        .map(|n| n as u32);
    let disc_number = v
        .get("disk_number")
        .and_then(Value::as_u64)
        .map(|n| n as u32);
    let isrc = v
        .get("isrc")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let release_year = v
        .get("release_date")
        .and_then(Value::as_str)
        .and_then(|d| d.get(0..4))
        .and_then(|y| y.parse::<i32>().ok());
    let explicit = v
        .get("explicit_lyrics")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(Track {
        id: format!("deezer:{id_num}"),
        provider: ProviderKind::Deezer,
        provider_id: id_num.to_string(),
        title,
        artist_name,
        artist_id,
        album_title,
        album_id,
        album_artist: None,
        track_number,
        disc_number,
        duration_ms,
        artwork_url: artwork_url.clone(),
        public_artwork_url: artwork_url,
        preview_url: preview_url.clone(),
        stream_uri: preview_url,
        isrc,
        release_year,
        explicit,
        bitrate_kbps: Some(128),
        format: Some("MP3 PREVIEW".to_string()),
        is_favorite: false,
        is_preview_only: true,
    })
}

fn parse_deezer_playlist(v: &Value) -> Option<Playlist> {
    let id_num = v.get("id")?.as_u64()?;
    let name = v.get("title")?.as_str()?.to_string();
    let artwork_url = pick_deezer_picture(v);
    let track_count = v.get("nb_tracks").and_then(Value::as_u64).unwrap_or(0) as usize;
    let creator = v
        .pointer("/user/name")
        .and_then(Value::as_str)
        .map(|u| format!("Curated by {u}"));
    let now = chrono::Utc::now().timestamp();

    Some(Playlist {
        id: format!("deezer:playlist:{id_num}"),
        name,
        description: creator,
        artwork_url,
        provider: ProviderKind::Deezer,
        track_count,
        created_at: now,
        updated_at: now,
        tracks: None,
    })
}

// ---- Hydration & Merge Helpers ----

fn empty_search(query: &str) -> SearchResults {
    SearchResults {
        query: query.to_string(),
        albums: Vec::new(),
        artists: Vec::new(),
        tracks: Vec::new(),
        playlists: Vec::new(),
    }
}

fn contains_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x3040..=0x30FF | // Hiragana / Katakana
            0x4E00..=0x9FFF | // CJK Unified Ideographs
            0xAC00..=0xD7AF | // Hangul Syllables
            0x3400..=0x4DBF   // CJK Extension A
        )
    })
}

fn merge_albums(base: &mut Vec<AlbumSummary>, extra: Vec<AlbumSummary>) {
    let mut seen: HashSet<String> = base.iter().map(|a| a.id.clone()).collect();
    for alb in extra {
        if seen.insert(alb.id.clone()) {
            base.push(alb);
        }
    }
}

fn merge_tracks(base: &mut Vec<Track>, extra: Vec<Track>) {
    let mut seen: HashSet<String> = base.iter().map(|t| t.id.clone()).collect();
    for trk in extra {
        if seen.insert(trk.id.clone()) {
            base.push(trk);
        }
    }
}

fn merge_artists(base: &mut Vec<ArtistSummary>, extra: Vec<ArtistSummary>) {
    let mut seen: HashSet<String> = base.iter().map(|a| a.id.clone()).collect();
    for art in extra {
        if seen.insert(art.id.clone()) {
            base.push(art);
        }
    }
}

fn merge_playlists(base: &mut Vec<Playlist>, extra: Vec<Playlist>) {
    let mut seen: HashSet<String> = base.iter().map(|p| p.id.clone()).collect();
    for pl in extra {
        if seen.insert(pl.id.clone()) {
            base.push(pl);
        }
    }
}

fn hydrate_albums_with_set(saved_ids: &HashSet<String>, albums: &mut [AlbumSummary]) {
    for alb in albums {
        if alb.provider != ProviderKind::Local {
            alb.is_saved = saved_ids.contains(&alb.id);
        }
    }
}

fn hydrate_tracks_with_set(fav_ids: &HashSet<String>, tracks: &mut [Track]) {
    for trk in tracks {
        trk.is_favorite = fav_ids.contains(&trk.id);
    }
}

fn hydrate_albums(db: &Database, albums: &mut [AlbumSummary]) {
    if albums.is_empty() {
        return;
    }
    let saved_ids = db.saved_album_id_set();
    hydrate_albums_with_set(&saved_ids, albums);
}

fn hydrate_tracks(db: &Database, tracks: &mut [Track]) {
    if tracks.is_empty() {
        return;
    }
    let fav_ids = db.favorite_track_id_set();
    hydrate_tracks_with_set(&fav_ids, tracks);
}

pub(crate) fn hydrate_album_detail(db: &Database, detail: &mut AlbumDetail) {
    let saved_ids = db.saved_album_id_set();
    if detail.summary.provider != ProviderKind::Local {
        detail.summary.is_saved = saved_ids.contains(&detail.summary.id);
    }
    hydrate_albums_with_set(&saved_ids, &mut detail.more_by_artist);
    hydrate_tracks(db, &mut detail.tracks);
}

pub(crate) fn hydrate_artist_detail(db: &Database, detail: &mut ArtistDetail) {
    let saved_ids = db.saved_album_id_set();
    hydrate_albums_with_set(&saved_ids, &mut detail.albums);
    hydrate_albums_with_set(&saved_ids, &mut detail.eps_and_singles);
    hydrate_albums_with_set(&saved_ids, &mut detail.compilations);
    hydrate_tracks(db, &mut detail.top_tracks);
}
