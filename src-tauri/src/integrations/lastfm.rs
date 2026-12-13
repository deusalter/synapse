use crate::db::Database;
use crate::models::{
    LastfmAuthInit, LastfmConnectPhase, LastfmConnectStatus, PlaybackSnapshot, Track,
};
use chrono::Utc;
use md5::{Digest, Md5};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

const LASTFM_API_URL: &str = "https://ws.audioscrobbler.com/2.0/";
const KEYRING_SERVICE: &str = "synapse-desktop";
const KEYRING_SK_USER: &str = "lastfm_sk";
const KEYRING_USERNAME_USER: &str = "lastfm_username";

const KV_LASTFM_SK: &str = "lastfm_sk";
const KV_LASTFM_USER: &str = "lastfm_username";
const KV_LASTFM_API_KEY: &str = "lastfm_api_key";
const KV_LASTFM_API_SECRET: &str = "lastfm_api_secret";
/// API key the stored session was issued for (session keys are bound to one API account).
const KV_LASTFM_SESSION_API_KEY: &str = "lastfm_session_api_key";

/// Env var names for Synapse's own Last.fm API account. Read at compile time
/// (`option_env!`) and at runtime; a runtime pair wins over the compiled-in one.
pub const ENV_LASTFM_API_KEY: &str = "SYNAPSE_LASTFM_API_KEY";
pub const ENV_LASTFM_API_SECRET: &str = "SYNAPSE_LASTFM_API_SECRET";

/// How often the browser connect flow asks Last.fm whether the token was approved.
pub const AUTH_POLL_INTERVAL: Duration = Duration::from_millis(2_500);
/// How long the browser connect flow waits for approval before giving up.
pub const AUTH_POLL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Last.fm error 14: token has not been authorized yet.
const LFM_ERR_UNAUTHORIZED_TOKEN: i64 = 14;
/// Last.fm error 15: token has expired.
const LFM_ERR_TOKEN_EXPIRED: i64 = 15;

fn non_empty(s: Option<&str>) -> Option<String> {
    s.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Synapse's built-in Last.fm API credentials, if this build or process has them.
/// Both halves must come from the same source so a key is never paired with another secret.
pub fn builtin_api_credentials() -> Option<(String, String)> {
    let runtime = (
        non_empty(std::env::var(ENV_LASTFM_API_KEY).ok().as_deref()),
        non_empty(std::env::var(ENV_LASTFM_API_SECRET).ok().as_deref()),
    );
    if let (Some(k), Some(s)) = runtime {
        return Some((k, s));
    }
    match (
        non_empty(option_env!("SYNAPSE_LASTFM_API_KEY")),
        non_empty(option_env!("SYNAPSE_LASTFM_API_SECRET")),
    ) {
        (Some(k), Some(s)) => Some((k, s)),
        _ => None,
    }
}

/// Result of one `auth.getSession` poll during the browser connect flow.
pub enum SessionPoll {
    /// Approved; session stored. Carries the Last.fm username.
    Authorized(String),
    /// Not approved yet (error 14) or a transient failure: keep polling.
    Pending,
    /// Terminal failure (expired token, invalid key, ...).
    Failed(String),
}

/// Credentials and token for one in-flight browser connect attempt.
#[derive(Clone)]
pub struct PendingBrowserAuth {
    pub generation: u64,
    pub api_key: String,
    pub api_secret: String,
    pub token: String,
    pub auth_url: String,
    /// Whether these are the user's own keys (persisted) or Synapse's built-in ones.
    pub own_key: bool,
}

struct AuthFlow {
    generation: u64,
    phase: LastfmConnectPhase,
    auth_url: Option<String>,
    error: Option<String>,
    expires_at_ms: Option<i64>,
}

enum ApiError {
    Lastfm(i64, String),
    Transport(String),
}

impl ApiError {
    fn message(&self) -> String {
        match self {
            ApiError::Lastfm(code, msg) => format!("Last.fm error {}: {}", code, msg),
            ApiError::Transport(msg) => msg.clone(),
        }
    }
}

/// Eligible scrobble emitted by `ScrobbleTracker` once the strict Last.fm rules are satisfied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrobbleCandidate {
    pub artist: String,
    pub track: String,
    pub album: Option<String>,
    pub timestamp: i64,
    pub duration_sec: i64,
}

#[derive(Debug, Default)]
pub struct ScrobbleEvents {
    pub now_playing: Option<Track>,
    pub scrobble: Option<ScrobbleCandidate>,
}

/// Strict Last.fm scrobbling state machine.
///
/// Rules enforced:
/// - Tracks actual played wall-clock time via monotonic `Instant` ONLY while `is_playing == true`.
/// - Paused time and scrubbed jumps NEVER count toward `accumulated_play_ms`.
/// - Eligible ONLY when `duration_ms > 30_000` AND `accumulated_play_ms >= min(duration_ms / 2, 240_000)`.
/// - Repeated tracks (Repeat One / replaying same track) detect position loop reset near 0 after a
///   completed pass and cleanly start a new scrobble pass.
/// - Skipped tracks before threshold discard the candidate cleanly.
pub struct ScrobbleTracker {
    active_track: Option<Track>,
    started_at_unix: i64,
    accumulated_play_ms: u64,
    last_tick_instant: Option<Instant>,
    last_position_ms: u64,
    duration_ms: u64,
    scrobbled_current_pass: bool,
}

impl Default for ScrobbleTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl ScrobbleTracker {
    pub fn new() -> Self {
        Self {
            active_track: None,
            started_at_unix: 0,
            accumulated_play_ms: 0,
            last_tick_instant: None,
            last_position_ms: 0,
            duration_ms: 0,
            scrobbled_current_pass: false,
        }
    }

    pub fn update(&mut self, snapshot: &PlaybackSnapshot) -> ScrobbleEvents {
        self.update_at(snapshot, Instant::now(), Utc::now().timestamp())
    }

    /// Deterministic time-injected update entrypoint (also used by unit tests).
    pub fn update_at(
        &mut self,
        snapshot: &PlaybackSnapshot,
        now_instant: Instant,
        now_unix: i64,
    ) -> ScrobbleEvents {
        let mut events = ScrobbleEvents::default();

        let Some(track) = snapshot.current_track.as_ref() else {
            self.last_tick_instant = None;
            return events;
        };

        let resolved_duration = if snapshot.duration_ms > 0 {
            snapshot.duration_ms
        } else {
            track.duration_ms
        };

        let is_new_track = self
            .active_track
            .as_ref()
            .map(|t| t.id != track.id)
            .unwrap_or(true);

        if is_new_track {
            // Skipped track before threshold is discarded cleanly; begin new pass
            self.active_track = Some(track.clone());
            self.started_at_unix = now_unix;
            self.accumulated_play_ms = 0;
            self.duration_ms = resolved_duration;
            self.scrobbled_current_pass = false;
            self.last_position_ms = snapshot.position_ms;
            self.last_tick_instant = if snapshot.is_playing {
                events.now_playing = Some(track.clone());
                Some(now_instant)
            } else {
                None
            };
            return events;
        }

        // Same track — keep duration fresh if initially 0
        if resolved_duration > 0 {
            self.duration_ms = resolved_duration;
        }

        // Detect Repeat One / replay loop reset after a completed scrobble pass
        let loop_threshold_high = (self.duration_ms / 3).clamp(10_000, 30_000);
        let looped_back = self.scrobbled_current_pass
            && self.last_position_ms >= loop_threshold_high
            && snapshot.position_ms < 5_000;

        if looped_back {
            self.started_at_unix = now_unix;
            self.accumulated_play_ms = 0;
            self.scrobbled_current_pass = false;
            self.last_position_ms = snapshot.position_ms;
            self.last_tick_instant = if snapshot.is_playing {
                events.now_playing = Some(track.clone());
                Some(now_instant)
            } else {
                None
            };
            return events;
        }

        // Accumulate ONLY actual playing wall-clock time via monotonic Instant
        if snapshot.is_playing {
            if let Some(prev) = self.last_tick_instant {
                let delta_ms = now_instant.saturating_duration_since(prev).as_millis() as u64;
                self.accumulated_play_ms = self.accumulated_play_ms.saturating_add(delta_ms);
            } else {
                // Transitioned from paused -> playing
                events.now_playing = Some(track.clone());
            }
            self.last_tick_instant = Some(now_instant);
        } else {
            // Paused: stop monotonic accumulation cleanly
            self.last_tick_instant = None;
        }

        self.last_position_ms = snapshot.position_ms;

        // Evaluate strict Last.fm scrobble eligibility
        if !self.scrobbled_current_pass && self.duration_ms > 30_000 {
            let threshold_ms = (self.duration_ms / 2).min(240_000);
            if self.accumulated_play_ms >= threshold_ms {
                self.scrobbled_current_pass = true;
                let album = if track.album_title.trim().is_empty() {
                    None
                } else {
                    Some(track.album_title.clone())
                };
                events.scrobble = Some(ScrobbleCandidate {
                    artist: track.artist_name.clone(),
                    track: track.title.clone(),
                    album,
                    timestamp: self.started_at_unix,
                    duration_sec: (self.duration_ms / 1_000) as i64,
                });
            }
        }

        events
    }

    pub fn reset(&mut self) {
        self.active_track = None;
        self.started_at_unix = 0;
        self.accumulated_play_ms = 0;
        self.last_tick_instant = None;
        self.last_position_ms = 0;
        self.duration_ms = 0;
        self.scrobbled_current_pass = false;
    }

    pub fn accumulated_play_ms(&self) -> u64 {
        self.accumulated_play_ms
    }

    pub fn is_scrobbled_current_pass(&self) -> bool {
        self.scrobbled_current_pass
    }
}

#[derive(Clone, Default)]
struct LastfmCredentials {
    /// The user's own API key/secret (Settings → "Use your own API key").
    api_key: Option<String>,
    api_secret: Option<String>,
    session_key: Option<String>,
    username: Option<String>,
    /// API key the session was issued for; `None` for sessions made before this was tracked.
    session_api_key: Option<String>,
}

/// Last.fm API v2.0 Desktop client with secure Credential Manager storage,
/// Now Playing updates, strict scrobble tracking, and offline SQLite outbox flushing.
pub struct LastfmClient {
    db: Arc<Database>,
    http: reqwest::Client,
    creds: RwLock<LastfmCredentials>,
    tracker: Mutex<ScrobbleTracker>,
    flush_lock: tokio::sync::Mutex<()>,
    enabled: AtomicBool,
    auth_flow: Mutex<AuthFlow>,
}

impl LastfmClient {
    pub fn new(db: Arc<Database>, http: reqwest::Client, enabled: bool) -> Self {
        let loaded = load_credentials(&db);
        Self {
            db,
            http,
            creds: RwLock::new(loaded),
            tracker: Mutex::new(ScrobbleTracker::new()),
            flush_lock: tokio::sync::Mutex::new(()),
            enabled: AtomicBool::new(enabled),
            auth_flow: Mutex::new(AuthFlow {
                generation: 0,
                phase: LastfmConnectPhase::Idle,
                auth_url: None,
                error: None,
                expires_at_ms: None,
            }),
        }
    }

    pub(crate) fn reset_playback(&self) {
        if let Ok(mut tracker) = self.tracker.lock() { tracker.reset(); }
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_api_credentials(&self, api_key: Option<String>, api_secret: Option<String>) {
        let key = api_key.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let secret = api_secret
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        if let Some(ref k) = key {
            let _ = self.db.set_kv(KV_LASTFM_API_KEY, k);
        }
        if let Some(ref s) = secret {
            let _ = self.db.set_kv(KV_LASTFM_API_SECRET, s);
        }

        if let Ok(mut guard) = self.creds.write() {
            if key.is_some() {
                guard.api_key = key;
            }
            if secret.is_some() {
                guard.api_secret = secret;
            }
        }
    }

    /// Forgets the user's own API key/secret so the built-in credentials are used again.
    pub fn clear_user_api_credentials(&self) {
        let _ = self.db.delete_kv(KV_LASTFM_API_KEY);
        let _ = self.db.delete_kv(KV_LASTFM_API_SECRET);
        if let Ok(mut guard) = self.creds.write() {
            guard.api_key = None;
            guard.api_secret = None;
        }
    }

    fn user_api_pair(&self) -> Option<(String, String)> {
        let guard = self.creds.read().ok()?;
        match (
            non_empty(guard.api_key.as_deref()),
            non_empty(guard.api_secret.as_deref()),
        ) {
            (Some(k), Some(s)) => Some((k, s)),
            _ => None,
        }
    }

    pub fn has_own_api_key(&self) -> bool {
        self.user_api_pair().is_some()
    }

    /// The key/secret pair that signs calls for the stored session: the pair whose key the
    /// session was issued for, else (legacy sessions) the user's own pair, else the built-in one.
    fn session_api_pair(&self) -> Option<(String, String)> {
        let session_api_key = self
            .creds
            .read()
            .ok()
            .and_then(|c| c.session_api_key.clone());
        let user = self.user_api_pair();
        let builtin = builtin_api_credentials();
        match session_api_key {
            Some(bound) => [user, builtin]
                .into_iter()
                .flatten()
                .find(|(k, _)| *k == bound),
            None => user.or(builtin),
        }
    }

    pub fn is_connected(&self) -> bool {
        let has_session = self
            .creds
            .read()
            .map(|c| c.session_key.as_deref().map(|s| !s.is_empty()).unwrap_or(false))
            .unwrap_or(false);
        has_session && self.session_api_pair().is_some()
    }

    pub fn username(&self) -> Option<String> {
        self.creds.read().ok().and_then(|c| c.username.clone())
    }

    pub fn pending_scrobbles(&self) -> usize {
        self.db.pending_scrobble_count()
    }

    /// `auth.getToken`: returns a request token and the last.fm approval URL for it.
    async fn request_token(&self, api_key: &str, api_secret: &str) -> Result<LastfmAuthInit, String> {
        let mut params = BTreeMap::new();
        params.insert("method".to_string(), "auth.getToken".to_string());
        params.insert("api_key".to_string(), api_key.to_string());

        let sig = sign_params(&params, api_secret);
        params.insert("api_sig".to_string(), sig);
        params.insert("format".to_string(), "json".to_string());

        let resp = self
            .http
            .get(LASTFM_API_URL)
            .query(&params)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("Last.fm auth.getToken network error: {}", e))?;

        let json: Value = resp
            .json()
            .await
            .map_err(|e| format!("Last.fm auth.getToken parse error: {}", e))?;

        check_lastfm_error(&json)?;

        let token = json
            .get("token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Last.fm response missing token".to_string())?
            .to_string();

        let auth_url = format!(
            "https://www.last.fm/api/auth/?api_key={}&token={}",
            urlencoding::encode(api_key),
            urlencoding::encode(&token)
        );

        Ok(LastfmAuthInit { token, auth_url })
    }

    /// `auth.getSession`: exchanges an approved token for `(session_key, username)`.
    async fn fetch_session(
        &self,
        api_key: &str,
        api_secret: &str,
        token: &str,
    ) -> Result<(String, String), ApiError> {
        let mut params = BTreeMap::new();
        params.insert("method".to_string(), "auth.getSession".to_string());
        params.insert("api_key".to_string(), api_key.to_string());
        params.insert("token".to_string(), token.to_string());

        let sig = sign_params(&params, api_secret);
        params.insert("api_sig".to_string(), sig);
        params.insert("format".to_string(), "json".to_string());

        let resp = self
            .http
            .get(LASTFM_API_URL)
            .query(&params)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| ApiError::Transport(format!("Last.fm auth.getSession network error: {}", e)))?;

        let json: Value = resp
            .json()
            .await
            .map_err(|e| ApiError::Transport(format!("Last.fm auth.getSession parse error: {}", e)))?;

        if let Some(code) = json.get("error").and_then(|v| v.as_i64()) {
            let msg = json
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Last.fm API error")
                .to_string();
            return Err(ApiError::Lastfm(code, msg));
        }

        let session_key = json
            .pointer("/session/key")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::Transport("Last.fm auth.getSession response missing session.key".into())
            })?
            .to_string();
        let username = json
            .pointer("/session/name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::Transport("Last.fm auth.getSession response missing session.name".into())
            })?
            .to_string();
        Ok((session_key, username))
    }

    /// Persists a fresh session bound to `api_key` and makes it live.
    fn store_session(&self, api_key: &str, session_key: &str, username: &str) {
        save_session(&self.db, session_key, username);
        let _ = self.db.set_kv(KV_LASTFM_SESSION_API_KEY, api_key);
        if let Ok(mut guard) = self.creds.write() {
            guard.session_key = Some(session_key.to_string());
            guard.username = Some(username.to_string());
            guard.session_api_key = Some(api_key.to_string());
        }
        info!("Authenticated Last.fm account: {}", username);
    }

    /// Step 1 of Last.fm Desktop Auth (`auth.getToken`) with explicit user API credentials.
    pub async fn start_auth(
        &self,
        api_key: String,
        api_secret: String,
    ) -> Result<LastfmAuthInit, String> {
        let api_key = api_key.trim().to_string();
        let api_secret = api_secret.trim().to_string();
        if api_key.is_empty() || api_secret.is_empty() {
            return Err("Last.fm API key and API secret are required".to_string());
        }

        self.set_api_credentials(Some(api_key.clone()), Some(api_secret.clone()));
        self.request_token(&api_key, &api_secret).await
    }

    /// Step 2 of Last.fm Desktop Auth (`auth.getSession`) with explicit API credentials.
    pub async fn complete_auth(
        &self,
        api_key: &str,
        api_secret: &str,
        token: &str,
    ) -> Result<String, String> {
        let api_key = api_key.trim();
        let api_secret = api_secret.trim();
        let token = token.trim();
        if api_key.is_empty() || api_secret.is_empty() || token.is_empty() {
            return Err("Last.fm api_key, api_secret, and token are required".to_string());
        }

        let (session_key, username) = self
            .fetch_session(api_key, api_secret, token)
            .await
            .map_err(|e| e.message())?;

        self.set_api_credentials(Some(api_key.to_string()), Some(api_secret.to_string()));
        self.store_session(api_key, &session_key, &username);
        Ok(username)
    }

    /// Convenience wrapper for IPC `lastfm_complete_auth(token)` using API credentials saved during `start_auth`.
    pub async fn complete_auth_with_stored_keys(&self, token: &str) -> Result<String, String> {
        let (api_key, api_secret) = {
            let guard = self
                .creds
                .read()
                .map_err(|_| "Last.fm credentials lock poisoned".to_string())?;
            (guard.api_key.clone(), guard.api_secret.clone())
        };

        let api_key = api_key
            .or_else(|| self.db.get_kv(KV_LASTFM_API_KEY))
            .ok_or_else(|| "Last.fm API key not configured; call start_auth first".to_string())?;
        let api_secret = api_secret
            .or_else(|| self.db.get_kv(KV_LASTFM_API_SECRET))
            .ok_or_else(|| "Last.fm API secret not configured; call start_auth first".to_string())?;

        self.complete_auth(&api_key, &api_secret, token).await
    }

    // ------------------------------------------------------------------
    // One-click browser connect
    // ------------------------------------------------------------------

    /// Picks the credentials for a browser connect: explicit user keys (saved, they override
    /// the built-in ones), else Synapse's built-in key (any saved user keys are forgotten),
    /// else previously saved user keys. Returns `(api_key, api_secret, own_key)`.
    pub fn resolve_connect_credentials(
        &self,
        api_key: Option<String>,
        api_secret: Option<String>,
    ) -> Result<(String, String, bool), String> {
        let key = non_empty(api_key.as_deref());
        let secret = non_empty(api_secret.as_deref());
        match (key, secret) {
            (Some(k), Some(s)) => {
                self.set_api_credentials(Some(k.clone()), Some(s.clone()));
                Ok((k, s, true))
            }
            (Some(_), None) | (None, Some(_)) => {
                Err("Enter both the Last.fm API key and its shared secret".to_string())
            }
            (None, None) => {
                if let Some((k, s)) = builtin_api_credentials() {
                    self.clear_user_api_credentials();
                    Ok((k, s, false))
                } else if let Some((k, s)) = self.user_api_pair() {
                    Ok((k, s, true))
                } else {
                    Err("This build of Synapse has no Last.fm API key. Add your own under \"Use your own API key\".".to_string())
                }
            }
        }
    }

    fn update_flow<F: FnOnce(&mut AuthFlow)>(&self, generation: Option<u64>, f: F) -> bool {
        match self.auth_flow.lock() {
            Ok(mut flow) => {
                if generation.map(|g| g != flow.generation).unwrap_or(false) {
                    return false;
                }
                f(&mut flow);
                true
            }
            Err(_) => false,
        }
    }

    /// Starts a browser connect: cancels any running attempt, gets a token and switches the
    /// flow to `Waiting`. The caller opens `auth_url` and drives `poll_browser_auth`.
    pub async fn begin_browser_auth(
        &self,
        api_key: String,
        api_secret: String,
        own_key: bool,
    ) -> Result<PendingBrowserAuth, String> {
        let generation = {
            let mut flow = self
                .auth_flow
                .lock()
                .map_err(|_| "Last.fm auth state lock poisoned".to_string())?;
            flow.generation = flow.generation.wrapping_add(1);
            flow.phase = LastfmConnectPhase::Waiting;
            flow.auth_url = None;
            flow.error = None;
            flow.expires_at_ms = None;
            flow.generation
        };

        match self.request_token(&api_key, &api_secret).await {
            Ok(init) => {
                let expires_at_ms = Utc::now().timestamp_millis() + AUTH_POLL_TIMEOUT.as_millis() as i64;
                let still_current = self.update_flow(Some(generation), |flow| {
                    flow.auth_url = Some(init.auth_url.clone());
                    flow.expires_at_ms = Some(expires_at_ms);
                });
                if !still_current {
                    return Err("Last.fm connect was cancelled".to_string());
                }
                Ok(PendingBrowserAuth {
                    generation,
                    api_key,
                    api_secret,
                    token: init.token,
                    auth_url: init.auth_url,
                    own_key,
                })
            }
            Err(e) => {
                self.fail_browser_auth(generation, e.clone());
                Err(e)
            }
        }
    }

    /// True while `generation` is still the live connect attempt (not cancelled or superseded).
    pub fn is_auth_current(&self, generation: u64) -> bool {
        self.auth_flow
            .lock()
            .map(|f| f.generation == generation && f.phase == LastfmConnectPhase::Waiting)
            .unwrap_or(false)
    }

    /// One `auth.getSession` attempt. On approval the session is stored and the flow
    /// switches to `Connected`.
    pub async fn poll_browser_auth(&self, pending: &PendingBrowserAuth) -> SessionPoll {
        match self
            .fetch_session(&pending.api_key, &pending.api_secret, &pending.token)
            .await
        {
            Ok((session_key, username)) => {
                if !self.is_auth_current(pending.generation) {
                    // Cancelled while the request was in flight: don't connect behind the user's back.
                    return SessionPoll::Failed("Last.fm connect was cancelled".to_string());
                }
                self.store_session(&pending.api_key, &session_key, &username);
                self.update_flow(Some(pending.generation), |flow| {
                    flow.phase = LastfmConnectPhase::Connected;
                    flow.auth_url = None;
                    flow.error = None;
                    flow.expires_at_ms = None;
                });
                SessionPoll::Authorized(username)
            }
            Err(ApiError::Lastfm(LFM_ERR_UNAUTHORIZED_TOKEN, _)) => SessionPoll::Pending,
            // Service offline / temporary error / rate limited: try again next tick.
            Err(ApiError::Lastfm(11 | 16 | 29, msg)) => {
                debug!("Last.fm auth.getSession transient error: {}", msg);
                SessionPoll::Pending
            }
            Err(ApiError::Lastfm(LFM_ERR_TOKEN_EXPIRED, _)) => SessionPoll::Failed(
                "The Last.fm approval link expired. Try connecting again.".to_string(),
            ),
            Err(ApiError::Lastfm(code, msg)) => {
                SessionPoll::Failed(format!("Last.fm refused the connection ({}): {}", code, msg))
            }
            Err(ApiError::Transport(msg)) => {
                debug!("{}", msg);
                SessionPoll::Pending
            }
        }
    }

    /// Ends the attempt `generation` with an error shown in the UI.
    pub fn fail_browser_auth(&self, generation: u64, message: String) {
        warn!("Last.fm browser connect failed: {}", message);
        self.update_flow(Some(generation), |flow| {
            flow.phase = LastfmConnectPhase::Error;
            flow.error = Some(message);
            flow.auth_url = None;
            flow.expires_at_ms = None;
        });
    }

    /// Cancels any running browser connect attempt.
    pub fn cancel_browser_auth(&self) {
        self.update_flow(None, |flow| {
            flow.generation = flow.generation.wrapping_add(1);
            flow.phase = LastfmConnectPhase::Idle;
            flow.auth_url = None;
            flow.error = None;
            flow.expires_at_ms = None;
        });
    }

    /// Current state of the connect flow, folded with the stored session.
    pub fn connect_status(&self) -> LastfmConnectStatus {
        let (phase, auth_url, error, expires_at_ms) = self
            .auth_flow
            .lock()
            .map(|f| (f.phase, f.auth_url.clone(), f.error.clone(), f.expires_at_ms))
            .unwrap_or((LastfmConnectPhase::Idle, None, None, None));
        let connected = self.is_connected();
        let phase = match phase {
            LastfmConnectPhase::Waiting | LastfmConnectPhase::Error => phase,
            _ if connected => LastfmConnectPhase::Connected,
            _ => LastfmConnectPhase::Idle,
        };
        LastfmConnectStatus {
            phase,
            auth_url,
            username: if connected { self.username() } else { None },
            error,
            expires_at_ms,
            builtin_key_available: builtin_api_credentials().is_some(),
            has_own_key: self.has_own_api_key(),
        }
    }

    /// Disconnects Last.fm and removes stored session key & username from Credential Manager and SQLite.
    pub fn disconnect(&self) {
        self.cancel_browser_auth();
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_SK_USER) {
            let _ = entry.delete_credential();
        }
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USERNAME_USER) {
            let _ = entry.delete_credential();
        }
        let _ = self.db.delete_kv(KV_LASTFM_SK);
        let _ = self.db.delete_kv(KV_LASTFM_USER);
        let _ = self.db.delete_kv(KV_LASTFM_SESSION_API_KEY);

        if let Ok(mut guard) = self.creds.write() {
            guard.session_key = None;
            guard.username = None;
            guard.session_api_key = None;
        }
        if let Ok(mut tracker) = self.tracker.lock() {
            tracker.reset();
        }
        info!("Disconnected Last.fm session");
    }

    /// Processes a playback snapshot through the strict `ScrobbleTracker`, persists eligible
    /// scrobbles immediately into SQLite, and spawns background `updateNowPlaying` / `flush_scrobbles`.
    pub fn on_playback_snapshot(self: &Arc<Self>, snapshot: &PlaybackSnapshot) {
        if !self.is_enabled() {
            return;
        }

        let events = match self.tracker.lock() {
            Ok(mut tracker) => tracker.update(snapshot),
            Err(_) => return,
        };

        if let Some(candidate) = events.scrobble {
            if let Err(e) = self.db.enqueue_scrobble(
                &candidate.artist,
                &candidate.track,
                candidate.album.as_deref(),
                candidate.timestamp,
                candidate.duration_sec,
            ) {
                warn!("Failed to enqueue scrobble in SQLite: {}", e);
            } else {
                debug!(
                    "Queued Last.fm scrobble: {} - {} (ts={})",
                    candidate.artist, candidate.track, candidate.timestamp
                );
                if self.is_connected() {
                    let this = Arc::clone(self);
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            if let Err(e) = this.flush_scrobbles().await {
                                debug!("Background Last.fm scrobble flush deferred: {}", e);
                            }
                        });
                    }
                }
            }
        }

        if let Some(track) = events.now_playing {
            if self.is_connected() {
                let this = Arc::clone(self);
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        if let Err(e) = this.update_now_playing(&track).await {
                            debug!("Last.fm updateNowPlaying failed: {}", e);
                        }
                    });
                }
            }
        }
    }

    /// Sends `track.updateNowPlaying` to Last.fm when connected and enabled.
    pub async fn update_now_playing(&self, track: &Track) -> Result<(), String> {
        if !self.is_enabled() {
            return Ok(());
        }
        let (api_key, api_secret, sk) = self.require_auth_triplet()?;

        let mut params = BTreeMap::new();
        params.insert("method".to_string(), "track.updateNowPlaying".to_string());
        params.insert("api_key".to_string(), api_key);
        params.insert("sk".to_string(), sk);
        params.insert("artist".to_string(), track.artist_name.clone());
        params.insert("track".to_string(), track.title.clone());
        if !track.album_title.trim().is_empty() {
            params.insert("album".to_string(), track.album_title.clone());
        }
        if track.duration_ms > 0 {
            params.insert(
                "duration".to_string(),
                ((track.duration_ms / 1_000).max(1)).to_string(),
            );
        }

        let sig = sign_params(&params, &api_secret);
        params.insert("api_sig".to_string(), sig);
        params.insert("format".to_string(), "json".to_string());

        let resp = self
            .http
            .post(LASTFM_API_URL)
            .form(&params)
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("Last.fm updateNowPlaying network error: {}", e))?;

        let json: Value = resp
            .json()
            .await
            .map_err(|e| format!("Last.fm updateNowPlaying parse error: {}", e))?;

        check_lastfm_error(&json)?;
        Ok(())
    }

    /// Flushes queued offline scrobbles from SQLite in batches of up to 50 via `track.scrobble`.
    /// Deletes accepted rows and increments attempts on transient failures for automatic retry.
    pub async fn flush_scrobbles(&self) -> Result<usize, String> {
        if !self.is_enabled() {
            return Ok(0);
        }
        let _guard = self.flush_lock.lock().await;

        let (api_key, api_secret, sk) = match self.require_auth_triplet() {
            Ok(triplet) => triplet,
            Err(_) => return Ok(0),
        };

        let mut total_flushed = 0usize;

        loop {
            let batch = self.db.get_pending_scrobbles(50);
            if batch.is_empty() {
                break;
            }

            let ids: Vec<i64> = batch.iter().map(|s| s.id).collect();
            let mut params = BTreeMap::new();
            params.insert("method".to_string(), "track.scrobble".to_string());
            params.insert("api_key".to_string(), api_key.clone());
            params.insert("sk".to_string(), sk.clone());

            for (i, item) in batch.iter().enumerate() {
                params.insert(format!("artist[{}]", i), item.artist.clone());
                params.insert(format!("track[{}]", i), item.track.clone());
                params.insert(format!("timestamp[{}]", i), item.timestamp.to_string());
                if let Some(ref album) = item.album {
                    if !album.trim().is_empty() {
                        params.insert(format!("album[{}]", i), album.clone());
                    }
                }
                if item.duration_sec > 0 {
                    params.insert(format!("duration[{}]", i), item.duration_sec.to_string());
                }
            }

            let sig = sign_params(&params, &api_secret);
            params.insert("api_sig".to_string(), sig);
            params.insert("format".to_string(), "json".to_string());

            let resp = match self
                .http
                .post(LASTFM_API_URL)
                .form(&params)
                .timeout(std::time::Duration::from_secs(15))
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    self.db.increment_scrobble_attempts(&ids);
                    return Err(format!("Last.fm track.scrobble network error: {}", e));
                }
            };

            let status = resp.status();
            let json: Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    self.db.increment_scrobble_attempts(&ids);
                    return Err(format!("Last.fm track.scrobble parse error ({}): {}", status, e));
                }
            };

            if let Some(err_code) = json.get("error").and_then(|v| v.as_i64()) {
                let msg = json
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown Last.fm error");
                // Transient errors: 11 (Service Offline), 16 (Temporary Error), 29 (Rate Limit)
                if matches!(err_code, 11 | 16 | 29) || status.is_server_error() {
                    self.db.increment_scrobble_attempts(&ids);
                }
                return Err(format!("Last.fm error {}: {}", err_code, msg));
            }

            if !status.is_success() {
                self.db.increment_scrobble_attempts(&ids);
                return Err(format!("Last.fm HTTP {}", status));
            }

            self.db.delete_scrobbles(&ids);
            total_flushed += batch.len();

            if batch.len() < 50 {
                break;
            }
        }

        if total_flushed > 0 {
            info!("Flushed {} scrobble(s) to Last.fm", total_flushed);
        }
        Ok(total_flushed)
    }

    fn require_auth_triplet(&self) -> Result<(String, String, String), String> {
        let sk = self
            .creds
            .read()
            .map_err(|_| "Last.fm credentials lock poisoned".to_string())?
            .session_key
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Last.fm not authenticated".to_string())?;
        let (api_key, api_secret) = self
            .session_api_pair()
            .ok_or_else(|| "Last.fm API key not set".to_string())?;
        Ok((api_key, api_secret, sk))
    }
}

/// Computes Last.fm API v2.0 UTF-8 MD5 signature (`api_sig`):
/// sorts parameters alphabetically by key (excluding `format` and `callback`),
/// concatenates `key + value`, appends `api_secret`, and returns lowercase hex MD5.
pub fn sign_params(params: &BTreeMap<String, String>, api_secret: &str) -> String {
    let mut hasher = Md5::new();
    for (k, v) in params {
        if k == "format" || k == "callback" {
            continue;
        }
        hasher.update(k.as_bytes());
        hasher.update(v.as_bytes());
    }
    hasher.update(api_secret.as_bytes());
    hex::encode(hasher.finalize())
}

fn check_lastfm_error(json: &Value) -> Result<(), String> {
    if let Some(code) = json.get("error").and_then(|v| v.as_i64()) {
        let msg = json
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Last.fm API error");
        return Err(format!("Last.fm error {}: {}", code, msg));
    }
    Ok(())
}

fn load_credentials(db: &Database) -> LastfmCredentials {
    let session_key = keyring::Entry::new(KEYRING_SERVICE, KEYRING_SK_USER)
        .ok()
        .and_then(|e| e.get_password().ok())
        .filter(|s| !s.is_empty())
        .or_else(|| db.get_kv(KV_LASTFM_SK).filter(|s| !s.is_empty()));

    let username = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USERNAME_USER)
        .ok()
        .and_then(|e| e.get_password().ok())
        .filter(|s| !s.is_empty())
        .or_else(|| db.get_kv(KV_LASTFM_USER).filter(|s| !s.is_empty()));

    let settings = db.get_settings();
    let api_key = settings
        .lastfm_api_key
        .filter(|s| !s.trim().is_empty())
        .or_else(|| db.get_kv(KV_LASTFM_API_KEY).filter(|s| !s.is_empty()));
    let api_secret = settings
        .lastfm_api_secret
        .filter(|s| !s.trim().is_empty())
        .or_else(|| db.get_kv(KV_LASTFM_API_SECRET).filter(|s| !s.is_empty()));

    let session_api_key = db
        .get_kv(KV_LASTFM_SESSION_API_KEY)
        .filter(|s| !s.is_empty());

    LastfmCredentials {
        api_key,
        api_secret,
        session_key,
        username,
        session_api_key,
    }
}

fn save_session(db: &Database, session_key: &str, username: &str) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_SK_USER) {
        let _ = entry.set_password(session_key);
    }
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USERNAME_USER) {
        let _ = entry.set_password(username);
    }
    // Safe persistent fallback in SQLite KV store
    let _ = db.set_kv(KV_LASTFM_SK, session_key);
    let _ = db.set_kv(KV_LASTFM_USER, username);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ProviderKind;
    use std::time::Duration;

    fn make_track(id: &str, duration_ms: u64) -> Track {
        Track {
            id: id.into(),
            provider: ProviderKind::Local,
            provider_id: id.into(),
            title: "Test Track".into(),
            artist_name: "Test Artist".into(),
            artist_id: None,
            album_title: "Test Album".into(),
            album_id: None,
            album_artist: None,
            track_number: Some(1),
            disc_number: Some(1),
            duration_ms,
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
    fn test_sign_params_md5_utf8() {
        let mut params = BTreeMap::new();
        params.insert("method".into(), "auth.getToken".into());
        params.insert("api_key".into(), "testkey".into());
        params.insert("format".into(), "json".into()); // must be excluded
        // Sorted: api_keytestkeymethodauth.getTokensecret
        let sig = sign_params(&params, "secret");
        let mut expected = Md5::new();
        expected.update(b"api_keytestkeymethodauth.getTokensecret");
        assert_eq!(sig, hex::encode(expected.finalize()));
    }

    #[test]
    fn test_scrobble_tracker_strict_rules_and_repeat_one() {
        let mut tracker = ScrobbleTracker::new();
        let t0 = Instant::now();
        let track = make_track("t1", 120_000); // 2 min -> threshold = 60s

        let mut snap = PlaybackSnapshot::default();
        snap.current_track = Some(track.clone());
        snap.duration_ms = 120_000;
        snap.is_playing = true;
        snap.position_ms = 0;

        // Start playback -> Now Playing emitted, no scrobble yet
        let ev = tracker.update_at(&snap, t0, 1_000);
        assert!(ev.now_playing.is_some());
        assert!(ev.scrobble.is_none());

        // Scrubbing forward to 110s after only 5s wall-clock MUST NOT trigger scrobble
        snap.position_ms = 110_000;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(5), 1_005);
        assert!(ev.scrobble.is_none());

        // Pause for 120s MUST NOT count toward accumulated play time
        snap.is_playing = false;
        let _ = tracker.update_at(&snap, t0 + Duration::from_secs(6), 1_006);
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(126), 1_126);
        assert!(ev.scrobble.is_none());

        // Resume -> Now Playing emitted again, still at 5s accumulated
        snap.is_playing = true;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(127), 1_127);
        assert!(ev.now_playing.is_some());
        assert!(ev.scrobble.is_none());

        // Play 55s more -> reaches 60s threshold -> emits scrobble ONCE!
        snap.position_ms = 90_000;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(182), 1_182);
        let scrobble = ev.scrobble.expect("expected eligible scrobble");
        assert_eq!(scrobble.timestamp, 1_000);

        // Further playback in same pass does NOT double-scrobble
        snap.position_ms = 118_000;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(200), 1_200);
        assert!(ev.scrobble.is_none());

        // Repeat One loop reset back near 0 starts a fresh pass!
        snap.position_ms = 500;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(201), 1_201);
        assert!(ev.now_playing.is_some());
        assert!(!tracker.is_scrobbled_current_pass());

        // Another 60s of play scrobbles the second pass!
        snap.position_ms = 60_500;
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(261), 1_261);
        assert_eq!(ev.scrobble.unwrap().timestamp, 1_201);
    }

    #[test]
    fn test_short_track_under_30s_never_scrobbles() {
        let mut tracker = ScrobbleTracker::new();
        let t0 = Instant::now();
        let track = make_track("short", 28_000);

        let mut snap = PlaybackSnapshot::default();
        snap.current_track = Some(track);
        snap.duration_ms = 28_000;
        snap.is_playing = true;

        let _ = tracker.update_at(&snap, t0, 1_000);
        let ev = tracker.update_at(&snap, t0 + Duration::from_secs(25), 1_025);
        assert!(ev.scrobble.is_none());
    }
}
