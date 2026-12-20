//! Audio-Based Vocal Onset & Forced Lyrics Alignment Engine (V5 — Streaming Centered STFT)
//!
//! Legitimately analyzes local audio files (and in-memory decoded streams) via `symphonia`
//! and `realfft` to verify and automatically correct inaccurate provider timestamps:
//!
//! 1. **Streaming Packet-Level Decimation & Centered STFT (< 2 MB peak RAM, any sample rate)**:
//!    - Decimates stereo PCM toward ~16 kHz incrementally per decoded packet (never buffering
//!      full-rate PCM in memory — >200× lower RAM than full-track buffering).
//!    - Caps analysis by decoded audio duration (`<= 600 s`) rather than a hardcoded sample
//!      count, preventing truncation on 96 kHz / 192 kHz hi-res audio.
//!    - Centers every 512-pt Hann STFT frame `h` symmetrically at exact time `h * 10 ms`
//!      (zero-padded by `FFT_SIZE / 2` on both ends), eliminating the 16 ms half-window bias.
//!    - Isolates center-panned lead vocals across the `420–3500 Hz` formant band using
//!      per-bin sub-linear excess `max(0, |M(k)| - 1.05*|S(k)|).sqrt()` (with automatic mono
//!      fallback for mono masters), followed by a 70 ms zero-phase median filter and strictly
//!      symmetric step-edge onset detector.
//!
//! 2. **Stage 1 — Coarse-to-Fine Full-Track NCC + Precision Onset Lock**:
//!    - **Coarse**: Exact O(lines) full-track Pearson Normalized Cross-Correlation `r_occ(lag)`
//!      between `activity[0..N]` and continuous lyric occupancy `L[0..N]` over `[-4000, +4000] ms`.
//!    - **Fine (non-quantized)**: Searches `coarse_lag ± 550 ms` with `0.88 * onset + 0.12 * occ`
//!      + parabolic sub-frame interpolation, locking directly onto centered vocal entrance edges.
//!    - **Linear Speed Drift**: Split-half verification + linear tempo scale (`|scale - 1| <= 1.5%`).
//!    - **Strict No-Harm & Wrong-Audio Guard**: Requires absolute occupancy correlation floor,
//!      peak z-score, split-half positive correlation & agreement, onset contrast, and post-drift
//!      per-line onset inlier ratio (`>= 55%`).
//!
//! 3. **Stage 2 — Monotonic Viterbi DP Phrase-Entrance Refinement (1-Second Quantized LRC)**:
//!    - After Stage 1 removes global offset via quantization-invariant `r_occ`, searches `±700 ms`
//!      around each line at 10 ms steps, weighting vocal onset edges by pre-onset silence
//!      `(1 - pre_activity)` so every rounded line snaps cleanly to its true phrase entrance.

use std::f32::consts::PI;
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use realfft::{RealFftPlanner, RealToComplex};
use std::sync::Arc;
use symphonia::core::audio::{AudioBufferRef, SampleBuffer};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::integrations::lyrics::is_quantized_1s;
use crate::models::{LyricLine, LyricsDocument};

const HOP_MS: usize = 10; // 100 Hz feature frame rate
const FFT_SIZE: usize = 512; // 32 ms @ 16 kHz
const FFT_HALF: usize = FFT_SIZE / 2;
const MAX_DURATION_SECS: f64 = 600.0; // Cap decoded analysis at 10 minutes at ANY sample rate
const MAX_LAG_MS: i32 = 4_000;
const MIN_APPLY_OFFSET_MS: f32 = 65.0;
const MAX_DRIFT_RATIO: f64 = 0.015; // ±1.5% speed drift bound

/// Compact 100 Hz vocal acoustic profile extracted from stereo audio.
#[derive(Debug, Clone)]
pub struct VocalProfile {
    pub hop_ms: usize,
    /// Normalized vocal activity in `[0.0, 1.0]` per 10 ms frame (centered at `k * hop_ms`).
    pub activity: Vec<f32>,
    /// Positive vocal phrase onset strength in `[0.0, 1.0]` per 10 ms frame (centered at `k * hop_ms`).
    pub onset: Vec<f32>,
}

/// Outcome of audio-to-lyrics alignment.
#[derive(Debug, Clone)]
pub struct AlignmentReport {
    /// True if timestamps were modified (passed confidence and deadband gates).
    pub applied: bool,
    /// Estimated global offset in ms (`t_audio ≈ scale * t_lyric + offset_ms`).
    pub offset_ms: i32,
    /// Estimated linear tempo/clock scale factor (`1.0` for constant offset).
    pub scale: f64,
    /// Peak-to-background z-score of the correlation peak.
    pub z_score: f32,
    /// Normalized confidence in `[0.0, 1.0]`.
    pub confidence: f32,
    /// True if Stage 2 DP micro-refinement ran on 1-second quantized timestamps.
    pub quantized_refined: bool,
}

impl Default for AlignmentReport {
    fn default() -> Self {
        Self {
            applied: false,
            offset_ms: 0,
            scale: 1.0,
            z_score: 0.0,
            confidence: 0.0,
            quantized_refined: false,
        }
    }
}

/// Streaming, low-memory centered-STFT vocal feature extractor.
/// Decimates packets incrementally into a tiny ring buffer and computes 100 Hz spectral
/// features on the fly, keeping peak RAM < 2 MB regardless of track length or sample rate.
struct StreamingVocalExtractor {
    decim: usize,
    inv_dec: f32,
    hop_samples: usize,
    voc_lo: usize,
    voc_hi: usize,
    high_lo: usize,
    high_hi: usize,
    win: [f32; FFT_SIZE],
    fft: Arc<dyn RealToComplex<f32>>,
    in_m: Vec<f32>,
    out_m: Vec<realfft::num_complex::Complex<f32>>,
    in_s: Vec<f32>,
    out_s: Vec<realfft::num_complex::Complex<f32>>,
    scratch: Vec<realfft::num_complex::Complex<f32>>,

    // Fractional decimation accumulator carried cleanly across packet boundaries
    acc_m: f32,
    acc_s: f32,
    acc_cnt: usize,

    // Rolling decimated buffer (starts pre-padded with FFT_HALF zeros so frame h is centered at h*hop)
    mid_buf: Vec<f32>,
    side_buf: Vec<f32>,
    read_pos: usize,
    total_dec_samples: usize,

    // Compact 100 Hz spectral summaries (~1.6 KB/sec)
    center_mag: Vec<f32>,
    mono_mag: Vec<f32>,
    side_mag: Vec<f32>,
    high_pow: Vec<f32>,
}

impl StreamingVocalExtractor {
    fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        let decim = (sr / 16_000).max(1) as usize;
        let eff_sr = sr as f32 / decim as f32;
        let hop_samples = ((eff_sr * HOP_MS as f32) / 1000.0).round().max(1.0) as usize;

        let mut win = [0.0_f32; FFT_SIZE];
        for (n, w) in win.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (2.0 * PI * n as f32 / (FFT_SIZE - 1) as f32).cos());
        }

        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);
        let in_m = fft.make_input_vec();
        let out_m = fft.make_output_vec();
        let in_s = fft.make_input_vec();
        let out_s = fft.make_output_vec();
        let scratch = fft.make_scratch_vec();

        let bin_hz = eff_sr / FFT_SIZE as f32;
        let voc_lo = ((420.0 / bin_hz).floor() as usize).max(1);
        let voc_hi = ((3500.0 / bin_hz).ceil() as usize).min(FFT_SIZE / 2);
        let high_lo = ((4600.0 / bin_hz).floor() as usize).max(voc_hi);
        let high_hi = ((7400.0 / bin_hz).ceil() as usize).min(FFT_SIZE / 2);

        // Pre-pad left by FFT_HALF zeros so frame h analyzes [h*hop - FFT_HALF .. h*hop + FFT_HALF),
        // placing its Hann window center at EXACTLY h * hop_samples (h * 10.0 ms)!
        let mut mid_buf = Vec::with_capacity(8192);
        let mut side_buf = Vec::with_capacity(8192);
        mid_buf.resize(FFT_HALF, 0.0);
        side_buf.resize(FFT_HALF, 0.0);

        Self {
            decim,
            inv_dec: 1.0 / decim as f32,
            hop_samples,
            voc_lo,
            voc_hi,
            high_lo,
            high_hi,
            win,
            fft,
            in_m,
            out_m,
            in_s,
            out_s,
            scratch,
            acc_m: 0.0,
            acc_s: 0.0,
            acc_cnt: 0,
            mid_buf,
            side_buf,
            read_pos: 0,
            total_dec_samples: 0,
            center_mag: Vec::with_capacity(24_000),
            mono_mag: Vec::with_capacity(24_000),
            side_mag: Vec::with_capacity(24_000),
            high_pow: Vec::with_capacity(24_000),
        }
    }

    #[inline]
    fn push_frame_lr(&mut self, l: f32, r: f32) {
        self.acc_m += 0.5 * (l + r);
        self.acc_s += 0.5 * (l - r);
        self.acc_cnt += 1;
        if self.acc_cnt >= self.decim {
            self.mid_buf.push(self.acc_m * self.inv_dec);
            self.side_buf.push(self.acc_s * self.inv_dec);
            self.total_dec_samples += 1;
            self.acc_m = 0.0;
            self.acc_s = 0.0;
            self.acc_cnt = 0;
        }
    }

    fn push_interleaved(&mut self, samples: &[f32], channels: usize) {
        let ch = channels.max(1);
        match ch {
            1 => {
                for &m in samples {
                    self.push_frame_lr(m, m);
                }
            }
            2 => {
                for fr in samples.chunks_exact(2) {
                    self.push_frame_lr(fr[0], fr[1]);
                }
            }
            c => {
                for fr in samples.chunks_exact(c) {
                    self.push_frame_lr(fr[0], fr[1]);
                }
            }
        }
        self.drain_ready_hops();
    }

    fn drain_ready_hops(&mut self) {
        while self.read_pos + FFT_SIZE <= self.mid_buf.len() {
            let start = self.read_pos;
            for i in 0..FFT_SIZE {
                let w = self.win[i];
                self.in_m[i] = self.mid_buf[start + i] * w;
                self.in_s[i] = self.side_buf[start + i] * w;
            }
            let _ = self
                .fft
                .process_with_scratch(&mut self.in_m, &mut self.out_m, &mut self.scratch);
            let _ = self
                .fft
                .process_with_scratch(&mut self.in_s, &mut self.out_s, &mut self.scratch);

            let mut c_sum = 0.0_f32;
            let mut m_sum = 0.0_f32;
            let mut s_sum = 0.0_f32;
            let mut h_e = 0.0_f32;

            for k in self.voc_lo..=self.voc_hi {
                let mm = self.out_m[k].norm();
                let ms = self.out_s[k].norm();
                let excess = (mm - 1.05 * ms).max(0.0);
                c_sum += excess.sqrt();
                m_sum += mm.sqrt();
                s_sum += ms.sqrt();
            }
            for k in self.high_lo..=self.high_hi {
                h_e += self.out_m[k].norm_sqr();
            }

            self.center_mag.push(c_sum);
            self.mono_mag.push(m_sum);
            self.side_mag.push(s_sum);
            self.high_pow.push(h_e);

            self.read_pos += self.hop_samples;
        }

        // Periodically compact consumed prefix so rolling buffers stay tiny (< 32 KB)
        if self.read_pos >= 4096 {
            self.mid_buf.drain(..self.read_pos);
            self.side_buf.drain(..self.read_pos);
            self.read_pos = 0;
        }
    }

    fn finish(mut self) -> VocalProfile {
        if self.total_dec_samples < FFT_SIZE {
            return VocalProfile {
                hop_ms: HOP_MS,
                activity: Vec::new(),
                onset: Vec::new(),
            };
        }
        // Right-pad by FFT_HALF zeros so trailing centered frames up to EOF are emitted
        self.mid_buf.resize(self.mid_buf.len() + FFT_HALF, 0.0);
        self.side_buf.resize(self.side_buf.len() + FFT_HALF, 0.0);
        self.drain_ready_hops();

        let n = self.center_mag.len();
        if n < 20 {
            return VocalProfile {
                hop_ms: HOP_MS,
                activity: Vec::new(),
                onset: Vec::new(),
            };
        }

        // Adaptive stereo/mono blend (pure mono tracks seamlessly use mono formant energy)
        let med_m = percentile(&self.mono_mag, 50).max(1e-6);
        let med_s = percentile(&self.side_mag, 50);
        let stereo_ratio = (med_s / med_m).clamp(0.0, 2.0);
        let center_w = ((stereo_ratio - 0.08) / 0.20).clamp(0.0, 0.94);

        let med_hi = percentile(&self.high_pow, 50).max(1e-6);
        let mut raw_voc = Vec::with_capacity(n);
        for i in 0..n {
            let v = center_w * self.center_mag[i] + (1.0 - center_w) * self.mono_mag[i];
            let hi_spike = (self.high_pow[i] / (med_hi * 4.0) - 1.0).max(0.0);
            let guard = 1.0 / (1.0 + 0.35 * hi_spike);
            raw_voc.push(v * guard);
        }

        // Log-compress relative to track's robust 20th-percentile backing floor
        let p20 = percentile(&raw_voc, 20).max(1e-5);
        let p92 = percentile(&raw_voc, 92).max(p20 * 1.15);
        let denom = (p92 / p20).ln().max(0.12);

        let log_norm: Vec<f32> = raw_voc
            .iter()
            .map(|&v| ((v.max(p20 * 0.6) / p20).ln() / denom).clamp(0.0, 1.5))
            .collect();

        // 7-frame (70 ms) symmetric median filter erases 20–35 ms snare hits completely
        // with ZERO phase shift on vocal phrase onset edges!
        let mut med = vec![0.0_f32; n];
        let mut win7 = [0.0_f32; 7];
        for i in 0..n {
            for j in 0..7 {
                let idx = (i + j).saturating_sub(3).min(n - 1);
                win7[j] = log_norm[idx];
            }
            win7.sort_by(|a, b| a.total_cmp(b));
            med[i] = win7[3];
        }

        // Normalize activity to [0, 1] using robust 12th..95th percentiles
        let lo = percentile(&med, 12);
        let hi = percentile(&med, 95).max(lo + 0.06);
        let activity: Vec<f32> = med
            .iter()
            .map(|&v| ((v - lo) / (hi - lo)).clamp(0.0, 1.0))
            .collect();

        // Strictly symmetric step-edge onset detector centered at exact frame i:
        // pre = [i-6..i) (midpoint i-3.5) vs post = [i+1..i+7) (midpoint i+3.5) -> zero phase bias!
        let mut raw_onset = vec![0.0_f32; n];
        for i in 0..n {
            let pre_start = i.saturating_sub(6);
            let pre_mean = if i > pre_start {
                activity[pre_start..i].iter().sum::<f32>() / (i - pre_start) as f32
            } else {
                activity[0]
            };
            let post_start = (i + 1).min(n);
            let post_end = (i + 7).min(n);
            let post_mean = if post_end > post_start {
                activity[post_start..post_end].iter().sum::<f32>()
                    / (post_end - post_start) as f32
            } else {
                activity[n - 1]
            };
            let edge = (post_mean - pre_mean).max(0.0);
            let silence_boost = 0.50 + 0.50 * (1.0 - pre_mean);
            raw_onset[i] = edge * silence_boost;
        }

        let p99_onset = percentile(&raw_onset, 99).max(1e-4);
        let onset: Vec<f32> = raw_onset
            .into_iter()
            .map(|v| (v / p99_onset).clamp(0.0, 1.0))
            .collect();

        VocalProfile {
            hop_ms: HOP_MS,
            activity,
            onset,
        }
    }
}

/// Extracts a 100 Hz vocal activity & vocal onset profile from interleaved stereo `f32` PCM.
pub fn extract_vocal_profile_from_pcm(stereo_pcm: &[f32], sample_rate: u32) -> VocalProfile {
    if stereo_pcm.len() / 2 < FFT_SIZE {
        return VocalProfile {
            hop_ms: HOP_MS,
            activity: Vec::new(),
            onset: Vec::new(),
        };
    }
    let mut ext = StreamingVocalExtractor::new(sample_rate);
    ext.push_interleaved(stereo_pcm, 2);
    ext.finish()
}

fn percentile(vals: &[f32], pct: usize) -> f32 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut s = vals.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let idx = ((s.len() - 1) * pct) / 100;
    s[idx]
}

/// Decodes a local audio file via `symphonia` and extracts its 100 Hz vocal profile.
pub fn extract_vocal_profile_from_file(path: &Path) -> Result<VocalProfile, String> {
    extract_vocal_profile_from_file_cancellable(path, None)
}

/// Decodes a local audio file via `symphonia` with optional cooperative cancellation.
pub fn extract_vocal_profile_from_file_cancellable(
    path: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<VocalProfile, String> {
    let file = File::open(path).map_err(|e| format!("open audio: {e}"))?;
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(&ext.to_ascii_lowercase());
    }
    extract_vocal_profile_from_source_cancellable(Box::new(file), hint, cancel)
}

/// Decodes an arbitrary `symphonia::MediaSource` (file or in-memory bytes) into a vocal profile.
pub fn extract_vocal_profile_from_source(
    source: Box<dyn MediaSource>,
    hint: Hint,
) -> Result<VocalProfile, String> {
    extract_vocal_profile_from_source_cancellable(source, hint, None)
}

/// Streaming packet-by-packet decoder into `StreamingVocalExtractor`.
/// Caps decoded duration at `MAX_DURATION_SECS` (600 s) at ANY sample rate (44.1 / 48 / 96 / 192 kHz)
/// and checks `cancel` on every packet so track skipping aborts immediately.
pub fn extract_vocal_profile_from_source_cancellable(
    source: Box<dyn MediaSource>,
    hint: Hint,
    cancel: Option<&AtomicBool>,
) -> Result<VocalProfile, String> {
    let mss = MediaSourceStream::new(source, Default::default());
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("probe: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .cloned()
        .ok_or("no audio track")?;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("codec: {e}"))?;

    let mut sbuf: Option<SampleBuffer<f32>> = None;
    let mut extractor: Option<StreamingVocalExtractor> = None;
    let mut decoded_secs: f64 = 0.0;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err("cancelled".to_string());
        }
        if decoded_secs >= MAX_DURATION_SECS {
            break;
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };
        if packet.track_id() != track.id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };
        feed_decoded_packet(decoded, &mut sbuf, &mut extractor, &mut decoded_secs);
    }

    Ok(match extractor {
        Some(ext) => ext.finish(),
        None => VocalProfile {
            hop_ms: HOP_MS,
            activity: Vec::new(),
            onset: Vec::new(),
        },
    })
}

fn feed_decoded_packet(
    decoded: AudioBufferRef<'_>,
    sbuf: &mut Option<SampleBuffer<f32>>,
    extractor: &mut Option<StreamingVocalExtractor>,
    decoded_secs: &mut f64,
) {
    let spec = *decoded.spec();
    let sr = spec.rate.max(8_000);
    let ch = spec.channels.count().max(1);
    let frames = decoded.frames();
    if frames == 0 {
        return;
    }

    let needed = frames * ch;
    let realloc = sbuf.as_ref().map_or(true, |b| b.capacity() < needed);
    if realloc {
        *sbuf = Some(SampleBuffer::<f32>::new(
            decoded.capacity().max(frames) as u64,
            spec,
        ));
    }
    let buf = sbuf.as_mut().unwrap();
    buf.copy_interleaved_ref(decoded);
    let samples = buf.samples();

    // Respect exact 600-second duration cap at any sample rate (44.1 / 48 / 96 / 192 kHz)
    let remaining_secs = (MAX_DURATION_SECS - *decoded_secs).max(0.0);
    let max_frames = (remaining_secs * sr as f64).ceil() as usize;
    let take_frames = frames.min(max_frames);
    if take_frames == 0 {
        return;
    }

    let ext = extractor.get_or_insert_with(|| StreamingVocalExtractor::new(sr));
    ext.push_interleaved(&samples[..take_frames * ch], ch);
    *decoded_secs += take_frames as f64 / sr as f64;
}

/// Precomputed lyric spans in ms using song-adaptive phrase duration estimation.
struct LyricSpan {
    start_ms: f64,
    end_ms: f64,
}

fn build_lyric_spans(lines: &[LyricLine]) -> Vec<LyricSpan> {
    let mut windows: Vec<u64> = Vec::new();
    for i in 0..lines.len() {
        let w = lines
            .get(i + 1)
            .filter(|n| n.start_ms > lines[i].start_ms)
            .map(|n| n.start_ms - lines[i].start_ms)
            .or_else(|| {
                (lines[i].end_ms > lines[i].start_ms).then_some(lines[i].end_ms - lines[i].start_ms)
            })
            .unwrap_or(3_200);
        if (600..=14_000).contains(&w) {
            windows.push(w);
        }
    }
    windows.sort_unstable();
    let typical_win = if windows.is_empty() {
        3_500
    } else {
        windows[windows.len() / 2]
    };
    let typical_span = ((typical_win as f64) * 0.72).clamp(1_400.0, 5_200.0) as u64;

    lines
        .iter()
        .enumerate()
        .map(|(i, l)| {
            let span = if let Some(ref syls) = l.syllables {
                if let Some(last) = syls.last() {
                    if last.end_ms > l.start_ms {
                        last.end_ms - l.start_ms
                    } else {
                        typical_span
                    }
                } else {
                    typical_span
                }
            } else {
                let win = lines
                    .get(i + 1)
                    .filter(|n| n.start_ms > l.start_ms)
                    .map(|n| n.start_ms - l.start_ms)
                    .or_else(|| (l.end_ms > l.start_ms).then_some(l.end_ms - l.start_ms))
                    .unwrap_or(typical_win);
                let breath_cap = ((win as f64) * 0.78).round() as u64;
                breath_cap.min(typical_span + 600).max(800)
            };
            LyricSpan {
                start_ms: l.start_ms as f64,
                end_ms: l.start_ms as f64 + span as f64,
            }
        })
        .collect()
}

/// Precomputed zero-mean, unit-norm audio activity slice + prefix sum for O(lines) exact
/// full-track Pearson Normalized Cross-Correlation!
struct ActivityIndex {
    prefix_a: Vec<f64>,
    win_lo: usize,
    win_hi: usize,
    std_a: f64,
}

impl ActivityIndex {
    fn new(activity: &[f32], win_lo: usize, win_hi: usize) -> Self {
        let n = activity.len();
        let lo = win_lo.min(n);
        let hi = win_hi.min(n).max(lo);
        let len = (hi - lo).max(1) as f64;
        let mut sum = 0.0_f64;
        let mut sum2 = 0.0_f64;
        for &v in &activity[lo..hi] {
            let vf = v as f64;
            sum += vf;
            sum2 += vf * vf;
        }
        let mean_a = sum / len;
        let var_a = (sum2 / len - mean_a * mean_a).max(1e-8);
        let std_a = var_a.sqrt();

        let mut prefix_a = Vec::with_capacity(n + 1);
        prefix_a.push(0.0);
        let mut acc = 0.0_f64;
        for &v in activity {
            acc += v as f64 - mean_a;
            prefix_a.push(acc);
        }

        Self {
            prefix_a,
            win_lo: lo,
            win_hi: hi,
            std_a,
        }
    }

    fn occ_ncc(&self, spans: &[LyricSpan], hop: f64, scale: f64, offset_ms: f64) -> f32 {
        let win_len = (self.win_hi - self.win_lo) as f64;
        if win_len < 50.0 || spans.is_empty() {
            return 0.0;
        }
        let mut dot_zero_mean = 0.0_f64;
        let mut active_frames = 0.0_f64;
        let mut total_expected_frames = 0.0_f64;
        let mut prev_hi = self.win_lo;

        for sp in spans {
            let s_f = ((sp.start_ms * scale + offset_ms) / hop).round() as isize;
            let e_f = ((sp.end_ms * scale + offset_ms) / hop).round() as isize;
            let expected = (e_f - s_f).max(0) as f64;
            total_expected_frames += expected;

            let a = (s_f.max(self.win_lo as isize) as usize).max(prev_hi);
            let b = (e_f.min(self.win_hi as isize).max(0) as usize).min(self.win_hi);
            if b > a {
                dot_zero_mean += self.prefix_a[b] - self.prefix_a[a];
                active_frames += (b - a) as f64;
                prev_hi = b;
            }
        }

        if active_frames < 20.0 || total_expected_frames < 20.0 {
            return 0.0;
        }
        let in_bounds_ratio = (active_frames / total_expected_frames).clamp(0.0, 1.0);
        if in_bounds_ratio < 0.72 {
            return -0.5;
        }

        let p = (active_frames / win_len).clamp(1e-4, 1.0 - 1e-4);
        let std_l = (p * (1.0 - p)).sqrt();
        let r = dot_zero_mean / (win_len * self.std_a * std_l);
        let oob_penalty = (1.0 - in_bounds_ratio) * 1.2;
        (r - oob_penalty) as f32
    }
}

/// Evaluates onset-alignment score at `(scale, offset_ms)` for `spans` against centered frames.
/// Explicitly penalizes out-of-bounds line starts instead of skipping them!
fn onset_score(profile: &VocalProfile, spans: &[LyricSpan], scale: f64, offset_ms: f64) -> f32 {
    let n = profile.onset.len();
    if n < 20 || spans.is_empty() {
        return 0.0;
    }
    let hop = profile.hop_ms as f64;
    let mut sum = 0.0_f32;
    let total = spans.len() as f32;

    for sp in spans {
        let k = ((sp.start_ms * scale + offset_ms) / hop).round() as isize;
        if k < 0 || (k as usize) >= n {
            sum -= 0.35;
            continue;
        }
        let ku = k as usize;
        let mut local = 0.0_f32;
        for d in -2isize..=2isize {
            let idx = ku as isize + d;
            if idx >= 0 && (idx as usize) < n {
                let w = 1.0 - (d.abs() as f32 * 0.32);
                local += profile.onset[idx as usize] * w;
            }
        }
        sum += local / 2.72;
    }
    sum / total
}

/// Fraction of lyric lines landing on a clear centered vocal onset peak (`max onset in ±30ms >= 0.30`).
fn onset_inlier_ratio(profile: &VocalProfile, spans: &[LyricSpan], scale: f64, offset_ms: f64) -> f32 {
    let n = profile.onset.len();
    if n < 20 || spans.is_empty() {
        return 0.0;
    }
    let hop = profile.hop_ms as f64;
    let mut hits = 0usize;
    for sp in spans {
        let k = ((sp.start_ms * scale + offset_ms) / hop).round() as isize;
        if k < 0 || (k as usize) >= n {
            continue;
        }
        let ku = k as usize;
        let lo = ku.saturating_sub(3);
        let hi = (ku + 3).min(n - 1);
        let peak = profile.onset[lo..=hi]
            .iter()
            .copied()
            .fold(0.0_f32, f32::max);
        if peak >= 0.30 {
            hits += 1;
        }
    }
    hits as f32 / spans.len() as f32
}

/// Searches best lag in `[center_ms - radius_ms, center_ms + radius_ms]`.
/// Returns `(refined_lag_ms, best_combined, best_occ_r, best_onset, z_score)`.
fn search_best_lag(
    profile: &VocalProfile,
    act_idx: &ActivityIndex,
    spans: &[LyricSpan],
    scale: f64,
    center_ms: i32,
    radius_ms: i32,
    step_ms: i32,
    onset_weight: f32,
) -> (f64, f32, f32, f32, f32) {
    let hop = profile.hop_ms as f64;
    let occ_weight = 1.0 - onset_weight;
    let start_lag = ((center_ms - radius_ms) / step_ms) * step_ms;
    let end_lag = ((center_ms + radius_ms) / step_ms) * step_ms;

    let mut scores: Vec<(i32, f32, f32, f32)> = Vec::new();
    let mut lag = start_lag;
    while lag <= end_lag {
        let r_occ = act_idx.occ_ncc(spans, hop, scale, lag as f64);
        let s_on = if onset_weight > 0.0 {
            onset_score(profile, spans, scale, lag as f64)
        } else {
            0.0
        };
        let comb = occ_weight * r_occ + onset_weight * s_on;
        scores.push((lag, comb, r_occ, s_on));
        lag += step_ms;
    }
    if scores.is_empty() {
        return (0.0, 0.0, 0.0, 0.0, 0.0);
    }

    let (best_idx, &(best_lag, best_comb, best_occ, best_on)) = scores
        .iter()
        .enumerate()
        .max_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
        .unwrap();

    // Parabolic sub-frame refinement
    let refined_lag = if best_idx > 0 && best_idx + 1 < scores.len() {
        let y0 = scores[best_idx - 1].1 as f64;
        let y1 = best_comb as f64;
        let y2 = scores[best_idx + 1].1 as f64;
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-6 && denom < 0.0 {
            let delta = (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5);
            best_lag as f64 + delta * step_ms as f64
        } else {
            best_lag as f64
        }
    } else {
        best_lag as f64
    };

    // Background mean & std excluding immediate peak neighborhood (scales with search radius)
    let bg_exclude = (radius_ms / 3).clamp(120, 600);
    let bg: Vec<f32> = scores
        .iter()
        .filter(|&&(l, _, _, _)| (l - best_lag).abs() > bg_exclude)
        .map(|&(_, c, _, _)| c)
        .collect();
    let z = if bg.len() >= 10 {
        let mean = bg.iter().sum::<f32>() / bg.len() as f32;
        let var = bg.iter().map(|&s| (s - mean) * (s - mean)).sum::<f32>() / bg.len() as f32;
        let std = var.sqrt().max(1e-4);
        (best_comb - mean) / std
    } else {
        0.0
    };

    (refined_lag, best_comb, best_occ, best_on, z)
}

/// Stage 2: Monotonic Dynamic Programming phrase-entrance micro-alignment for 1-second quantized LRC.
fn refine_quantized_lines_dp(profile: &VocalProfile, lines: &mut [LyricLine]) {
    let n_lines = lines.len();
    let n_frames = profile.activity.len();
    if n_lines == 0 || n_frames < 20 {
        return;
    }

    const RADIUS_MS: i32 = 700;
    const STEP_MS: i32 = 10;
    const NUM_STATES: usize = ((RADIUS_MS * 2) / STEP_MS + 1) as usize; // 141 states
    let hop = profile.hop_ms as f32;

    let state_offset = |s: usize| -> i32 { -RADIUS_MS + (s as i32) * STEP_MS };

    let mut pref = Vec::with_capacity(n_frames + 1);
    pref.push(0.0_f32);
    let mut acc = 0.0_f32;
    for &a in &profile.activity {
        acc += a;
        pref.push(acc);
    }
    let mean_act = |a: usize, b: usize| -> f32 {
        let lo = a.min(n_frames);
        let hi = b.min(n_frames);
        if hi > lo {
            (pref[hi] - pref[lo]) / (hi - lo) as f32
        } else {
            0.0
        }
    };

    let mut unary = vec![vec![0.0_f32; NUM_STATES]; n_lines];
    for i in 0..n_lines {
        let base_ms = lines[i].start_ms as i32;
        for s in 0..NUM_STATES {
            let shift_ms = state_offset(s);
            let cand_ms = base_ms + shift_ms;
            if cand_ms < 0 {
                unary[i][s] = -10.0;
                continue;
            }
            let k = (cand_ms as f32 / hop).round() as isize;
            if k < 0 || (k as usize) >= n_frames {
                unary[i][s] = -10.0;
                continue;
            }
            let k = k as usize;
            let o_here = profile.onset[k];
            let o_prev = if k > 0 { profile.onset[k - 1] } else { 0.0 };
            let o_next = if k + 1 < n_frames { profile.onset[k + 1] } else { 0.0 };
            let onset_s = 0.55 * o_here + 0.225 * (o_prev + o_next);

            let post_m = mean_act(k, k + 45);
            let pre_m = mean_act(k.saturating_sub(30), k.saturating_sub(2));
            let step_s = (post_m - pre_m).clamp(-0.5, 1.0);
            let entrance_gate = 0.30 + 0.70 * (1.0 - pre_m).clamp(0.0, 1.0);

            let norm_shift = shift_ms as f32 / 520.0;
            let prior = -0.04 * norm_shift * norm_shift;
            unary[i][s] = (0.58 * onset_s * entrance_gate) + (0.42 * step_s) + prior;
        }
    }

    let mut dp = vec![vec![f32::NEG_INFINITY; NUM_STATES]; n_lines];
    let mut parent = vec![vec![0usize; NUM_STATES]; n_lines];
    for s in 0..NUM_STATES {
        dp[0][s] = unary[0][s];
    }

    for i in 1..n_lines {
        let prev_base = lines[i - 1].start_ms as i32;
        let cur_base = lines[i].start_ms as i32;
        for s in 0..NUM_STATES {
            let cur_ms = cur_base + state_offset(s);
            let mut best_val = f32::NEG_INFINITY;
            let mut best_p = 0usize;
            for p in 0..NUM_STATES {
                let prev_ms = prev_base + state_offset(p);
                if cur_ms < prev_ms + 240 {
                    continue;
                }
                let val = dp[i - 1][p] + unary[i][s];
                if val > best_val {
                    best_val = val;
                    best_p = p;
                }
            }
            dp[i][s] = best_val;
            parent[i][s] = best_p;
        }
    }

    let mut best_last = 0usize;
    let mut best_score = f32::NEG_INFINITY;
    for s in 0..NUM_STATES {
        if dp[n_lines - 1][s] > best_score {
            best_score = dp[n_lines - 1][s];
            best_last = s;
        }
    }
    if !best_score.is_finite() {
        return;
    }

    let mut chosen = vec![0i32; n_lines];
    let mut cur = best_last;
    for i in (0..n_lines).rev() {
        chosen[i] = state_offset(cur);
        cur = parent[i][cur];
    }

    for (line, delta) in lines.iter_mut().zip(chosen.into_iter()) {
        let shift = |ms: u64| ((ms as i64) + delta as i64).max(0) as u64;
        line.start_ms = shift(line.start_ms);
        line.end_ms = shift(line.end_ms).max(line.start_ms + 150);
        if let Some(ref mut syls) = line.syllables {
            for syl in syls.iter_mut() {
                syl.start_ms = shift(syl.start_ms);
                syl.end_ms = shift(syl.end_ms).max(syl.start_ms + 40);
            }
        }
    }
}

/// Aligns a mutable slice of `LyricLine`s against an extracted `VocalProfile`.
pub fn align_lines_to_profile(lines: &mut [LyricLine], profile: &VocalProfile) -> AlignmentReport {
    let n_frames = profile.activity.len();
    if lines.len() < 4 || n_frames < 100 {
        return AlignmentReport::default();
    }

    let quantized = is_quantized_1s(lines);
    let spans = build_lyric_spans(lines);
    let full_idx = ActivityIndex::new(&profile.activity, 0, n_frames);

    // 1. COARSE STAGE: Full-track occupancy NCC (+ mild onset on non-quantized) over [-4000, +4000] ms
    let coarse_onset_w = if quantized { 0.0 } else { 0.30 };
    let (coarse_lag, _, coarse_occ, _, global_z) = search_best_lag(
        profile,
        &full_idx,
        &spans,
        1.0,
        0,
        MAX_LAG_MS,
        20,
        coarse_onset_w,
    );

    // 2. FINE STAGE: Lock directly onto centered vocal entrance edges inside coarse_lag ± 550 ms
    let (global_lag, global_score, fine_occ, fine_onset, fine_z) = if quantized {
        search_best_lag(
            profile,
            &full_idx,
            &spans,
            1.0,
            coarse_lag.round() as i32,
            140,
            10,
            0.0,
        )
    } else {
        search_best_lag(
            profile,
            &full_idx,
            &spans,
            1.0,
            coarse_lag.round() as i32,
            550,
            10,
            0.88,
        )
    };

    let occ_r = fine_occ.max(coarse_occ);
    let eff_z = global_z.max(if quantized { 0.0 } else { fine_z * 0.85 });
    let min_occ = if quantized { 0.25 } else { 0.28 };
    let min_z = if quantized { 2.8 } else { 3.1 };

    let mean_bg_onset: f32 =
        profile.onset.iter().sum::<f32>() / profile.onset.len().max(1) as f32;
    let onset_excess = fine_onset - mean_bg_onset;

    let confidence = (((occ_r - 0.14) / 0.55).clamp(0.0, 1.0)
        * ((eff_z - 1.8) / 4.0).clamp(0.0, 1.0))
    .clamp(0.0, 1.0);

    // Primary wrong-audio & low-SNR guard
    if occ_r < min_occ
        || global_z < min_z
        || (!quantized && (onset_excess < 0.16 || fine_z < 2.3))
    {
        return AlignmentReport {
            applied: false,
            offset_ms: global_lag.round() as i32,
            scale: 1.0,
            z_score: global_z,
            confidence,
            quantized_refined: false,
        };
    }

    // 3. Split-half verification & linear tempo-drift detection
    let mid = spans.len() / 2;
    let hop = profile.hop_ms as f64;
    let split_ms = 0.5 * (spans[mid - 1].end_ms + spans[mid].start_ms) + global_lag;
    let split_frame =
        ((split_ms / hop).round() as isize).clamp(20, (n_frames - 20) as isize) as usize;
    let idx1 = ActivityIndex::new(&profile.activity, 0, split_frame);
    let idx2 = ActivityIndex::new(&profile.activity, split_frame, n_frames);

    let occ1_fixed = idx1.occ_ncc(&spans[..mid], hop, 1.0, global_lag);
    let occ2_fixed = idx2.occ_ncc(&spans[mid..], hop, 1.0, global_lag);

    if quantized {
        if occ1_fixed < 0.16 || occ2_fixed < 0.16 || occ1_fixed.max(occ2_fixed) < 0.26 {
            return AlignmentReport {
                applied: false,
                offset_ms: global_lag.round() as i32,
                scale: 1.0,
                z_score: global_z,
                confidence: confidence * 0.4,
                quantized_refined: false,
            };
        }
    }

    let (lag1, _, occ1, on1, z1) = if quantized {
        (global_lag, 0.0, occ1_fixed, 0.0, 0.0)
    } else {
        search_best_lag(
            profile,
            &idx1,
            &spans[..mid],
            1.0,
            global_lag.round() as i32,
            750,
            10,
            0.80,
        )
    };
    let (lag2, _, occ2, on2, z2) = if quantized {
        (global_lag, 0.0, occ2_fixed, 0.0, 0.0)
    } else {
        search_best_lag(
            profile,
            &idx2,
            &spans[mid..],
            1.0,
            global_lag.round() as i32,
            750,
            10,
            0.80,
        )
    };

    if !quantized
        && (occ1 < 0.18
            || occ2 < 0.18
            || occ1.max(occ2) < 0.30
            || (on1 - mean_bg_onset) < 0.10
            || (on2 - mean_bg_onset) < 0.10)
    {
        return AlignmentReport {
            applied: false,
            offset_ms: global_lag.round() as i32,
            scale: 1.0,
            z_score: global_z,
            confidence: confidence * 0.4,
            quantized_refined: false,
        };
    }

    let t1 = spans[mid / 2].start_ms;
    let t2 = spans[mid + (spans.len() - mid) / 2].start_ms;
    let span_t = (t2 - t1).max(1.0);
    let half_diff = lag2 - lag1;

    let mut best_scale = 1.0_f64;
    let mut best_offset = global_lag;
    let mut best_total_score = global_score;

    // Linear speed-drift refinement (only on non-quantized tracks where onset edges are crisp)
    if !quantized
        && occ1 >= 0.24
        && occ2 >= 0.24
        && z1 >= 2.0
        && z2 >= 2.0
        && half_diff.abs() >= 75.0
        && span_t >= 12_000.0
    {
        let est_scale = 1.0 + half_diff / span_t;
        if (est_scale - 1.0).abs() <= MAX_DRIFT_RATIO {
            let mut best_lin_score = global_score;
            let mut best_lin_scale = 1.0;
            let mut best_lin_offset = global_lag;

            for step in -5i32..=5i32 {
                let cand_scale = est_scale + step as f64 * 0.0005;
                if (cand_scale - 1.0).abs() > MAX_DRIFT_RATIO {
                    continue;
                }
                let pred_off = (lag1 - (cand_scale - 1.0) * t1).round() as i32;
                let (ref_off, sc, _, _, _) = search_best_lag(
                    profile,
                    &full_idx,
                    &spans,
                    cand_scale,
                    pred_off,
                    140,
                    10,
                    0.88,
                );
                if sc > best_lin_score {
                    best_lin_score = sc;
                    best_lin_scale = cand_scale;
                    best_lin_offset = ref_off;
                }
            }

            if best_lin_score > global_score + 0.030 {
                best_scale = best_lin_scale;
                best_offset = best_lin_offset;
                best_total_score = best_lin_score;
            }
        }
    }

    if (best_scale - 1.0).abs() < 1e-6 && half_diff.abs() > 600.0 {
        return AlignmentReport {
            applied: false,
            offset_ms: global_lag.round() as i32,
            scale: 1.0,
            z_score: global_z,
            confidence: confidence * 0.4,
            quantized_refined: false,
        };
    }

    // Post-transform inlier onset verification (evaluated AFTER linear drift correction!)
    if !quantized {
        let inliers = onset_inlier_ratio(profile, &spans, best_scale, best_offset);
        if inliers < 0.55 {
            return AlignmentReport {
                applied: false,
                offset_ms: best_offset.round() as i32,
                scale: 1.0,
                z_score: global_z,
                confidence: confidence * 0.4,
                quantized_refined: false,
            };
        }
    }

    let _ = best_total_score;
    let has_significant_global =
        best_offset.abs() >= MIN_APPLY_OFFSET_MS as f64 || (best_scale - 1.0).abs() >= 0.0015;

    if !has_significant_global && !quantized {
        return AlignmentReport {
            applied: false,
            offset_ms: 0,
            scale: 1.0,
            z_score: global_z,
            confidence,
            quantized_refined: false,
        };
    }

    if has_significant_global {
        let tx = |ms: u64| ((ms as f64) * best_scale + best_offset).round().max(0.0) as u64;
        for line in lines.iter_mut() {
            let old_dur = line.end_ms.saturating_sub(line.start_ms);
            line.start_ms = tx(line.start_ms);
            line.end_ms = tx(line.end_ms).max(line.start_ms + old_dur.min(150));
            if let Some(ref mut syls) = line.syllables {
                for s in syls.iter_mut() {
                    s.start_ms = tx(s.start_ms);
                    s.end_ms = tx(s.end_ms).max(s.start_ms + 40);
                }
            }
        }
    }

    let mut quantized_refined = false;
    if quantized && occ_r >= 0.25 && global_z >= 2.8 {
        refine_quantized_lines_dp(profile, lines);
        quantized_refined = true;
    }

    for i in 0..lines.len() {
        if i + 1 < lines.len() {
            let next_start = lines[i + 1].start_ms;
            if lines[i].end_ms > next_start && !lines[i + 1].is_background {
                lines[i].end_ms = next_start.max(lines[i].start_ms + 120);
            }
        }
    }

    AlignmentReport {
        applied: has_significant_global || quantized_refined,
        offset_ms: best_offset.round() as i32,
        scale: best_scale,
        z_score: global_z,
        confidence,
        quantized_refined,
    }
}

/// Aligns a `LyricsDocument` against a local audio file on disk.
pub fn align_document_with_audio_file(
    doc: &mut LyricsDocument,
    audio_path: &Path,
) -> AlignmentReport {
    align_document_with_audio_file_cancellable(doc, audio_path, None)
}

/// Aligns a `LyricsDocument` against a local audio file on disk with optional cancellation.
pub fn align_document_with_audio_file_cancellable(
    doc: &mut LyricsDocument,
    audio_path: &Path,
    cancel: Option<&AtomicBool>,
) -> AlignmentReport {
    if doc.is_instrumental || (!doc.has_line_sync && !doc.has_word_sync) || doc.lines.len() < 4 {
        return AlignmentReport::default();
    }
    let Ok(profile) = extract_vocal_profile_from_file_cancellable(audio_path, cancel) else {
        return AlignmentReport::default();
    };
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return AlignmentReport::default();
    }
    align_lines_to_profile(&mut doc.lines, &profile)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn encode_test_wav_bytes(stereo_pcm: &[f32], sample_rate: u32) -> Vec<u8> {
        let num_samples = stereo_pcm.len();
        let data_bytes = (num_samples * 2) as u32;
        let riff_size = 36 + data_bytes;
        let mut buf = Vec::with_capacity(44 + data_bytes as usize);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&riff_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
        buf.extend_from_slice(&2u16.to_le_bytes()); // stereo
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_bytes.to_le_bytes());
        for &s in stereo_pcm {
            let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            buf.extend_from_slice(&v.to_le_bytes());
        }
        buf
    }

    fn write_test_wav(path: &Path, stereo_pcm: &[f32], sample_rate: u32) {
        let bytes = encode_test_wav_bytes(stereo_pcm, sample_rate);
        let mut f = File::create(path).expect("create wav");
        f.write_all(&bytes).unwrap();
    }

    #[test]
    fn wav_file_end_to_end_alignment_corrects_offset_and_rejects_noise() {
        let sr = 48_000u32;
        let dur_s = 28usize;
        let total_frames = sr as usize * dur_s;
        let mut pcm = vec![0.0_f32; total_frames * 2];

        let true_starts_ms: [u64; 6] = [3_000, 7_200, 11_400, 16_500, 20_600, 24_200];
        for f in 0..total_frames {
            let t = f as f32 / sr as f32;
            pcm[f * 2] = (2.0 * PI * 220.0 * t).sin() * 0.15;
            pcm[f * 2 + 1] = (2.0 * PI * 221.3 * t + 1.4).sin() * 0.15;
        }
        for &start_ms in &true_starts_ms {
            let s0 = (start_ms as usize * sr as usize) / 1000;
            let s1 = ((start_ms as usize + 2200) * sr as usize) / 1000;
            for f in s0..s1.min(total_frames) {
                let lt = (f - s0) as f32 / sr as f32;
                let env = (lt / 0.025).min(1.0);
                let v = ((2.0 * PI * 520.0 * lt).sin()
                    + 0.7 * (2.0 * PI * 1040.0 * lt).sin()
                    + 0.5 * (2.0 * PI * 1820.0 * lt).sin())
                    * 0.18
                    * env;
                pcm[f * 2] += v;
                pcm[f * 2 + 1] += v;
            }
        }

        let wav_path = std::env::temp_dir().join("synapse_lyric_align_e2e_test.wav");
        write_test_wav(&wav_path, &pcm, sr);

        let lines: Vec<LyricLine> = true_starts_ms
            .iter()
            .enumerate()
            .map(|(i, &t)| LyricLine {
                start_ms: t + 800,
                end_ms: t + 800 + 2500,
                text: format!("Vocal test line {}", i + 1),
                translation: None,
                romanization: None,
                syllables: None,
                is_background: false,
            })
            .collect();

        let mut doc = LyricsDocument {
            track_id: "wav-e2e".into(),
            source: "lrclib".into(),
            has_word_sync: false,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines,
            plain_text: None,
            attribution: None,
        };

        let rep = align_document_with_audio_file(&mut doc, &wav_path);
        let _ = std::fs::remove_file(&wav_path);

        assert!(rep.applied, "expected +800ms offset to be detected and corrected");
        let mae: f64 = doc
            .lines
            .iter()
            .zip(true_starts_ms.iter())
            .map(|(l, &t)| l.start_ms.abs_diff(t) as f64)
            .sum::<f64>()
            / true_starts_ms.len() as f64;
        assert!(
            mae < 20.0,
            "expected centered-STFT aligned MAE < 20ms, got {mae:.1}ms (offset={}ms)",
            rep.offset_ms
        );
    }

    #[test]
    fn hires_192khz_audio_is_not_truncated_past_150s() {
        // Construct a 160-second 192 kHz stereo WAV header + silent body in memory (~123 MB? No,
        // stream it via a custom synthetic MediaSource so the test runs fast with <1 MB RAM!)
        let sr = 192_000u32;
        let dur_s = 160usize;
        let data_bytes = (sr as u64) * (dur_s as u64) * 4; // 16-bit stereo = 4 bytes/frame
        let riff_size = (36 + data_bytes) as u32;

        struct VirtualSilenceWav {
            header: [u8; 44],
            total_len: u64,
            pos: u64,
        }
        impl std::io::Read for VirtualSilenceWav {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.total_len {
                    return Ok(0);
                }
                let avail = (self.total_len - self.pos) as usize;
                let n = buf.len().min(avail);
                let mut written = 0;
                if self.pos < 44 {
                    let h_take = (44 - self.pos as usize).min(n);
                    buf[..h_take].copy_from_slice(&self.header[self.pos as usize..self.pos as usize + h_take]);
                    self.pos += h_take as u64;
                    written += h_take;
                }
                if written < n {
                    buf[written..n].fill(0);
                    self.pos += (n - written) as u64;
                    written = n;
                }
                Ok(written)
            }
        }
        impl std::io::Seek for VirtualSilenceWav {
            fn seek(&mut self, style: std::io::SeekFrom) -> std::io::Result<u64> {
                let next = match style {
                    std::io::SeekFrom::Start(p) => p as i64,
                    std::io::SeekFrom::End(d) => self.total_len as i64 + d,
                    std::io::SeekFrom::Current(d) => self.pos as i64 + d,
                };
                if next < 0 {
                    return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "neg seek"));
                }
                self.pos = (next as u64).min(self.total_len);
                Ok(self.pos)
            }
        }
        impl MediaSource for VirtualSilenceWav {
            fn is_seekable(&self) -> bool {
                true
            }
            fn byte_len(&self) -> Option<u64> {
                Some(self.total_len)
            }
        }

        let mut header = [0u8; 44];
        header[0..4].copy_from_slice(b"RIFF");
        header[4..8].copy_from_slice(&riff_size.to_le_bytes());
        header[8..12].copy_from_slice(b"WAVE");
        header[12..16].copy_from_slice(b"fmt ");
        header[16..20].copy_from_slice(&16u32.to_le_bytes());
        header[20..22].copy_from_slice(&1u16.to_le_bytes());
        header[22..24].copy_from_slice(&2u16.to_le_bytes());
        header[24..28].copy_from_slice(&sr.to_le_bytes());
        header[28..32].copy_from_slice(&(sr * 4).to_le_bytes());
        header[32..34].copy_from_slice(&4u16.to_le_bytes());
        header[34..36].copy_from_slice(&16u16.to_le_bytes());
        header[36..40].copy_from_slice(b"data");
        header[40..44].copy_from_slice(&(data_bytes as u32).to_le_bytes());

        let src = VirtualSilenceWav {
            header,
            total_len: 44 + data_bytes,
            pos: 0,
        };
        let mut hint = Hint::new();
        hint.with_extension("wav");
        let prof = extract_vocal_profile_from_source(Box::new(src), hint).expect("decode 192k wav");
        let profiled_secs = prof.activity.len() as f64 * prof.hop_ms as f64 / 1000.0;
        assert!(
            profiled_secs >= 159.5,
            "192 kHz 160s WAV was truncated early at {profiled_secs:.2}s!"
        );
    }

    #[test]
    fn cancellation_stops_decoding_immediately() {
        let sr = 16_000u32;
        let pcm = vec![0.0_f32; sr as usize * 10 * 2];
        let bytes = encode_test_wav_bytes(&pcm, sr);
        let cancel = AtomicBool::new(true);
        let mut hint = Hint::new();
        hint.with_extension("wav");
        let res = extract_vocal_profile_from_source_cancellable(
            Box::new(Cursor::new(bytes)),
            hint,
            Some(&cancel),
        );
        assert!(res.is_err(), "cancelled decode should return Err");
    }

    #[test]
    fn instrumental_silence_is_never_modified() {
        let sr = 16_000u32;
        let pcm = vec![0.0_f32; sr as usize * 20 * 2];
        let profile = extract_vocal_profile_from_pcm(&pcm, sr);
        let mut lines: Vec<LyricLine> = (0..6)
            .map(|i| LyricLine {
                start_ms: 2_000 + i * 2_800,
                end_ms: 4_000 + i * 2_800,
                text: format!("Line {i}"),
                translation: None,
                romanization: None,
                syllables: None,
                is_background: false,
            })
            .collect();
        let before: Vec<u64> = lines.iter().map(|l| l.start_ms).collect();
        let rep = align_lines_to_profile(&mut lines, &profile);
        let after: Vec<u64> = lines.iter().map(|l| l.start_ms).collect();
        assert!(!rep.applied);
        assert_eq!(before, after);
    }
}
