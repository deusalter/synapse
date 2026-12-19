use std::f32::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use realfft::RealFftPlanner;
use rtrb::{Consumer, Producer, RingBuffer};
use tauri::ipc::{Channel, Response};

use crate::models::AudioAnalysisFrame;

const RING_CAPACITY_FLOATS: usize = 131_072; // ~1.36s stereo @ 48kHz
const FFT_LONG: usize = 4096;
const FFT_SHORT: usize = 1024;
const BINS_LONG: usize = FFT_LONG / 2 + 1;
const BINS_SHORT: usize = FFT_SHORT / 2 + 1;

const TARGET_FPS: f32 = 60.0;
const TICK_MICROS: u64 = 16_667;

const NOISE_GATE_LINEAR: f32 = 0.001_258_9; // -58 dBFS
const AGC_FLOOR: f32 = 0.08;

const ONSET_MEDIAN_WIN: usize = 31;
const HPSS_TIME_FRAMES: usize = 11;
const HPSS_FREQ_WIN: usize = 7;
const TEMPO_HISTORY_LEN: usize = 256;
const MIN_BPM: usize = 60;
const MAX_BPM: usize = 180;
const BPM_COUNT: usize = MAX_BPM - MIN_BPM + 1;

const PHI: f32 = 1.618_034;
const SQRT2: f32 = 1.414_213_5;

/// Thread-safe handle allowing Direct PCM taps (Symphonia/CPAL decoder, librespot TapSink)
/// and WASAPI Loopback to push interleaved stereo `f32` PCM samples into the 60Hz DSP engine.
#[derive(Clone)]
pub struct PcmTapHandle {
    producer: Arc<Mutex<Producer<f32>>>,
    sample_rate: Arc<AtomicU32>,
    direct_enabled: Arc<AtomicBool>,
    epoch: Instant,
    last_direct_push_ms: Arc<AtomicU64>,
}

impl PcmTapHandle {
    /// Push interleaved stereo `f32` samples from Direct PCM sources (local/HTTP decoder, librespot).
    /// Non-blocking (`try_lock`) so it is safe to call from real-time audio callbacks.
    pub fn push_pcm_interleaved(&self, samples: &[f32], sample_rate: u32) {
        if samples.len() < 2 {
            return;
        }
        let now_ms = self.epoch.elapsed().as_millis() as u64;
        self.last_direct_push_ms.store(now_ms, Ordering::Relaxed);

        if !self.direct_enabled.load(Ordering::Relaxed) {
            return;
        }
        self.push_internal(samples, sample_rate);
    }

    /// Push interleaved stereo `f32` samples from Windows WASAPI Loopback capture.
    pub fn push_wasapi_interleaved(&self, samples: &[f32], sample_rate: u32) {
        if samples.len() < 2 {
            return;
        }
        if self.direct_enabled.load(Ordering::Relaxed) {
            return;
        }
        self.push_internal(samples, sample_rate);
    }

    /// Returns true if Direct PCM samples were pushed within the last 600ms.
    pub fn is_direct_active(&self) -> bool {
        let last = self.last_direct_push_ms.load(Ordering::Relaxed);
        if last == 0 {
            return false;
        }
        let now = self.epoch.elapsed().as_millis() as u64;
        now.saturating_sub(last) < 600
    }

    fn push_internal(&self, samples: &[f32], sample_rate: u32) {
        if sample_rate >= 8_000 && sample_rate <= 384_000 {
            self.sample_rate.store(sample_rate, Ordering::Relaxed);
        }
        if let Ok(mut prod) = self.producer.try_lock() {
            let avail = prod.slots();
            // Keep stereo L/R alignment by always writing an even number of floats.
            let to_write = samples.len().min(avail) & !1;
            if to_write > 0 {
                let _ = prod.push_partial_slice(&samples[..to_write]);
            }
        }
    }
}

struct DspTrackMeta {
    track_seed_bits: AtomicU32,
    track_progress_bits: AtomicU32,
}

impl DspTrackMeta {
    fn new() -> Self {
        Self {
            track_seed_bits: AtomicU32::new(42.0_f32.to_bits()),
            track_progress_bits: AtomicU32::new(0.0_f32.to_bits()),
        }
    }

    fn set(&self, track_seed: f32, track_progress: f32) {
        let seed = if track_seed.is_finite() {
            track_seed.rem_euclid(1000.0)
        } else {
            0.0
        };
        let prog = if track_progress.is_finite() {
            track_progress.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.track_seed_bits.store(seed.to_bits(), Ordering::Relaxed);
        self.track_progress_bits
            .store(prog.to_bits(), Ordering::Relaxed);
    }

    fn set_progress(&self, track_progress: f32) {
        let prog = if track_progress.is_finite() {
            track_progress.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.track_progress_bits
            .store(prog.to_bits(), Ordering::Relaxed);
    }

    fn get(&self) -> (f32, f32) {
        (
            f32::from_bits(self.track_seed_bits.load(Ordering::Relaxed)),
            f32::from_bits(self.track_progress_bits.load(Ordering::Relaxed)),
        )
    }
}

/// 60Hz Real-Time Audio DSP Feature Extraction Engine.
pub struct DspEngine {
    tap: PcmTapHandle,
    track_meta: Arc<DspTrackMeta>,
    subscribers: Arc<Mutex<Vec<Channel<Response>>>>,
    subscriber_count: Arc<AtomicUsize>,
    stop_flag: Arc<AtomicBool>,
    latest_frame: Arc<Mutex<AudioAnalysisFrame>>,
    _worker: Mutex<Option<JoinHandle<()>>>,
}

impl DspEngine {
    pub fn spawn() -> Arc<Self> {
        let (producer, consumer) = RingBuffer::<f32>::new(RING_CAPACITY_FLOATS);
        let sample_rate = Arc::new(AtomicU32::new(48_000));
        let direct_enabled = Arc::new(AtomicBool::new(true));
        let last_direct_push_ms = Arc::new(AtomicU64::new(0));
        let epoch = Instant::now();

        let tap = PcmTapHandle {
            producer: Arc::new(Mutex::new(producer)),
            sample_rate: Arc::clone(&sample_rate),
            direct_enabled: Arc::clone(&direct_enabled),
            epoch,
            last_direct_push_ms,
        };

        let track_meta = Arc::new(DspTrackMeta::new());
        let subscribers: Arc<Mutex<Vec<Channel<Response>>>> = Arc::new(Mutex::new(Vec::new()));
        let subscriber_count = Arc::new(AtomicUsize::new(0));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let latest_frame = Arc::new(Mutex::new(AudioAnalysisFrame::zeroed_default()));

        let worker_sr = Arc::clone(&sample_rate);
        let worker_meta = Arc::clone(&track_meta);
        let worker_subs = Arc::clone(&subscribers);
        let worker_sub_count = Arc::clone(&subscriber_count);
        let worker_stop = Arc::clone(&stop_flag);
        let worker_latest = Arc::clone(&latest_frame);

        let handle = thread::Builder::new()
            .name("synapse-dsp-60hz".to_string())
            .spawn(move || {
                dsp_thread_main(
                    consumer,
                    worker_sr,
                    worker_meta,
                    worker_subs,
                    worker_sub_count,
                    worker_stop,
                    worker_latest,
                );
            })
            .expect("failed to spawn synapse-dsp-60hz thread");

        Arc::new(Self {
            tap,
            track_meta,
            subscribers,
            subscriber_count,
            stop_flag,
            latest_frame,
            _worker: Mutex::new(Some(handle)),
        })
    }

    pub fn pcm_tap_handle(&self) -> PcmTapHandle {
        self.tap.clone()
    }

    pub fn push_pcm_interleaved(&self, samples: &[f32], sample_rate: u32) {
        self.tap.push_pcm_interleaved(samples, sample_rate);
    }

    pub fn set_direct_pcm_enabled(&self, enabled: bool) {
        self.tap.direct_enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn is_direct_pcm_enabled(&self) -> bool {
        self.tap.direct_enabled.load(Ordering::Relaxed)
    }

    pub fn subscribe(&self, channel: Channel<Response>) {
        if let Ok(mut subs) = self.subscribers.lock() {
            // Keep at most 8 active channels to avoid unbounded growth on hot reloads.
            if subs.len() >= 8 {
                subs.remove(0);
            }
            subs.push(channel);
            self.subscriber_count.store(subs.len(), Ordering::Release);
        }
    }

    pub fn update_track_meta(&self, track_seed: f32, duration_ms: u64, position_ms: u64) {
        let progress = if duration_ms > 0 {
            (position_ms as f32 / duration_ms as f32).clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.track_meta.set(track_seed, progress);
    }

    pub fn update_track_progress(&self, duration_ms: u64, position_ms: u64) {
        let progress = if duration_ms > 0 {
            (position_ms as f32 / duration_ms as f32).clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.track_meta.set_progress(progress);
    }

    pub fn latest_frame(&self) -> AudioAnalysisFrame {
        self.latest_frame
            .lock()
            .map(|f| *f)
            .unwrap_or_else(|_| AudioAnalysisFrame::zeroed_default())
    }
}

impl Drop for DspEngine {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Ok(mut guard) = self._worker.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}

trait ZeroedFrameExt {
    fn zeroed_default() -> Self;
}

impl ZeroedFrameExt for AudioAnalysisFrame {
    fn zeroed_default() -> Self {
        bytemuck::Zeroable::zeroed()
    }
}

/// Precomputed triangular Bark filterbank mapping 4096-pt FFT bins to 32 perceptual bands.
struct BarkFilterbank {
    filters: Vec<Vec<(usize, f32)>>,
    band_ranges: [(usize, usize); 6],
    short_low: (usize, usize),
    short_mid: (usize, usize),
    short_high: (usize, usize),
    short_global: (usize, usize),
    pink_weights_long: Vec<f32>,
    bin_freqs_long: Vec<f32>,
}

impl BarkFilterbank {
    fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000) as f32;
        let nyquist = sr * 0.5;
        let max_freq = 16_000.0_f32.min(nyquist * 0.96);
        let min_freq = 25.0_f32;

        let hz_to_bark = |f: f32| -> f32 {
            13.0 * (0.000_76 * f).atan() + 3.5 * ((f / 7500.0).powi(2)).atan()
        };

        let bark_min = hz_to_bark(min_freq);
        let bark_max = hz_to_bark(max_freq);

        // Invert Bark scale via binary search for 34 points (32 triangles).
        let mut center_freqs = [0.0_f32; 34];
        for (i, cf) in center_freqs.iter_mut().enumerate() {
            let target_b = bark_min + (bark_max - bark_min) * (i as f32 / 33.0);
            let mut lo = min_freq;
            let mut hi = max_freq;
            for _ in 0..24 {
                let mid = 0.5 * (lo + hi);
                if hz_to_bark(mid) < target_b {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            *cf = 0.5 * (lo + hi);
        }

        let df_long = sr / FFT_LONG as f32;
        let mut bin_freqs_long = Vec::with_capacity(BINS_LONG);
        let mut pink_weights_long = Vec::with_capacity(BINS_LONG);
        for k in 0..BINS_LONG {
            let f = k as f32 * df_long;
            bin_freqs_long.push(f);
            // Pink-tilt amplitude compensation (+3dB/oct => f^0.38 normalized around 400Hz)
            let w = if f > 10.0 {
                (f / 400.0).powf(0.38).clamp(0.35, 3.8)
            } else {
                0.0
            };
            pink_weights_long.push(w);
        }

        let mut filters = Vec::with_capacity(32);
        for b in 0..32 {
            let f_left = center_freqs[b];
            let f_center = center_freqs[b + 1];
            let f_right = center_freqs[b + 2];

            let k_start = ((f_left / df_long).floor() as usize).clamp(1, BINS_LONG - 1);
            let k_end = ((f_right / df_long).ceil() as usize).clamp(k_start, BINS_LONG - 1);

            let mut taps = Vec::new();
            let mut weight_sum = 0.0_f32;
            for k in k_start..=k_end {
                let f = bin_freqs_long[k];
                let tri = if f <= f_center {
                    ((f - f_left) / (f_center - f_left).max(1e-3)).clamp(0.0, 1.0)
                } else {
                    ((f_right - f) / (f_right - f_center).max(1e-3)).clamp(0.0, 1.0)
                };
                if tri > 1e-4 {
                    taps.push((k, tri));
                    weight_sum += tri;
                }
            }
            // Ensure very low Bark bands always cover at least the nearest bin.
            if taps.is_empty() {
                let nearest = ((f_center / df_long).round() as usize).clamp(1, BINS_LONG - 1);
                taps.push((nearest, 1.0));
                weight_sum = 1.0;
            }
            let inv = 1.0 / weight_sum.max(1e-6);
            for (_, w) in &mut taps {
                *w *= inv;
            }
            filters.push(taps);
        }

        let hz_to_bin_long = |f: f32| -> usize {
            ((f / df_long).round() as usize).clamp(1, BINS_LONG - 1)
        };
        let band_ranges = [
            (hz_to_bin_long(20.0), hz_to_bin_long(60.0)),
            (hz_to_bin_long(60.0), hz_to_bin_long(250.0)),
            (hz_to_bin_long(250.0), hz_to_bin_long(500.0)),
            (hz_to_bin_long(500.0), hz_to_bin_long(2000.0)),
            (hz_to_bin_long(2000.0), hz_to_bin_long(6000.0)),
            (hz_to_bin_long(6000.0), hz_to_bin_long(max_freq)),
        ];

        let df_short = sr / FFT_SHORT as f32;
        let hz_to_bin_short = |f: f32| -> usize {
            ((f / df_short).round() as usize).clamp(1, BINS_SHORT - 1)
        };
        let short_low = (hz_to_bin_short(20.0), hz_to_bin_short(180.0));
        let short_mid = (hz_to_bin_short(180.0), hz_to_bin_short(2500.0));
        let short_high = (hz_to_bin_short(2500.0), hz_to_bin_short(max_freq));
        let short_global = (hz_to_bin_short(20.0), hz_to_bin_short(max_freq));

        Self {
            filters,
            band_ranges,
            short_low,
            short_mid,
            short_high,
            short_global,
            pink_weights_long,
            bin_freqs_long,
        }
    }
}

/// Rolling Median + MAD adaptive peak detector with smooth exponential impulse decay.
struct OnsetTracker {
    history: [f32; ONSET_MEDIAN_WIN],
    cursor: usize,
    value: f32,
    scratch: [f32; ONSET_MEDIAN_WIN],
}

impl OnsetTracker {
    fn new() -> Self {
        Self {
            history: [0.0; ONSET_MEDIAN_WIN],
            cursor: 0,
            value: 0.0,
            scratch: [0.0; ONSET_MEDIAN_WIN],
        }
    }

    fn update(&mut self, raw_flux: f32, above_gate: bool, dt: f32, k_mad: f32, decay_tau: f32) -> f32 {
        self.history[self.cursor] = raw_flux;
        self.cursor = (self.cursor + 1) % ONSET_MEDIAN_WIN;

        // Exponential decay
        let decay = (-dt / decay_tau.max(0.01)).exp();
        self.value *= decay;

        if !above_gate {
            return self.value;
        }

        // Compute median via O(N) quickselect instead of O(N log N) full sort
        self.scratch.copy_from_slice(&self.history);
        let mid = ONSET_MEDIAN_WIN / 2;
        let (_, median_ref, _) = self
            .scratch
            .select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
        let median = *median_ref;

        // Compute MAD
        for i in 0..ONSET_MEDIAN_WIN {
            self.scratch[i] = (self.history[i] - median).abs();
        }
        let (_, mad_ref, _) = self
            .scratch
            .select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
        let mad = *mad_ref;

        let threshold = median + k_mad * mad + 0.04;
        if raw_flux > threshold {
            let excess = ((raw_flux - threshold) / (median + mad + 0.18)).clamp(0.0, 1.0);
            let impulse = (excess * 1.45).clamp(0.0, 1.0);
            if impulse > self.value {
                self.value = impulse;
            }
        }

        self.value.clamp(0.0, 1.0)
    }
}

struct TempoTracker {
    novelty: [f32; TEMPO_HISTORY_LEN],
    cursor: usize,
    frame_counter: u32,
    bpm: f32,
    confidence: f32,
    beat_phase: f32,
    beat_in_bar: u32,
}

impl TempoTracker {
    fn new() -> Self {
        Self {
            novelty: [0.0; TEMPO_HISTORY_LEN],
            cursor: 0,
            frame_counter: 0,
            bpm: 120.0,
            confidence: 0.0,
            beat_phase: 0.0,
            beat_in_bar: 0,
        }
    }

    fn update(&mut self, novelty_sample: f32, kick_impulse: f32, above_gate: bool, dt: f32) -> (f32, f32, f32, f32) {
        self.novelty[self.cursor] = if above_gate { novelty_sample } else { 0.0 };
        self.cursor = (self.cursor + 1) % TEMPO_HISTORY_LEN;
        self.frame_counter = self.frame_counter.wrapping_add(1);

        // Evaluate comb-filter tempo spectrum at 10Hz (every 6 frames)
        if self.frame_counter % 6 == 0 {
            if !above_gate {
                self.confidence *= 0.88;
            } else {
                let mut best_bpm = self.bpm;
                let mut best_score = 0.0_f32;
                let mut sum_score = 0.0_f32;

                let sample_at = |hist: &[f32; TEMPO_HISTORY_LEN], head: usize, lag_f: f32| -> f32 {
                    let i0 = lag_f.floor() as usize;
                    let frac = lag_f - i0 as f32;
                    let idx0 = (head + TEMPO_HISTORY_LEN - (i0 % TEMPO_HISTORY_LEN)) % TEMPO_HISTORY_LEN;
                    let idx1 = (idx0 + TEMPO_HISTORY_LEN - 1) % TEMPO_HISTORY_LEN;
                    hist[idx0] * (1.0 - frac) + hist[idx1] * frac
                };

                let head = (self.cursor + TEMPO_HISTORY_LEN - 1) % TEMPO_HISTORY_LEN;

                for idx in 0..BPM_COUNT {
                    let cand_bpm = (MIN_BPM + idx) as f32;
                    let lag = (60.0 * TARGET_FPS) / cand_bpm;
                    // Evaluate comb resonance over the last 96 frames (stride 2 for speed)
                    let mut comb = 0.0_f32;
                    let mut k = 0;
                    while k < 96 {
                        let base = (head + TEMPO_HISTORY_LEN - k) % TEMPO_HISTORY_LEN;
                        let x0 = self.novelty[base];
                        if x0 > 1e-4 {
                            let x1 = sample_at(&self.novelty, base, lag);
                            let x2 = sample_at(&self.novelty, base, lag * 2.0);
                            let x3 = sample_at(&self.novelty, base, lag * 3.0);
                            comb += x0 * (x1 + 0.5 * x2 + 0.25 * x3);
                        }
                        k += 2;
                    }
                    // Gentle Gaussian prior around 118 BPM to reduce octave errors
                    let dist = (cand_bpm - 118.0) / 48.0;
                    let prior = 0.75 + 0.25 * (-0.5 * dist * dist).exp();
                    let score = comb * prior;
                    sum_score += score;
                    if score > best_score {
                        best_score = score;
                        best_bpm = cand_bpm;
                    }
                }

                let mean_score = sum_score / BPM_COUNT as f32;
                if best_score > 1e-3 && mean_score > 1e-5 {
                    let peak_ratio = (best_score / mean_score - 1.0).max(0.0);
                    let raw_conf = (peak_ratio / 2.2).clamp(0.0, 1.0);
                    self.confidence = self.confidence * 0.85 + raw_conf * 0.15;
                    if raw_conf > 0.25 {
                        // Smooth BPM tracking, avoiding sudden half/double jumps unless strongly supported
                        let diff = best_bpm - self.bpm;
                        let rate = if diff.abs() < 12.0 { 0.18 } else { 0.06 };
                        self.bpm = (self.bpm + diff * rate).clamp(MIN_BPM as f32, MAX_BPM as f32);
                    }
                } else {
                    self.confidence *= 0.92;
                }
            }
        }

        // Advance PLL phase
        let beats_per_sec = self.bpm / 60.0;
        self.beat_phase += dt * beats_per_sec;

        // Phase-lock gently to strong kick / global transients
        if above_gate && (kick_impulse > 0.35 || novelty_sample > 0.5) {
            let phase_err = self.beat_phase - self.beat_phase.round();
            let strength = (kick_impulse.max(novelty_sample) * self.confidence.max(0.25)).clamp(0.0, 1.0);
            self.beat_phase -= phase_err * 0.12 * strength;
        }

        while self.beat_phase >= 1.0 {
            self.beat_phase -= 1.0;
            self.beat_in_bar = (self.beat_in_bar + 1) & 3;
        }
        while self.beat_phase < 0.0 {
            self.beat_phase += 1.0;
        }

        let bar_phase = ((self.beat_in_bar as f32) + self.beat_phase) * 0.25;
        (self.bpm, self.beat_phase, bar_phase, self.confidence.clamp(0.0, 1.0))
    }
}

fn exp_smooth(current: f32, target: f32, dt: f32, attack_tau: f32, release_tau: f32) -> f32 {
    let tau = if target > current {
        attack_tau
    } else {
        release_tau
    };
    let alpha = 1.0 - (-dt / tau.max(1e-4)).exp();
    current + (target - current) * alpha
}

#[inline]
fn median_slice(buf: &mut [f32]) -> f32 {
    if buf.is_empty() {
        return 0.0;
    }
    let mid = buf.len() / 2;
    let (_, val, _) = buf.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    *val
}

fn sanitize(v: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

/// Silence long enough (12 s at 60 Hz) for the slowest envelope to settle.
const IDLE_AFTER_TICKS: u32 = 720;
const IDLE_TICK: Duration = Duration::from_millis(100);

fn dsp_thread_main(
    mut consumer: Consumer<f32>,
    sample_rate_atomic: Arc<AtomicU32>,
    track_meta: Arc<DspTrackMeta>,
    subscribers: Arc<Mutex<Vec<Channel<Response>>>>,
    subscriber_count: Arc<AtomicUsize>,
    stop_flag: Arc<AtomicBool>,
    latest_frame: Arc<Mutex<AudioAnalysisFrame>>,
) {
    // Sliding 4096-sample ring buffers for Mono M=(L+R)/2 and Side S=(L-R)/2
    let mut mono_ring = [0.0_f32; FFT_LONG];
    let mut side_ring = [0.0_f32; FFT_LONG];
    let mut ring_pos: usize = 0;

    // Precompute Blackman-Harris (4096) & Hann (1024) windows
    let mut win_long = [0.0_f32; FFT_LONG];
    let mut bh_sum = 0.0_f32;
    for (n, w) in win_long.iter_mut().enumerate() {
        let phase = 2.0 * PI * n as f32 / (FFT_LONG - 1) as f32;
        let val = 0.35875 - 0.48829 * phase.cos() + 0.14128 * (2.0 * phase).cos()
            - 0.01168 * (3.0 * phase).cos();
        *w = val;
        bh_sum += val;
    }
    let long_norm = 2.0 / bh_sum.max(1.0);

    let mut win_short = [0.0_f32; FFT_SHORT];
    let mut hann_sum = 0.0_f32;
    for (n, w) in win_short.iter_mut().enumerate() {
        let phase = 2.0 * PI * n as f32 / (FFT_SHORT - 1) as f32;
        let val = 0.5 * (1.0 - phase.cos());
        *w = val;
        hann_sum += val;
    }
    let short_norm = 2.0 / hann_sum.max(1.0);

    // RealFFT planners & zero-allocation scratch buffers
    let mut planner = RealFftPlanner::<f32>::new();
    let fft_long = planner.plan_fft_forward(FFT_LONG);
    let fft_short = planner.plan_fft_forward(FFT_SHORT);

    let mut in_long = fft_long.make_input_vec();
    let mut out_long = fft_long.make_output_vec();
    let mut scratch_long = fft_long.make_scratch_vec();

    let mut in_short = fft_short.make_input_vec();
    let mut out_short = fft_short.make_output_vec();
    let mut scratch_short = fft_short.make_scratch_vec();

    let mut mag_long = vec![0.0_f32; BINS_LONG];
    let mut log_mag_short = vec![0.0_f32; BINS_SHORT];
    // 3-frame history for SuperFlux lag mu=2
    let mut sf_hist = [
        vec![0.0_f32; BINS_SHORT],
        vec![0.0_f32; BINS_SHORT],
        vec![0.0_f32; BINS_SHORT],
    ];
    let mut sf_cursor: usize = 0;

    let mut current_sr = sample_rate_atomic.load(Ordering::Relaxed).max(8_000);
    let mut filterbank = BarkFilterbank::new(current_sr);

    // HPSS 11-frame x 32-band sliding history
    let mut hpss_hist = [[0.0_f32; 32]; HPSS_TIME_FRAMES];
    let mut hpss_cursor: usize = 0;
    let mut hpss_t_scratch = [0.0_f32; HPSS_TIME_FRAMES];
    let mut hpss_f_scratch = [0.0_f32; HPSS_FREQ_WIN];

    // Onset trackers
    let mut onset_global_t = OnsetTracker::new();
    let mut onset_low_t = OnsetTracker::new();
    let mut onset_mid_t = OnsetTracker::new();
    let mut onset_high_t = OnsetTracker::new();

    // Tempo + PLL beat tracker
    let mut tempo = TempoTracker::new();

    // Multi-timescale envelopes & smoothed state
    let mut agc_peak = 0.25_f32;
    let mut env_fast = 0.0_f32;
    let mut env_med = 0.0_f32;
    let mut section_energy = 0.0_f32;
    let mut crest_factor = 0.0_f32;

    let mut bands_smooth = [0.0_f32; 6];
    let mut bark32_smooth = [0.0_f32; 32];
    let mut harmonic_sustain = 0.0_f32;
    let mut percussive_energy = 0.0_f32;

    let mut centroid_smooth = 0.0_f32;
    let mut rolloff_smooth = 0.0_f32;
    let mut flatness_smooth = 0.0_f32;
    let mut stereo_width_smooth = 0.0_f32;

    let mut energy_odometer = 0.0_f32;

    let start_time = Instant::now();
    let mut last_tick = start_time;
    let tick_dur = Duration::from_micros(TICK_MICROS);
    let mut next_tick = start_time + tick_dur;
    // Ticks in a row with no audio. Once every envelope has decayed there is nothing new to
    // analyse, so the loop drops to IDLE_TICK until samples arrive again.
    let mut silent_ticks: u32 = 0;

    while !stop_flag.load(Ordering::Relaxed) {
        // Fast dormancy when nobody is subscribed: drain ring buffer so producers never back up,
        // skip all FFT/HPSS/SuperFlux math, and sleep at IDLE_TICK (~0% CPU).
        let has_subs = subscriber_count.load(Ordering::Acquire) > 0;
        if !has_subs {
            let avail_floats = consumer.slots() & !1;
            if avail_floats >= 2 {
                if let Ok(chunk) = consumer.read_chunk(avail_floats) {
                    chunk.commit_all();
                }
            }
            thread::sleep(IDLE_TICK);
            last_tick = Instant::now();
            next_tick = last_tick + tick_dur;
            continue;
        }

        let now = Instant::now();
        let dt = (now.duration_since(last_tick).as_secs_f32()).clamp(0.004, 0.05);
        last_tick = now;
        let time_sec = now.duration_since(start_time).as_secs_f32();

        // Check for sample rate change
        let sr_now = sample_rate_atomic.load(Ordering::Relaxed).max(8_000);
        if sr_now != current_sr {
            current_sr = sr_now;
            filterbank = BarkFilterbank::new(current_sr);
        }

        // Drain interleaved stereo PCM from rtrb consumer
        let avail_floats = consumer.slots() & !1;
        let mut tick_frames: usize = 0;
        let mut tick_sum_sq_m = 0.0_f32;
        let mut tick_peak = 0.0_f32;

        if avail_floats >= 2 {
            if let Ok(chunk) = consumer.read_chunk(avail_floats) {
                let (s1, s2) = chunk.as_slices();
                // Process s1 and s2 seamlessly even if a stereo pair straddles the wrap boundary
                let mut pending_left: Option<f32> = None;
                for slice in [s1, s2] {
                    let mut i = 0;
                    if let Some(l) = pending_left.take() {
                        if !slice.is_empty() {
                            let r = slice[0];
                            let m = 0.5 * (l + r);
                            let s = 0.5 * (l - r);
                            mono_ring[ring_pos] = m;
                            side_ring[ring_pos] = s;
                            ring_pos = (ring_pos + 1) & (FFT_LONG - 1);
                            tick_sum_sq_m += m * m;
                            tick_peak = tick_peak.max(m.abs());
                            tick_frames += 1;
                            i = 1;
                        }
                    }
                    while i + 1 < slice.len() {
                        let l = slice[i];
                        let r = slice[i + 1];
                        let m = 0.5 * (l + r);
                        let s = 0.5 * (l - r);
                        mono_ring[ring_pos] = m;
                        side_ring[ring_pos] = s;
                        ring_pos = (ring_pos + 1) & (FFT_LONG - 1);
                        tick_sum_sq_m += m * m;
                        tick_peak = tick_peak.max(m.abs());
                        tick_frames += 1;
                        i += 2;
                    }
                    if i < slice.len() {
                        pending_left = Some(slice[i]);
                    }
                }
                chunk.commit_all();
            }
        } else if silent_ticks <= IDLE_AFTER_TICKS {
            // No new samples arrived during this tick: push silence so windows flush & decay cleanly.
            let silent_frames = ((current_sr as f32 / TARGET_FPS).round() as usize).clamp(256, 1024);
            for _ in 0..silent_frames {
                mono_ring[ring_pos] = 0.0;
                side_ring[ring_pos] = 0.0;
                ring_pos = (ring_pos + 1) & (FFT_LONG - 1);
            }
        }

        // True silence detection: checks actual signal energy, not just `avail_floats >= 2`,
        // so WASAPI loopback silence streams enter zero-CPU dormancy once envelopes decay.
        if tick_peak > NOISE_GATE_LINEAR * 0.25 {
            silent_ticks = 0;
        } else {
            silent_ticks = silent_ticks.saturating_add(1);
        }

        if silent_ticks > IDLE_AFTER_TICKS {
            // Fully settled silence: skip both FFTs, 1020 ln()s, 64 HPSS medians, SuperFlux, and IPC.
            thread::sleep(IDLE_TICK);
            last_tick = Instant::now();
            next_tick = last_tick + tick_dur;
            continue;
        }

        // Compute recent 1024-sample RMS & Side energy for stable envelopes and stereo width
        let mut recent_sum_m = 0.0_f32;
        let mut recent_sum_s = 0.0_f32;
        let mut recent_peak = tick_peak;
        for i in 0..FFT_SHORT {
            let idx = (ring_pos + FFT_LONG - FFT_SHORT + i) & (FFT_LONG - 1);
            let m = mono_ring[idx];
            let s = side_ring[idx];
            recent_sum_m += m * m;
            recent_sum_s += s * s;
            let am = m.abs();
            if am > recent_peak {
                recent_peak = am;
            }
        }
        let rms_recent = (recent_sum_m / FFT_SHORT as f32).sqrt();
        let side_rms = (recent_sum_s / FFT_SHORT as f32).sqrt();
        let rms_tick = if tick_frames > 0 {
            (tick_sum_sq_m / tick_frames as f32).sqrt()
        } else {
            0.0
        };
        let active_rms = rms_recent.max(rms_tick);
        let above_gate = active_rms > NOISE_GATE_LINEAR;

        // Silence-safe AGC peak ceiling
        if above_gate {
            agc_peak = exp_smooth(agc_peak, active_rms.max(AGC_FLOOR), dt, 0.15, 6.0).max(AGC_FLOOR);
        } else {
            // Slowly relax toward moderate floor without ever boosting noise
            agc_peak = exp_smooth(agc_peak, 0.25, dt, 2.0, 4.0).max(AGC_FLOOR);
        }

        let norm_rms = if above_gate {
            (1.0 - (-1.75 * (active_rms / agc_peak)).exp()).clamp(0.0, 1.0)
        } else {
            0.0
        };

        // Multi-timescale envelopes
        env_fast = exp_smooth(env_fast, norm_rms, dt, 0.006, 0.035);
        env_med = exp_smooth(env_med, norm_rms, dt, 0.030, 0.260);
        section_energy = exp_smooth(section_energy, env_med, dt, 3.5, 7.5);

        let raw_crest = if above_gate {
            (((recent_peak / (rms_recent + 1e-6)) - 1.0) / 7.0).clamp(0.0, 1.0)
        } else {
            0.0
        };
        crest_factor = exp_smooth(crest_factor, raw_crest, dt, 0.025, 0.20);

        let raw_width = if above_gate {
            (2.0 * side_rms / (rms_recent + side_rms + 1e-6)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        stereo_width_smooth = exp_smooth(stereo_width_smooth, raw_width, dt, 0.04, 0.25);

        // --- 1) 4096-pt Blackman-Harris High-Resolution FFT (skipped when below noise gate) ---
        let mut bark_cur = [0.0_f32; 32];
        let (raw_centroid, raw_rolloff, raw_flatness) = if above_gate {
            for i in 0..FFT_LONG {
                let idx = (ring_pos + i) & (FFT_LONG - 1);
                in_long[i] = mono_ring[idx] * win_long[i];
            }
            let _ = fft_long.process_with_scratch(&mut in_long, &mut out_long, &mut scratch_long);

            let agc_inv = 1.0 / agc_peak.max(AGC_FLOOR);
            for k in 0..BINS_LONG {
                let c = out_long[k];
                mag_long[k] = (c.re * c.re + c.im * c.im).sqrt() * long_norm;
            }

            // 6 perceptual pink-tilt-compensated bands
            for b in 0..6 {
                let (k0, k1) = filterbank.band_ranges[b];
                let mut energy_sum = 0.0_f32;
                let count = (k1.saturating_sub(k0) + 1) as f32;
                for k in k0..=k1 {
                    let m = mag_long[k] * filterbank.pink_weights_long[k];
                    energy_sum += m * m;
                }
                let band_rms = (energy_sum / count.sqrt()).sqrt();
                let target = ((1.0 + 4.5 * band_rms * agc_inv).ln() / 2.2).clamp(0.0, 1.0);
                bands_smooth[b] = exp_smooth(bands_smooth[b], target, dt, 0.014, 0.105);
            }

            // 32-band triangular Bark/Mel profile (raw + smoothed)
            for b in 0..32 {
                let mut val = 0.0_f32;
                for &(k, w) in &filterbank.filters[b] {
                    val += mag_long[k] * filterbank.pink_weights_long[k] * w;
                }
                bark_cur[b] = val * agc_inv;
                let compressed = ((1.0 + 6.5 * bark_cur[b]).ln() / 2.3).clamp(0.0, 1.0);
                bark32_smooth[b] = exp_smooth(bark32_smooth[b], compressed, dt, 0.015, 0.11);
            }

            // Spectral Centroid, 85% Rolloff, Wiener Flatness
            let (k_start, k_end) = (filterbank.band_ranges[0].0, filterbank.band_ranges[5].1);
            let mut total_power = 0.0_f32;
            let mut weighted_freq = 0.0_f32;
            let mut log_power_sum = 0.0_f32;
            let mut flat_power_sum = 0.0_f32;
            let mut flat_count = 0_usize;

            for k in k_start..=k_end {
                let m = mag_long[k];
                let p = m * m;
                let f = filterbank.bin_freqs_long[k];
                total_power += p;
                weighted_freq += p * f;
                if (60.0..=12_000.0).contains(&f) {
                    log_power_sum += (p + 1e-12).ln();
                    flat_power_sum += p;
                    flat_count += 1;
                }
            }

            if total_power > 1e-10 {
                let centroid_hz = (weighted_freq / total_power).clamp(80.0, 12_000.0);
                let norm_c = ((centroid_hz / 80.0).log2() / (12_000.0_f32 / 80.0).log2()).clamp(0.0, 1.0);

                let rolloff_target = 0.85 * total_power;
                let mut acc = 0.0_f32;
                let mut rolloff_hz = 80.0_f32;
                for k in k_start..=k_end {
                    let m = mag_long[k];
                    acc += m * m;
                    if acc >= rolloff_target {
                        rolloff_hz = filterbank.bin_freqs_long[k];
                        break;
                    }
                }
                let norm_r = ((rolloff_hz.clamp(80.0, 14_000.0) / 80.0).log2()
                    / (14_000.0_f32 / 80.0).log2())
                    .clamp(0.0, 1.0);

                let flatness = if flat_count > 0 {
                    let geo = (log_power_sum / flat_count as f32).exp();
                    let arith = flat_power_sum / flat_count as f32 + 1e-12;
                    (geo / arith).powf(0.5).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                (norm_c, norm_r, flatness)
            } else {
                (0.0, 0.0, 0.0)
            }
        } else {
            for b in 0..6 {
                bands_smooth[b] = exp_smooth(bands_smooth[b], 0.0, dt, 0.014, 0.105);
            }
            for b in 0..32 {
                bark32_smooth[b] = exp_smooth(bark32_smooth[b], 0.0, dt, 0.015, 0.11);
            }
            (0.0, 0.0, 0.0)
        };

        centroid_smooth = exp_smooth(centroid_smooth, raw_centroid, dt, 0.03, 0.18);
        rolloff_smooth = exp_smooth(rolloff_smooth, raw_rolloff, dt, 0.03, 0.18);
        flatness_smooth = exp_smooth(flatness_smooth, raw_flatness, dt, 0.03, 0.18);

        // --- 2) Causal Streaming HPSS (11-frame temporal median vs 7-band spectral median) ---
        hpss_hist[hpss_cursor] = bark_cur;
        hpss_cursor = (hpss_cursor + 1) % HPSS_TIME_FRAMES;

        let (target_h, target_p) = if above_gate {
            let mut h_energy = 0.0_f32;
            let mut p_energy = 0.0_f32;
            for b in 0..32 {
                for t in 0..HPSS_TIME_FRAMES {
                    hpss_t_scratch[t] = hpss_hist[t][b];
                }
                let h_med = median_slice(&mut hpss_t_scratch);

                let half_f = HPSS_FREQ_WIN / 2;
                for df in 0..HPSS_FREQ_WIN {
                    let idx = (b + df).saturating_sub(half_f).min(31);
                    hpss_f_scratch[df] = bark_cur[idx];
                }
                let p_med = median_slice(&mut hpss_f_scratch);

                let h2 = h_med * h_med;
                let p2 = p_med * p_med;
                let denom = h2 + p2 + 1e-9;
                let m_h = h2 / denom;
                let m_p = p2 / denom;
                let e = bark_cur[b];
                h_energy += m_h * e;
                p_energy += m_p * e;
            }
            (
                ((1.0 + 0.55 * h_energy).ln() / 2.0).clamp(0.0, 1.0),
                ((1.0 + 0.75 * p_energy).ln() / 1.9).clamp(0.0, 1.0),
            )
        } else {
            (0.0, 0.0)
        };
        harmonic_sustain = exp_smooth(harmonic_sustain, target_h, dt, 0.05, 0.25);
        percussive_energy = exp_smooth(percussive_energy, target_p, dt, 0.012, 0.11);

        // --- 3) 1024-pt Hann SuperFlux Onset Detection (lag mu=2, 3-band max filter) ---
        let (flux_global, flux_low, flux_mid, flux_high) = if above_gate {
            let agc_inv = 1.0 / agc_peak.max(AGC_FLOOR);
            for i in 0..FFT_SHORT {
                let idx = (ring_pos + FFT_LONG - FFT_SHORT + i) & (FFT_LONG - 1);
                in_short[i] = mono_ring[idx] * win_short[i];
            }
            let _ = fft_short.process_with_scratch(&mut in_short, &mut out_short, &mut scratch_short);

            for k in 0..BINS_SHORT {
                let c = out_short[k];
                let mag = (c.re * c.re + c.im * c.im).sqrt() * short_norm * agc_inv;
                log_mag_short[k] = (1.0 + 40.0 * mag).ln();
            }

            // Lag mu=2 in a 3-slot ring buffer is `(sf_cursor + 1) % 3` before overwriting `sf_cursor`
            let lag2_idx = (sf_cursor + 1) % 3;
            let prev_lag2 = &sf_hist[lag2_idx];

            let mut fl_low = 0.0_f32;
            let mut fl_mid = 0.0_f32;
            let mut fl_high = 0.0_f32;
            let mut fl_global = 0.0_f32;

            let (g0, g1) = filterbank.short_global;
            let (l0, l1) = filterbank.short_low;
            let (m0, m1) = filterbank.short_mid;
            let (h0, h1) = filterbank.short_high;

            for k in g0..=g1 {
                let k_prev = k.saturating_sub(1);
                let k_next = (k + 1).min(BINS_SHORT - 1);
                let ref_max = prev_lag2[k_prev]
                    .max(prev_lag2[k])
                    .max(prev_lag2[k_next]);
                let diff = (log_mag_short[k] - ref_max).max(0.0);
                fl_global += diff;
                if k >= l0 && k <= l1 {
                    fl_low += diff;
                }
                if k >= m0 && k <= m1 {
                    fl_mid += diff;
                }
                if k >= h0 && k <= h1 {
                    fl_high += diff;
                }
            }

            sf_hist[sf_cursor].copy_from_slice(&log_mag_short);
            sf_cursor = (sf_cursor + 1) % 3;

            (
                fl_global / (g1.saturating_sub(g0) + 1) as f32,
                fl_low / (l1.saturating_sub(l0) + 1) as f32,
                fl_mid / (m1.saturating_sub(m0) + 1) as f32,
                fl_high / (h1.saturating_sub(h0) + 1) as f32,
            )
        } else {
            sf_hist[sf_cursor].fill(0.0);
            sf_cursor = (sf_cursor + 1) % 3;
            (0.0, 0.0, 0.0, 0.0)
        };

        let onset_global = onset_global_t.update(flux_global, above_gate, dt, 1.75, 0.11);
        let onset_low = onset_low_t.update(flux_low, above_gate, dt, 1.65, 0.12);
        let onset_mid = onset_mid_t.update(flux_mid, above_gate, dt, 1.75, 0.10);
        let onset_high = onset_high_t.update(flux_high, above_gate, dt, 1.80, 0.085);

        // --- 4) Comb-Filter Tempo & PLL Beat/Bar Phase ---
        let novelty = (0.55 * flux_global + 0.45 * flux_low).min(4.0);
        let (bpm, beat_phase, bar_phase, beat_confidence) =
            tempo.update(novelty, onset_low, above_gate, dt);

        // --- 5) Macro Evolution Clock ---
        let (track_seed, track_progress) = track_meta.get();
        let odo_rate = if above_gate {
            0.22 + 1.85 * env_med + 0.75 * section_energy
        } else {
            0.06
        };
        energy_odometer += dt * odo_rate;
        let seed_rad = track_seed * 0.017_453_292;
        let macro_a = 0.5 + 0.5 * (energy_odometer * 0.21 + seed_rad).sin();
        let macro_b = 0.5 + 0.5 * (energy_odometer * (0.21 / PHI) + seed_rad * PHI).sin();
        let macro_c =
            0.5 + 0.5 * (energy_odometer * (0.21 / (PHI * SQRT2)) + seed_rad * SQRT2).sin();

        let mut bark32_out = [0.0_f32; 32];
        for i in 0..32 {
            bark32_out[i] = sanitize(bark32_smooth[i]).clamp(0.0, 1.0);
        }

        let frame = AudioAnalysisFrame {
            time_sec: sanitize(time_sec),
            dt_sec: sanitize(dt),
            track_progress: sanitize(track_progress).clamp(0.0, 1.0),
            track_seed: sanitize(track_seed),

            env_fast: sanitize(env_fast).clamp(0.0, 1.0),
            env_med: sanitize(env_med).clamp(0.0, 1.0),
            section_energy: sanitize(section_energy).clamp(0.0, 1.0),
            crest_factor: sanitize(crest_factor).clamp(0.0, 1.0),

            band_sub: sanitize(bands_smooth[0]).clamp(0.0, 1.0),
            band_bass: sanitize(bands_smooth[1]).clamp(0.0, 1.0),
            band_low_mid: sanitize(bands_smooth[2]).clamp(0.0, 1.0),
            band_mid: sanitize(bands_smooth[3]).clamp(0.0, 1.0),

            band_upper_mid: sanitize(bands_smooth[4]).clamp(0.0, 1.0),
            band_brilliance: sanitize(bands_smooth[5]).clamp(0.0, 1.0),
            harmonic_sustain: sanitize(harmonic_sustain).clamp(0.0, 1.0),
            percussive_energy: sanitize(percussive_energy).clamp(0.0, 1.0),

            onset_global: sanitize(onset_global).clamp(0.0, 1.0),
            onset_low: sanitize(onset_low).clamp(0.0, 1.0),
            onset_mid: sanitize(onset_mid).clamp(0.0, 1.0),
            onset_high: sanitize(onset_high).clamp(0.0, 1.0),

            spectral_centroid: sanitize(centroid_smooth).clamp(0.0, 1.0),
            spectral_rolloff: sanitize(rolloff_smooth).clamp(0.0, 1.0),
            spectral_flatness: sanitize(flatness_smooth).clamp(0.0, 1.0),
            stereo_width: sanitize(stereo_width_smooth).clamp(0.0, 1.0),

            bpm: sanitize(bpm).clamp(60.0, 180.0),
            beat_phase: sanitize(beat_phase).clamp(0.0, 1.0),
            bar_phase: sanitize(bar_phase).clamp(0.0, 1.0),
            beat_confidence: sanitize(beat_confidence).clamp(0.0, 1.0),

            macro_a: sanitize(macro_a).clamp(0.0, 1.0),
            macro_b: sanitize(macro_b).clamp(0.0, 1.0),
            macro_c: sanitize(macro_c).clamp(0.0, 1.0),
            energy_odometer: sanitize(energy_odometer),

            bark32: bark32_out,
        };

        if let Ok(mut guard) = latest_frame.try_lock() {
            *guard = frame;
        }

        // Broadcast exact 256-byte binary frame to subscribed Tauri v2 Channels
        let bytes = bytemuck::bytes_of(&frame);
        if let Ok(mut subs) = subscribers.lock() {
            if !subs.is_empty() {
                subs.retain(|ch| ch.send(Response::new(bytes.to_vec())).is_ok());
                subscriber_count.store(subs.len(), Ordering::Release);
            }
        }

        // Drift-free 60Hz pacing
        let after = Instant::now();
        if next_tick > after {
            thread::sleep(next_tick - after);
            next_tick += tick_dur;
        } else {
            next_tick = after + tick_dur;
        }
    }
}
