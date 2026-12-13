//! Start only confirmed full recordings. Previews require a separate user action.
use super::*;
use crate::audio::OutputInfo;
use crate::models::{PlaybackPath, PlaybackSource};
use crate::providers::playback::{
    best_local_match, best_spotify_match, local_first, resolution_key,
};

pub(super) fn can_preview(track: &Track) -> bool {
    (is_catalog_provider(&track.provider) || track.provider == ProviderKind::Spotify)
        && track
            .preview_url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty())
}

fn path(track: &Track, source: PlaybackSource, output: OutputInfo, reason: &str) -> PlaybackPath {
    PlaybackPath {
        source,
        format: track.format.clone(),
        bitrate_kbps: track.bitrate_kbps,
        output_device: output.device,
        output_sample_rate: output.sample_rate,
        source_sample_rate: output.source_rate,
        reason: reason.into(),
    }
}

// Reuse the exact recording (including timing) across preloads and plays. A bare
// artist/title URI from the legacy playlist cache cannot distinguish editions.
pub(super) async fn spotify_match(
    db: &Database,
    providers: &ProviderHub,
    track: &Track,
) -> Result<Option<Track>, String> {
    let key = resolution_key(track);
    if let Some(candidate) = db
        .get_cached_json(&key)
        .and_then(|json| serde_json::from_str::<Track>(&json).ok())
    {
        if let Some(hit) = best_spotify_match(&[candidate], track) {
            return Ok(Some(hit));
        }
    }
    let query = format!("{} {}", track.title, track.artist_name);
    let results = providers.spotify.pathfinder_search(&query, 12).await?;
    let matched = best_spotify_match(&results.tracks, track);
    if let Some(json) = matched.as_ref().and_then(|t| serde_json::to_string(t).ok()) {
        db.set_cached_json(&key, &json, 30 * 24 * 3600);
    }
    Ok(matched)
}

pub(super) async fn local_match(db: &Arc<Database>, track: &Track) -> Option<Track> {
    let db = Arc::clone(db);
    let track = track.clone();
    tokio::task::spawn_blocking(move || best_local_match(&db, &track))
        .await
        .ok()
        .flatten()
}

impl AppState {
    async fn start_local_recording(
        &self,
        track: &mut Track,
        local: &Track,
        gen: u64,
        reason: &str,
    ) -> Result<PlaybackPath, String> {
        let file = local
            .stream_uri
            .clone()
            .ok_or("Local track has no file path")?;
        let dur = self
            .play_local_guarded(file, Self::compute_track_seed(track), gen)
            .await?
            .ok_or("Playback superseded")?;
        track.duration_ms = if dur > 0 { dur } else { local.duration_ms };
        track.format.clone_from(&local.format);
        track.bitrate_kbps = local.bitrate_kbps;
        track.is_preview_only = false;
        // Don't attach a filesystem path to an external catalog entry.
        if is_catalog_provider(&track.provider) {
            track.stream_uri = None;
        }
        Ok(path(
            track,
            PlaybackSource::Local,
            self.audio.output_info(),
            reason,
        ))
    }

    async fn start_spotify_recording(
        &self,
        track: &mut Track,
        position_ms: u64,
        gen: u64,
    ) -> Result<PlaybackPath, String> {
        let catalog = is_catalog_provider(&track.provider);
        if !self.ensure_spotify_session(false).await {
            return Err(
                "Spotify is offline. Check your connection or sign in under Settings.".into(),
            );
        }
        if self.is_play_gen_stale(gen) {
            return Err("Playback superseded".into());
        }
        let recording = if catalog {
            let mut found = spotify_match(&self.db, &self.providers, track).await;
            if found.is_err() && !self.is_play_gen_stale(gen) && self.recover_spotify().await {
                found = spotify_match(&self.db, &self.providers, track).await;
            }
            found
                .map_err(|e| {
                    warn!("Spotify lookup failed: {e}");
                    "Spotify search failed. Press Play to retry."
                })?
                .ok_or("No matching full recording found. Try another edition.")?
        } else {
            track.clone()
        };
        let uri = spotify_track_uri(&recording).ok_or("Missing Spotify recording")?;
        let (vol, muted) = {
            let rt = self.runtime.lock().map_err(|e| e.to_string())?;
            (rt.snapshot.volume, rt.snapshot.muted)
        };
        let spotify = &self.providers.spotify;
        let play = || async {
            if self.is_play_gen_stale(gen) {
                return Err("Playback superseded".to_string());
            }
            spotify.set_volume(if muted { 0.0 } else { vol * self.sleep_gain() }).await?;
            spotify
                .play_confirmed(&uri, position_ms as u32, &self.play_gen, gen)
                .await
        };
        let started = play().await;
        let stream =
            if started.is_err() && !self.is_play_gen_stale(gen) && self.recover_spotify().await {
                play().await
            } else {
                started
            }
            .inspect_err(|_| {
                // A previously playable recording may have been replaced or withdrawn.
                if catalog && !self.is_play_gen_stale(gen) {
                    self.db.remove_cached_json(&resolution_key(track));
                }
            })?;
        track.is_preview_only = false;
        track.format = stream.format;
        track.bitrate_kbps = stream.bitrate;
        track.stream_uri = Some(uri);
        if stream.duration_ms > 0 {
            track.duration_ms = stream.duration_ms;
        } else if recording.duration_ms > 0 {
            track.duration_ms = recording.duration_ms;
        }
        let reason = if catalog {
            "Matched this recording on Spotify."
        } else {
            "Selected directly on Spotify."
        };
        Ok(path(track, PlaybackSource::Spotify, stream.output, reason))
    }

    async fn recover_spotify(&self) -> bool {
        match self.providers.spotify.recover_session(&self.db).await {
            SessionHealth::Reconnected => {
                if let Some(st) = self.self_weak.get().and_then(|w| w.upgrade()) {
                    st.spawn_spotify_event_listener();
                }
                self.emit_provider_status().await;
                true
            }
            SessionHealth::Connected | SessionHealth::Unavailable => false,
        }
    }

    pub(super) async fn start_source(
        &self,
        track: &mut Track,
        position_ms: u64,
        gen: u64,
        preview: bool,
    ) -> Result<(PlaybackPath, u64), String> {
        let seed = Self::compute_track_seed(track);
        if preview {
            let mut url = track.preview_url.clone().ok_or("No preview available")?;
            let mut attempt = self.play_http_url_guarded(url.clone(), seed, gen).await;
            if attempt.is_err()
                && track.provider == ProviderKind::Deezer
                && !self.is_play_gen_stale(gen)
            {
                if let Some(fresh) = crate::providers::discovery::fresh_deezer_preview_url(
                    &self.providers.http,
                    &track.provider_id,
                )
                .await
                {
                    url = fresh;
                    attempt = self.play_http_url_guarded(url.clone(), seed, gen).await;
                }
            }
            let duration = attempt
                .map_err(|_| "Preview unavailable. Try again later.")?
                .ok_or("Playback superseded")?;
            track.preview_url = Some(url);
            track.is_preview_only = true;
            track.format = Some("Preview".into());
            track.bitrate_kbps = None;
            let preview_path = path(
                track,
                PlaybackSource::Preview,
                self.audio.output_info(),
                "You chose a short preview.",
            );
            return Ok((preview_path, duration));
        }
        let selected = match track.provider {
            ProviderKind::Local => {
                let local = track.clone();
                self.start_local_recording(track, &local, gen, "Selected from your local library.")
                    .await?
            }
            ProviderKind::Netease => {
                let stream = self
                    .providers
                    .netease
                    .get_song_stream(&track.provider_id)
                    .await?
                    .ok_or("NetEase track requires VIP login or is unavailable in this region")?;
                let dur = self
                    .play_http_url_guarded(stream.url, seed, gen)
                    .await?
                    .ok_or("Playback superseded")?;
                track.format = stream.format;
                track.bitrate_kbps = stream.bitrate_kbps;
                if dur > 0 {
                    track.duration_ms = dur;
                }
                path(
                    track,
                    PlaybackSource::Netease,
                    self.audio.output_info(),
                    "Selected directly on NetEase.",
                )
            }
            ProviderKind::Spotify => {
                self.start_spotify_recording(track, position_ms, gen)
                    .await?
            }
            ProviderKind::Deezer | ProviderKind::Musicbrainz => {
                let preference = self.db.get_settings().playback_preference;
                let mut local = local_match(&self.db, track).await;
                if local.as_ref().is_some_and(|t| local_first(&preference, t)) {
                    if let Some(candidate) = local.take() {
                        if let Ok(selected) = self
                            .start_local_recording(
                                track,
                                &candidate,
                                gen,
                                "Matched a recording in your local library.",
                            )
                            .await
                        {
                            return Ok((selected, track.duration_ms));
                        }
                    }
                }
                if self.is_play_gen_stale(gen) {
                    return Err("Playback superseded".into());
                }
                match self.start_spotify_recording(track, position_ms, gen).await {
                    Ok(selected) => selected,
                    Err(error) => {
                        if self.is_play_gen_stale(gen) {
                            return Err(error);
                        }
                        if let Some(candidate) = local {
                            self.start_local_recording(
                                track,
                                &candidate,
                                gen,
                                "Playing a local match because Spotify was unavailable.",
                            )
                            .await?
                        } else {
                            return Err(error);
                        }
                    }
                }
            }
        };
        Ok((selected, track.duration_ms))
    }
}
