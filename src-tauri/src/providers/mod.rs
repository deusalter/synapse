pub mod discovery;
pub mod local;
pub mod netease;
pub mod playback;
pub mod spotify;
pub mod spotify_report;

use crate::db::Database;
use crate::models::{AlbumDetail, ArtistDetail, DiscoverPayload, SearchResults};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const ALBUM_RAM_CACHE_MAX_ENTRIES: usize = 200;
const ARTIST_RAM_CACHE_MAX_ENTRIES: usize = 80;
const RAM_CACHE_TTL: Duration = Duration::from_secs(30 * 60);

struct RamCacheEntry<T> {
    value: T,
    inserted_at: Instant,
    last_used: AtomicU64,
}

/// Bounded in-memory LRU cache with per-entry TTL.
/// Uses atomic recency ticks so `get()` only needs a shared `RwLock::read()` guard.
struct RamLruCache<T: Clone> {
    entries: HashMap<String, RamCacheEntry<T>>,
    max_entries: usize,
    ttl: Duration,
    clock: AtomicU64,
}

impl<T: Clone> RamLruCache<T> {
    fn new(max_entries: usize, ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
            ttl,
            clock: AtomicU64::new(0),
        }
    }

    fn get(&self, key: &str) -> Option<T> {
        let entry = self.entries.get(key)?;
        if entry.inserted_at.elapsed() >= self.ttl {
            return None;
        }
        let tick = self.clock.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        entry.last_used.store(tick, Ordering::Relaxed);
        Some(entry.value.clone())
    }

    fn insert(&mut self, key: String, value: T) {
        self.insert_at(key, value, Instant::now());
    }

    fn insert_at(&mut self, key: String, value: T, inserted_at: Instant) {
        let tick = self.clock.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        if let Some(existing) = self.entries.get_mut(&key) {
            existing.value = value;
            existing.inserted_at = inserted_at;
            existing.last_used.store(tick, Ordering::Relaxed);
            return;
        }

        if self.entries.len() >= self.max_entries {
            let ttl = self.ttl;
            self.entries.retain(|_, e| e.inserted_at.elapsed() < ttl);
        }

        while self.entries.len() >= self.max_entries {
            let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.entries.remove(&lru_key);
        }

        self.entries.insert(
            key,
            RamCacheEntry {
                value,
                inserted_at,
                last_used: AtomicU64::new(tick),
            },
        );
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

struct InflightEntry {
    token: u64,
    rx: watch::Receiver<bool>,
}

/// Race-free async request coalescer.
/// Lock is strictly synchronous and held only for HashMap lookups/mutations (never across `.await`).
/// `watch::channel(false)` eliminates lost-wakeup races between lock release and `.await`.
struct InflightCoalescer {
    entries: Arc<StdMutex<HashMap<String, InflightEntry>>>,
    next_token: AtomicU64,
}

struct InflightGuard {
    entries: Arc<StdMutex<HashMap<String, InflightEntry>>>,
    key: String,
    token: u64,
    tx: Option<watch::Sender<bool>>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.entries.lock() {
            if map.get(&self.key).is_some_and(|e| e.token == self.token) {
                map.remove(&self.key);
            }
        }
        // Always notify waiters even on error, panic, or task cancellation.
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(true);
        }
    }
}

enum InflightAcquire {
    Leader(InflightGuard),
    Waiter(watch::Receiver<bool>),
}

impl InflightCoalescer {
    fn new() -> Self {
        Self {
            entries: Arc::new(StdMutex::new(HashMap::new())),
            next_token: AtomicU64::new(1),
        }
    }

    fn acquire(&self, key: &str) -> InflightAcquire {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = map.get(key) {
            return InflightAcquire::Waiter(existing.rx.clone());
        }
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = watch::channel(false);
        map.insert(key.to_string(), InflightEntry { token, rx });
        InflightAcquire::Leader(InflightGuard {
            entries: Arc::clone(&self.entries),
            key: key.to_string(),
            token,
            tx: Some(tx),
        })
    }

    fn try_register_leader(&self, key: &str) -> Option<InflightGuard> {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.contains_key(key) {
            return None;
        }
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = watch::channel(false);
        map.insert(key.to_string(), InflightEntry { token, rx });
        Some(InflightGuard {
            entries: Arc::clone(&self.entries),
            key: key.to_string(),
            token,
            tx: Some(tx),
        })
    }
}

/// Unified facade holding shared HTTP client, MusicBrainz rate limiter,
/// NetEase Cloud Music client, standalone Spotify Premium manager,
/// sub-millisecond RAM LRU caches, and inflight request coalescers.
pub struct ProviderHub {
    pub http: reqwest::Client,
    pub mb_limiter: Arc<discovery::MusicBrainzLimiter>,
    pub netease: Arc<netease::NeteaseClient>,
    pub spotify: Arc<spotify::SpotifyManager>,
    db: Arc<Database>,
    album_ram_cache: StdRwLock<RamLruCache<AlbumDetail>>,
    artist_ram_cache: StdRwLock<RamLruCache<ArtistDetail>>,
    album_inflight: InflightCoalescer,
    artist_inflight: InflightCoalescer,
}

impl ProviderHub {
    pub fn new(db: &Arc<Database>) -> Self {
        let http = discovery::build_http_client();
        let mb_limiter = Arc::new(discovery::MusicBrainzLimiter::new());
        let netease = Arc::new(netease::NeteaseClient::new(http.clone(), db));
        let spotify = Arc::new(spotify::SpotifyManager::new(
            http.clone(),
            db.data_dir.clone(),
        ));
        Self {
            http,
            mb_limiter,
            netease,
            spotify,
            db: Arc::clone(db),
            album_ram_cache: StdRwLock::new(RamLruCache::new(
                ALBUM_RAM_CACHE_MAX_ENTRIES,
                RAM_CACHE_TTL,
            )),
            artist_ram_cache: StdRwLock::new(RamLruCache::new(
                ARTIST_RAM_CACHE_MAX_ENTRIES,
                RAM_CACHE_TTL,
            )),
            album_inflight: InflightCoalescer::new(),
            artist_inflight: InflightCoalescer::new(),
        }
    }

    fn db_arc_if_matching(&self, db: &Database) -> Option<Arc<Database>> {
        if std::ptr::eq(db, self.db.as_ref()) {
            Some(Arc::clone(&self.db))
        } else {
            None
        }
    }

    fn get_album_from_ram(&self, album_id: &str) -> Option<AlbumDetail> {
        self.album_ram_cache
            .read()
            .ok()
            .and_then(|cache| cache.get(album_id))
    }

    fn insert_album_ram(&self, album_id: String, detail: AlbumDetail) {
        if let Ok(mut cache) = self.album_ram_cache.write() {
            cache.insert(album_id, detail);
        }
    }

    fn get_artist_from_ram(&self, artist_id: &str) -> Option<ArtistDetail> {
        self.artist_ram_cache
            .read()
            .ok()
            .and_then(|cache| cache.get(artist_id))
    }

    fn insert_artist_ram(&self, artist_id: String, detail: ArtistDetail) {
        if let Ok(mut cache) = self.artist_ram_cache.write() {
            cache.insert(artist_id, detail);
        }
    }

    fn persist_cached_json_async<T: serde::Serialize + Send + 'static>(
        &self,
        db: &Database,
        cache_key: String,
        value: T,
        ttl_secs: i64,
    ) {
        if let Some(db_bg) = self.db_arc_if_matching(db) {
            tokio::task::spawn_blocking(move || {
                if let Ok(raw) = serde_json::to_string(&value) {
                    db_bg.set_cached_json(&cache_key, &raw, ttl_secs);
                }
            });
        } else if let Ok(raw) = serde_json::to_string(&value) {
            db.set_cached_json(&cache_key, &raw, ttl_secs);
        }
    }

    pub async fn discover_home(&self, db: &Database) -> Result<DiscoverPayload, String> {
        discovery::discover_home_with_db_arc(
            &self.http,
            db,
            self.db_arc_if_matching(db),
            &self.spotify,
        )
        .await
    }

    pub async fn search(
        &self,
        db: &Database,
        query: &str,
        provider_filter: Option<&str>,
    ) -> Result<SearchResults, String> {
        discovery::search(
            &self.http,
            db,
            &self.netease,
            &self.spotify,
            query,
            provider_filter,
        )
        .await
    }

    pub async fn get_album_detail(
        &self,
        db: &Database,
        album_id: &str,
    ) -> Result<AlbumDetail, String> {
        // 0. Local library albums stay live from SQLite (<0.5ms)
        if album_id.starts_with("local:album:") {
            return local::get_local_album_detail(db, album_id);
        }

        // 1. Sub-millisecond RAM LRU cache check
        if let Some(mut cached) = self.get_album_from_ram(album_id) {
            discovery::hydrate_album_detail(db, &mut cached);
            return Ok(cached);
        }

        // 2. SQLite persistent metadata_cache check
        let cache_key = format!("album:detail:v1:{album_id}");
        if let Some(cached_json) = db.get_cached_json(&cache_key) {
            if let Ok(mut detail) = serde_json::from_str::<AlbumDetail>(&cached_json) {
                self.insert_album_ram(album_id.to_string(), detail.clone());
                discovery::hydrate_album_detail(db, &mut detail);
                return Ok(detail);
            }
        }

        // 3. Inflight request coalescing (prevents duplicate network calls from hover-prefetch + click)
        let leader_guard = match self.album_inflight.acquire(album_id) {
            InflightAcquire::Leader(guard) => Some(guard),
            InflightAcquire::Waiter(mut rx) => {
                let _ = rx.wait_for(|done| *done).await;
                if let Some(mut cached) = self.get_album_from_ram(album_id) {
                    discovery::hydrate_album_detail(db, &mut cached);
                    return Ok(cached);
                }
                // Leader failed or was cancelled — fall through cleanly and try once.
                self.album_inflight.try_register_leader(album_id)
            }
        };

        // Re-check RAM cache in case a previous leader completed between step 1 and step 3.
        if let Some(mut cached) = self.get_album_from_ram(album_id) {
            drop(leader_guard);
            discovery::hydrate_album_detail(db, &mut cached);
            return Ok(cached);
        }

        // 4. Fetch from remote provider
        let mut detail = discovery::fetch_album_detail_remote(
            &self.http,
            &self.netease,
            &self.spotify,
            album_id,
        )
        .await?;

        // Populate RAM cache BEFORE dropping leader_guard so woken waiters hit RAM immediately.
        self.insert_album_ram(album_id.to_string(), detail.clone());

        // Offload SQLite persistence so the UI never waits on disk write.
        self.persist_cached_json_async(
            db,
            cache_key,
            detail.clone(),
            discovery::TTL_ALBUM_DETAIL_SECS,
        );

        drop(leader_guard);

        discovery::hydrate_album_detail(db, &mut detail);
        Ok(detail)
    }

    pub async fn get_artist_detail(
        &self,
        db: &Database,
        artist_id: &str,
    ) -> Result<ArtistDetail, String> {
        // 1. Sub-millisecond RAM LRU cache check
        if let Some(mut cached) = self.get_artist_from_ram(artist_id) {
            discovery::hydrate_artist_detail(db, &mut cached);
            return Ok(cached);
        }

        // 2. SQLite persistent metadata_cache check
        let cache_key = format!("artist:detail:v1:{artist_id}");
        if let Some(cached_json) = db.get_cached_json(&cache_key) {
            if let Ok(mut detail) = serde_json::from_str::<ArtistDetail>(&cached_json) {
                self.insert_artist_ram(artist_id.to_string(), detail.clone());
                discovery::hydrate_artist_detail(db, &mut detail);
                return Ok(detail);
            }
        }

        // 3. Inflight request coalescing
        let leader_guard = match self.artist_inflight.acquire(artist_id) {
            InflightAcquire::Leader(guard) => Some(guard),
            InflightAcquire::Waiter(mut rx) => {
                let _ = rx.wait_for(|done| *done).await;
                if let Some(mut cached) = self.get_artist_from_ram(artist_id) {
                    discovery::hydrate_artist_detail(db, &mut cached);
                    return Ok(cached);
                }
                self.artist_inflight.try_register_leader(artist_id)
            }
        };

        // Re-check RAM cache in case a previous leader completed between step 1 and step 3.
        if let Some(mut cached) = self.get_artist_from_ram(artist_id) {
            drop(leader_guard);
            discovery::hydrate_artist_detail(db, &mut cached);
            return Ok(cached);
        }

        // 4. Fetch from remote provider
        let mut detail =
            discovery::fetch_artist_detail_remote(&self.http, &self.spotify, artist_id).await?;

        self.insert_artist_ram(artist_id.to_string(), detail.clone());

        self.persist_cached_json_async(
            db,
            cache_key,
            detail.clone(),
            discovery::TTL_ARTIST_DETAIL_SECS,
        );

        drop(leader_guard);

        discovery::hydrate_artist_detail(db, &mut detail);
        Ok(detail)
    }

    pub async fn resolve_public_artwork_url(
        &self,
        db: &Database,
        artist: &str,
        album: &str,
    ) -> Option<String> {
        discovery::resolve_public_artwork_url(&self.http, db, artist, album).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ram_lru_cache_hit_promotion_eviction_and_ttl() {
        let mut cache = RamLruCache::new(2, Duration::from_secs(60));

        cache.insert("a".to_string(), 1u32);
        cache.insert("b".to_string(), 2u32);
        assert_eq!(cache.len(), 2);

        // Touch "a" so "b" becomes least-recently-used.
        assert_eq!(cache.get("a"), Some(1));

        // Inserting "c" should evict "b", keeping "a" and "c".
        cache.insert("c".to_string(), 3u32);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get("a"), Some(1));
        assert_eq!(cache.get("b"), None);
        assert_eq!(cache.get("c"), Some(3));

        // Expired entries must not be returned and should be pruned on insert.
        let expired_ts = Instant::now()
            .checked_sub(Duration::from_secs(120))
            .unwrap_or_else(Instant::now);
        cache.insert_at("stale".to_string(), 99u32, expired_ts);
        assert_eq!(cache.get("stale"), None);
    }

    #[tokio::test]
    async fn inflight_coalescer_wakes_waiters_on_drop_and_cleans_up() {
        let coalescer = Arc::new(InflightCoalescer::new());

        let leader = match coalescer.acquire("deezer:album:42") {
            InflightAcquire::Leader(g) => g,
            InflightAcquire::Waiter(_) => panic!("first caller must be leader"),
        };

        let mut waiter_rx = match coalescer.acquire("deezer:album:42") {
            InflightAcquire::Waiter(rx) => rx,
            InflightAcquire::Leader(_) => panic!("second caller must coalesce as waiter"),
        };

        let waiter_task = tokio::spawn(async move { waiter_rx.wait_for(|done| *done).await.is_ok() });

        // Dropping leader (simulating completion, error, panic, or cancellation) must wake waiter
        // and free the inflight slot.
        drop(leader);

        let woke = tokio::time::timeout(Duration::from_secs(1), waiter_task)
            .await
            .expect("waiter should wake immediately")
            .expect("waiter task should not panic");
        assert!(woke);

        // Slot must now be free for a subsequent leader.
        assert!(matches!(
            coalescer.acquire("deezer:album:42"),
            InflightAcquire::Leader(_)
        ));
    }
}
