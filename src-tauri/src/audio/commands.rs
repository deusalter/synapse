//! Tauri commands and startup hook for the audio engine settings.
//!
//! Register in `generate_handler!`:
//! `audio::commands::audio_get_settings, audio_set_settings, audio_list_output_devices,
//!  audio_get_status, audio_save_eq_profile, audio_delete_eq_profile, audio_load_eq_profile`
//! and call [`init`] once in `setup` before playback or Spotify connect.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::Emitter;

use super::output::{self, OutputDeviceInfo};
use super::settings::{
    live, parse_stored, AudioSettings, DeviceLostHandler, EqProfile, NormalizationMode,
    NormalizationStatus, OutputStatus, ResamplerQuality, KV_AUDIO_SETTINGS,
};
use crate::db::Database;

/// Normalization mode the current Spotify player was created with (255 = no player yet).
static SPOTIFY_NORMALIZATION: AtomicU8 = AtomicU8::new(255);

fn mode_u8(m: NormalizationMode) -> u8 {
    match m {
        NormalizationMode::Off => 0,
        NormalizationMode::Track => 1,
        NormalizationMode::Album => 2,
    }
}

/// Called by the Spotify provider when it builds a player with `mode`.
pub fn note_spotify_normalization(mode: NormalizationMode) {
    SPOTIFY_NORMALIZATION.store(mode_u8(mode), Ordering::Release);
}

/// Startup hook: loads persisted settings and gives the engine its DB and app handle.
pub fn init(db: Arc<Database>, app: Option<tauri::AppHandle>) {
    let stored = db.get_kv(KV_AUDIO_SETTINGS).map(|raw| parse_stored(&raw));
    live().attach(db, app);
    if let Some(s) = stored {
        live().apply(s);
    }
}

/// Lets the app pause playback when the playing device disappears. The handler runs on
/// its own thread; it may call `AppState` pause logic, including async work via a runtime.
pub fn set_device_lost_handler(handler: DeviceLostHandler) {
    live().set_device_lost_handler(handler);
}

fn save_and_emit(app: &tauri::AppHandle, s: AudioSettings) -> Result<AudioSettings, String> {
    let applied = live().apply(s);
    live().persist()?;
    let _ = app.emit("synapse://audio-settings", applied.clone());
    Ok(applied)
}

#[tauri::command]
pub fn audio_get_settings() -> AudioSettings {
    live().settings()
}

/// Applies immediately: EQ and resampler on the next audio block, device/exclusive by
/// reopening live streams, normalization on the next local track (Spotify: next player).
#[tauri::command]
pub fn audio_set_settings(app: tauri::AppHandle, settings: AudioSettings) -> Result<AudioSettings, String> {
    save_and_emit(&app, settings)
}

#[tauri::command]
pub async fn audio_list_output_devices() -> Result<Vec<OutputDeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(output::list_output_devices)
        .await
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEngineStatus {
    pub local: OutputStatus,
    pub spotify: OutputStatus,
    pub local_held: bool,
    pub spotify_held: bool,
    pub normalization: NormalizationStatus,
    pub resampler: ResamplerQuality,
    /// Mode the Spotify player was built with; `None` before Spotify connects.
    pub spotify_normalization: Option<NormalizationMode>,
    /// True when the Spotify player must reconnect for a normalization change to apply.
    pub spotify_normalization_pending: bool,
}

pub fn status() -> AudioEngineStatus {
    let s = live().settings();
    let sp = match SPOTIFY_NORMALIZATION.load(Ordering::Acquire) {
        0 => Some(NormalizationMode::Off),
        1 => Some(NormalizationMode::Track),
        2 => Some(NormalizationMode::Album),
        _ => None,
    };
    AudioEngineStatus {
        local: live().output_status(super::settings::OutputRole::Local),
        spotify: live().output_status(super::settings::OutputRole::Spotify),
        local_held: output::is_held(super::settings::OutputRole::Local),
        spotify_held: output::is_held(super::settings::OutputRole::Spotify),
        normalization: live().normalization_status(),
        resampler: s.resampler,
        spotify_normalization: sp,
        spotify_normalization_pending: sp.is_some_and(|m| m != s.normalization.mode),
    }
}

#[tauri::command]
pub fn audio_get_status() -> AudioEngineStatus {
    status()
}

/// Saves the current EQ curve as `name` (replacing a profile of that name), optionally
/// bound to an output device so it loads whenever that device starts playing.
#[tauri::command]
pub fn audio_save_eq_profile(
    app: tauri::AppHandle,
    name: String,
    device: Option<String>,
) -> Result<AudioSettings, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Profile name is empty".into());
    }
    let mut s = live().settings();
    let device = device.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    if let Some(d) = &device {
        // One profile per device: unbind it from any other profile.
        for p in &mut s.eq_profiles {
            if p.device.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(d)) {
                p.device = None;
            }
        }
    }
    let profile = EqProfile {
        name: name.clone(),
        preamp_db: s.eq.preamp_db,
        bands: s.eq.bands.clone(),
        device,
    };
    match s.eq_profiles.iter_mut().find(|p| p.name.eq_ignore_ascii_case(&name)) {
        Some(p) => *p = profile,
        None => {
            if s.eq_profiles.len() >= super::settings::MAX_EQ_PROFILES {
                return Err("Too many saved profiles".into());
            }
            s.eq_profiles.push(profile)
        }
    }
    s.active_profile = Some(name);
    save_and_emit(&app, s)
}

#[tauri::command]
pub fn audio_delete_eq_profile(app: tauri::AppHandle, name: String) -> Result<AudioSettings, String> {
    let mut s = live().settings();
    s.eq_profiles.retain(|p| p.name != name);
    if s.active_profile.as_deref() == Some(name.as_str()) {
        s.active_profile = None;
    }
    save_and_emit(&app, s)
}

#[tauri::command]
pub fn audio_load_eq_profile(app: tauri::AppHandle, name: String) -> Result<AudioSettings, String> {
    let mut s = live().settings();
    if !s.apply_profile(&name) {
        return Err(format!("No profile named {name}"));
    }
    save_and_emit(&app, s)
}
