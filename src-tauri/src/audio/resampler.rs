//! Streaming stereo sample-rate conversion.
//!
//! `Fast` is linear interpolation. `Balanced`/`High` are polyphase Kaiser-windowed sinc
//! filters (32 / 64 taps, 512 phases with linear phase interpolation). The cutoff follows
//! the lower of the two rates, so downsampling is properly band-limited.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use super::settings::ResamplerQuality;

const PHASES: usize = 512;

/// Precomputed polyphase table for one (taps, cutoff) design.
struct SincTable {
    half: usize,
    /// (PHASES + 1) rows of `2 * half` taps.
    coeffs: Vec<f32>,
}

fn sinc_table_cache() -> &'static Mutex<HashMap<(u32, u32, u8), Arc<SincTable>>> {
    static CACHE: OnceLock<Mutex<HashMap<(u32, u32, u8), Arc<SincTable>>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn get_or_build_sinc_table(quality: ResamplerQuality, in_sr: u32, out_sr: u32) -> Arc<SincTable> {
    let key = (in_sr, out_sr, quality.as_u8());
    if let Ok(cache) = sinc_table_cache().lock() {
        if let Some(tbl) = cache.get(&key) {
            return Arc::clone(tbl);
        }
    }
    let (half, beta, pass) = match quality {
        ResamplerQuality::Balanced => (16, 7.0, 0.92),
        _ => (32, 9.0, 0.955),
    };
    let ratio = (out_sr as f64 / in_sr as f64).min(1.0);
    let tbl = Arc::new(SincTable::new(half, ratio * pass, beta));
    if let Ok(mut cache) = sinc_table_cache().lock() {
        if cache.len() >= 32 {
            cache.clear();
        }
        cache.insert(key, Arc::clone(&tbl));
    }
    tbl
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = x * x / 4.0;
    for k in 1..64 {
        term *= q / (k as f64 * k as f64);
        sum += term;
        if term < sum * 1e-16 {
            break;
        }
    }
    sum
}

impl SincTable {
    fn new(half: usize, cutoff: f64, beta: f64) -> Self {
        let taps = 2 * half;
        let mut coeffs = vec![0f32; (PHASES + 1) * taps];
        let i0_beta = bessel_i0(beta);
        let mut tmp = vec![0f64; taps];
        for p in 0..=PHASES {
            let frac = p as f64 / PHASES as f64;
            let row = &mut coeffs[p * taps..(p + 1) * taps];
            let mut sum = 0.0f64;
            for (k, slot) in tmp.iter_mut().enumerate() {
                // Tap k sits at input offset d = k - (half - 1) relative to floor(t).
                let x = (k as f64 - (half as f64 - 1.0)) - frac;
                let sinc = if x.abs() < 1e-12 {
                    1.0
                } else {
                    let a = std::f64::consts::PI * cutoff * x;
                    a.sin() / a
                };
                let r = x / half as f64;
                let w = if r.abs() >= 1.0 {
                    0.0
                } else {
                    bessel_i0(beta * (1.0 - r * r).sqrt()) / i0_beta
                };
                *slot = cutoff * sinc * w;
                sum += *slot;
            }
            // Unity DC gain on every phase removes phase-dependent ripple.
            let norm = if sum.abs() > 1e-12 { 1.0 / sum } else { 1.0 };
            for (dst, &v) in row.iter_mut().zip(tmp.iter()) {
                *dst = (v * norm) as f32;
            }
        }
        Self { half, coeffs }
    }
}

struct SincState {
    table: Arc<SincTable>,
    /// Interleaved stereo history; `pos` indexes frames in it.
    hist: Vec<f32>,
    pos: f64,
}

impl SincState {
    fn new(quality: ResamplerQuality, in_sr: u32, out_sr: u32) -> Self {
        let table = get_or_build_sinc_table(quality, in_sr, out_sr);
        let mut s = Self {
            table,
            hist: Vec::with_capacity(16_384),
            pos: 0.0,
        };
        s.reset();
        s
    }

    fn reset(&mut self) {
        self.hist.clear();
        // Prime with silence so the first output sample has full left context.
        self.hist.resize((self.table.half - 1) * 2, 0.0);
        self.pos = (self.table.half - 1) as f64;
    }

    fn process(&mut self, input: &[f32], step: f64, out: &mut Vec<f32>) {
        self.hist.extend_from_slice(&input[..input.len() & !1]);
        let frames = self.hist.len() / 2;
        let half = self.table.half;
        let taps = 2 * half;
        if frames > half {
            let est_frames = (((frames - half) as f64 - self.pos) / step).ceil().max(0.0) as usize + 2;
            out.reserve(est_frames * 2);
        }
        // Need frames floor(pos) - (half-1) ..= floor(pos) + half.
        while (self.pos.floor() as usize) + half < frames {
            let base = self.pos.floor() as usize;
            let frac = self.pos - base as f64;
            let fp = frac * PHASES as f64;
            let p0 = (fp as usize).min(PHASES - 1);
            let t = (fp - p0 as f64) as f32;
            let r0 = &self.table.coeffs[p0 * taps..(p0 + 1) * taps];
            let r1 = &self.table.coeffs[(p0 + 1) * taps..(p0 + 2) * taps];
            let start = (base + 1 - half) * 2;
            let window = &self.hist[start..start + taps * 2];
            let (mut l, mut r) = (0f32, 0f32);
            for k in 0..taps {
                let c = r0[k] + (r1[k] - r0[k]) * t;
                l += window[2 * k] * c;
                r += window[2 * k + 1] * c;
            }
            out.push(l);
            out.push(r);
            self.pos += step;
        }
        // Drop history no longer reachable by the filter.
        let keep_from = (self.pos.floor() as usize + 1).saturating_sub(half);
        if keep_from > 0 {
            self.hist.drain(..keep_from * 2);
            self.pos -= keep_from as f64;
        }
    }
}

struct LinearState {
    pos: f64,
    prev_l: f32,
    prev_r: f32,
    has_prev: bool,
}

impl LinearState {
    fn process(&mut self, input: &[f32], step: f64, out: &mut Vec<f32>) {
        let n = input.len() / 2;
        if n == 0 {
            return;
        }
        if !self.has_prev {
            self.prev_l = input[0];
            self.prev_r = input[1];
            self.has_prev = true;
            self.pos = 0.0;
        }
        // Positions are relative to input[0]; -1.0 is the previous block's last frame.
        while self.pos < n as f64 - 1.0 {
            let (l, r) = if self.pos < 0.0 {
                let f = (self.pos + 1.0) as f32;
                (
                    self.prev_l + (input[0] - self.prev_l) * f,
                    self.prev_r + (input[1] - self.prev_r) * f,
                )
            } else {
                let i0 = self.pos as usize;
                let f = (self.pos - i0 as f64) as f32;
                let i1 = (i0 + 1).min(n - 1);
                (
                    input[2 * i0] + (input[2 * i1] - input[2 * i0]) * f,
                    input[2 * i0 + 1] + (input[2 * i1 + 1] - input[2 * i0 + 1]) * f,
                )
            };
            out.push(l);
            out.push(r);
            self.pos += step;
        }
        self.prev_l = input[2 * (n - 1)];
        self.prev_r = input[2 * (n - 1) + 1];
        self.pos -= n as f64;
    }
}

enum Kernel {
    Linear(LinearState),
    Sinc(Box<SincState>),
}

/// Stateful stereo resampler. Rate or quality changes rebuild the filter and reset history.
pub struct Resampler {
    in_sr: u32,
    out_sr: u32,
    quality: ResamplerQuality,
    kernel: Option<Kernel>,
}

impl Resampler {
    pub fn new(in_sr: u32, out_sr: u32, quality: ResamplerQuality) -> Self {
        let mut r = Self {
            in_sr: in_sr.max(8_000),
            out_sr: out_sr.max(8_000),
            quality,
            kernel: None,
        };
        r.rebuild();
        r
    }

    fn rebuild(&mut self) {
        self.kernel = if self.in_sr == self.out_sr {
            None
        } else if self.quality == ResamplerQuality::Fast {
            Some(Kernel::Linear(LinearState {
                pos: 0.0,
                prev_l: 0.0,
                prev_r: 0.0,
                has_prev: false,
            }))
        } else {
            Some(Kernel::Sinc(Box::new(SincState::new(
                self.quality,
                self.in_sr,
                self.out_sr,
            ))))
        };
    }

    pub fn rates(&self) -> (u32, u32) {
        (self.in_sr, self.out_sr)
    }

    pub fn configure(&mut self, in_sr: u32, out_sr: u32, quality: ResamplerQuality) {
        let in_sr = in_sr.max(8_000);
        let out_sr = out_sr.max(8_000);
        if in_sr != self.in_sr || out_sr != self.out_sr || quality != self.quality {
            self.in_sr = in_sr;
            self.out_sr = out_sr;
            self.quality = quality;
            self.rebuild();
        }
    }

    pub fn reset(&mut self) {
        match &mut self.kernel {
            None => {}
            Some(Kernel::Linear(s)) => {
                s.pos = 0.0;
                s.prev_l = 0.0;
                s.prev_r = 0.0;
                s.has_prev = false;
            }
            Some(Kernel::Sinc(s)) => s.reset(),
        }
    }

    /// Appends resampled interleaved stereo for `input` to `out` (which is cleared first).
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        let step = self.in_sr as f64 / self.out_sr as f64;
        match &mut self.kernel {
            None => out.extend_from_slice(&input[..input.len() & !1]),
            Some(Kernel::Linear(s)) => s.process(input, step, out),
            Some(Kernel::Sinc(s)) => s.process(input, step, out),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(sr: u32, hz: f64, secs: f64, amp: f32) -> Vec<f32> {
        let n = (sr as f64 * secs) as usize;
        let mut v = Vec::with_capacity(n * 2);
        for i in 0..n {
            let s = (2.0 * std::f64::consts::PI * hz * i as f64 / sr as f64).sin() as f32 * amp;
            v.push(s);
            v.push(s);
        }
        v
    }

    fn run_chunked(r: &mut Resampler, input: &[f32], chunk_frames: usize) -> Vec<f32> {
        let mut all = Vec::new();
        let mut tmp = Vec::new();
        for c in input.chunks(chunk_frames * 2) {
            r.process(c, &mut tmp);
            all.extend_from_slice(&tmp);
        }
        all
    }

    /// Amplitude of `hz` in the left channel via a single-bin DFT.
    fn tone_amp(buf: &[f32], sr: u32, hz: f64) -> f64 {
        let l: Vec<f64> = buf.iter().step_by(2).map(|&x| x as f64).collect();
        let n = l.len();
        let (mut re, mut im) = (0.0, 0.0);
        for (i, x) in l.iter().enumerate() {
            // Hann window to limit leakage.
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos();
            let ph = 2.0 * std::f64::consts::PI * hz * i as f64 / sr as f64;
            re += x * w * ph.cos();
            im += x * w * ph.sin();
        }
        2.0 * (re * re + im * im).sqrt() / (n as f64 * 0.5)
    }

    #[test]
    fn passthrough_when_rates_match() {
        let mut r = Resampler::new(48_000, 48_000, ResamplerQuality::High);
        let input = sine(48_000, 440.0, 0.1, 0.5);
        let mut out = Vec::new();
        r.process(&input, &mut out);
        assert_eq!(out, input);
    }

    #[test]
    fn output_length_tracks_ratio_across_chunks() {
        for q in [ResamplerQuality::Fast, ResamplerQuality::Balanced, ResamplerQuality::High] {
            let mut r = Resampler::new(44_100, 48_000, q);
            let input = sine(44_100, 1000.0, 1.0, 0.5);
            let out = run_chunked(&mut r, &input, 1152);
            let frames = out.len() / 2;
            assert!(
                (frames as i64 - 48_000).abs() < 80,
                "{q:?}: {frames} frames for 1s"
            );
        }
    }

    #[test]
    fn sinc_preserves_in_band_tone_amplitude() {
        let mut r = Resampler::new(44_100, 48_000, ResamplerQuality::High);
        let input = sine(44_100, 10_000.0, 1.0, 0.5);
        let out = run_chunked(&mut r, &input, 1000);
        let skip = 2 * 2048;
        let amp = tone_amp(&out[skip..out.len() - skip], 48_000, 10_000.0);
        assert!((amp - 0.5).abs() < 0.01, "amplitude {amp}");
    }

    #[test]
    fn sinc_rejects_aliasing_when_downsampling() {
        // 30 kHz at 96k must not fold into 18 kHz at 48k.
        let input = sine(96_000, 30_000.0, 0.5, 0.5);
        let mut hq = Resampler::new(96_000, 48_000, ResamplerQuality::High);
        let mut lin = Resampler::new(96_000, 48_000, ResamplerQuality::Fast);
        let out_hq = run_chunked(&mut hq, &input, 4096);
        let out_lin = run_chunked(&mut lin, &input, 4096);
        let alias_hq = tone_amp(&out_hq[4096..out_hq.len() - 4096], 48_000, 18_000.0);
        let alias_lin = tone_amp(&out_lin[4096..out_lin.len() - 4096], 48_000, 18_000.0);
        let db = 20.0 * (alias_hq / 0.5).log10();
        assert!(db < -80.0, "sinc alias at {db:.1} dB");
        assert!(alias_lin > alias_hq * 100.0, "linear should alias far more");
    }

    #[test]
    fn changing_quality_or_rate_rebuilds() {
        let mut r = Resampler::new(44_100, 48_000, ResamplerQuality::High);
        r.configure(44_100, 44_100, ResamplerQuality::High);
        let input = sine(44_100, 440.0, 0.01, 0.5);
        let mut out = Vec::new();
        r.process(&input, &mut out);
        assert_eq!(out, input);
        r.configure(44_100, 96_000, ResamplerQuality::Fast);
        r.process(&input, &mut out);
        assert!(out.len() > input.len() * 2 - 8);
    }
}
