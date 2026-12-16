pub mod commands;
pub mod decoder;
pub mod dsp;
pub mod eq;
pub mod loudness;
pub mod output;
pub mod resampler;
pub mod settings;
pub mod gapless;
pub mod wasapi_loopback;

use std::sync::{Arc, Mutex};

use tauri::ipc::{Channel, Response};
use tracing::warn;

use crate::models::AudioCaptureMode;

pub use dsp::{DspEngine, PcmTapHandle};
use decoder::PlaybackDecoder;
use wasapi_loopback::{WasapiLoopbackHandle, WasapiMode};

/// Captured when the actual output stream opens, never inferred from system defaults.
#[derive(Clone, Default)]
pub struct OutputInfo {
    pub device: Option<String>,
    pub sample_rate: Option<u32>,
    pub source_rate: Option<u32>,
}

struct CaptureState {
    mode: AudioCaptureMode,
    wasapi: Option<WasapiLoopbackHandle>,
    wasapi_label: Option<String>,
}

/// Unified Audio Engine facade coordinating Symphonia/CPAL playback,
/// Windows WASAPI Loopback capture, and the 60Hz real-time DSP engine.
pub struct AudioEngine {
    dsp: Arc<DspEngine>,
    decoder: PlaybackDecoder,
    capture: Mutex<CaptureState>,
}

impl AudioEngine {
    pub fn new() -> Arc<Self> {
        let dsp = DspEngine::spawn();
        let decoder = PlaybackDecoder::new(Arc::clone(&dsp));

        Arc::new(Self {
            dsp,
            decoder,
            capture: Mutex::new(CaptureState {
                mode: AudioCaptureMode::Auto,
                wasapi: None,
                wasapi_label: None,
            }),
        })
    }

    pub fn output_info(&self) -> OutputInfo {
        self.decoder.output_info()
    }

    /// Per-track hook for streamed audio: call right before `play_bytes` /
    /// `play_http_url` so album-mode normalization knows which album the track is on.
    /// Consumed by the next play call.
    pub fn set_stream_track_hint(&self, track_key: Option<String>, album_key: Option<String>) {
        loudness::set_stream_hint(loudness::StreamTrackHint { track_key, album_key });
    }

    pub fn play_local(&self, path: &str, track_seed: f32) -> Result<u64, String> {
        loudness::take_stream_hint();
        loudness::prepare_local_file(path);
        output::release_hold(settings::OutputRole::Local);
        let duration_ms = self.decoder.play_file(path)?;
        self.dsp.update_track_meta(track_seed, duration_ms, 0);
        Ok(duration_ms)
    }

    pub fn play_http_url(&self, url: &str, track_seed: f32) -> Result<u64, String> {
        let (bytes, content_type) = decoder::download_http_audio(url)?;
        self.play_bytes(bytes, url, content_type.as_deref(), track_seed)
    }

    pub fn play_bytes(
        &self,
        bytes: Vec<u8>,
        url_hint: &str,
        content_type: Option<&str>,
        track_seed: f32,
    ) -> Result<u64, String> {
        let hint = loudness::take_stream_hint().unwrap_or_default();
        if settings::live().settings().normalization.mode != settings::NormalizationMode::Off {
            let shared = Arc::new(decoder::strip_leading_id3v2(bytes.clone()));
            loudness::prepare_stream(shared, decoder::infer_extension(url_hint, content_type), &hint);
        } else {
            loudness::clear();
        }
        output::release_hold(settings::OutputRole::Local);
        let duration_ms = self.decoder.play_bytes(bytes, url_hint, content_type)?;
        self.dsp.update_track_meta(track_seed, duration_ms, 0);
        Ok(duration_ms)
    }

    pub fn pause(&self) {
        self.decoder.pause();
    }

    pub fn resume(&self) {
        output::release_hold(settings::OutputRole::Local);
        self.decoder.resume();
    }

    pub fn stop(&self) {
        self.decoder.stop();
    }

    pub fn seek_ms(&self, pos: u64) {
        self.decoder.seek_ms(pos);
        self.dsp
            .update_track_progress(self.decoder.duration_ms(), pos);
    }

    pub fn set_volume(&self, vol: f32) {
        self.decoder.set_volume(vol);
    }

    pub fn set_muted(&self, muted: bool) {
        self.decoder.set_muted(muted);
    }

    pub fn position_ms(&self) -> u64 {
        self.decoder.position_ms()
    }

    pub fn output_latency_ms(&self) -> u32 {
        self.decoder.output_latency_ms()
    }

    pub fn duration_ms(&self) -> u64 {
        self.decoder.duration_ms()
    }

    pub fn is_playing(&self) -> bool {
        self.decoder.is_playing()
    }

    pub fn subscribe_dsp_channel(&self, channel: Channel<Response>) {
        self.dsp.subscribe(channel);
    }

    pub fn set_capture_mode(&self, mode: AudioCaptureMode) -> String {
        // WASAPI loopback only exists on Windows: elsewhere the direct PCM tap is the only
        // source, so don't attempt (and warn about) a capture that cannot start.
        #[cfg(not(target_os = "windows"))]
        let mode = match mode {
            AudioCaptureMode::WasapiProcess | AudioCaptureMode::WasapiSystem => {
                AudioCaptureMode::DirectPcm
            }
            other => other,
        };
        // Stop any currently running WASAPI loopback thread cleanly before switching
        let old_wasapi = {
            if let Ok(mut st) = self.capture.lock() {
                st.mode = mode;
                st.wasapi_label = None;
                st.wasapi.take()
            } else {
                None
            }
        };
        if let Some(mut handle) = old_wasapi {
            handle.stop();
        }

        match mode {
            AudioCaptureMode::Auto | AudioCaptureMode::DirectPcm => {
                self.dsp.set_direct_pcm_enabled(true);
                self.active_capture_label()
            }
            AudioCaptureMode::WasapiProcess => {
                let pid = std::process::id();
                match WasapiLoopbackHandle::start(
                    WasapiMode::ProcessLoopback(pid),
                    self.dsp.pcm_tap_handle(),
                ) {
                    Ok((handle, label)) => {
                        self.dsp.set_direct_pcm_enabled(false);
                        if let Ok(mut st) = self.capture.lock() {
                            st.wasapi = Some(handle);
                            st.wasapi_label = Some(label.clone());
                        }
                        label
                    }
                    Err(err) => {
                        warn!("WASAPI process loopback failed to start ({err}); falling back to Direct PCM Tap");
                        self.dsp.set_direct_pcm_enabled(true);
                        self.active_capture_label()
                    }
                }
            }
            AudioCaptureMode::WasapiSystem => {
                match WasapiLoopbackHandle::start(
                    WasapiMode::SystemDefault,
                    self.dsp.pcm_tap_handle(),
                ) {
                    Ok((handle, label)) => {
                        self.dsp.set_direct_pcm_enabled(false);
                        if let Ok(mut st) = self.capture.lock() {
                            st.wasapi = Some(handle);
                            st.wasapi_label = Some(label.clone());
                        }
                        label
                    }
                    Err(err) => {
                        warn!("WASAPI system loopback failed to start ({err}); falling back to Direct PCM Tap");
                        self.dsp.set_direct_pcm_enabled(true);
                        self.active_capture_label()
                    }
                }
            }
        }
    }

    pub fn active_capture_label(&self) -> String {
        if let Ok(st) = self.capture.lock() {
            if let Some(ref label) = st.wasapi_label {
                return label.clone();
            }
            if st.mode == AudioCaptureMode::DirectPcm {
                return "Direct PCM Tap".to_string();
            }
        }
        if self.is_playing() || self.dsp.pcm_tap_handle().is_direct_active() {
            "Direct PCM Tap".to_string()
        } else {
            "Idle".to_string()
        }
    }

    pub fn pcm_tap_handle(&self) -> PcmTapHandle {
        self.dsp.pcm_tap_handle()
    }

    pub fn set_track_ended_callback(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        self.decoder.set_track_ended_callback(cb);
    }

    /// Called with the prime token once the next file's first sample is audible.
    /// Replaces the track-ended callback for that transition (never both).
    pub fn set_gapless_handoff_callback(&self, cb: gapless::HandoffCallback) {
        // Normalization follows the handoff: the primed file's gain applies once it is audible.
        let wrapped: gapless::HandoffCallback = Arc::new(move |token| {
            if let Some(path) = loudness::take_primed(token) {
                loudness::prepare_local_file(&path);
            }
            cb(token);
        });
        self.decoder.set_gapless_handoff_callback(wrapped);
    }

    pub fn arm_gapless(&self, token: u64) -> bool {
        self.decoder.arm_gapless(token)
    }

    /// Blocking file open; call from a blocking task.
    pub fn prime_gapless(&self, path: &str, token: u64) -> Result<Option<gapless::PrimedInfo>, String> {
        let res = self.decoder.prime_gapless(path, token);
        if matches!(res, Ok(Some(_))) {
            loudness::note_primed(token, path);
        }
        res
    }

    pub fn clear_gapless(&self) {
        self.decoder.clear_gapless();
    }

    pub fn gapless_pending(&self) -> bool {
        self.decoder.gapless_pending()
    }

    pub fn update_dsp_track_meta(&self, track_seed: f32, duration_ms: u64, position_ms: u64) {
        self.dsp
            .update_track_meta(track_seed, duration_ms, position_ms);
    }
}

impl Default for AudioEngine {
    fn default() -> Self {
        let dsp = DspEngine::spawn();
        let decoder = PlaybackDecoder::new(Arc::clone(&dsp));
        Self {
            dsp,
            decoder,
            capture: Mutex::new(CaptureState {
                mode: AudioCaptureMode::Auto,
                wasapi: None,
                wasapi_label: None,
            }),
        }
    }
}
