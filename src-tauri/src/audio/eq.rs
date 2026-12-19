//! Parametric EQ (RBJ cookbook biquads) and the per-stream processing chain:
//! EQ + preamp, loudness-normalization gain, then a peak limiter that only engages
//! when the chain could push samples past full scale.
//!
//! Everything here runs inside the audio callback: no allocation, no blocking locks.

use super::settings::{live, EqBand, EqFilterKind, EqSnapshot, MAX_EQ_BANDS};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BiquadCoeffs {
    pub b0: f32,
    pub b1: f32,
    pub b2: f32,
    pub a1: f32,
    pub a2: f32,
}

impl BiquadCoeffs {
    pub const IDENTITY: Self = Self {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    /// RBJ Audio EQ Cookbook designs. Frequencies at or above Nyquist become identity.
    pub fn design(band: &EqBand, sample_rate: u32) -> Self {
        let fs = sample_rate.max(8_000) as f64;
        let f0 = band.freq_hz as f64;
        if !band.enabled || f0 <= 0.0 || f0 >= fs * 0.499 {
            return Self::IDENTITY;
        }
        let q = (band.q as f64).max(0.05);
        let a = 10f64.powf(band.gain_db as f64 / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let (sw, cw) = w0.sin_cos();
        let alpha = sw / (2.0 * q);
        let (b0, b1, b2, a0, a1, a2) = match band.kind {
            EqFilterKind::Peaking => (
                1.0 + alpha * a,
                -2.0 * cw,
                1.0 - alpha * a,
                1.0 + alpha / a,
                -2.0 * cw,
                1.0 - alpha / a,
            ),
            EqFilterKind::LowShelf => {
                let s = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cw + s),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cw),
                    a * ((a + 1.0) - (a - 1.0) * cw - s),
                    (a + 1.0) + (a - 1.0) * cw + s,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cw),
                    (a + 1.0) + (a - 1.0) * cw - s,
                )
            }
            EqFilterKind::HighShelf => {
                let s = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cw + s),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cw),
                    a * ((a + 1.0) + (a - 1.0) * cw - s),
                    (a + 1.0) - (a - 1.0) * cw + s,
                    2.0 * ((a - 1.0) - (a + 1.0) * cw),
                    (a + 1.0) - (a - 1.0) * cw - s,
                )
            }
            EqFilterKind::LowPass => (
                (1.0 - cw) / 2.0,
                1.0 - cw,
                (1.0 - cw) / 2.0,
                1.0 + alpha,
                -2.0 * cw,
                1.0 - alpha,
            ),
            EqFilterKind::HighPass => (
                (1.0 + cw) / 2.0,
                -(1.0 + cw),
                (1.0 + cw) / 2.0,
                1.0 + alpha,
                -2.0 * cw,
                1.0 - alpha,
            ),
        };
        Self {
            b0: (b0 / a0) as f32,
            b1: (b1 / a0) as f32,
            b2: (b2 / a0) as f32,
            a1: (a1 / a0) as f32,
            a2: (a2 / a0) as f32,
        }
    }

    /// Magnitude response in dB at `freq_hz`.
    pub fn response_db(&self, freq_hz: f64, sample_rate: u32) -> f64 {
        let w = 2.0 * std::f64::consts::PI * freq_hz / sample_rate as f64;
        let (c1, s1) = (w.cos(), -w.sin());
        let (c2, s2) = ((2.0 * w).cos(), -(2.0 * w).sin());
        let (b0, b1, b2) = (self.b0 as f64, self.b1 as f64, self.b2 as f64);
        let (a1, a2) = (self.a1 as f64, self.a2 as f64);
        let nr = b0 + b1 * c1 + b2 * c2;
        let ni = b1 * s1 + b2 * s2;
        let dr = 1.0 + a1 * c1 + a2 * c2;
        let di = a1 * s1 + a2 * s2;
        10.0 * ((nr * nr + ni * ni) / (dr * dr + di * di)).log10()
    }
}

/// Transposed direct form II, one state pair per channel.
#[derive(Clone, Copy, Default)]
struct BiquadState {
    z1: [f32; 2],
    z2: [f32; 2],
}

impl BiquadState {
    #[inline]
    fn tick(&mut self, c: &BiquadCoeffs, ch: usize, x: f32) -> f32 {
        let y = c.b0 * x + self.z1[ch];
        self.z1[ch] = c.b1 * x - c.a1 * y + self.z2[ch];
        self.z2[ch] = c.b2 * x - c.a2 * y;
        y
    }
}

pub struct StereoEq {
    coeffs: [BiquadCoeffs; MAX_EQ_BANDS],
    state: [BiquadState; MAX_EQ_BANDS],
    len: usize,
    preamp: f32,
    active: bool,
}

impl StereoEq {
    pub fn new() -> Self {
        Self {
            coeffs: [BiquadCoeffs::IDENTITY; MAX_EQ_BANDS],
            state: [BiquadState::default(); MAX_EQ_BANDS],
            len: 0,
            preamp: 1.0,
            active: false,
        }
    }

    /// Loads new parameters, keeping filter state so the curve changes without clicks.
    pub fn configure(&mut self, snap: &EqSnapshot, sample_rate: u32) {
        self.active = snap.is_active();
        self.preamp = 10f32.powf(snap.preamp_db / 20.0);
        self.len = 0;
        for band in &snap.bands[..snap.len] {
            let c = BiquadCoeffs::design(band, sample_rate);
            if c != BiquadCoeffs::IDENTITY {
                self.coeffs[self.len] = c;
                self.len += 1;
            }
        }
        for s in &mut self.state[self.len..] {
            *s = BiquadState::default();
        }
        // Guard against NaN/inf left in state by a previous extreme setting.
        for s in &mut self.state[..self.len] {
            if !(s.z1.iter().chain(s.z2.iter()).all(|v| v.is_finite())) {
                *s = BiquadState::default();
            }
        }
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    #[inline]
    pub fn process_frame(&mut self, l: f32, r: f32) -> (f32, f32) {
        let mut l = l * self.preamp;
        let mut r = r * self.preamp;
        let len = self.len;
        for (c, st) in self.coeffs[..len].iter().zip(self.state[..len].iter_mut()) {
            l = st.tick(c, 0, l);
            r = st.tick(c, 1, r);
        }
        (l, r)
    }
}

impl Default for StereoEq {
    fn default() -> Self {
        Self::new()
    }
}

/// EQ -> normalization gain -> limiter, configured from the live settings.
pub struct ProcessingChain {
    eq: StereoEq,
    eq_gen: u64,
    sample_rate: u32,
    apply_normalization: bool,
    norm_gain: f32,
    norm_glide: f32,
    limiter_gain: f32,
    limiter_release: f32,
}

const LIMIT_CEILING: f32 = 0.989; // -0.1 dBFS

impl ProcessingChain {
    /// `apply_normalization`: true for the local decoder; the Spotify path uses
    /// librespot's own normalization instead.
    pub fn new(apply_normalization: bool) -> Self {
        Self {
            eq: StereoEq::new(),
            eq_gen: 0,
            sample_rate: 0,
            apply_normalization,
            norm_gain: if apply_normalization {
                live().track_gain_linear()
            } else {
                1.0
            },
            norm_glide: 0.0,
            limiter_gain: 1.0,
            limiter_release: 0.0,
        }
    }

    fn refresh(&mut self, sample_rate: u32) {
        let gen = live().eq_generation();
        if gen != self.eq_gen || sample_rate != self.sample_rate {
            if let Some(snap) = live().try_eq_snapshot() {
                self.eq.configure(&snap, sample_rate);
                self.eq_gen = gen;
                if sample_rate != self.sample_rate {
                    let sr = sample_rate.max(1) as f32;
                    // ~300 ms release time constant, ~50 ms normalization glide
                    self.limiter_release = 1.0 - (-1.0 / (0.3 * sr)).exp();
                    self.norm_glide = 1.0 - (-1.0 / (0.05 * sr)).exp();
                }
                self.sample_rate = sample_rate;
            }
        }
    }

    /// Processes interleaved stereo in place.
    pub fn process(&mut self, buf: &mut [f32], sample_rate: u32) {
        self.refresh(sample_rate);
        let target_norm = if self.apply_normalization {
            live().track_gain_linear()
        } else {
            1.0
        };
        let eq_on = self.eq.is_active();
        let norm_settled = (self.norm_gain - target_norm).abs() < 1e-5;
        if !eq_on && norm_settled && target_norm == 1.0 && self.limiter_gain >= 0.9999 {
            self.norm_gain = 1.0;
            self.limiter_gain = 1.0;
            return; // bit-transparent bypass
        }
        let glide = self.norm_glide;
        let release = self.limiter_release;
        if eq_on {
            for frame in buf.chunks_exact_mut(2) {
                let (mut l, mut r) = self.eq.process_frame(frame[0], frame[1]);
                self.norm_gain += (target_norm - self.norm_gain) * glide;
                l *= self.norm_gain;
                r *= self.norm_gain;
                let max_abs = l.abs().max(r.abs());
                if max_abs * self.limiter_gain > LIMIT_CEILING {
                    self.limiter_gain = LIMIT_CEILING / max_abs;
                } else {
                    self.limiter_gain += (1.0 - self.limiter_gain) * release;
                }
                frame[0] = l * self.limiter_gain;
                frame[1] = r * self.limiter_gain;
            }
        } else {
            for frame in buf.chunks_exact_mut(2) {
                self.norm_gain += (target_norm - self.norm_gain) * glide;
                let l = frame[0] * self.norm_gain;
                let r = frame[1] * self.norm_gain;
                let max_abs = l.abs().max(r.abs());
                if max_abs * self.limiter_gain > LIMIT_CEILING {
                    self.limiter_gain = LIMIT_CEILING / max_abs;
                } else {
                    self.limiter_gain += (1.0 - self.limiter_gain) * release;
                }
                frame[0] = l * self.limiter_gain;
                frame[1] = r * self.limiter_gain;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::settings::EqSettings;

    fn band(kind: EqFilterKind, f: f32, g: f32, q: f32) -> EqBand {
        EqBand {
            kind,
            freq_hz: f,
            gain_db: g,
            q,
            enabled: true,
        }
    }

    fn measure_gain_db(eq: &mut StereoEq, sr: u32, hz: f64) -> f64 {
        let n = sr as usize; // 1 s
        let mut in_e = 0.0;
        let mut out_e = 0.0;
        for i in 0..n {
            let x = (2.0 * std::f64::consts::PI * hz * i as f64 / sr as f64).sin() as f32 * 0.25;
            let (l, _) = eq.process_frame(x, x);
            if i > n / 2 {
                in_e += (x * x) as f64;
                out_e += (l * l) as f64;
            }
        }
        10.0 * (out_e / in_e).log10()
    }

    #[test]
    fn peaking_band_hits_its_gain_at_center() {
        let sr = 48_000;
        let b = band(EqFilterKind::Peaking, 1000.0, 6.0, 1.4);
        let c = BiquadCoeffs::design(&b, sr);
        assert!((c.response_db(1000.0, sr) - 6.0).abs() < 0.01);
        assert!(c.response_db(50.0, sr).abs() < 0.2);
        let mut eq = StereoEq::new();
        let mut s = EqSettings {
            enabled: true,
            preamp_db: 0.0,
            bands: vec![b],
        };
        eq.configure(&EqSnapshot::from_settings(&s), sr);
        assert!((measure_gain_db(&mut eq, sr, 1000.0) - 6.0).abs() < 0.1);
        s.preamp_db = -6.0;
        eq.configure(&EqSnapshot::from_settings(&s), sr);
        assert!(measure_gain_db(&mut eq, sr, 1000.0).abs() < 0.1);
    }

    #[test]
    fn shelves_and_passes_shape_the_ends() {
        let sr = 44_100;
        let ls = BiquadCoeffs::design(&band(EqFilterKind::LowShelf, 100.0, 8.0, 0.7), sr);
        assert!((ls.response_db(20.0, sr) - 8.0).abs() < 0.5);
        assert!(ls.response_db(5000.0, sr).abs() < 0.1);
        let hs = BiquadCoeffs::design(&band(EqFilterKind::HighShelf, 8000.0, -5.0, 0.7), sr);
        assert!((hs.response_db(18_000.0, sr) + 5.0).abs() < 0.6);
        let hp = BiquadCoeffs::design(&band(EqFilterKind::HighPass, 80.0, 0.0, 0.707), sr);
        assert!(hp.response_db(20.0, sr) < -20.0);
        assert!((hp.response_db(80.0, sr) + 3.0).abs() < 0.1);
        let lp = BiquadCoeffs::design(&band(EqFilterKind::LowPass, 30_000.0, 0.0, 0.707), sr);
        assert_eq!(lp, BiquadCoeffs::IDENTITY, "above Nyquist is a no-op");
    }

    #[test]
    fn disabled_bands_and_flat_curves_are_identity() {
        let mut b = band(EqFilterKind::Peaking, 1000.0, 6.0, 1.0);
        b.enabled = false;
        assert_eq!(BiquadCoeffs::design(&b, 48_000), BiquadCoeffs::IDENTITY);
        let flat = BiquadCoeffs::design(&band(EqFilterKind::Peaking, 1000.0, 0.0, 1.0), 48_000);
        assert!(flat.response_db(1000.0, 48_000).abs() < 1e-4);
    }

    #[test]
    fn chain_bypasses_bit_exactly_when_idle() {
        let mut chain = ProcessingChain::new(false);
        let mut buf: Vec<f32> = (0..512).map(|i| ((i as f32) * 0.37).sin() * 0.9).collect();
        let orig = buf.clone();
        chain.process(&mut buf, 48_000);
        assert_eq!(buf, orig);
    }

    #[test]
    fn limiter_never_lets_boosted_audio_clip() {
        let sr = 48_000;
        let mut chain = ProcessingChain::new(false);
        chain.eq.configure(
            &EqSnapshot::from_settings(&EqSettings {
                enabled: true,
                preamp_db: 6.0,
                bands: vec![band(EqFilterKind::Peaking, 1000.0, 9.0, 1.0)],
            }),
            sr,
        );
        chain.sample_rate = sr;
        chain.eq_gen = live().eq_generation();
        chain.limiter_release = 1.0 - (-1.0 / (0.3 * sr as f32)).exp();
        chain.norm_glide = 1.0 - (-1.0 / (0.05 * sr as f32)).exp();
        let mut buf: Vec<f32> = (0..sr as usize)
            .flat_map(|i| {
                let s = (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / sr as f32).sin() * 0.9;
                [s, s]
            })
            .collect();
        chain.process(&mut buf, sr);
        let peak = buf.iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(peak <= LIMIT_CEILING + 1e-6, "peak {peak}");
        assert!(peak > 0.9, "limited, not muted");
    }
}
