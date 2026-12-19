use crate::models::{
    AlbumSummary, AppSettings, HistoryEntry, LyricsDocument, PlaybackSnapshot, Playlist,
    ProviderKind, ReleaseType, Track,
};
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

const KV_ALBUM_ALIASES: &str = "album_aliases_v1";
const KV_LOCAL_MATCH_KEYS_VERSION: &str = "local_match_keys_version";
const KV_FTS5_INITIALIZED: &str = "local_tracks_fts_v1";
const READ_POOL_SIZE: usize = 4;

pub struct Database {
    conn: Mutex<Connection>,
    readers: Vec<Mutex<Connection>>,
    reader_rr: AtomicUsize,
    pub data_dir: PathBuf,
    pub art_cache_dir: PathBuf,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listen {
    pub track: Track,
    pub started_at: i64,
    pub played_ms: u64,
    pub position_ms: u64,
    pub completed: bool,
}

#[derive(Debug, Clone)]
pub struct PendingScrobble {
    pub id: i64,
    pub artist: String,
    pub track: String,
    pub album: Option<String>,
    pub timestamp: i64,
    pub duration_sec: i64,
    pub attempts: i32,
}

impl Database {
    pub fn open(app_data_dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(app_data_dir).map_err(|e| format!("create data dir: {e}"))?;
        let art_cache_dir = app_data_dir.join("art-cache");
        std::fs::create_dir_all(&art_cache_dir).map_err(|e| format!("create art cache: {e}"))?;
        let db_path = app_data_dir.join("synapse.db");

        let conn = Connection::open(&db_path).map_err(|e| format!("open sqlite: {e}"))?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA mmap_size = 268435456;
            PRAGMA cache_size = -64000;
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = ON;
            ",
        )
        .map_err(|e| format!("pragma: {e}"))?;

        let mut readers = Vec::with_capacity(READ_POOL_SIZE);
        for _ in 0..READ_POOL_SIZE {
            let r = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open sqlite reader: {e}"))?;
            r.execute_batch(
                "
                PRAGMA query_only = ON;
                PRAGMA temp_store = MEMORY;
                PRAGMA mmap_size = 268435456;
                PRAGMA cache_size = -16000;
                PRAGMA busy_timeout = 5000;
                ",
            )
            .map_err(|e| format!("reader pragma: {e}"))?;
            readers.push(Mutex::new(r));
        }

        let db = Self {
            conn: Mutex::new(conn),
            readers,
            reader_rr: AtomicUsize::new(0),
            data_dir: app_data_dir.to_path_buf(),
            art_cache_dir,
        };
        db.migrate()?;
        Ok(db)
    }

    /// Acquires a read-only WAL connection so concurrent reads never stall behind writers.
    fn read_conn(&self) -> Result<MutexGuard<'_, Connection>, String> {
        let n = self.readers.len();
        let start = self.reader_rr.fetch_add(1, Ordering::Relaxed) % n;
        for offset in 0..n {
            if let Ok(guard) = self.readers[(start + offset) % n].try_lock() {
                return Ok(guard);
            }
        }
        self.readers[start].lock().map_err(|e| e.to_string())
    }

    fn migrate(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS kv_store (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_folders (
                path TEXT PRIMARY KEY,
                added_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_tracks (
                id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                artist_name TEXT NOT NULL,
                album_title TEXT NOT NULL,
                album_id TEXT NOT NULL,
                album_artist TEXT,
                track_number INTEGER,
                disc_number INTEGER,
                duration_ms INTEGER NOT NULL,
                artwork_url TEXT,
                release_year INTEGER,
                bitrate_kbps INTEGER,
                format TEXT,
                isrc TEXT,
                mtime INTEGER NOT NULL,
                track_json TEXT NOT NULL
            );

            DROP INDEX IF EXISTS idx_local_tracks_album;
            CREATE INDEX IF NOT EXISTS idx_local_tracks_artist ON local_tracks(artist_name);
            CREATE INDEX IF NOT EXISTS idx_local_tracks_album_order ON local_tracks(album_id, disc_number, track_number);
            CREATE INDEX IF NOT EXISTS idx_local_tracks_sort ON local_tracks(album_title, disc_number, track_number, title);

            CREATE TABLE IF NOT EXISTS local_albums (
                album_id TEXT PRIMARY KEY,
                album_title TEXT NOT NULL,
                artist_name TEXT NOT NULL,
                artwork_url TEXT,
                release_year INTEGER,
                track_count INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_local_albums_title ON local_albums(album_title);
            DROP INDEX IF EXISTS idx_local_albums_artist;
            CREATE INDEX IF NOT EXISTS idx_local_albums_artist_nocase ON local_albums(artist_name COLLATE NOCASE);

            CREATE VIRTUAL TABLE IF NOT EXISTS local_tracks_fts USING fts5(
                title,
                artist_name,
                album_title,
                album_artist,
                content='local_tracks',
                content_rowid='rowid',
                tokenize='unicode61 remove_diacritics 2'
            );

            CREATE TABLE IF NOT EXISTS saved_albums (
                id TEXT PRIMARY KEY,
                saved_at INTEGER NOT NULL,
                album_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_saved_albums_saved_at ON saved_albums(saved_at DESC);

            CREATE TABLE IF NOT EXISTS favorite_tracks (
                id TEXT PRIMARY KEY,
                favorited_at INTEGER NOT NULL,
                track_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_favorite_tracks_favorited_at ON favorite_tracks(favorited_at DESC);

            CREATE TABLE IF NOT EXISTS playlists (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                artwork_url TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_playlists_updated_at ON playlists(updated_at DESC);

            CREATE TABLE IF NOT EXISTS playlist_tracks (
                playlist_id TEXT NOT NULL,
                track_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                added_at INTEGER NOT NULL,
                track_json TEXT NOT NULL,
                PRIMARY KEY (playlist_id, track_id),
                FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pos ON playlist_tracks(playlist_id, position);

            CREATE TABLE IF NOT EXISTS listening_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                played_at INTEGER NOT NULL,
                track_id TEXT NOT NULL,
                track_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_history_played_at ON listening_history(played_at DESC);

            CREATE TABLE IF NOT EXISTS metadata_cache (
                cache_key TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                expires_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_metadata_cache_expires ON metadata_cache(expires_at);

            CREATE TABLE IF NOT EXISTS lyrics_cache (
                cache_key TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS scrobble_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                artist TEXT NOT NULL,
                track TEXT NOT NULL,
                album TEXT,
                timestamp INTEGER NOT NULL,
                duration_sec INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_scrobble_queue_ts ON scrobble_queue(timestamp ASC);
            ",
        )
        .map_err(|e| format!("migrate: {e}"))?;
        Self::migrate_local_match_keys(&conn)?;
        for (column, kind) in [
            ("listen_id", "TEXT"), ("started_ms", "INTEGER"), ("played_ms", "INTEGER"),
            ("position_ms", "INTEGER"), ("completed", "INTEGER")
        ] {
            if !conn.column_exists(None, "listening_history", column).map_err(|e| e.to_string())? {
                conn.execute_batch(&format!("ALTER TABLE listening_history ADD COLUMN {column} {kind}")).map_err(|e|e.to_string())?;
            }
        }
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_listen_id ON listening_history(listen_id);
             CREATE INDEX IF NOT EXISTS idx_history_measured ON listening_history(played_at DESC, id DESC) WHERE listen_id IS NOT NULL;",
        )
        .map_err(|e| e.to_string())?;

        // One-time FTS5 backfill & materialized local_albums sync for pre-existing databases,
        // performed BEFORE installing FTS triggers so legacy match-key updates never touch an
        // unpopulated FTS5 index, and propagating errors atomically in a transaction.
        let fts_ver: Option<String> = conn
            .query_row(
                "SELECT value FROM kv_store WHERE key = ?1",
                [KV_FTS5_INITIALIZED],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("read fts migration version: {e}"))?;
        if fts_ver.as_deref() != Some("2") {
            conn.execute_batch("BEGIN")
                .map_err(|e| format!("begin fts migration: {e}"))?;
            let mig_res = (|| -> rusqlite::Result<()> {
                conn.execute_batch(
                    "DROP TRIGGER IF EXISTS local_tracks_ai;
                     DROP TRIGGER IF EXISTS local_tracks_ad;
                     DROP TRIGGER IF EXISTS local_tracks_au;",
                )?;
                let has_tracks: bool =
                    conn.query_row("SELECT EXISTS(SELECT 1 FROM local_tracks)", [], |r| r.get(0))?;
                if has_tracks {
                    conn.execute("INSERT INTO local_tracks_fts(local_tracks_fts) VALUES('rebuild')", [])?;
                    Self::rebuild_local_albums_conn(&conn)?;
                }
                conn.execute_batch(
                    "CREATE TRIGGER local_tracks_ai AFTER INSERT ON local_tracks BEGIN
                         INSERT INTO local_tracks_fts(rowid, title, artist_name, album_title, album_artist)
                         VALUES (new.rowid, new.title, new.artist_name, new.album_title, COALESCE(new.album_artist, ''));
                     END;
                     CREATE TRIGGER local_tracks_ad AFTER DELETE ON local_tracks BEGIN
                         INSERT INTO local_tracks_fts(local_tracks_fts, rowid, title, artist_name, album_title, album_artist)
                         VALUES ('delete', old.rowid, old.title, old.artist_name, old.album_title, COALESCE(old.album_artist, ''));
                     END;
                     CREATE TRIGGER local_tracks_au AFTER UPDATE OF title, artist_name, album_title, album_artist ON local_tracks BEGIN
                         INSERT INTO local_tracks_fts(local_tracks_fts, rowid, title, artist_name, album_title, album_artist)
                         VALUES ('delete', old.rowid, old.title, old.artist_name, old.album_title, COALESCE(old.album_artist, ''));
                         INSERT INTO local_tracks_fts(rowid, title, artist_name, album_title, album_artist)
                         VALUES (new.rowid, new.title, new.artist_name, new.album_title, COALESCE(new.album_artist, ''));
                     END;",
                )?;
                conn.execute(
                    "INSERT INTO kv_store (key, value, updated_at) VALUES (?1, '2', ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![KV_FTS5_INITIALIZED, Utc::now().timestamp()],
                )?;
                Ok(())
            })();
            match mig_res {
                Ok(()) => conn
                    .execute_batch("COMMIT")
                    .map_err(|e| format!("commit fts migration: {e}"))?,
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(format!("fts migration failed: {e}"));
                }
            }
        }

        // Prune expired metadata_cache rows on startup to prevent unbounded DB growth
        let _ = conn.execute(
            "DELETE FROM metadata_cache WHERE expires_at <= ?1",
            [Utc::now().timestamp()],
        );
        Ok(())
    }

    fn rebuild_local_albums_conn(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute("DELETE FROM local_albums", [])?;
        conn.execute(
            "INSERT INTO local_albums (album_id, album_title, artist_name, artwork_url, release_year, track_count)
             SELECT album_id, album_title, COALESCE(album_artist, artist_name), MAX(artwork_url), MAX(release_year), COUNT(*)
             FROM local_tracks
             GROUP BY album_id",
            [],
        )?;
        Ok(())
    }

    fn refresh_local_albums_conn(conn: &Connection, album_ids: &HashSet<String>) -> rusqlite::Result<()> {
        if album_ids.len() > 600 {
            return Self::rebuild_local_albums_conn(conn);
        }
        let mut del = conn.prepare_cached("DELETE FROM local_albums WHERE album_id = ?1")?;
        let mut ins = conn.prepare_cached(
            "INSERT INTO local_albums (album_id, album_title, artist_name, artwork_url, release_year, track_count)
             SELECT album_id, album_title, COALESCE(album_artist, artist_name), MAX(artwork_url), MAX(release_year), COUNT(*)
             FROM local_tracks
             WHERE album_id = ?1
             GROUP BY album_id",
        )?;
        for aid in album_ids {
            del.execute([aid.as_str()])?;
            ins.execute([aid.as_str()])?;
        }
        Ok(())
    }

    /// Adds the indexed `title_key` / `isrc_key` columns used by playback source matching and
    /// recomputes them whenever the normalization version in `providers::playback` changes.
    fn migrate_local_match_keys(conn: &Connection) -> Result<(), String> {
        let err = |e: rusqlite::Error| format!("migrate match keys: {e}");
        let mut existing = HashSet::new();
        {
            let mut stmt = conn.prepare("PRAGMA table_info(local_tracks)").map_err(err)?;
            let names = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(err)?;
            existing.extend(names.flatten());
        }
        for column in ["title_key", "isrc_key"] {
            if !existing.contains(column) {
                conn.execute(&format!("ALTER TABLE local_tracks ADD COLUMN {column} TEXT"), [])
                    .map_err(err)?;
            }
        }
        conn.execute_batch(
            "
            CREATE INDEX IF NOT EXISTS idx_local_tracks_title_key ON local_tracks(title_key);
            CREATE INDEX IF NOT EXISTS idx_local_tracks_isrc_key ON local_tracks(isrc_key);
            ",
        )
        .map_err(err)?;

        let wanted = crate::providers::playback::LOCAL_MATCH_KEY_VERSION.to_string();
        let stored: Option<String> = conn
            .query_row(
                "SELECT value FROM kv_store WHERE key = ?1",
                [KV_LOCAL_MATCH_KEYS_VERSION],
                |r| r.get(0),
            )
            .optional()
            .map_err(err)?;
        let up_to_date = stored.as_deref() == Some(wanted.as_str());
        let filter = if up_to_date {
            "WHERE title_key IS NULL"
        } else {
            ""
        };
        let rows: Vec<(String, String, Option<String>)> = {
            let mut stmt = conn
                .prepare(&format!("SELECT id, title, isrc FROM local_tracks {filter}"))
                .map_err(err)?;
            let mapped = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .map_err(err)?;
            mapped.flatten().collect()
        };

        // Avoid an unconditional write transaction on every app launch when already migrated
        if up_to_date && rows.is_empty() {
            return Ok(());
        }

        conn.execute_batch("BEGIN").map_err(err)?;
        let result = (|| -> rusqlite::Result<()> {
            let mut update = conn
                .prepare("UPDATE local_tracks SET title_key = ?2, isrc_key = ?3 WHERE id = ?1")?;
            for (id, title, isrc) in &rows {
                update.execute(params![
                    id,
                    crate::providers::playback::title_key(title),
                    isrc.as_deref().and_then(crate::providers::playback::isrc_key),
                ])?;
            }
            conn.execute(
                "INSERT INTO kv_store (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![KV_LOCAL_MATCH_KEYS_VERSION, wanted, Utc::now().timestamp()],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT").map_err(err),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(err(e))
            }
        }
    }

    // ---- KV / Settings / Session ----
    pub fn get_settings(&self) -> AppSettings {
        let raw: Option<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return AppSettings::default(),
            };
            conn.prepare_cached("SELECT value FROM kv_store WHERE key = 'app_settings'")
                .ok()
                .and_then(|mut stmt| stmt.query_row([], |row| row.get(0)).optional().ok().flatten())
        };
        raw.and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let raw = serde_json::to_string(settings).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO kv_store (key, value, updated_at) VALUES ('app_settings', ?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![raw, Utc::now().timestamp()])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn save_session(&self, snapshot: &PlaybackSnapshot) -> Result<(), String> {
        let raw = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO kv_store (key, value, updated_at) SELECT 'playback_session', ?1, ?2
                   WHERE NOT EXISTS (SELECT 1 FROM kv_store WHERE key='private_listening' AND value='1')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![raw, Utc::now().timestamp()])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn load_session(&self) -> Option<PlaybackSnapshot> {
        let raw: Option<String> = {
            let conn = self.read_conn().ok()?;
            let mut stmt = conn
                .prepare_cached("SELECT value FROM kv_store WHERE key = 'playback_session'")
                .ok()?;
            stmt.query_row([], |row| row.get(0)).optional().ok()?
        };
        let mut snap: PlaybackSnapshot = raw.and_then(|s| serde_json::from_str(&s).ok())?;
        // Never auto-start loudly on app boot; restore paused at last position!
        snap.is_playing = false;
        snap.is_buffering = false;
        Some(snap)
    }

    pub fn get_kv(&self, key: &str) -> Option<String> {
        let conn = self.read_conn().ok()?;
        let mut stmt = conn
            .prepare_cached("SELECT value FROM kv_store WHERE key = ?1")
            .ok()?;
        stmt.query_row([key], |r| r.get(0)).optional().ok()?
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO kv_store (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![key, value, Utc::now().timestamp()])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_kv(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM kv_store WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---- Local Folders & Tracks ----
    pub fn add_local_folder(&self, path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO local_folders (path, added_at) VALUES (?1, ?2)",
            params![path, Utc::now().timestamp()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn remove_local_folder(&self, path: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM local_folders WHERE path = ?1", [path])
            .map_err(|e| e.to_string())?;
        // Remove tracks strictly inside that folder by escaping SQL LIKE wildcards
        // and requiring a trailing path separator so sibling folders (e.g. C:\Music_2025)
        // are never deleted when removing C:\Music.
        let base = path.trim_end_matches(['\\', '/']);
        let (prefix_backslash, prefix_slash) = if base.is_empty() {
            (r"\\%".to_string(), "/%".to_string())
        } else {
            let escaped = escape_sql_like(base);
            (format!(r"{escaped}\\%"), format!("{escaped}/%"))
        };
        let deleted = tx
            .execute(
                r"DELETE FROM local_tracks
                  WHERE file_path = ?1
                     OR file_path LIKE ?2 ESCAPE '\'
                     OR file_path LIKE ?3 ESCAPE '\'",
                params![path, prefix_backslash, prefix_slash],
            )
            .map_err(|e| e.to_string())?;
        if deleted > 0 {
            Self::rebuild_local_albums_conn(&tx).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_local_folders(&self) -> Vec<String> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached("SELECT path FROM local_folders ORDER BY added_at ASC") {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |row| row.get(0))
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn upsert_local_tracks(&self, tracks: &[(Track, String, i64)]) -> Result<(), String> {
        if tracks.is_empty() {
            return Ok(());
        }
        // Pre-serialize JSON and compute match keys OUTSIDE the writer mutex
        let prepared: Vec<(&Track, &str, i64, String, String, Option<String>)> = tracks
            .iter()
            .map(|(t, path, mtime)| {
                let raw = serde_json::to_string(t).map_err(|e| e.to_string())?;
                let tk = crate::providers::playback::title_key(&t.title);
                let ik = t
                    .isrc
                    .as_deref()
                    .and_then(crate::providers::playback::isrc_key);
                Ok((t, path.as_str(), *mtime, raw, tk, ik))
            })
            .collect::<Result<Vec<_>, String>>()?;

        // Commit in chunks so long imports never hold the writer lock for multi-second bursts.
        // Each chunk atomically tracks both previous (re-tagged) and incoming album_ids and
        // refreshes `local_albums` within the same transaction so readers never see stale/ghost albums.
        const CHUNK_SIZE: usize = 2_500;
        for chunk in prepared.chunks(CHUNK_SIZE) {
            let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let mut chunk_albums: HashSet<String> = HashSet::with_capacity(chunk.len().min(512));
            {
                let mut prev_album_stmt = tx
                    .prepare_cached("SELECT album_id FROM local_tracks WHERE id = ?1")
                    .map_err(|e| e.to_string())?;
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO local_tracks (
                            id, file_path, title, artist_name, album_title, album_id, album_artist,
                            track_number, disc_number, duration_ms, artwork_url, release_year,
                            bitrate_kbps, format, isrc, mtime, track_json, title_key, isrc_key
                         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
                         ON CONFLICT(id) DO UPDATE SET
                            file_path=excluded.file_path, title=excluded.title, artist_name=excluded.artist_name,
                            album_title=excluded.album_title, album_id=excluded.album_id, album_artist=excluded.album_artist,
                            track_number=excluded.track_number, disc_number=excluded.disc_number,
                            duration_ms=excluded.duration_ms, artwork_url=excluded.artwork_url,
                            release_year=excluded.release_year, bitrate_kbps=excluded.bitrate_kbps,
                            format=excluded.format, isrc=excluded.isrc, mtime=excluded.mtime,
                            track_json=excluded.track_json, title_key=excluded.title_key,
                            isrc_key=excluded.isrc_key",
                    )
                    .map_err(|e| e.to_string())?;
                for (t, path, mtime, raw, tk, ik) in chunk {
                    let album_id = t.album_id.as_deref().unwrap_or("local:album:unknown");
                    if let Ok(Some(old_aid)) = prev_album_stmt
                        .query_row([t.id.as_str()], |r| r.get::<_, String>(0))
                        .optional()
                    {
                        if old_aid != album_id {
                            chunk_albums.insert(old_aid);
                        }
                    }
                    chunk_albums.insert(album_id.to_string());
                    stmt.execute(params![
                        t.id,
                        *path,
                        t.title,
                        t.artist_name,
                        t.album_title,
                        album_id,
                        t.album_artist,
                        t.track_number,
                        t.disc_number,
                        t.duration_ms as i64,
                        t.artwork_url,
                        t.release_year,
                        t.bitrate_kbps,
                        t.format,
                        t.isrc,
                        *mtime,
                        raw,
                        tk,
                        ik,
                    ])
                    .map_err(|e| e.to_string())?;
                }
            }
            Self::refresh_local_albums_conn(&tx, &chunk_albums)
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn get_local_tracks(&self) -> Vec<Track> {
        let raws: Vec<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT track_json FROM local_tracks ORDER BY album_title ASC, COALESCE(disc_number,1) ASC, COALESCE(track_number,0) ASC, title ASC",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map([], |row| row.get::<_, String>(0))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        raws.into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .collect()
    }

    /// Local tracks that could be the same recording as a catalog track: rows whose normalized
    /// base title equals `title_key`, or whose normalized ISRC equals `isrc_key`. Both columns
    /// are indexed, so this never scans the library. Keys come from `providers::playback`.
    pub fn find_local_match_candidates(
        &self,
        title_key: &str,
        isrc_key: Option<&str>,
        limit: usize,
    ) -> Vec<Track> {
        let title_key = title_key.trim();
        let isrc_key = isrc_key.map(str::trim).filter(|k| !k.is_empty());
        if title_key.is_empty() && isrc_key.is_none() {
            return Vec::new();
        }
        let raws: Vec<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT track_json FROM local_tracks WHERE title_key = ?1 AND ?1 <> ''
                 UNION
                 SELECT track_json FROM local_tracks WHERE isrc_key = ?2
                 LIMIT ?3",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            let limit = i64::try_from(limit.max(1)).unwrap_or(i64::MAX);
            stmt.query_map(params![title_key, isrc_key, limit], |row| {
                row.get::<_, String>(0)
            })
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
        };
        raws.into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .collect()
    }

    pub fn get_local_album_tracks(&self, album_id: &str) -> Vec<Track> {
        let raws: Vec<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT track_json FROM local_tracks WHERE album_id = ?1 ORDER BY COALESCE(disc_number,1) ASC, COALESCE(track_number,0) ASC, title ASC",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map([album_id], |row| row.get::<_, String>(0))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        raws.into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .collect()
    }

    pub fn get_local_albums(&self) -> Vec<AlbumSummary> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached(
            "SELECT album_id, album_title, artist_name, artwork_url, release_year, track_count
             FROM local_albums
             ORDER BY album_title ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |row| {
            let album_id: String = row.get(0)?;
            let title: String = row.get(1)?;
            let artist_name: String = row.get(2)?;
            let artwork_url: Option<String> = row.get(3)?;
            let release_year: Option<i32> = row.get(4)?;
            let track_count: u32 = row.get(5)?;
            Ok(AlbumSummary {
                id: album_id.clone(),
                provider: ProviderKind::Local,
                provider_id: album_id,
                title,
                artist_name,
                artist_id: None,
                artwork_url,
                release_date: release_year.map(|y| y.to_string()),
                release_year,
                release_type: ReleaseType::Album,
                track_count: Some(track_count),
                genre: None,
                label: Some("LOCAL ARCHIVE".to_string()),
                catalog_number: None,
                is_saved: true,
            })
        })
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    /// Indexed point lookup for other local albums by the same artist (avoids loading entire library).
    pub fn get_local_albums_by_artist(
        &self,
        artist_name: &str,
        exclude_album_id: &str,
        limit: usize,
    ) -> Vec<AlbumSummary> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached(
            "SELECT album_id, album_title, artist_name, artwork_url, release_year, track_count
             FROM local_albums
             WHERE artist_name = ?1 COLLATE NOCASE AND album_id <> ?2
             ORDER BY album_title ASC
             LIMIT ?3",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![artist_name, exclude_album_id, limit as i64], |row| {
            let album_id: String = row.get(0)?;
            let title: String = row.get(1)?;
            let artist_name: String = row.get(2)?;
            let artwork_url: Option<String> = row.get(3)?;
            let release_year: Option<i32> = row.get(4)?;
            let track_count: u32 = row.get(5)?;
            Ok(AlbumSummary {
                id: album_id.clone(),
                provider: ProviderKind::Local,
                provider_id: album_id,
                title,
                artist_name,
                artist_id: None,
                artwork_url,
                release_date: release_year.map(|y| y.to_string()),
                release_year,
                release_type: ReleaseType::Album,
                track_count: Some(track_count),
                genre: None,
                label: Some("LOCAL ARCHIVE".to_string()),
                catalog_number: None,
                is_saved: true,
            })
        })
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn search_local(&self, query: &str) -> (Vec<AlbumSummary>, Vec<Track>) {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return (Vec::new(), Vec::new());
        }
        // Build safe FTS5 prefix match expression: every alphanumeric token becomes `"token"*`
        let tokens: Vec<String> = trimmed
            .split(|c: char| !c.is_alphanumeric())
            .filter(|t| !t.is_empty())
            .map(|t| format!("\"{}\"*", t.replace('"', "")))
            .collect();
        let has_cjk = trimmed.chars().any(is_cjk_char);

        // Symbol-only queries (e.g. "!!!", "+", "÷") or CJK substring queries (where unicode61
        // treats contiguous ideographs as one token) use a targeted LIKE query for full recall.
        if tokens.is_empty() || has_cjk {
            let pattern = format!("%{}%", escape_sql_like(&trimmed.to_lowercase()));
            let (raw_tracks, albums): (Vec<String>, Vec<AlbumSummary>) = {
                let conn = match self.read_conn() {
                    Ok(c) => c,
                    Err(_) => return (Vec::new(), Vec::new()),
                };
                let mut raw_tracks = Vec::new();
                if let Ok(mut stmt) = conn.prepare_cached(
                    "SELECT track_json FROM local_tracks
                     WHERE LOWER(title) LIKE ?1 ESCAPE '\\'
                        OR LOWER(artist_name) LIKE ?1 ESCAPE '\\'
                        OR LOWER(album_title) LIKE ?1 ESCAPE '\\'
                        OR LOWER(COALESCE(album_artist, '')) LIKE ?1 ESCAPE '\\'
                     LIMIT 40",
                ) {
                    if let Ok(rows) = stmt.query_map([&pattern], |row| row.get::<_, String>(0)) {
                        raw_tracks = rows.filter_map(Result::ok).collect();
                    }
                }
                let mut albums = Vec::new();
                if let Ok(mut stmt) = conn.prepare_cached(
                    "SELECT la.album_id, la.album_title, la.artist_name, la.artwork_url, la.release_year, la.track_count
                     FROM local_albums la
                     WHERE la.album_id IN (
                         SELECT DISTINCT lt.album_id
                         FROM local_tracks lt
                         WHERE LOWER(lt.album_title) LIKE ?1 ESCAPE '\\'
                            OR LOWER(lt.artist_name) LIKE ?1 ESCAPE '\\'
                            OR LOWER(COALESCE(lt.album_artist, '')) LIKE ?1 ESCAPE '\\'
                         LIMIT 64
                     )
                     LIMIT 24",
                ) {
                    if let Ok(rows) = stmt.query_map([&pattern], |row| {
                        let album_id: String = row.get(0)?;
                        let title: String = row.get(1)?;
                        let artist_name: String = row.get(2)?;
                        let artwork_url: Option<String> = row.get(3)?;
                        let release_year: Option<i32> = row.get(4)?;
                        let track_count: u32 = row.get(5)?;
                        Ok(AlbumSummary {
                            id: album_id.clone(),
                            provider: ProviderKind::Local,
                            provider_id: album_id,
                            title,
                            artist_name,
                            artist_id: None,
                            artwork_url,
                            release_date: release_year.map(|y| y.to_string()),
                            release_year,
                            release_type: ReleaseType::Album,
                            track_count: Some(track_count),
                            genre: None,
                            label: Some("LOCAL ARCHIVE".to_string()),
                            catalog_number: None,
                            is_saved: true,
                        })
                    }) {
                        albums = rows.filter_map(Result::ok).collect();
                    }
                }
                (raw_tracks, albums)
            };
            let tracks = raw_tracks
                .into_iter()
                .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
                .collect();
            return (albums, tracks);
        }

        let fts_query = tokens.join(" ");
        let fts_album_query = format!("{{artist_name album_title album_artist}} : ({fts_query})");

        let (raw_tracks, albums): (Vec<String>, Vec<AlbumSummary>) = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return (Vec::new(), Vec::new()),
            };
            let mut raw_tracks = Vec::new();
            if let Ok(mut stmt) = conn.prepare_cached(
                "SELECT lt.track_json
                 FROM local_tracks_fts f
                 JOIN local_tracks lt ON lt.rowid = f.rowid
                 WHERE local_tracks_fts MATCH ?1
                 LIMIT 40",
            ) {
                if let Ok(rows) = stmt.query_map([&fts_query], |row| row.get::<_, String>(0)) {
                    raw_tracks = rows.filter_map(Result::ok).collect();
                }
            }
            let mut albums = Vec::new();
            if let Ok(mut stmt) = conn.prepare_cached(
                "SELECT la.album_id, la.album_title, la.artist_name, la.artwork_url, la.release_year, la.track_count
                 FROM local_albums la
                 WHERE la.album_id IN (
                     SELECT DISTINCT lt.album_id
                     FROM local_tracks_fts f
                     JOIN local_tracks lt ON lt.rowid = f.rowid
                     WHERE local_tracks_fts MATCH ?1
                     LIMIT 64
                 )
                 LIMIT 24",
            ) {
                if let Ok(rows) = stmt.query_map([&fts_album_query], |row| {
                    let album_id: String = row.get(0)?;
                    let title: String = row.get(1)?;
                    let artist_name: String = row.get(2)?;
                    let artwork_url: Option<String> = row.get(3)?;
                    let release_year: Option<i32> = row.get(4)?;
                    let track_count: u32 = row.get(5)?;
                    Ok(AlbumSummary {
                        id: album_id.clone(),
                        provider: ProviderKind::Local,
                        provider_id: album_id,
                        title,
                        artist_name,
                        artist_id: None,
                        artwork_url,
                        release_date: release_year.map(|y| y.to_string()),
                        release_year,
                        release_type: ReleaseType::Album,
                        track_count: Some(track_count),
                        genre: None,
                        label: Some("LOCAL ARCHIVE".to_string()),
                        catalog_number: None,
                        is_saved: true,
                    })
                }) {
                    albums = rows.filter_map(Result::ok).collect();
                }
            }
            (raw_tracks, albums)
        };

        let tracks = raw_tracks
            .into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .collect();
        (albums, tracks)
    }

    pub fn local_counts(&self) -> (usize, usize) {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return (0, 0),
        };
        let tracks: i64 = conn
            .prepare_cached("SELECT COUNT(*) FROM local_tracks")
            .ok()
            .and_then(|mut s| s.query_row([], |r| r.get(0)).ok())
            .unwrap_or(0);
        let albums: i64 = conn
            .prepare_cached("SELECT COUNT(*) FROM local_albums")
            .ok()
            .and_then(|mut s| s.query_row([], |r| r.get(0)).ok())
            .unwrap_or(0);
        (tracks as usize, albums as usize)
    }

    // ---- Saved Albums & Favorite Tracks ----
    pub fn toggle_save_album(&self, album: &AlbumSummary) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM saved_albums WHERE id = ?1)",
                [&album.id],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if exists {
            conn.execute("DELETE FROM saved_albums WHERE id = ?1", [&album.id])
                .map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            let mut copy = album.clone();
            copy.is_saved = true;
            let raw = serde_json::to_string(&copy).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO saved_albums (id, saved_at, album_json) VALUES (?1, ?2, ?3)",
                params![album.id, Utc::now().timestamp(), raw],
            )
            .map_err(|e| e.to_string())?;
            Ok(true)
        }
    }

    pub fn save_album_if_absent(&self, album: &AlbumSummary) -> Result<bool, String> {
        let mut copy = album.clone();
        copy.is_saved = true;
        let raw = serde_json::to_string(&copy).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT OR IGNORE INTO saved_albums (id, saved_at, album_json) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        let changed = stmt
            .execute(params![album.id, Utc::now().timestamp(), raw])
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    pub fn is_album_saved(&self, album_id: &str) -> bool {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return false,
        };
        conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM saved_albums WHERE id = ?1)")
            .ok()
            .and_then(|mut stmt| stmt.query_row([album_id], |r| r.get(0)).ok())
            .unwrap_or(false)
    }

    pub fn has_saved_albums(&self) -> bool {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return false,
        };
        conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM saved_albums)")
            .ok()
            .and_then(|mut stmt| stmt.query_row([], |r| r.get(0)).ok())
            .unwrap_or(false)
    }

    pub fn get_saved_album(&self, album_id: &str) -> Option<AlbumSummary> {
        let raw: Option<String> = {
            let conn = self.read_conn().ok()?;
            let mut stmt = conn
                .prepare_cached("SELECT album_json FROM saved_albums WHERE id = ?1")
                .ok()?;
            stmt.query_row([album_id], |r| r.get(0)).optional().ok()?
        };
        raw.and_then(|s| serde_json::from_str::<AlbumSummary>(&s).ok())
            .map(|mut a| {
                a.is_saved = true;
                a
            })
    }

    /// Loads all saved album IDs in a single query to avoid N+1 lock/query loops during catalog hydration.
    /// Catalog (Discover) album id -> the Spotify album id it was saved as.
    pub fn album_aliases(&self) -> std::collections::HashMap<String, String> {
        self.get_kv(KV_ALBUM_ALIASES)
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn set_album_alias(&self, source_id: &str, target_id: &str) -> Result<(), String> {
        let mut map = self.album_aliases();
        map.insert(source_id.to_string(), target_id.to_string());
        let raw = serde_json::to_string(&map).map_err(|e| e.to_string())?;
        self.set_kv(KV_ALBUM_ALIASES, &raw)
    }

    /// Catalog album ids whose Spotify counterpart is currently saved.
    pub fn saved_alias_ids(&self) -> Vec<String> {
        let saved = self.saved_album_id_set_raw();
        self.album_aliases()
            .into_iter()
            .filter(|(_, target)| saved.contains(target))
            .map(|(source, _)| source)
            .collect()
    }

    /// Saved ids plus catalog ids that were saved as their Spotify counterpart.
    pub fn saved_album_id_set(&self) -> HashSet<String> {
        let mut set = self.saved_album_id_set_raw();
        for (source, target) in self.album_aliases() {
            if set.contains(&target) {
                set.insert(source);
            }
        }
        set
    }

    fn saved_album_id_set_raw(&self) -> HashSet<String> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return HashSet::new(),
        };
        let mut stmt = match conn.prepare_cached("SELECT id FROM saved_albums") {
            Ok(s) => s,
            Err(_) => return HashSet::new(),
        };
        stmt.query_map([], |row| row.get::<_, String>(0))
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn get_saved_albums(&self) -> Vec<AlbumSummary> {
        let raws: Vec<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT album_json FROM saved_albums ORDER BY saved_at DESC",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map([], |row| row.get::<_, String>(0))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        raws.into_iter()
            .filter_map(|s| serde_json::from_str::<AlbumSummary>(&s).ok())
            .map(|mut a| {
                a.is_saved = true;
                a
            })
            .collect()
    }

    pub fn toggle_favorite_track(&self, track: &Track) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM favorite_tracks WHERE id = ?1)",
                [&track.id],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if exists {
            conn.execute("DELETE FROM favorite_tracks WHERE id = ?1", [&track.id])
                .map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            let mut copy = track.clone();
            copy.is_favorite = true;
            let raw = serde_json::to_string(&copy).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO favorite_tracks (id, favorited_at, track_json) VALUES (?1, ?2, ?3)",
                params![track.id, Utc::now().timestamp(), raw],
            )
            .map_err(|e| e.to_string())?;
            Ok(true)
        }
    }

    pub fn save_favorite_track_if_absent(&self, track: &Track) -> Result<bool, String> {
        let mut copy = track.clone();
        copy.is_favorite = true;
        let raw = serde_json::to_string(&copy).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT OR IGNORE INTO favorite_tracks (id, favorited_at, track_json) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        let changed = stmt
            .execute(params![track.id, Utc::now().timestamp(), raw])
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    pub fn is_track_favorite(&self, track_id: &str) -> bool {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return false,
        };
        conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM favorite_tracks WHERE id = ?1)")
            .ok()
            .and_then(|mut stmt| stmt.query_row([track_id], |r| r.get(0)).ok())
            .unwrap_or(false)
    }

    /// Loads all favorite track IDs in a single query to avoid N+1 lock/query loops during catalog hydration.
    pub fn favorite_track_id_set(&self) -> HashSet<String> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return HashSet::new(),
        };
        let mut stmt = match conn.prepare_cached("SELECT id FROM favorite_tracks") {
            Ok(s) => s,
            Err(_) => return HashSet::new(),
        };
        stmt.query_map([], |row| row.get::<_, String>(0))
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn get_favorite_tracks(&self) -> Vec<Track> {
        let raws: Vec<String> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT track_json FROM favorite_tracks ORDER BY favorited_at DESC",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map([], |row| row.get::<_, String>(0))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        raws.into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .map(|mut t| {
                t.is_favorite = true;
                t
            })
            .collect()
    }

    // ---- Playlists ----
    pub fn create_playlist(
        &self,
        name: &str,
        description: Option<String>,
    ) -> Result<Playlist, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = format!("local:playlist:{}", Uuid::new_v4());
        let now = Utc::now().timestamp();
        conn.execute(
            "INSERT INTO playlists (id, name, description, artwork_url, created_at, updated_at)
             VALUES (?1, ?2, ?3, NULL, ?4, ?4)",
            params![id, name, description, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(Playlist {
            id,
            name: name.to_string(),
            description,
            artwork_url: None,
            provider: ProviderKind::Local,
            track_count: 0,
            created_at: now,
            updated_at: now,
            tracks: Some(Vec::new()),
        })
    }

    pub fn rename_playlist(
        &self,
        playlist_id: &str,
        name: &str,
        description: Option<String>,
    ) -> Result<Playlist, String> {
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let now = Utc::now().timestamp();
            let changed = conn
                .execute(
                    "UPDATE playlists SET name = ?1, description = ?2, updated_at = ?3 WHERE id = ?4",
                    params![name, description, now, playlist_id],
                )
                .map_err(|e| e.to_string())?;
            if changed == 0 {
                return Err(format!("playlist not found: {playlist_id}"));
            }
        }
        self.get_playlist_detail(playlist_id)
    }

    pub fn get_playlist_track(&self, playlist_id: &str, track_id: &str) -> Option<Track> {
        let raw: Option<String> = {
            let conn = self.read_conn().ok()?;
            let mut stmt = conn
                .prepare_cached(
                    "SELECT track_json FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
                )
                .ok()?;
            stmt.query_row(params![playlist_id, track_id], |row| row.get(0))
                .optional()
                .ok()?
        };
        raw.and_then(|s| serde_json::from_str::<Track>(&s).ok())
    }

    pub fn delete_playlist(&self, playlist_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM playlists WHERE id = ?1", [playlist_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_playlists(&self) -> Vec<Playlist> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached(
            "SELECT p.id, p.name, p.description, p.artwork_url, p.created_at, p.updated_at,
                    (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id)
             FROM playlists p
             ORDER BY p.updated_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let provider = infer_playlist_provider(&id);
            Ok(Playlist {
                id,
                name: row.get(1)?,
                description: row.get(2)?,
                artwork_url: row.get(3)?,
                provider,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                track_count: row.get::<_, i64>(6)? as usize,
                tracks: None,
            })
        })
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_playlist_detail(&self, playlist_id: &str) -> Result<Playlist, String> {
        let (mut pl, raw_tracks): (Playlist, Vec<String>) = {
            let conn = self.read_conn()?;
            let mut pl_stmt = conn
                .prepare_cached(
                    "SELECT id, name, description, artwork_url, created_at, updated_at FROM playlists WHERE id = ?1",
                )
                .map_err(|e| e.to_string())?;
            let pl = pl_stmt
                .query_row([playlist_id], |row| {
                    let id: String = row.get(0)?;
                    let provider = infer_playlist_provider(&id);
                    Ok(Playlist {
                        id,
                        name: row.get(1)?,
                        description: row.get(2)?,
                        artwork_url: row.get(3)?,
                        provider,
                        created_at: row.get(4)?,
                        updated_at: row.get(5)?,
                        track_count: 0,
                        tracks: Some(Vec::new()),
                    })
                })
                .map_err(|e| format!("playlist not found: {e}"))?;

            let mut stmt = conn
                .prepare_cached(
                    "SELECT track_json FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position ASC",
                )
                .map_err(|e| e.to_string())?;
            let raws: Vec<String> = stmt
                .query_map([playlist_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            (pl, raws)
        };
        let tracks: Vec<Track> = raw_tracks
            .into_iter()
            .filter_map(|s| serde_json::from_str::<Track>(&s).ok())
            .collect();
        pl.track_count = tracks.len();
        pl.tracks = Some(tracks);
        Ok(pl)
    }

    pub fn upsert_synced_playlist(
        &self,
        playlist: &Playlist,
        tracks: &[Track],
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().timestamp();
        let created_at = if playlist.created_at > 0 {
            playlist.created_at
        } else {
            now
        };
        let updated_at = if playlist.updated_at > 0 {
            playlist.updated_at
        } else {
            now
        };
        let artwork_url = playlist.artwork_url.clone().or_else(|| {
            tracks
                .iter()
                .find_map(|t| t.artwork_url.clone().or_else(|| t.public_artwork_url.clone()))
        });

        tx.execute(
            "INSERT INTO playlists (id, name, description, artwork_url, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                artwork_url = COALESCE(excluded.artwork_url, playlists.artwork_url),
                updated_at = excluded.updated_at",
            params![
                playlist.id,
                playlist.name,
                playlist.description,
                artwork_url,
                created_at,
                updated_at,
            ],
        )
        .map_err(|e| e.to_string())?;

        let existing_track_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = ?1",
                params![playlist.id],
                |r| r.get(0),
            )
            .unwrap_or(0);

        // Wipe protection: if remote hydration failed (0 tracks hydrated) while Spotify reports
        // a non-empty playlist and SQLite already has tracks cached, preserve existing tracks.
        let skip_track_replace =
            tracks.is_empty() && existing_track_count > 0 && playlist.track_count > 0;

        if !skip_track_replace {
            // Entries Spotify doesn't know about (local files with no Spotify match) exist only
            // here, so a refresh from Spotify must carry them over, near where they sat.
            let kept: Vec<(usize, Track)> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT position, track_json FROM playlist_tracks
                         WHERE playlist_id = ?1 ORDER BY position ASC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![playlist.id], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.filter_map(Result::ok)
                    .filter_map(|(pos, raw)| {
                        let track = serde_json::from_str::<Track>(&raw).ok()?;
                        is_synapse_only_entry(&track).then_some((pos.max(0) as usize, track))
                    })
                    .filter(|(_, kept)| !tracks.iter().any(|t| t.id == kept.id))
                    .collect()
            };
            let mut merged: Vec<&Track> = tracks.iter().collect();
            for (pos, track) in &kept {
                merged.insert((*pos).min(merged.len()), track);
            }
            let tracks = merged;

            tx.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
                params![playlist.id],
            )
            .map_err(|e| e.to_string())?;

            {
                let mut stmt = tx
                    .prepare(
                        "INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, position, added_at, track_json)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                    )
                    .map_err(|e| e.to_string())?;
                for (pos, track) in tracks.iter().enumerate() {
                    let raw = serde_json::to_string(track).map_err(|e| e.to_string())?;
                    stmt.execute(params![playlist.id, track.id, pos as i64, now, raw])
                        .map_err(|e| e.to_string())?;
                }
            }
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn add_track_to_playlist(&self, playlist_id: &str, track: &Track) -> Result<Playlist, String> {
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let max_pos: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(position), -1) FROM playlist_tracks WHERE playlist_id = ?1",
                    [playlist_id],
                    |r| r.get(0),
                )
                .unwrap_or(-1);
            let now = Utc::now().timestamp();
            let raw = serde_json::to_string(track).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, position, added_at, track_json)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![playlist_id, track.id, max_pos + 1, now, raw],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE playlists SET updated_at = ?1, artwork_url = COALESCE(artwork_url, ?2) WHERE id = ?3",
                params![now, track.artwork_url, playlist_id],
            )
            .map_err(|e| e.to_string())?;
        }
        self.get_playlist_detail(playlist_id)
    }

    pub fn remove_track_from_playlist(
        &self,
        playlist_id: &str,
        track_id: &str,
    ) -> Result<Playlist, String> {
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
                params![playlist_id, track_id],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
                params![Utc::now().timestamp(), playlist_id],
            )
            .map_err(|e| e.to_string())?;
        }
        self.get_playlist_detail(playlist_id)
    }

    // ---- Library tools (playlist import/export, folder monitor) ----

    /// `(file_path, mtime)` for every indexed local track: the folder monitor's change baseline.
    pub fn local_track_file_mtimes(&self) -> Vec<(String, i64)> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached("SELECT file_path, mtime FROM local_tracks") {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// Deletes local tracks whose exact `file_path` is listed. Returns how many rows went.
    pub fn delete_local_tracks_by_paths(&self, paths: &[String]) -> Result<usize, String> {
        if paths.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut removed = 0usize;
        {
            let mut stmt = tx
                .prepare_cached("DELETE FROM local_tracks WHERE file_path = ?1")
                .map_err(|e| e.to_string())?;
            for p in paths {
                removed += stmt.execute([p]).map_err(|e| e.to_string())?;
            }
        }
        if removed > 0 {
            Self::rebuild_local_albums_conn(&tx).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(removed)
    }

    /// Appends tracks to a playlist in one transaction, in order. A track already in the
    /// playlist keeps its first position. Returns how many tracks were added.
    pub fn append_tracks_to_playlist(
        &self,
        playlist_id: &str,
        tracks: &[Track],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let exists: i64 = tx
            .query_row("SELECT COUNT(*) FROM playlists WHERE id = ?1", [playlist_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if exists == 0 {
            return Err(format!("playlist not found: {playlist_id}"));
        }
        let mut next_pos: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_tracks WHERE playlist_id = ?1",
                [playlist_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let now = Utc::now().timestamp();
        let mut added = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at, track_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(|e| e.to_string())?;
            for track in tracks {
                let raw = serde_json::to_string(track).map_err(|e| e.to_string())?;
                let n = stmt
                    .execute(params![playlist_id, track.id, next_pos, now, raw])
                    .map_err(|e| e.to_string())?;
                if n > 0 {
                    next_pos += 1;
                    added += 1;
                }
            }
        }
        let artwork = tracks.iter().find_map(|t| t.artwork_url.clone());
        tx.execute(
            "UPDATE playlists SET updated_at = ?1, artwork_url = COALESCE(artwork_url, ?2) WHERE id = ?3",
            params![now, artwork, playlist_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(added)
    }

    // ---- Listening History ----
    pub fn checkpoint_listen(&self, id: &str, listen: &Listen) -> Result<(), String> {
        let raw = serde_json::to_string(&listen.track).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO listening_history (played_at, track_id, track_json, listen_id, started_ms, played_ms, position_ms, completed)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(listen_id) DO UPDATE SET played_ms=excluded.played_ms,
                    position_ms=excluded.position_ms, completed=excluded.completed
                 WHERE excluded.played_ms >= played_ms AND completed=0",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![listen.started_at / 1000, listen.track.id, raw, id, listen.started_at, listen.played_ms, listen.position_ms, listen.completed])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn measured_history(&self) -> Result<Vec<Listen>, String> {
        let raw_rows: Vec<(String, i64, u64, u64, bool)> = {
            let conn = self.read_conn()?;
            let mut stmt = conn
                .prepare_cached(
                    "SELECT track_json, started_ms, played_ms, position_ms, completed
                     FROM listening_history WHERE listen_id IS NOT NULL ORDER BY played_at DESC, id DESC LIMIT 10000",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    let raw: String = r.get(0)?;
                    Ok((raw, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| e.to_string())?;
            rows.filter_map(Result::ok).collect()
        };
        Ok(raw_rows
            .into_iter()
            .filter_map(|(raw, started_at, played_ms, position_ms, completed)| {
                Some(Listen {
                    track: serde_json::from_str(&raw).ok()?,
                    started_at,
                    played_ms,
                    position_ms,
                    completed,
                })
            })
            .collect())
    }

    pub fn get_history(&self, limit: usize) -> Vec<HistoryEntry> {
        let raw_rows: Vec<(i64, i64, String)> = {
            let conn = match self.read_conn() {
                Ok(c) => c,
                Err(_) => return Vec::new(),
            };
            let mut stmt = match conn.prepare_cached(
                "SELECT id, played_at, track_json FROM listening_history
                 WHERE played_ms IS NULL OR played_ms >= 10000 OR completed=1 ORDER BY played_at DESC, id DESC LIMIT ?1",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map([limit as i64], |row| {
                let id: i64 = row.get(0)?;
                let played_at: i64 = row.get(1)?;
                let raw: String = row.get(2)?;
                Ok((id, played_at, raw))
            })
            .ok()
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
        };
        raw_rows
            .into_iter()
            .filter_map(|(id, played_at, raw)| {
                let track = serde_json::from_str::<Track>(&raw).ok()?;
                Some(HistoryEntry {
                    id,
                    played_at,
                    track,
                })
            })
            .collect()
    }

    // ---- Metadata & Lyrics Cache ----
    pub fn get_cached_json(&self, key: &str) -> Option<String> {
        let conn = self.read_conn().ok()?;
        let now = Utc::now().timestamp();
        let mut stmt = conn
            .prepare_cached(
                "SELECT payload FROM metadata_cache WHERE cache_key = ?1 AND expires_at > ?2",
            )
            .ok()?;
        stmt.query_row(params![key, now], |r| r.get(0))
            .optional()
            .ok()?
    }

    pub fn remove_cached_json(&self, key: &str) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute("DELETE FROM metadata_cache WHERE cache_key = ?1", [key]);
        }
    }

    pub fn set_cached_json(&self, key: &str, payload: &str, ttl_secs: i64) {
        if let Ok(conn) = self.conn.lock() {
            let expires_at = Utc::now().timestamp() + ttl_secs;
            if let Ok(mut stmt) = conn.prepare_cached(
                "INSERT INTO metadata_cache (cache_key, payload, expires_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, expires_at=excluded.expires_at",
            ) {
                let _ = stmt.execute(params![key, payload, expires_at]);
            }
        }
    }

    pub fn get_cached_lyrics(&self, key: &str) -> Option<LyricsDocument> {
        let raw: Option<String> = {
            let conn = self.read_conn().ok()?;
            let mut stmt = conn
                .prepare_cached("SELECT payload FROM lyrics_cache WHERE cache_key = ?1")
                .ok()?;
            stmt.query_row([key], |r| r.get(0)).optional().ok()?
        };
        raw.and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn set_cached_lyrics(&self, key: &str, doc: &LyricsDocument) {
        if let Ok(raw) = serde_json::to_string(doc) {
            if let Ok(conn) = self.conn.lock() {
                if let Ok(mut stmt) = conn.prepare_cached(
                    "INSERT INTO lyrics_cache (cache_key, payload, updated_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
                ) {
                    let _ = stmt.execute(params![key, raw, Utc::now().timestamp()]);
                }
            }
        }
    }

    // ---- Offline Last.fm Scrobble Outbox ----
    pub fn enqueue_scrobble(
        &self,
        artist: &str,
        track: &str,
        album: Option<&str>,
        timestamp: i64,
        duration_sec: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO scrobble_queue (artist, track, album, timestamp, duration_sec, attempts, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
            params![
                artist,
                track,
                album,
                timestamp,
                duration_sec,
                Utc::now().timestamp()
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_pending_scrobbles(&self, limit: usize) -> Vec<PendingScrobble> {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let mut stmt = match conn.prepare_cached(
            "SELECT id, artist, track, album, timestamp, duration_sec, attempts
             FROM scrobble_queue ORDER BY timestamp ASC LIMIT ?1",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([limit as i64], |r| {
            Ok(PendingScrobble {
                id: r.get(0)?,
                artist: r.get(1)?,
                track: r.get(2)?,
                album: r.get(3)?,
                timestamp: r.get(4)?,
                duration_sec: r.get(5)?,
                attempts: r.get(6)?,
            })
        })
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn pending_scrobble_count(&self) -> usize {
        let conn = match self.read_conn() {
            Ok(c) => c,
            Err(_) => return 0,
        };
        conn.prepare_cached("SELECT COUNT(*) FROM scrobble_queue")
            .ok()
            .and_then(|mut s| s.query_row([], |r| r.get::<_, i64>(0)).ok())
            .unwrap_or(0) as usize
    }

    pub fn delete_scrobbles(&self, ids: &[i64]) {
        if ids.is_empty() {
            return;
        }
        if let Ok(conn) = self.conn.lock() {
            for id in ids {
                let _ = conn.execute("DELETE FROM scrobble_queue WHERE id = ?1", [id]);
            }
        }
    }

    pub fn increment_scrobble_attempts(&self, ids: &[i64]) {
        if let Ok(conn) = self.conn.lock() {
            for id in ids {
                let _ = conn.execute(
                    "UPDATE scrobble_queue SET attempts = attempts + 1 WHERE id = ?1",
                    [id],
                );
            }
        }
    }
}

/// A playlist entry with no Spotify track behind it, so Spotify's copy of the playlist can't hold it.
fn is_synapse_only_entry(track: &Track) -> bool {
    let on_spotify = |s: &str| s.starts_with("spotify:track:");
    track.provider != ProviderKind::Spotify
        && !on_spotify(&track.id)
        && !track.stream_uri.as_deref().is_some_and(on_spotify)
}

fn infer_playlist_provider(playlist_id: &str) -> ProviderKind {
    if playlist_id.starts_with("spotify:") {
        ProviderKind::Spotify
    } else if playlist_id.starts_with("deezer:") {
        ProviderKind::Deezer
    } else if playlist_id.starts_with("netease:") {
        ProviderKind::Netease
    } else {
        ProviderKind::Local
    }
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF // Hiragana & Katakana
            | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0xFF66..=0xFF9F // Halfwidth Katakana
    )
}

fn escape_sql_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_local_track(id: &str, file_path: &str) -> (Track, String, i64) {
        let track = Track {
            id: id.to_string(),
            provider: ProviderKind::Local,
            provider_id: id.to_string(),
            title: id.to_string(),
            artist_name: "Artist".to_string(),
            artist_id: None,
            album_title: "Album".to_string(),
            album_id: Some("local:album:test".to_string()),
            album_artist: None,
            track_number: Some(1),
            disc_number: Some(1),
            duration_ms: 180_000,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: Some(file_path.to_string()),
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: Some("FLAC".to_string()),
            is_favorite: false,
            is_preview_only: false,
        };
        (track, file_path.to_string(), 100)
    }

    #[test]
    fn listening_checkpoints_are_idempotent_and_private_sessions_stay_off_disk() {
        let tmp = std::env::temp_dir().join(format!("synapse_activity_{}", Uuid::new_v4()));
        let db = Database::open(&tmp).unwrap();
        let mut event = Listen { track: make_local_track("t1", "01.flac").0, started_at: 12000,
            played_ms: 200, position_ms: 100000, completed: false };
        db.checkpoint_listen("a", &event).unwrap();
        assert!(db.get_history(10).is_empty());
        assert_eq!(db.measured_history().unwrap()[0].played_ms, 200);
        event.played_ms = 170000;
        event.completed = true;
        db.checkpoint_listen("a", &event).unwrap();
        assert_eq!(db.get_history(10).len(), 1);
        let mut snap = PlaybackSnapshot::default();
        snap.position_ms = 250;
        db.save_session(&snap).unwrap();
        db.set_kv("private_listening", "1").unwrap();
        snap.position_ms = 900;
        db.save_session(&snap).unwrap();
        drop(db);
        let db = Database::open(&tmp).unwrap();
        assert_eq!(db.load_session().unwrap().position_ms, 250);
        let rows = db.measured_history().unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].completed);
        drop(db);
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn test_remove_local_folder_does_not_delete_siblings_or_wildcard_matches() {
        let tmp = std::env::temp_dir().join(format!("synapse_db_test_{}", Uuid::new_v4()));
        let db = Database::open(&tmp).unwrap();

        db.add_local_folder(r"C:\Music").unwrap();
        db.add_local_folder(r"C:\Music_2025").unwrap();
        db.add_local_folder(r"D:\100%_Lossless").unwrap();

        db.upsert_local_tracks(&[
            make_local_track("t1", r"C:\Music\Album\01.flac"),
            make_local_track("t2", r"C:\Music_2025\Album\01.flac"),
            make_local_track("t3", r"D:\100%_Lossless\01.flac"),
            make_local_track("t4", r"D:\100XYZ_Lossless\01.flac"),
            make_local_track("t5", r"D:\100%ALossless\01.flac"),
        ])
        .unwrap();

        db.remove_local_folder(r"C:\Music").unwrap();
        let remaining: Vec<String> = db.get_local_tracks().into_iter().map(|t| t.id).collect();
        assert!(!remaining.contains(&"t1".to_string()));
        assert!(remaining.contains(&"t2".to_string()));

        db.remove_local_folder(r"D:\100%_Lossless").unwrap();
        let remaining: Vec<String> = db.get_local_tracks().into_iter().map(|t| t.id).collect();
        assert!(!remaining.contains(&"t3".to_string()));
        assert!(remaining.contains(&"t2".to_string()));
        assert!(remaining.contains(&"t4".to_string()));
        assert!(remaining.contains(&"t5".to_string()));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_spotify_sync_db_helpers_are_idempotent() {
        let tmp = std::env::temp_dir().join(format!("synapse_db_sync_{}", Uuid::new_v4()));
        let db = Database::open(&tmp).unwrap();

        let alb = AlbumSummary {
            id: "spotify:album:abc123".to_string(),
            provider: ProviderKind::Spotify,
            provider_id: "abc123".to_string(),
            title: "Test Album".to_string(),
            artist_name: "Test Artist".to_string(),
            artist_id: Some("spotify:artist:art1".to_string()),
            artwork_url: Some("https://i.scdn.co/image/test".to_string()),
            release_date: Some("2024-01-01".to_string()),
            release_year: Some(2024),
            release_type: ReleaseType::Album,
            track_count: Some(10),
            genre: None,
            label: None,
            catalog_number: None,
            is_saved: false,
        };
        assert!(db.save_album_if_absent(&alb).unwrap());
        assert!(!db.save_album_if_absent(&alb).unwrap());
        assert_eq!(db.get_saved_albums().len(), 1);

        let trk = Track {
            id: "spotify:track:trk123".to_string(),
            provider: ProviderKind::Spotify,
            provider_id: "trk123".to_string(),
            title: "Test Song".to_string(),
            artist_name: "Test Artist".to_string(),
            artist_id: Some("spotify:artist:art1".to_string()),
            album_title: "Test Album".to_string(),
            album_id: Some("spotify:album:abc123".to_string()),
            album_artist: Some("Test Artist".to_string()),
            track_number: Some(1),
            disc_number: Some(1),
            duration_ms: 210_000,
            artwork_url: Some("https://i.scdn.co/image/test".to_string()),
            public_artwork_url: Some("https://i.scdn.co/image/test".to_string()),
            preview_url: None,
            stream_uri: Some("spotify:track:trk123".to_string()),
            isrc: None,
            release_year: Some(2024),
            explicit: false,
            bitrate_kbps: Some(320),
            format: Some("OGG 320".to_string()),
            is_favorite: false,
            is_preview_only: false,
        };
        assert!(db.save_favorite_track_if_absent(&trk).unwrap());
        assert!(!db.save_favorite_track_if_absent(&trk).unwrap());
        assert_eq!(db.get_favorite_tracks().len(), 1);

        let pl = Playlist {
            id: "spotify:playlist:pl123".to_string(),
            name: "Late Night".to_string(),
            description: Some("Vibes".to_string()),
            artwork_url: None,
            provider: ProviderKind::Spotify,
            track_count: 1,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            tracks: None,
        };
        db.upsert_synced_playlist(&pl, std::slice::from_ref(&trk)).unwrap();
        db.upsert_synced_playlist(&pl, std::slice::from_ref(&trk)).unwrap();
        let pls = db.get_playlists();
        assert_eq!(pls.len(), 1);
        assert_eq!(pls[0].provider, ProviderKind::Spotify);
        assert_eq!(pls[0].track_count, 1);
        assert_eq!(
            pls[0].artwork_url.as_deref(),
            Some("https://i.scdn.co/image/test")
        );
        let detail = db.get_playlist_detail("spotify:playlist:pl123").unwrap();
        assert_eq!(detail.provider, ProviderKind::Spotify);
        assert_eq!(detail.tracks.unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_rename_playlist() {
        let tmp = std::env::temp_dir().join(format!("synapse_db_rename_{}", Uuid::new_v4()));
        let db = Database::open(&tmp).unwrap();

        let created = db
            .create_playlist("Initial Mix", Some("First desc".to_string()))
            .unwrap();
        let renamed = db
            .rename_playlist(&created.id, "Renamed Mix", Some("Updated desc".to_string()))
            .unwrap();
        assert_eq!(renamed.name, "Renamed Mix");
        assert_eq!(renamed.description.as_deref(), Some("Updated desc"));

        let fetched = db.get_playlist_detail(&created.id).unwrap();
        assert_eq!(fetched.name, "Renamed Mix");
        assert_eq!(fetched.description.as_deref(), Some("Updated desc"));

        let cleared_desc = db.rename_playlist(&created.id, "Minimal Mix", None).unwrap();
        assert_eq!(cleared_desc.name, "Minimal Mix");
        assert_eq!(cleared_desc.description, None);

        assert!(db
            .rename_playlist("local:playlist:does-not-exist", "Nope", None)
            .is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_upsert_synced_playlist_wipe_protection() {
        let tmp = std::env::temp_dir().join(format!("synapse_db_wipe_{}", Uuid::new_v4()));
        let db = Database::open(&tmp).unwrap();

        let make_sp_track = |id: &str, title: &str| Track {
            id: id.to_string(),
            provider: ProviderKind::Spotify,
            provider_id: id.to_string(),
            title: title.to_string(),
            artist_name: "Artist".to_string(),
            artist_id: None,
            album_title: "Album".to_string(),
            album_id: None,
            album_artist: None,
            track_number: Some(1),
            disc_number: Some(1),
            duration_ms: 200_000,
            artwork_url: Some("https://i.scdn.co/image/cover".to_string()),
            public_artwork_url: Some("https://i.scdn.co/image/cover".to_string()),
            preview_url: None,
            stream_uri: Some(id.to_string()),
            isrc: None,
            release_year: Some(2024),
            explicit: false,
            bitrate_kbps: Some(320),
            format: Some("OGG 320".to_string()),
            is_favorite: false,
            is_preview_only: false,
        };

        let tracks = vec![
            make_sp_track("spotify:track:aaa", "Track A"),
            make_sp_track("spotify:track:bbb", "Track B"),
        ];
        let mut pl = Playlist {
            id: "spotify:playlist:guardtest".to_string(),
            name: "THE 10/10s".to_string(),
            description: Some("Best tracks".to_string()),
            artwork_url: Some("https://i.scdn.co/image/cover".to_string()),
            provider: ProviderKind::Spotify,
            track_count: 2,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            tracks: None,
        };
        db.upsert_synced_playlist(&pl, &tracks).unwrap();
        assert_eq!(db.get_playlist_detail(&pl.id).unwrap().track_count, 2);

        // Simulated hydration failure: empty track slice while expected track_count > 0
        pl.updated_at = 1_700_000_100;
        db.upsert_synced_playlist(&pl, &[]).unwrap();
        let after_failed_sync = db.get_playlist_detail(&pl.id).unwrap();
        assert_eq!(
            after_failed_sync.track_count, 2,
            "existing tracks must not be wiped when hydration returns empty for a non-empty playlist"
        );
        assert_eq!(after_failed_sync.tracks.unwrap().len(), 2);

        // A local file added to the playlist has no Spotify track, so a refresh keeps it in place.
        let mut local = make_sp_track("local:track:zzz", "Only On Disk");
        local.provider = ProviderKind::Local;
        local.stream_uri = Some("C:/music/only-on-disk.flac".to_string());
        db.add_track_to_playlist(&pl.id, &local).unwrap();
        db.upsert_synced_playlist(&pl, &tracks).unwrap();
        let ids: Vec<String> = db
            .get_playlist_detail(&pl.id)
            .unwrap()
            .tracks
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect();
        assert_eq!(ids, vec!["spotify:track:aaa", "spotify:track:bbb", "local:track:zzz"]);
        db.remove_track_from_playlist(&pl.id, &local.id).unwrap();

        // Genuinely empty playlist (track_count == 0) should clear tracks as expected
        pl.track_count = 0;
        pl.updated_at = 1_700_000_200;
        db.upsert_synced_playlist(&pl, &[]).unwrap();
        let after_genuine_empty = db.get_playlist_detail(&pl.id).unwrap();
        assert_eq!(after_genuine_empty.track_count, 0);
        assert!(after_genuine_empty.tracks.unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
