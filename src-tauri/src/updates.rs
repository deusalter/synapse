use crate::commands::AppState;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

async fn latest(app: AppHandle) -> Result<Option<Update>, String> {
    app.updater_builder()
        .timeout(Duration::from_secs(45))
        .build().map_err(|_| "The update configuration is unavailable.")?
        .check().await.map_err(|_| "Cannot reach a signed release feed. Check your connection or try again after the next release.".into())
}

#[tauri::command]
pub async fn check_release(app: AppHandle) -> Result<Option<String>, String> {
    Ok(latest(app).await?.map(|u| u.version))
}

#[tauri::command]
pub async fn install_release(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version: String,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let restart_handle = app.clone();
    let update = latest(app)
        .await?
        .filter(|u| u.version == version)
        .ok_or("Release changed. Check again before installing.")?;
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "Could not download and verify the update. Your installation is unchanged.")?;
    let snap = state.snapshot();
    if snap.is_playing || snap.is_buffering {
        return Err("Pause playback before installing.".into());
    }
    state.flush_session();
    update
        .install(bytes)
        .map_err(|_| "The signed update could not be installed.")?;
    // Windows hands off to the NSIS installer, which closes the app. On macOS the new bundle
    // replaces the old one in place and the running process must relaunch to use it.
    #[cfg(target_os = "macos")]
    restart_handle.request_restart();
    Ok(())
}
