pub mod discord_rpc;
pub mod lastfm;
pub mod lyric_align;
pub mod lyric_translate;
pub mod lyrics;
#[cfg(target_os = "macos")]
pub mod now_playing_macos;
pub mod smtc;

use crate::db::Database;
use crate::models::{AppSettings, LyricsDocument, PlaybackSnapshot, Track};
use discord_rpc::DiscordRpcClient;
use lastfm::LastfmClient;
use smtc::SmtcCommand;
use std::sync::{Arc, RwLock};

/// The OS media session: WinRT SMTC on Windows (a no-op stub on other non-macOS targets),
/// MPNowPlayingInfoCenter / MPRemoteCommandCenter on macOS. Both expose `is_active`,
/// `update_playback`, `clear` and `shutdown`, and report commands as [`SmtcCommand`].
#[cfg(not(target_os = "macos"))]
pub type MediaSession = smtc::WindowsSmtc;
#[cfg(target_os = "macos")]
pub type MediaSession = now_playing_macos::MacNowPlaying;

/// Unified coordinator for all SYNAPSE desktop & online integrations:
/// - Multi-source synchronized lyrics (local, NetEase YRC, LRCLIB, CJK romanization)
/// - Native Windows named-pipe Discord Rich Presence (`ActivityType::Listening`)
/// - Last.fm Desktop Auth, Now Playing & offline SQLite Scrobble Queue
/// - Native Windows WinRT System Media Transport Controls (SMTC)
pub struct IntegrationsHub {
    pub db: Arc<Database>,
    pub http: reqwest::Client,
    pub discord: Arc<DiscordRpcClient>,
    pub lastfm: Arc<LastfmClient>,
    pub smtc: Arc<RwLock<Option<MediaSession>>>,
}

impl IntegrationsHub {
    pub fn new(db: Arc<Database>, http: reqwest::Client) -> Self {
        let settings = db.get_settings();
        let discord = Arc::new(DiscordRpcClient::new(settings.discord_rpc_enabled));
        if let Some(ref cid) = settings.discord_client_id {
            if !cid.trim().is_empty() {
                discord.set_client_id(cid.clone());
            }
        }
        let lastfm = Arc::new(LastfmClient::new(
            Arc::clone(&db),
            http.clone(),
            settings.lastfm_enabled,
        ));
        lastfm.set_api_credentials(settings.lastfm_api_key, settings.lastfm_api_secret);

        Self {
            db,
            http,
            discord,
            lastfm,
            smtc: Arc::new(RwLock::new(None)),
        }
    }

    /// Attaches native Windows SMTC to the main application HWND during Tauri setup.
    /// WinRT COM binding completes asynchronously on a dedicated MTA thread; `smtc_active()`
    /// flips to `true` once bound.
    #[cfg(not(target_os = "macos"))]
    pub fn attach_smtc<F>(&self, hwnd: isize, on_command: F) -> bool
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
    {
        self.attach_smtc_with_ready(hwnd, on_command, |_| {})
    }

    /// Attaches native Windows SMTC asynchronously and invokes `on_ready` once WinRT binding
    /// succeeds or degrades. Holds the write lock while storing `instance` so `on_ready` can
    /// never observe `self.smtc` as `None`.
    #[cfg(not(target_os = "macos"))]
    pub fn attach_smtc_with_ready<F, R>(&self, hwnd: isize, on_command: F, on_ready: R) -> bool
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
        R: FnOnce(bool) + Send + 'static,
    {
        let (active, sync_failed_cb) = {
            let Ok(mut guard) = self.smtc.write() else {
                return false;
            };
            let (instance, failed_cb) = smtc::WindowsSmtc::new_with_deferred_failure(
                hwnd,
                Some(self.db.art_cache_dir.clone()),
                on_command,
                on_ready,
            );
            let active = instance.is_active();
            *guard = Some(instance);
            (active, failed_cb)
        };
        // Invoke synchronous failure callback strictly AFTER releasing `self.smtc` write lock.
        if let Some(cb) = sync_failed_cb {
            cb(false);
        }
        active
    }

    /// Attaches macOS Now Playing + remote commands (media keys, Control Center, AirPods).
    /// Call from Tauri `setup` (main thread). Commands arrive through `on_command`, exactly
    /// like the Windows SMTC buttons.
    #[cfg(target_os = "macos")]
    pub fn attach_now_playing<F>(&self, app: tauri::AppHandle, on_command: F) -> bool
    where
        F: Fn(SmtcCommand) + Send + Sync + 'static,
    {
        let instance = now_playing_macos::MacNowPlaying::new(
            app,
            Some(self.db.art_cache_dir.clone()),
            on_command,
        );
        let active = instance.is_active();
        if let Ok(mut guard) = self.smtc.write() {
            *guard = Some(instance);
        }
        active
    }

    /// Fans out a playback state update to Discord Rich Presence, Last.fm ScrobbleTracker,
    /// and Windows SMTC without blocking playback or IPC threads.
    pub fn on_playback_snapshot(&self, snapshot: &PlaybackSnapshot) {
        self.discord.update_presence(snapshot);
        self.lastfm.on_playback_snapshot(snapshot);
        if let Ok(guard) = self.smtc.read() {
            if let Some(smtc) = guard.as_ref() {
                smtc.update_playback(snapshot);
            }
        }
    }

    /// Fetches lyrics through the cached multi-source waterfall (non-blocking).
    pub async fn get_lyrics(&self, track: &Track) -> LyricsDocument {
        lyrics::fetch_lyrics(&self.db, &self.http, track).await
    }

    /// Schedules serialized, cancellable background acoustic alignment for online-fetched
    /// lyrics on a local track, invoking `on_updated` if timestamps were refined.
    pub fn schedule_local_lyrics_alignment<F>(&self, track: Track, doc: LyricsDocument, on_updated: F)
    where
        F: FnOnce(LyricsDocument) + Send + 'static,
    {
        lyrics::schedule_local_audio_alignment(Arc::clone(&self.db), track, doc, on_updated);
    }

    /// Synchronizes integration toggles and API credentials when `AppSettings` changes.
    pub fn apply_settings(&self, settings: &AppSettings) {
        self.discord.set_enabled(settings.discord_rpc_enabled);
        self.discord
            .set_client_id(settings.discord_client_id.clone().unwrap_or_default());
        self.lastfm.set_enabled(settings.lastfm_enabled);
        self.lastfm.set_api_credentials(
            settings.lastfm_api_key.clone(),
            settings.lastfm_api_secret.clone(),
        );
    }

    pub fn discord_connected(&self) -> bool {
        self.discord.is_connected()
    }

    pub fn smtc_active(&self) -> bool {
        self.smtc
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.is_active()))
            .unwrap_or(false)
    }

    pub fn shutdown(&self) {
        self.discord.clear_presence();
        self.discord.shutdown();
        if let Ok(mut guard) = self.smtc.write() {
            if let Some(smtc) = guard.take() {
                smtc.clear();
                smtc.shutdown();
            }
        }
    }
}
