use std::fs::File;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rtrb::{Consumer, RingBuffer};
use symphonia::core::audio::{AudioBufferRef, SampleBuffer};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tracing::{debug, info, warn};

use crate::audio::dsp::{DspEngine, PcmTapHandle};

const PLAYBACK_RING_FLOATS: usize = 16_384; // ~170ms @ 48kHz stereo for snappy start & seek

#[cfg(target_os = "windows")]
const HTTP_USER_AGENT: &str = "SYNAPSE/0.1 (Windows; AudioEngine)";
#[cfg(target_os = "macos")]
const HTTP_USER_AGENT: &str = "SYNAPSE/0.1 (macOS; AudioEngine)";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const HTTP_USER_AGENT: &str = "SYNAPSE/0.1 (Linux; AudioEngine)";

// Decode-thread back-off while the playback ring is full / while paused. Every timer wake-up
// costs battery on a MacBook; the ring holds >= 40 ms even at 192 kHz, so a 6 ms back-off when
// full cannot underrun, and 15 ms while paused only delays resume by a frame. Windows keeps
// its original timings.
#[cfg(target_os = "macos")]
const RING_FULL_BACKOFF: Duration = Duration::from_millis(6);
#[cfg(not(target_os = "macos"))]
const RING_FULL_BACKOFF: Duration = Duration::from_millis(2);
#[cfg(target_os = "macos")]
const PAUSED_BACKOFF: Duration = Duration::from_millis(15);
#[cfg(not(target_os = "macos"))]
const PAUSED_BACKOFF: Duration = Duration::from_millis(3);

/// Stereo resampler for the decode loop. Wraps the shared sinc/linear resampler, follows
/// the live resampler-quality setting, and, when bound to an output host, always targets
/// the device's current rate (it can change when the output reopens on another device).
struct StereoResampler {
    inner: super::resampler::Resampler,
    live_rate: Option<super::output::RateHandle>,
}

impl StereoResampler {
    fn new(in_sr: u32, out_sr: u32) -> Self {
        let q = super::settings::live().resampler_quality();
        Self {
            inner: super::resampler::Resampler::new(in_sr, out_sr, q),
            live_rate: None,
        }
    }

    fn with_live_rate(in_sr: u32, rate: super::output::RateHandle) -> Self {
        let mut r = Self::new(in_sr, rate.get().max(8_000));
        r.live_rate = Some(rate);
        r
    }

    fn reset(&mut self) {
        self.inner.reset();
    }

    /// `out_sr` is ignored when bound to a live output rate.
    fn reconfigure(&mut self, in_sr: u32, out_sr: u32) {
        let out_sr = self
            .live_rate
            .as_ref()
            .map(|h| h.get())
            .filter(|r| *r > 0)
            .unwrap_or(out_sr);
        self.inner
            .configure(in_sr, out_sr, super::settings::live().resampler_quality());
    }

    fn process(&mut self, input_stereo: &[f32], out: &mut Vec<f32>) {
        self.inner.process(input_stereo, out);
    }
}

struct SessionShared {
    output: std::sync::OnceLock<super::OutputInfo>,
    latency: std::sync::OnceLock<super::output::LatencyHandle>,
    cancel_flag: AtomicBool,
    is_playing: AtomicBool,
    is_paused: AtomicBool,
    eof_reached: AtomicBool,
    playback_drained: AtomicBool,
    flush_requested: AtomicBool,
    seek_in_flight: AtomicBool,
    seek_gen: AtomicU64,
    duration_ms: AtomicU64,
    seek_base_ms: AtomicU64,
    played_output_frames: AtomicU64,
    pending_seek_ms: AtomicI64,
    device_sr: AtomicU32,
    gapless: super::gapless::GaplessSession,
}

impl SessionShared {
    fn new() -> Self {
        Self {
            output: std::sync::OnceLock::new(),
            latency: std::sync::OnceLock::new(),
            cancel_flag: AtomicBool::new(false),
            is_playing: AtomicBool::new(false),
            is_paused: AtomicBool::new(false),
            eof_reached: AtomicBool::new(false),
            playback_drained: AtomicBool::new(false),
            flush_requested: AtomicBool::new(false),
            seek_in_flight: AtomicBool::new(false),
            seek_gen: AtomicU64::new(0),
            duration_ms: AtomicU64::new(0),
            seek_base_ms: AtomicU64::new(0),
            played_output_frames: AtomicU64::new(0),
            pending_seek_ms: AtomicI64::new(-1),
            device_sr: AtomicU32::new(48_000),
            gapless: Default::default(),
        }
    }

    fn output_latency_ms(&self) -> u32 {
        self.latency
            .get()
            .map(|h| h.latency_ms())
            .unwrap_or(0)
    }

    /// Output callback: counts played frames and, at the exact gapless boundary,
    /// switches position and duration to the next track. Atomics only.
    #[inline]
    fn account_consumed(&self, frames: u64) {
        match self.gapless.on_consumed(frames) {
            Some(c) => self.apply_gapless_commit(c),
            None => {
                self.played_output_frames.fetch_add(frames, Ordering::Relaxed);
            }
        }
    }

    fn apply_gapless_commit(&self, c: super::gapless::Commit) {
        self.duration_ms.store(c.duration_ms, Ordering::Relaxed);
        self.seek_base_ms.store(0, Ordering::Relaxed);
        self.played_output_frames
            .store(c.excess_frames, Ordering::Relaxed);
    }

    /// Audible playback position in milliseconds: accounts for live OS/hardware output
    /// buffer latency so lyrics match what is leaving the speakers, without jumping on
    /// seek start or pause.
    fn current_position_ms(&self) -> u64 {
        let base = self.seek_base_ms.load(Ordering::Relaxed);
        let frames = self.played_output_frames.load(Ordering::Relaxed);
        let sr = self.device_sr.load(Ordering::Relaxed).max(1) as u64;
        let elapsed_ms = (frames as u128 * 1000 / sr as u128) as u64;
        let lat_ms = self.output_latency_ms() as u64;
        let audible_elapsed = elapsed_ms.saturating_sub(lat_ms);
        let pos = base.saturating_add(audible_elapsed);
        let dur = self.duration_ms.load(Ordering::Relaxed);
        if dur > 0 {
            pos.min(dur)
        } else {
            pos
        }
    }
}

struct ActiveSession {
    shared: Arc<SessionShared>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveSession {
    fn stop_and_join(&mut self) {
        self.shared.cancel_flag.store(true, Ordering::Release);
        self.shared.is_playing.store(false, Ordering::Release);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

/// Unified Symphonia + CPAL WASAPI Playback Engine.
pub struct PlaybackDecoder {
    dsp: Arc<DspEngine>,
    pcm_tap: PcmTapHandle,
    volume_bits: Arc<AtomicU32>,
    muted: Arc<AtomicBool>,
    on_track_ended: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    on_gapless_handoff: Mutex<Option<super::gapless::HandoffCallback>>,
    session: Mutex<Option<ActiveSession>>,
}

impl PlaybackDecoder {
    pub fn new(dsp: Arc<DspEngine>) -> Self {
        let pcm_tap = dsp.pcm_tap_handle();
        Self {
            dsp,
            pcm_tap,
            volume_bits: Arc::new(AtomicU32::new(0.8_f32.to_bits())),
            muted: Arc::new(AtomicBool::new(false)),
            on_track_ended: Arc::new(Mutex::new(None)),
            on_gapless_handoff: Mutex::new(None),
            session: Mutex::new(None),
        }
    }

    pub fn set_track_ended_callback(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut guard) = self.on_track_ended.lock() {
            *guard = Some(cb);
        }
    }

    pub fn output_info(&self) -> super::OutputInfo {
        self.session.lock().ok()
            .and_then(|s| {
                let shared = &s.as_ref()?.shared;
                let mut info = shared.output.get().cloned()?;
                if let Some(sr) = shared.gapless.current_source_rate() {
                    info.source_rate = Some(sr);
                }
                Some(info)
            })
            .unwrap_or_default()
    }

    pub fn play_file(&self, path: &str) -> Result<u64, String> {
        let file = File::open(path)
            .map_err(|e| format!("Failed to open audio file '{}': {e}", path))?;
        let mut hint = Hint::new();
        if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
            hint.with_extension(&ext.to_ascii_lowercase());
        }
        self.start_source(Box::new(file), hint)
    }

    pub fn play_url(&self, url: &str) -> Result<u64, String> {
        let (bytes, content_type) = download_http_audio(url)?;
        self.play_bytes(bytes, url, content_type.as_deref())
    }

    pub fn play_bytes(
        &self,
        bytes: Vec<u8>,
        url_hint: &str,
        content_type: Option<&str>,
    ) -> Result<u64, String> {
        let mut hint = Hint::new();
        if let Some(ext) = infer_extension(url_hint, content_type) {
            hint.with_extension(ext);
        }
        if let Some(ct) = content_type {
            if let Some(mime) = ct.split(';').next() {
                hint.mime_type(mime.trim());
            }
        }
        let bytes = strip_leading_id3v2(bytes);
        self.start_source(Box::new(Cursor::new(bytes)), hint)
    }

    fn start_source(&self, source: Box<dyn MediaSource>, hint: Hint) -> Result<u64, String> {
        // Cleanly stop any existing playback session before starting the new one
        self.stop();

        let shared = Arc::new(SessionShared::new());
        if let Some(cb) = self.on_gapless_handoff.lock().ok().and_then(|g| g.clone()) {
            shared.gapless.set_callback(cb);
        }
        let worker_shared = Arc::clone(&shared);
        let volume_bits = Arc::clone(&self.volume_bits);
        let muted = Arc::clone(&self.muted);
        let pcm_tap = self.pcm_tap.clone();
        let dsp = Arc::clone(&self.dsp);
        let on_ended_holder = Arc::clone(&self.on_track_ended);

        let (init_tx, init_rx) = mpsc::sync_channel::<Result<u64, String>>(1);

        let worker = thread::Builder::new()
            .name("synapse-playback".to_string())
            .spawn(move || {
                run_playback_worker(
                    source,
                    hint,
                    worker_shared,
                    volume_bits,
                    muted,
                    pcm_tap,
                    dsp,
                    on_ended_holder,
                    init_tx,
                );
            })
            .map_err(|e| format!("Failed to spawn playback thread: {e}"))?;

        match init_rx.recv() {
            Ok(Ok(duration_ms)) => {
                if let Ok(mut guard) = self.session.lock() {
                    *guard = Some(ActiveSession {
                        shared,
                        worker: Some(worker),
                    });
                }
                Ok(duration_ms)
            }
            Ok(Err(e)) => {
                shared.cancel_flag.store(true, Ordering::Release);
                let _ = worker.join();
                Err(e)
            }
            Err(_) => {
                shared.cancel_flag.store(true, Ordering::Release);
                let _ = worker.join();
                Err("Playback thread exited unexpectedly during initialization".to_string())
            }
        }
    }

    pub fn pause(&self) {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                sess.shared.is_paused.store(true, Ordering::Release);
                sess.shared.is_playing.store(false, Ordering::Release);
            }
        }
    }

    pub fn resume(&self) {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                if !sess.shared.cancel_flag.load(Ordering::Acquire)
                    && !sess.shared.playback_drained.load(Ordering::Acquire)
                {
                    sess.shared.is_paused.store(false, Ordering::Release);
                    sess.shared.is_playing.store(true, Ordering::Release);
                }
            }
        }
    }

    pub fn set_gapless_handoff_callback(&self, cb: super::gapless::HandoffCallback) {
        if let Ok(mut guard) = self.on_gapless_handoff.lock() {
            *guard = Some(cb);
        }
    }

    fn with_gapless<R>(&self, f: impl FnOnce(&super::gapless::GaplessSession) -> R) -> Option<R> {
        let guard = self.session.lock().ok()?;
        let sess = guard.as_ref()?;
        if sess.shared.cancel_flag.load(Ordering::Acquire) {
            return None;
        }
        Some(f(&sess.shared.gapless))
    }

    /// Arms `token` on the live session, dropping anything primed before.
    pub fn arm_gapless(&self, token: u64) -> bool {
        self.with_gapless(|g| g.arm(token)).is_some()
    }

    /// Opens `path` without holding any lock, then hands it to the live session if
    /// `token` is still armed there. `Ok(None)` means the prime went stale.
    pub fn prime_gapless(
        &self,
        path: &str,
        token: u64,
    ) -> Result<Option<super::gapless::PrimedInfo>, String> {
        let src = super::gapless::open_local(path, token)?;
        let info = super::gapless::PrimedInfo {
            duration_ms: src.duration_ms,
            source_rate: src.source_rate,
        };
        Ok(self
            .with_gapless(|g| g.offer(src))
            .unwrap_or(false)
            .then_some(info))
    }

    pub fn clear_gapless(&self) {
        let _ = self.with_gapless(|g| g.clear());
    }

    /// True between the worker switching files and the old file's last sample playing.
    pub fn gapless_pending(&self) -> bool {
        self.with_gapless(|g| g.is_pending()).unwrap_or(false)
    }

    pub fn stop(&self) {
        let prev = self.session.lock().ok().and_then(|mut g| g.take());
        if let Some(mut sess) = prev {
            sess.stop_and_join();
        }
    }

    pub fn seek_ms(&self, pos: u64) {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                let dur = sess.shared.duration_ms.load(Ordering::Relaxed);
                let clamped = if dur > 0 { pos.min(dur) } else { pos };
                sess.shared.seek_gen.fetch_add(1, Ordering::AcqRel);
                sess.shared.seek_in_flight.store(true, Ordering::Release);
                sess.shared
                    .pending_seek_ms
                    .store(clamped as i64, Ordering::Release);
                sess.shared.seek_base_ms.store(clamped, Ordering::Relaxed);
                sess.shared
                    .played_output_frames
                    .store(0, Ordering::Relaxed);
                sess.shared.flush_requested.store(true, Ordering::Release);
            }
        }
    }

    pub fn set_volume(&self, vol: f32) {
        let clamped = if vol.is_finite() {
            vol.clamp(0.0, 1.0)
        } else {
            0.8
        };
        self.volume_bits
            .store(clamped.to_bits(), Ordering::Relaxed);
    }

    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
    }

    pub fn position_ms(&self) -> u64 {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                return sess.shared.current_position_ms();
            }
        }
        0
    }

    pub fn output_latency_ms(&self) -> u32 {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                return sess.shared.output_latency_ms();
            }
        }
        0
    }

    pub fn duration_ms(&self) -> u64 {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                return sess.shared.duration_ms.load(Ordering::Relaxed);
            }
        }
        0
    }

    pub fn is_playing(&self) -> bool {
        if let Ok(guard) = self.session.lock() {
            if let Some(sess) = guard.as_ref() {
                return sess.shared.is_playing.load(Ordering::Acquire);
            }
        }
        false
    }
}

/// Downloads an HTTP/HTTPS audio stream on a short-lived dedicated thread with its own
/// current-thread Tokio runtime so it is safe to call synchronously from inside or outside Tokio.
pub(super) fn download_http_audio(url: &str) -> Result<(Vec<u8>, Option<String>), String> {
    let url_owned = url.to_string();
    let handle = thread::Builder::new()
        .name("synapse-http-fetch".to_string())
        .spawn(move || -> Result<(Vec<u8>, Option<String>), String> {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| format!("Failed to build HTTP fetch runtime: {e}"))?;

            rt.block_on(async move {
                let client = reqwest::Client::builder()
                    .user_agent(HTTP_USER_AGENT)
                    .timeout(Duration::from_secs(30))
                    .build()
                    .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

                let resp = client
                    .get(&url_owned)
                    .send()
                    .await
                    .map_err(|e| format!("HTTP audio request failed: {e}"))?;

                if !resp.status().is_success() {
                    return Err(format!(
                        "HTTP audio stream returned status {}",
                        resp.status()
                    ));
                }

                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());

                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| format!("Failed to read HTTP audio body: {e}"))?;

                if bytes.is_empty() {
                    return Err("HTTP audio stream returned empty payload".to_string());
                }

                Ok((bytes.to_vec(), content_type))
            })
        })
        .map_err(|e| format!("Failed to spawn HTTP fetch thread: {e}"))?;

    handle
        .join()
        .map_err(|_| "HTTP fetch thread panicked".to_string())?
}

pub(super) fn infer_extension(url: &str, content_type: Option<&str>) -> Option<&'static str> {
    let path_part = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    for (suffix, ext) in [
        (".flac", "flac"),
        (".mp3", "mp3"),
        (".m4a", "m4a"),
        (".mp4", "mp4"),
        (".aac", "aac"),
        (".ogg", "ogg"),
        (".oga", "ogg"),
        (".wav", "wav"),
        (".aiff", "aiff"),
        (".aif", "aiff"),
    ] {
        if path_part.ends_with(suffix) {
            return Some(ext);
        }
    }

    if let Some(ct) = content_type {
        let ct_low = ct.to_ascii_lowercase();
        if ct_low.contains("mpeg") || ct_low.contains("mp3") {
            return Some("mp3");
        }
        if ct_low.contains("flac") {
            return Some("flac");
        }
        if ct_low.contains("mp4") || ct_low.contains("m4a") || ct_low.contains("aac") {
            return Some("m4a");
        }
        if ct_low.contains("ogg") {
            return Some("ogg");
        }
        if ct_low.contains("wav") || ct_low.contains("wave") {
            return Some("wav");
        }
    }
    None
}

fn convert_decoded_to_stereo_f32(
    decoded: AudioBufferRef<'_>,
    sample_buf: &mut Option<SampleBuffer<f32>>,
    stereo_out: &mut Vec<f32>,
) -> (u32, usize) {
    let spec = *decoded.spec();
    let sr = spec.rate;
    let channels = spec.channels.count().max(1);
    let capacity = decoded.capacity().max(decoded.frames()) as u64;

    let needs_realloc = match sample_buf {
        Some(buf) => buf.capacity() < decoded.frames() * channels,
        None => true,
    };
    if needs_realloc {
        *sample_buf = Some(SampleBuffer::<f32>::new(capacity, spec));
    }

    let buf = sample_buf.as_mut().unwrap();
    buf.copy_interleaved_ref(decoded);
    let samples = buf.samples();

    stereo_out.clear();
    let frames = samples.len() / channels;
    stereo_out.reserve(frames * 2);

    match channels {
        1 => {
            for &m in samples {
                stereo_out.push(m);
                stereo_out.push(m);
            }
        }
        2 => {
            stereo_out.extend_from_slice(&samples[..frames * 2]);
        }
        c => {
            // Downmix multichannel (e.g. 5.1 / 7.1) cleanly to stereo
            for frame in samples.chunks_exact(c) {
                let mut l = frame[0];
                let mut r = frame[1];
                if c >= 3 {
                    let center = frame[2] * 0.707_1;
                    l += center;
                    r += center;
                }
                if c >= 6 {
                    l += frame[4] * 0.5;
                    r += frame[5] * 0.5;
                }
                stereo_out.push(l.clamp(-1.0, 1.0));
                stereo_out.push(r.clamp(-1.0, 1.0));
            }
        }
    }

    (sr, frames)
}

/// Output render callback (runs on the audio thread): drains the ring, applies EQ and
/// normalization, taps PCM for the visualizer, then applies the master volume.
fn build_render(
    mut consumer: Consumer<f32>,
    shared: Arc<SessionShared>,
    volume_bits: Arc<AtomicU32>,
    muted: Arc<AtomicBool>,
    pcm_tap: PcmTapHandle,
) -> super::output::RenderFn {
    let mut current_gain = if muted.load(Ordering::Relaxed) {
        0.0_f32
    } else {
        f32::from_bits(volume_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
    };
    let mut chain = super::eq::ProcessingChain::new(true);

    Box::new(move |data: &mut [f32], device_sr: u32| {
        // If seek flush was requested, immediately discard stale pre-seek samples
        if shared.flush_requested.swap(false, Ordering::AcqRel) {
            let avail = consumer.slots();
            if avail > 0 {
                if let Ok(chunk) = consumer.read_chunk(avail) {
                    chunk.commit_all();
                    // Keep the gapless frame clock exact; the seek owns position.
                    if let Some(c) = shared.gapless.on_consumed((avail / 2) as u64) {
                        shared.duration_ms.store(c.duration_ms, Ordering::Relaxed);
                    }
                }
            }
        }

        let paused = shared.is_paused.load(Ordering::Acquire);
        let cancelled = shared.cancel_flag.load(Ordering::Acquire);
        let seeking = shared.seek_in_flight.load(Ordering::Acquire);
        if paused || cancelled || seeking {
            data.fill(0.0);
            return;
        }
        let target_gain = if muted.load(Ordering::Relaxed) {
            0.0
        } else {
            f32::from_bits(volume_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
        };

        let out_frames = data.len() / 2;
        let take = (consumer.slots() / 2).min(out_frames);
        if take > 0 {
            if let Ok(chunk) = consumer.read_chunk(take * 2) {
                let (s1, s2) = chunk.as_slices();
                data[..s1.len()].copy_from_slice(s1);
                data[s1.len()..s1.len() + s2.len()].copy_from_slice(s2);
                chunk.commit_all();
            }
        }
        if take < out_frames {
            data[take * 2..].fill(0.0);
            if shared.eof_reached.load(Ordering::Acquire) {
                shared.playback_drained.store(true, Ordering::Release);
            }
        }
        if take == 0 {
            return;
        }

        let played = &mut data[..take * 2];
        chain.process(played, device_sr);
        // PRE-master-volume PCM tap (post EQ/normalization: what the listener hears)
        for c in played.chunks(2048) {
            pcm_tap.push_pcm_interleaved(c, device_sr);
        }
        for fr in played.chunks_exact_mut(2) {
            current_gain += (target_gain - current_gain) * 0.01;
            fr[0] *= current_gain;
            fr[1] *= current_gain;
        }
        shared.account_consumed(take as u64);
    })
}

/// After the output reopens at a different rate: keep the position, drop stale samples
/// rendered for the old rate.
fn rebase_device_rate(shared: &SessionShared, new_sr: u32) {
    let pos = shared.current_position_ms();
    shared.seek_base_ms.store(pos, Ordering::Relaxed);
    shared.played_output_frames.store(0, Ordering::Relaxed);
    shared.device_sr.store(new_sr, Ordering::Relaxed);
    shared.flush_requested.store(true, Ordering::Release);
}

#[allow(clippy::too_many_arguments)]
fn run_playback_worker(
    source: Box<dyn MediaSource>,
    hint: Hint,
    shared: Arc<SessionShared>,
    volume_bits: Arc<AtomicU32>,
    muted: Arc<AtomicBool>,
    pcm_tap: PcmTapHandle,
    dsp: Arc<DspEngine>,
    on_ended_holder: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    init_tx: mpsc::SyncSender<Result<u64, String>>,
) {
    let mss = MediaSourceStream::new(source, Default::default());
    let format_opts = FormatOptions {
        enable_gapless: true,
        ..Default::default()
    };
    let meta_opts = MetadataOptions::default();

    let probed = match symphonia::default::get_probe().format(&hint, mss, &format_opts, &meta_opts)
    {
        Ok(p) => p,
        Err(e) => {
            let _ = init_tx.send(Err(format!("Unsupported or unreadable audio format: {e}")));
            return;
        }
    };

    let mut format = probed.format;

    let track = match format
        .default_track()
        .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| {
            format
                .tracks()
                .iter()
                .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        }) {
        Some(t) => t.clone(),
        None => {
            let _ = init_tx.send(Err("No decodable audio track found in media".to_string()));
            return;
        }
    };

    let mut track_id = track.id;
    let mut track_time_base = track.codec_params.time_base;
    let mut current_track_sr = track.codec_params.sample_rate.unwrap_or(44_100);
    let initial_track_sr = current_track_sr;
    let duration_ms = match (
        track.codec_params.n_frames,
        track.codec_params.sample_rate,
        track.codec_params.time_base,
    ) {
        (Some(n_frames), Some(sr), _) if sr > 0 => {
            (n_frames as u128 * 1000 / sr as u128) as u64
        }
        (Some(n_frames), _, Some(tb)) => {
            let t = tb.calc_time(n_frames);
            t.seconds
                .saturating_mul(1000)
                .saturating_add((t.frac * 1000.0).round() as u64)
        }
        _ => 0,
    };

    let mut decoder =
        match symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())
        {
            Ok(d) => d,
            Err(e) => {
                let _ = init_tx.send(Err(format!("Failed to create audio decoder: {e}")));
                return;
            }
        };

    shared.duration_ms.store(duration_ms, Ordering::Relaxed);

    let (mut producer, consumer) = RingBuffer::<f32>::new(PLAYBACK_RING_FLOATS);
    let render = build_render(consumer, Arc::clone(&shared), volume_bits, muted, pcm_tap);
    let rate_shared = Arc::clone(&shared);
    // Opens the chosen device (or default), exclusive mode if enabled, and reopens it on
    // device loss / default change. Dropped at the end of the worker.
    let output_host = match super::output::OutputHost::open(
        super::settings::OutputRole::Local,
        track.codec_params.sample_rate,
        render,
        Some(Box::new(move |sr| rebase_device_rate(&rate_shared, sr))),
    ) {
        Ok(h) => h,
        Err(e) => {
            let _ = init_tx.send(Err(e));
            return;
        }
    };
    let device_sr = output_host.sample_rate();
    shared.device_sr.store(device_sr, Ordering::Relaxed);
    let _ = shared.latency.set(output_host.latency_handle());
    let out_status = super::settings::live().output_status(super::settings::OutputRole::Local);
    let _ = shared.output.set(super::OutputInfo {
        device: out_status.device.clone(),
        sample_rate: Some(device_sr),
        source_rate: track.codec_params.sample_rate,
    });

    shared.is_playing.store(true, Ordering::Release);
    info!(
        "Playback started: track {}Hz -> device {}Hz ({}), duration {}ms",
        initial_track_sr,
        device_sr,
        if out_status.exclusive { "exclusive" } else { "shared" },
        duration_ms
    );
    let _ = init_tx.send(Ok(duration_ms));

    let mut resampler = StereoResampler::with_live_rate(initial_track_sr, output_host.rate_handle());
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut stereo_buf: Vec<f32> = Vec::with_capacity(8192);
    let mut resampled_buf: Vec<f32> = Vec::with_capacity(8192);

    let mut finished_naturally = false;

    'decode: while !shared.cancel_flag.load(Ordering::Acquire) {
        // Keep DSP track_progress updated continuously during playback
        shared.gapless.announce_committed();
        dsp.update_track_progress(
            shared.duration_ms.load(Ordering::Relaxed),
            shared.current_position_ms(),
        );

        // Handle pending seek (guard with seek_gen so a newer rapid seek isn't clobbered)
        let req_gen = shared.seek_gen.load(Ordering::Acquire);
        let seek_req = shared.pending_seek_ms.swap(-1, Ordering::AcqRel);
        if seek_req >= 0 {
            let seek_ms = seek_req as u64;
            let time = Time::new(seek_ms / 1000, (seek_ms % 1000) as f64 / 1000.0);
            let seek_res = format
                .seek(
                    SeekMode::Accurate,
                    SeekTo::Time {
                        time,
                        track_id: Some(track_id),
                    },
                )
                .or_else(|_| {
                    format.seek(
                        SeekMode::Coarse,
                        SeekTo::Time {
                            time,
                            track_id: Some(track_id),
                        },
                    )
                });
            // If another seek arrived while format.seek() was running, do NOT clobber its
            // seek_base_ms or clear seek_in_flight — immediately loop to handle the newer seek!
            if shared.seek_gen.load(Ordering::Acquire) != req_gen
                || shared.pending_seek_ms.load(Ordering::Acquire) >= 0
            {
                continue;
            }
            match seek_res {
                Ok(seeked_to) => {
                    decoder.reset();
                    resampler.reset();
                    // Rebase clock to the codec's ACTUAL landed timestamp (critical for coarse MP3/AAC/OGG seeks!)
                    let actual_ms = if let Some(tb) = track_time_base {
                        let t = tb.calc_time(seeked_to.actual_ts);
                        t.seconds
                            .saturating_mul(1000)
                            .saturating_add((t.frac * 1000.0).round() as u64)
                    } else if current_track_sr > 0 {
                        (seeked_to.actual_ts as u128 * 1000 / current_track_sr as u128) as u64
                    } else {
                        seek_ms
                    };
                    let dur = shared.duration_ms.load(Ordering::Relaxed);
                    let landed = if dur > 0 { actual_ms.min(dur) } else { actual_ms };
                    if shared.seek_gen.load(Ordering::Acquire) == req_gen {
                        shared.seek_base_ms.store(landed, Ordering::Relaxed);
                        shared.played_output_frames.store(0, Ordering::Relaxed);
                        shared.eof_reached.store(false, Ordering::Release);
                        shared.playback_drained.store(false, Ordering::Release);
                        shared.flush_requested.store(true, Ordering::Release);
                        shared.seek_in_flight.store(false, Ordering::Release);
                        debug!("Seeked audio stream to {seek_ms}ms (actual landed: {landed}ms)");
                    }
                }
                Err(e) => {
                    if shared.seek_gen.load(Ordering::Acquire) == req_gen {
                        shared.seek_in_flight.store(false, Ordering::Release);
                    }
                    warn!("Seek to {seek_ms}ms failed: {e}");
                }
            }
        }

        // Wait briefly while paused so we don't spin CPU or overflow buffer
        if shared.is_paused.load(Ordering::Acquire) {
            thread::sleep(PAUSED_BACKOFF);
            continue;
        }

        // Decode next packet
        let packet = match format.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(ref io_err))
                if io_err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                match await_stream_end(&shared, &dsp) {
                    StreamEnd::Next(next) => {
                        info!(
                            "Gapless handoff queued: next {:?}Hz, {}ms",
                            next.source_rate, next.duration_ms
                        );
                        format = next.format;
                        decoder = next.decoder;
                        track_id = next.track_id;
                        track_time_base = next.time_base;
                        if let Some(sr) = next.source_rate {
                            current_track_sr = sr;
                        }
                        continue;
                    }
                    StreamEnd::Resume => continue,
                    StreamEnd::Cancelled => break 'decode,
                    StreamEnd::Drained => {
                        finished_naturally = true;
                        break 'decode;
                    }
                }
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                warn!("Symphonia packet read ended: {e}");
                finished_naturally = true;
                break 'decode;
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(msg)) => {
                debug!("Recoverable decode error skipped: {msg}");
                continue;
            }
            Err(SymphoniaError::IoError(_)) => continue,
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                warn!("Fatal decode error: {e}");
                shared.is_playing.store(false, Ordering::Release);
                break 'decode;
            }
        };

        let (pkt_sr, frames) =
            convert_decoded_to_stereo_f32(decoded, &mut sample_buf, &mut stereo_buf);
        if frames == 0 {
            continue;
        }

        resampler.reconfigure(pkt_sr, device_sr);
        resampler.process(&stereo_buf, &mut resampled_buf);

        // Push resampled stereo floats into playback ring buffer with responsive cancel/seek checks
        let mut offset = 0;
        while offset < resampled_buf.len() {
            if shared.cancel_flag.load(Ordering::Acquire) {
                break 'decode;
            }
            if shared.pending_seek_ms.load(Ordering::Acquire) >= 0 {
                // Drop remainder of this packet and handle seek immediately
                break;
            }
            let avail = producer.slots() & !1;
            if avail == 0 {
                thread::sleep(RING_FULL_BACKOFF);
                continue;
            }
            let n = (resampled_buf.len() - offset).min(avail) & !1;
            if n > 0 {
                let _ = producer.push_partial_slice(&resampled_buf[offset..offset + n]);
                shared.gapless.on_pushed((n / 2) as u64);
                offset += n;
            }
        }
    }

    if finished_naturally && !shared.cancel_flag.load(Ordering::Acquire) {
        shared.eof_reached.store(true, Ordering::Release);
        // Wait for CPAL output buffer to drain completely while remaining responsive to cancel or seek-back
        while !shared.cancel_flag.load(Ordering::Acquire)
            && !shared.playback_drained.load(Ordering::Acquire)
        {
            dsp.update_track_progress(
                shared.duration_ms.load(Ordering::Relaxed),
                shared.current_position_ms(),
            );
            thread::sleep(Duration::from_millis(2));
        }

        if !shared.cancel_flag.load(Ordering::Acquire) {
            shared.is_playing.store(false, Ordering::Release);
            let cb_opt = on_ended_holder.lock().ok().and_then(|g| g.clone());
            if let Some(cb) = cb_opt {
                // Fire on a detached thread so callback can safely invoke play_local/stop without self-joining
                let _ = thread::Builder::new()
                    .name("synapse-track-ended".to_string())
                    .spawn(move || cb());
            }
        }
    }

    shared.is_playing.store(false, Ordering::Release);
    drop(output_host);
}

enum StreamEnd {
    /// Switch to this primed file; its first frame follows the last queued one.
    Next(super::gapless::PrimedSource),
    /// A seek arrived before the tail finished playing.
    Resume,
    Cancelled,
    Drained,
}

/// Current file has no more packets: keep the stream open while the tail plays and
/// take a primed next file the moment one is available (even mid-drain).
fn await_stream_end(shared: &SessionShared, dsp: &DspEngine) -> StreamEnd {
    shared.eof_reached.store(true, Ordering::Release);
    loop {
        if shared.cancel_flag.load(Ordering::Acquire) {
            return StreamEnd::Cancelled;
        }
        shared.gapless.announce_committed();
        if shared.pending_seek_ms.load(Ordering::Acquire) >= 0 {
            shared.eof_reached.store(false, Ordering::Release);
            shared.playback_drained.store(false, Ordering::Release);
            return StreamEnd::Resume;
        }
        // One handoff at a time: a very short primed file waits for its own boundary.
        if !shared.gapless.is_pending() {
            if let Some(next) = shared.gapless.take() {
                shared.eof_reached.store(false, Ordering::Release);
                shared.playback_drained.store(false, Ordering::Release);
                if let Some(c) =
                    shared
                        .gapless
                        .schedule(next.token, next.duration_ms, next.source_rate)
                {
                    // The tail had already played out; the new file starts now.
                    shared.apply_gapless_commit(c);
                }
                return StreamEnd::Next(next);
            }
            if shared.playback_drained.load(Ordering::Acquire) {
                shared.gapless.announce_committed();
                return StreamEnd::Drained;
            }
        }
        dsp.update_track_progress(
            shared.duration_ms.load(Ordering::Relaxed),
            shared.current_position_ms(),
        );
        thread::sleep(Duration::from_millis(2));
    }
}


/// Drops a leading ID3v2 tag from an in-memory stream. Catalog previews (Deezer)
/// ship an empty ID3v2.4 header that symphonia's tag reader rejects with
/// "out of bounds", failing the whole probe. Stream metadata comes from the
/// provider, so the tag carries nothing we need.
pub(super) fn strip_leading_id3v2(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.len() < 10 || &bytes[..3] != b"ID3" {
        return bytes;
    }
    let size_bytes = &bytes[6..10];
    if size_bytes.iter().any(|b| b & 0x80 != 0) {
        return bytes;
    }
    let size = size_bytes
        .iter()
        .fold(0usize, |acc, b| (acc << 7) | (*b as usize));
    let has_footer = bytes[3] == 4 && bytes[5] & 0x10 != 0;
    let end = 10 + size + if has_footer { 10 } else { 0 };
    if end >= bytes.len() {
        return bytes;
    }
    bytes.drain(..end);
    bytes
}

#[cfg(test)]
mod id3_strip_tests {
    use super::strip_leading_id3v2;

    #[test]
    fn strips_empty_id3v24_header() {
        let mut data = b"ID3\x04\0\0\0\0\0\0".to_vec();
        data.extend_from_slice(&[0xFF, 0xFB, 0x92, 0x64]);
        assert_eq!(strip_leading_id3v2(data), vec![0xFF, 0xFB, 0x92, 0x64]);
    }

    #[test]
    fn strips_sized_tag() {
        let mut data = b"ID3\x03\0\0\0\0\0\x03abc".to_vec();
        data.extend_from_slice(&[0xFF, 0xFB]);
        assert_eq!(strip_leading_id3v2(data), vec![0xFF, 0xFB]);
    }

    #[test]
    fn leaves_untagged_and_truncated_data() {
        let plain = vec![0xFF, 0xFB, 0x92, 0x64];
        assert_eq!(strip_leading_id3v2(plain.clone()), plain);
        let truncated = b"ID3\x04\0\0\0\0\x7f\x7f".to_vec();
        assert_eq!(strip_leading_id3v2(truncated.clone()), truncated);
    }
}
