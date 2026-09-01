use std::fs::File;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use rtrb::{Consumer, RingBuffer};
use symphonia::core::audio::{AudioBufferRef, SampleBuffer};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tracing::{debug, error, info, warn};

use crate::audio::dsp::{DspEngine, PcmTapHandle};

const PLAYBACK_RING_FLOATS: usize = 16_384; // ~170ms @ 48kHz stereo for snappy start & seek

/// Continuous stateful stereo linear resampler supporting arbitrary up- and down-sampling.
struct StereoResampler {
    in_sr: u32,
    out_sr: u32,
    step: f64,
    pos: f64,
    prev_l: f32,
    prev_r: f32,
    has_prev: bool,
}

impl StereoResampler {
    fn new(in_sr: u32, out_sr: u32) -> Self {
        let in_sr = in_sr.max(8_000);
        let out_sr = out_sr.max(8_000);
        Self {
            in_sr,
            out_sr,
            step: in_sr as f64 / out_sr as f64,
            pos: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            has_prev: false,
        }
    }

    fn reset(&mut self) {
        self.pos = 0.0;
        self.prev_l = 0.0;
        self.prev_r = 0.0;
        self.has_prev = false;
    }

    fn reconfigure(&mut self, in_sr: u32, out_sr: u32) {
        let in_sr = in_sr.max(8_000);
        let out_sr = out_sr.max(8_000);
        if self.in_sr != in_sr || self.out_sr != out_sr {
            self.in_sr = in_sr;
            self.out_sr = out_sr;
            self.step = in_sr as f64 / out_sr as f64;
            self.reset();
        }
    }

    fn process(&mut self, input_stereo: &[f32], out: &mut Vec<f32>) {
        out.clear();
        let n_frames = input_stereo.len() / 2;
        if n_frames == 0 {
            return;
        }
        if self.in_sr == self.out_sr {
            out.extend_from_slice(&input_stereo[..n_frames * 2]);
            return;
        }

        if !self.has_prev {
            self.prev_l = input_stereo[0];
            self.prev_r = input_stereo[1];
            self.has_prev = true;
            self.pos = 0.0;
        }

        let limit = (n_frames as f64) - 1.0;
        while self.pos < limit {
            let (l, r) = if self.pos < 0.0 {
                let frac = (self.pos + 1.0) as f32;
                let l = self.prev_l + (input_stereo[0] - self.prev_l) * frac;
                let r = self.prev_r + (input_stereo[1] - self.prev_r) * frac;
                (l, r)
            } else {
                let i0 = self.pos.floor() as usize;
                let i1 = (i0 + 1).min(n_frames - 1);
                let frac = (self.pos - i0 as f64) as f32;
                let l0 = input_stereo[i0 * 2];
                let r0 = input_stereo[i0 * 2 + 1];
                let l1 = input_stereo[i1 * 2];
                let r1 = input_stereo[i1 * 2 + 1];
                (l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac)
            };
            out.push(l);
            out.push(r);
            self.pos += self.step;
        }

        self.prev_l = input_stereo[(n_frames - 1) * 2];
        self.prev_r = input_stereo[(n_frames - 1) * 2 + 1];
        self.pos -= n_frames as f64;
    }
}

struct SessionShared {
    cancel_flag: AtomicBool,
    is_playing: AtomicBool,
    is_paused: AtomicBool,
    eof_reached: AtomicBool,
    playback_drained: AtomicBool,
    flush_requested: AtomicBool,
    duration_ms: AtomicU64,
    seek_base_ms: AtomicU64,
    played_output_frames: AtomicU64,
    pending_seek_ms: AtomicI64,
    device_sr: AtomicU32,
}

impl SessionShared {
    fn new() -> Self {
        Self {
            cancel_flag: AtomicBool::new(false),
            is_playing: AtomicBool::new(false),
            is_paused: AtomicBool::new(false),
            eof_reached: AtomicBool::new(false),
            playback_drained: AtomicBool::new(false),
            flush_requested: AtomicBool::new(false),
            duration_ms: AtomicU64::new(0),
            seek_base_ms: AtomicU64::new(0),
            played_output_frames: AtomicU64::new(0),
            pending_seek_ms: AtomicI64::new(-1),
            device_sr: AtomicU32::new(48_000),
        }
    }

    fn current_position_ms(&self) -> u64 {
        let base = self.seek_base_ms.load(Ordering::Relaxed);
        let frames = self.played_output_frames.load(Ordering::Relaxed);
        let sr = self.device_sr.load(Ordering::Relaxed).max(1) as u64;
        let elapsed_ms = (frames as u128 * 1000 / sr as u128) as u64;
        let pos = base.saturating_add(elapsed_ms);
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
            session: Mutex::new(None),
        }
    }

    pub fn set_track_ended_callback(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut guard) = self.on_track_ended.lock() {
            *guard = Some(cb);
        }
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
fn download_http_audio(url: &str) -> Result<(Vec<u8>, Option<String>), String> {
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
                    .user_agent("SYNAPSE/0.1 (Windows; AudioEngine)")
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

fn infer_extension(url: &str, content_type: Option<&str>) -> Option<&'static str> {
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

#[allow(clippy::too_many_arguments)]
fn build_cpal_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut consumer: Consumer<f32>,
    shared: Arc<SessionShared>,
    volume_bits: Arc<AtomicU32>,
    muted: Arc<AtomicBool>,
    pcm_tap: PcmTapHandle,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let out_channels = (config.channels as usize).max(1);
    let device_sr = config.sample_rate.0;
    let mut current_gain = if muted.load(Ordering::Relaxed) {
        0.0_f32
    } else {
        f32::from_bits(volume_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
    };
    let mut tap_buf = [0.0_f32; 2048];

    let stream = device
        .build_output_stream(
            config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                // If seek flush was requested, immediately discard stale pre-seek samples
                if shared.flush_requested.swap(false, Ordering::AcqRel) {
                    let avail = consumer.slots();
                    if avail > 0 {
                        if let Ok(chunk) = consumer.read_chunk(avail) {
                            chunk.commit_all();
                        }
                    }
                }

                let paused = shared.is_paused.load(Ordering::Acquire);
                let cancelled = shared.cancel_flag.load(Ordering::Acquire);
                let target_gain = if muted.load(Ordering::Relaxed) {
                    0.0
                } else {
                    f32::from_bits(volume_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
                };

                if paused || cancelled {
                    for s in data.iter_mut() {
                        *s = T::from_sample(0.0_f32);
                    }
                    return;
                }

                let out_frames = data.len() / out_channels;
                let mut frames_consumed: u64 = 0;
                let mut tap_len: usize = 0;
                let mut frame_idx = 0;

                while frame_idx < out_frames {
                    let avail_pairs = consumer.slots() / 2;
                    if avail_pairs == 0 {
                        // Fill remaining callback frames with silence
                        for f in frame_idx..out_frames {
                            let base = f * out_channels;
                            for c in 0..out_channels {
                                data[base + c] = T::from_sample(0.0_f32);
                            }
                        }
                        if shared.eof_reached.load(Ordering::Acquire) {
                            shared.playback_drained.store(true, Ordering::Release);
                        }
                        break;
                    }

                    let take_frames = avail_pairs.min(out_frames - frame_idx);
                    let take_floats = take_frames * 2;
                    if let Ok(chunk) = consumer.read_chunk(take_floats) {
                        let (s1, s2) = chunk.as_slices();
                        let mut pending_l: Option<f32> = None;

                        for slice in [s1, s2] {
                            let mut i = 0;
                            if let Some(l) = pending_l.take() {
                                if !slice.is_empty() {
                                    let r = slice[0];
                                    // PRE-master-volume PCM tap
                                    if tap_len + 2 > tap_buf.len() {
                                        pcm_tap.push_pcm_interleaved(&tap_buf[..tap_len], device_sr);
                                        tap_len = 0;
                                    }
                                    tap_buf[tap_len] = l;
                                    tap_buf[tap_len + 1] = r;
                                    tap_len += 2;

                                    current_gain += (target_gain - current_gain) * 0.01;
                                    write_out_frame(
                                        data,
                                        frame_idx,
                                        out_channels,
                                        l * current_gain,
                                        r * current_gain,
                                    );
                                    frame_idx += 1;
                                    frames_consumed += 1;
                                    i = 1;
                                }
                            }

                            while i + 1 < slice.len() {
                                let l = slice[i];
                                let r = slice[i + 1];

                                // PRE-master-volume PCM tap
                                if tap_len + 2 > tap_buf.len() {
                                    pcm_tap.push_pcm_interleaved(&tap_buf[..tap_len], device_sr);
                                    tap_len = 0;
                                }
                                tap_buf[tap_len] = l;
                                tap_buf[tap_len + 1] = r;
                                tap_len += 2;

                                current_gain += (target_gain - current_gain) * 0.01;
                                write_out_frame(
                                    data,
                                    frame_idx,
                                    out_channels,
                                    l * current_gain,
                                    r * current_gain,
                                );
                                frame_idx += 1;
                                frames_consumed += 1;
                                i += 2;
                            }

                            if i < slice.len() {
                                pending_l = Some(slice[i]);
                            }
                        }

                        chunk.commit_all();
                    } else {
                        break;
                    }
                }

                if tap_len > 0 {
                    pcm_tap.push_pcm_interleaved(&tap_buf[..tap_len], device_sr);
                }

                if frames_consumed > 0 {
                    shared
                        .played_output_frames
                        .fetch_add(frames_consumed, Ordering::Relaxed);
                }
            },
            |err| {
                error!("CPAL output stream error: {err}");
            },
            None,
        )
        .map_err(|e| format!("Failed to build CPAL output stream: {e}"))?;

    Ok(stream)
}

#[inline]
fn write_out_frame<T: SizedSample + FromSample<f32>>(
    data: &mut [T],
    frame_idx: usize,
    out_channels: usize,
    l: f32,
    r: f32,
) {
    let base = frame_idx * out_channels;
    match out_channels {
        1 => {
            data[base] = T::from_sample(0.5 * (l + r));
        }
        2 => {
            data[base] = T::from_sample(l);
            data[base + 1] = T::from_sample(r);
        }
        _ => {
            data[base] = T::from_sample(l);
            data[base + 1] = T::from_sample(r);
            for c in 2..out_channels {
                data[base + c] = T::from_sample(0.0_f32);
            }
        }
    }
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

    let track_id = track.id;
    let initial_track_sr = track.codec_params.sample_rate.unwrap_or(44_100);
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

    // Open CPAL default output device
    let host = cpal::default_host();
    let device = match host.default_output_device() {
        Some(d) => d,
        None => {
            let _ = init_tx.send(Err("No audio output device available".to_string()));
            return;
        }
    };

    let supported_config = match device.default_output_config() {
        Ok(cfg) => cfg,
        Err(e) => {
            let _ = init_tx.send(Err(format!("Failed to query output device config: {e}")));
            return;
        }
    };

    let sample_format = supported_config.sample_format();
    let stream_config: StreamConfig = supported_config.into();
    let device_sr = stream_config.sample_rate.0;

    shared.duration_ms.store(duration_ms, Ordering::Relaxed);
    shared.device_sr.store(device_sr, Ordering::Relaxed);

    let (mut producer, consumer) = RingBuffer::<f32>::new(PLAYBACK_RING_FLOATS);

    let stream_res = match sample_format {
        SampleFormat::F32 => build_cpal_stream::<f32>(
            &device,
            &stream_config,
            consumer,
            Arc::clone(&shared),
            volume_bits,
            muted,
            pcm_tap,
        ),
        SampleFormat::I16 => build_cpal_stream::<i16>(
            &device,
            &stream_config,
            consumer,
            Arc::clone(&shared),
            volume_bits,
            muted,
            pcm_tap,
        ),
        SampleFormat::U16 => build_cpal_stream::<u16>(
            &device,
            &stream_config,
            consumer,
            Arc::clone(&shared),
            volume_bits,
            muted,
            pcm_tap,
        ),
        SampleFormat::I32 => build_cpal_stream::<i32>(
            &device,
            &stream_config,
            consumer,
            Arc::clone(&shared),
            volume_bits,
            muted,
            pcm_tap,
        ),
        SampleFormat::F64 => build_cpal_stream::<f64>(
            &device,
            &stream_config,
            consumer,
            Arc::clone(&shared),
            volume_bits,
            muted,
            pcm_tap,
        ),
        other => Err(format!("Unsupported CPAL sample format: {other:?}")),
    };

    let stream = match stream_res {
        Ok(s) => s,
        Err(e) => {
            let _ = init_tx.send(Err(e));
            return;
        }
    };

    shared.is_playing.store(true, Ordering::Release);
    if let Err(e) = stream.play() {
        let _ = init_tx.send(Err(format!("Failed to start CPAL audio stream: {e}")));
        return;
    }

    info!(
        "Playback started: track {}Hz -> device {}Hz ({} ch, {:?}), duration {}ms",
        initial_track_sr, device_sr, stream_config.channels, sample_format, duration_ms
    );
    let _ = init_tx.send(Ok(duration_ms));

    let mut resampler = StereoResampler::new(initial_track_sr, device_sr);
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut stereo_buf: Vec<f32> = Vec::with_capacity(8192);
    let mut resampled_buf: Vec<f32> = Vec::with_capacity(8192);

    let mut finished_naturally = false;

    'decode: while !shared.cancel_flag.load(Ordering::Acquire) {
        // Keep DSP track_progress updated continuously during playback
        dsp.update_track_progress(duration_ms, shared.current_position_ms());

        // Handle pending seek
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
            match seek_res {
                Ok(_) => {
                    decoder.reset();
                    resampler.reset();
                    shared.eof_reached.store(false, Ordering::Release);
                    shared.playback_drained.store(false, Ordering::Release);
                    shared.flush_requested.store(true, Ordering::Release);
                    debug!("Seeked audio stream to {seek_ms}ms");
                }
                Err(e) => {
                    warn!("Seek to {seek_ms}ms failed: {e}");
                }
            }
        }

        // Wait briefly while paused so we don't spin CPU or overflow buffer
        if shared.is_paused.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(3));
            continue;
        }

        // Decode next packet
        let packet = match format.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(ref io_err))
                if io_err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                finished_naturally = true;
                break 'decode;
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
                thread::sleep(Duration::from_millis(2));
                continue;
            }
            let n = (resampled_buf.len() - offset).min(avail) & !1;
            if n > 0 {
                let _ = producer.push_partial_slice(&resampled_buf[offset..offset + n]);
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
            dsp.update_track_progress(duration_ms, shared.current_position_ms());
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
    let _ = stream.pause();
    drop(stream);
}


/// Drops a leading ID3v2 tag from an in-memory stream. Catalog previews (Deezer)
/// ship an empty ID3v2.4 header that symphonia's tag reader rejects with
/// "out of bounds", failing the whole probe. Stream metadata comes from the
/// provider, so the tag carries nothing we need.
fn strip_leading_id3v2(mut bytes: Vec<u8>) -> Vec<u8> {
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
