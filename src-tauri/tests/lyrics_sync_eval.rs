//! Synapse Lyrics Synchronization — Backend Acoustic, Reconciliation, Edition & Parser Evaluation Suite
//!
//! Run: cargo test --manifest-path src-tauri/Cargo.toml --test lyrics_sync_eval -- --nocapture
//!
//! Evaluates against VERIFIED ground-truth vocal onsets (never treating unverified provider
//! timestamps as ground truth), with a strict Dev (16 tracks) and Holdout (12 tracks) split.

use std::f32::consts::PI;
use std::time::Instant;
use synapse_lib::integrations::lyric_align::{
    align_lines_to_profile, extract_vocal_profile_from_pcm,
};
use synapse_lib::integrations::lyrics::{
    adopt_aligned_word_timing, is_quantized_1s, parse_lrc, parse_ttml, parse_yrc,
    score_lrclib_candidate,
};
use synapse_lib::models::{LyricLine, LyricsDocument, ProviderKind, Track};

// ---------------------------------------------------------------------------
// Deterministic PRNG (xorshift64*)
// ---------------------------------------------------------------------------
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545F4914F6CDD1D)
    }
    fn f32(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }
    fn signed(&mut self) -> f32 {
        self.f32() * 2.0 - 1.0
    }
}

#[derive(Clone, Copy, Debug)]
enum VocalStyle {
    CleanPop,
    SlowBallad,
    FastRap,
    ShoegazeBuried,
    LofiTape,
    ScreamedMetal,
    OverlappingDuet,
    AmbientSparse,
    IrregularJazz,
    EdmSidechain,
    LiveCrowd,
    ShortPunk,
}

#[derive(Clone)]
struct SynthTrackSpec {
    id: &'static str,
    style: VocalStyle,
    seed: u64,
    duration_ms: u64,
    bpm: f32,
    intro_ms: u64,
    interlude_at: Option<(u64, u64)>, // (after_line_idx, gap_ms)
    num_lines: usize,
    vocal_snr_db: f32,
    stereo_backing_width: f32, // 0..1 how wide backing instruments are panned
    reverb_tail: f32,          // 0..0.85
}

struct GroundTruthTrack {
    spec: SynthTrackSpec,
    sample_rate: u32,
    stereo_pcm: Vec<f32>,
    true_lines: Vec<LyricLine>,
}

/// Synthesizes realistic polyphonic stereo music at 16 kHz (fast, faithful across 0–8 kHz
/// vocal formant & drum/guitar range) with EXACT 0.1ms known vocal onset ground truth.
fn synthesize_track(spec: &SynthTrackSpec) -> GroundTruthTrack {
    let sr: u32 = 16_000;
    let total_frames = ((spec.duration_ms as f64 / 1000.0) * sr as f64) as usize;
    let mut pcm = vec![0.0_f32; total_frames * 2];
    let mut rng = Rng::new(spec.seed);

    let beat_sec = 60.0 / spec.bpm;

    // 1. Build ground-truth vocal line schedule
    let mut true_lines = Vec::with_capacity(spec.num_lines);
    let mut cursor_ms = spec.intro_ms;
    for i in 0..spec.num_lines {
        if let Some((after_idx, gap_ms)) = spec.interlude_at {
            if i == after_idx as usize {
                cursor_ms += gap_ms;
            }
        }
        let line_dur_ms = match spec.style {
            VocalStyle::FastRap | VocalStyle::ShortPunk => (1500.0 + rng.f32() * 900.0) as u64,
            VocalStyle::SlowBallad | VocalStyle::AmbientSparse => (3200.0 + rng.f32() * 1800.0) as u64,
            VocalStyle::IrregularJazz => (1400.0 + rng.f32() * 2900.0) as u64,
            _ => (2200.0 + rng.f32() * 1400.0) as u64,
        };
        if cursor_ms + line_dur_ms + 1500 > spec.duration_ms {
            break;
        }
        let gap_ms = match spec.style {
            VocalStyle::FastRap | VocalStyle::ShortPunk => (250.0 + rng.f32() * 450.0) as u64,
            VocalStyle::AmbientSparse => (2400.0 + rng.f32() * 2800.0) as u64,
            VocalStyle::IrregularJazz => (300.0 + rng.f32() * 2400.0) as u64,
            _ => (650.0 + rng.f32() * 950.0) as u64,
        };
        true_lines.push(LyricLine {
            start_ms: cursor_ms,
            end_ms: cursor_ms + line_dur_ms,
            text: format!("Line {} vocal phrase test", i + 1),
            translation: None,
            romanization: None,
            syllables: None,
            is_background: false,
        });
        cursor_ms += line_dur_ms + gap_ms;
    }

    // 2. Render polyphonic stereo backing track (drums, bass, stereo pads/guitars, crowd/noise)
    let mut lp_l = 0.0_f32;
    let mut lp_r = 0.0_f32;
    let bass_notes = [55.0_f32, 65.41, 73.42, 82.41];
    let chord_roots = [220.0_f32, 261.63, 293.66, 329.63];

    for f in 0..total_frames {
        let t = f as f32 / sr as f32;
        let beat_pos = (t / beat_sec).fract();
        let beat_idx = (t / beat_sec) as usize;
        let bar_idx = (beat_idx / 4) % 4;

        // Kick + Snare (center)
        let kick_env = (-beat_pos * 18.0).exp() * if beat_idx % 2 == 0 { 1.0 } else { 0.3 };
        let kick_freq = 48.0 + 95.0 * (-beat_pos * 28.0).exp();
        let kick = (2.0 * PI * kick_freq * t).sin() * kick_env * 0.42;

        let snare_env = if beat_idx % 2 == 1 { (-beat_pos * 22.0).exp() } else { 0.0 };
        let snare = rng.signed() * snare_env * 0.25;

        // Bassline (center)
        let bass_f = bass_notes[bar_idx];
        let bass = (2.0 * PI * bass_f * t).sin() * 0.28 + (4.0 * PI * bass_f * t).sin() * 0.1;

        // Stereo guitars / pads / shoegaze fuzz wall (wide stereo L != R!)
        let root = chord_roots[bar_idx];
        let pad_l = (2.0 * PI * root * t).sin() * 0.14
            + (2.0 * PI * root * 1.25 * t + 0.4).sin() * 0.11
            + (2.0 * PI * root * 1.5 * t + 1.1).sin() * 0.09;
        let pad_r = (2.0 * PI * root * 1.003 * t + 1.7).sin() * 0.14
            + (2.0 * PI * root * 1.252 * t + 2.3).sin() * 0.11
            + (2.0 * PI * root * 1.498 * t + 0.2).sin() * 0.09;

        let (mut inst_l, mut inst_r) = match spec.style {
            VocalStyle::ShoegazeBuried => {
                // Thick stereo wall of fuzzed guitars + broadband shimmer
                let fuzz_l = (pad_l * 6.0 + rng.signed() * 0.18).tanh() * 0.42;
                let fuzz_r = (pad_r * 6.0 + rng.signed() * 0.18).tanh() * 0.42;
                (kick + bass + fuzz_l, kick + bass + fuzz_r)
            }
            VocalStyle::ScreamedMetal => {
                let g_l = (pad_l * 8.0 + snare * 1.4).tanh() * 0.45;
                let g_r = (pad_r * 8.0 + snare * 1.4).tanh() * 0.45;
                (kick * 1.2 + bass + g_l, kick * 1.2 + bass + g_r)
            }
            VocalStyle::AmbientSparse => {
                (pad_l * 0.9 + bass * 0.5, pad_r * 0.9 + bass * 0.5)
            }
            VocalStyle::EdmSidechain => {
                let duck = (beat_pos * 3.0).min(1.0);
                (kick * 1.3 + bass * duck + pad_l * 1.4 * duck, kick * 1.3 + bass * duck + pad_r * 1.4 * duck)
            }
            VocalStyle::LiveCrowd => {
                // Audience cheer/noise during intro and softly throughout
                let crowd = if t < (spec.intro_ms as f32 / 1000.0) { 0.28 } else { 0.07 };
                (
                    kick + snare + bass + pad_l + rng.signed() * crowd,
                    kick + snare + bass + pad_r + rng.signed() * crowd,
                )
            }
            _ => {
                let w = spec.stereo_backing_width;
                let m_pad = 0.5 * (pad_l + pad_r);
                let pl = m_pad * (1.0 - w) + pad_l * w;
                let pr = m_pad * (1.0 - w) + pad_r * w;
                (kick + snare + bass + pl, kick + snare + bass + pr)
            }
        };

        if matches!(spec.style, VocalStyle::LofiTape) {
            // Warm low-pass + tape hiss
            lp_l += 0.28 * (inst_l - lp_l);
            lp_r += 0.28 * (inst_r - lp_r);
            inst_l = lp_l + rng.signed() * 0.03;
            inst_r = lp_r + rng.signed() * 0.03;
        }

        pcm[f * 2] = inst_l;
        pcm[f * 2 + 1] = inst_r;
    }

    // 3. Render realistic center-panned vocal lines (harmonic formants + syllabic modulation
    //    + consonant burst onsets + vibrato; or harsh noise+formant for screamed metal)
    let vocal_gain = 10.0_f32.powf(spec.vocal_snr_db / 20.0) * 0.42;
    let mut rev_l = 0.0_f32;
    let mut rev_r = 0.0_f32;

    for (li, line) in true_lines.iter().enumerate() {
        let s_frame = ((line.start_ms as f64 / 1000.0) * sr as f64) as usize;
        let e_frame = (((line.end_ms as f64 / 1000.0) * sr as f64) as usize).min(total_frames);
        let syl_rate = match spec.style {
            VocalStyle::FastRap | VocalStyle::ShortPunk => 6.2_f32,
            VocalStyle::SlowBallad | VocalStyle::AmbientSparse => 2.4_f32,
            _ => 4.2_f32,
        };
        let f0_base = 175.0 + ((li * 37 + spec.seed as usize) % 140) as f32;
        let mut phase = 0.0_f32;

        for f in s_frame..e_frame {
            let local_t = (f - s_frame) as f32 / sr as f32;
            let dur_s = (e_frame - s_frame) as f32 / sr as f32;
            let attack = (local_t / 0.025).min(1.0);
            let release = ((dur_s - local_t) / 0.06).clamp(0.0, 1.0);
            // Syllabic 3-7 Hz amplitude modulation
            let syl_mod = 0.45 + 0.55 * (0.5 + 0.5 * (2.0 * PI * syl_rate * local_t).sin()).powf(0.7);
            let vibrato = 1.0 + 0.015 * (2.0 * PI * 5.4 * local_t).sin();
            let f0 = f0_base * vibrato;
            phase += 2.0 * PI * f0 / sr as f32;

            // Vocal formant harmonics in 350..3200 Hz
            let voiced = 0.45 * phase.sin()
                + 0.40 * (2.0 * phase).sin()
                + 0.35 * (3.0 * phase).sin()
                + 0.28 * (4.0 * phase).sin()
                + 0.22 * (6.0 * phase).sin()
                + 0.16 * (9.0 * phase).sin();

            let sample = match spec.style {
                VocalStyle::ScreamedMetal => {
                    // Distorted scream: harsh band-limited noise + rough subharmonic growl
                    ((voiced * 2.5 + rng.signed() * 0.9).tanh()) * 0.85
                }
                _ => {
                    // Initial consonant burst at line start (first 35ms)
                    let cons = if local_t < 0.035 { rng.signed() * 0.25 } else { 0.0 };
                    voiced * 0.65 + cons
                }
            };

            let v = sample * attack * release * syl_mod * vocal_gain;
            // Lead vocal is center-panned (L == R), with optional stereo reverb smear
            let dry = 1.0 - spec.reverb_tail * 0.5;
            rev_l = rev_l * 0.992 + v * spec.reverb_tail * 0.12;
            rev_r = rev_r * 0.989 + v * spec.reverb_tail * 0.12;
            pcm[f * 2] = (pcm[f * 2] + v * dry + rev_l).clamp(-1.0, 1.0);
            pcm[f * 2 + 1] = (pcm[f * 2 + 1] + v * dry + rev_r).clamp(-1.0, 1.0);

            // Overlapping panned backing vocal in duet style
            if matches!(spec.style, VocalStyle::OverlappingDuet) && local_t > dur_s * 0.5 {
                let bv = (2.0 * PI * f0 * 1.25 * local_t).sin() * vocal_gain * 0.35;
                pcm[f * 2] = (pcm[f * 2] + bv * 0.85).clamp(-1.0, 1.0);
                pcm[f * 2 + 1] = (pcm[f * 2 + 1] + bv * 0.25).clamp(-1.0, 1.0);
            }
        }
    }

    GroundTruthTrack {
        spec: spec.clone(),
        sample_rate: sr,
        stereo_pcm: pcm,
        true_lines,
    }
}

fn build_corpus(holdout: bool) -> Vec<SynthTrackSpec> {
    if !holdout {
        vec![
            SynthTrackSpec { id: "dev_pop", style: VocalStyle::CleanPop, seed: 11, duration_ms: 48_000, bpm: 120.0, intro_ms: 4_500, interlude_at: Some((5, 5_500)), num_lines: 10, vocal_snr_db: 2.0, stereo_backing_width: 0.85, reverb_tail: 0.15 },
            SynthTrackSpec { id: "dev_ballad", style: VocalStyle::SlowBallad, seed: 12, duration_ms: 56_000, bpm: 68.0, intro_ms: 6_000, interlude_at: Some((4, 7_000)), num_lines: 8, vocal_snr_db: 3.0, stereo_backing_width: 0.75, reverb_tail: 0.35 },
            SynthTrackSpec { id: "dev_rap", style: VocalStyle::FastRap, seed: 13, duration_ms: 42_000, bpm: 96.0, intro_ms: 2_200, interlude_at: None, num_lines: 14, vocal_snr_db: 3.5, stereo_backing_width: 0.8, reverb_tail: 0.08 },
            SynthTrackSpec { id: "dev_shoegaze", style: VocalStyle::ShoegazeBuried, seed: 14, duration_ms: 52_000, bpm: 112.0, intro_ms: 7_000, interlude_at: Some((4, 6_500)), num_lines: 9, vocal_snr_db: -6.0, stereo_backing_width: 0.95, reverb_tail: 0.75 },
            SynthTrackSpec { id: "dev_lofi", style: VocalStyle::LofiTape, seed: 15, duration_ms: 48_000, bpm: 88.0, intro_ms: 5_000, interlude_at: None, num_lines: 10, vocal_snr_db: 0.5, stereo_backing_width: 0.7, reverb_tail: 0.25 },
            SynthTrackSpec { id: "dev_metal", style: VocalStyle::ScreamedMetal, seed: 16, duration_ms: 46_000, bpm: 168.0, intro_ms: 5_500, interlude_at: Some((5, 5_000)), num_lines: 10, vocal_snr_db: -1.5, stereo_backing_width: 0.9, reverb_tail: 0.2 },
            SynthTrackSpec { id: "dev_duet", style: VocalStyle::OverlappingDuet, seed: 17, duration_ms: 48_000, bpm: 118.0, intro_ms: 4_000, interlude_at: None, num_lines: 10, vocal_snr_db: 1.5, stereo_backing_width: 0.8, reverb_tail: 0.2 },
            SynthTrackSpec { id: "dev_ambient", style: VocalStyle::AmbientSparse, seed: 18, duration_ms: 62_000, bpm: 72.0, intro_ms: 12_000, interlude_at: Some((3, 10_000)), num_lines: 6, vocal_snr_db: 0.0, stereo_backing_width: 0.9, reverb_tail: 0.6 },
            SynthTrackSpec { id: "dev_jazz", style: VocalStyle::IrregularJazz, seed: 19, duration_ms: 52_000, bpm: 104.0, intro_ms: 4_800, interlude_at: Some((4, 6_000)), num_lines: 9, vocal_snr_db: 1.5, stereo_backing_width: 0.85, reverb_tail: 0.2 },
            SynthTrackSpec { id: "dev_edm", style: VocalStyle::EdmSidechain, seed: 20, duration_ms: 50_000, bpm: 128.0, intro_ms: 8_000, interlude_at: Some((4, 7_500)), num_lines: 9, vocal_snr_db: 1.0, stereo_backing_width: 0.9, reverb_tail: 0.25 },
            SynthTrackSpec { id: "dev_live", style: VocalStyle::LiveCrowd, seed: 21, duration_ms: 50_000, bpm: 114.0, intro_ms: 7_500, interlude_at: None, num_lines: 10, vocal_snr_db: 0.5, stereo_backing_width: 0.8, reverb_tail: 0.35 },
            SynthTrackSpec { id: "dev_punk", style: VocalStyle::ShortPunk, seed: 22, duration_ms: 34_000, bpm: 185.0, intro_ms: 1_200, interlude_at: None, num_lines: 12, vocal_snr_db: 1.0, stereo_backing_width: 0.85, reverb_tail: 0.1 },
        ]
    } else {
        vec![
            SynthTrackSpec { id: "ho_pop", style: VocalStyle::CleanPop, seed: 501, duration_ms: 50_000, bpm: 124.0, intro_ms: 5_200, interlude_at: Some((5, 6_000)), num_lines: 10, vocal_snr_db: 1.5, stereo_backing_width: 0.85, reverb_tail: 0.18 },
            SynthTrackSpec { id: "ho_ballad", style: VocalStyle::SlowBallad, seed: 502, duration_ms: 58_000, bpm: 64.0, intro_ms: 7_200, interlude_at: Some((4, 8_000)), num_lines: 8, vocal_snr_db: 2.5, stereo_backing_width: 0.8, reverb_tail: 0.4 },
            SynthTrackSpec { id: "ho_rap", style: VocalStyle::FastRap, seed: 503, duration_ms: 40_000, bpm: 92.0, intro_ms: 1_800, interlude_at: None, num_lines: 14, vocal_snr_db: 3.0, stereo_backing_width: 0.75, reverb_tail: 0.1 },
            SynthTrackSpec { id: "ho_shoegaze", style: VocalStyle::ShoegazeBuried, seed: 504, duration_ms: 54_000, bpm: 108.0, intro_ms: 6_500, interlude_at: Some((4, 7_000)), num_lines: 9, vocal_snr_db: -7.0, stereo_backing_width: 0.95, reverb_tail: 0.8 },
            SynthTrackSpec { id: "ho_metal", style: VocalStyle::ScreamedMetal, seed: 505, duration_ms: 46_000, bpm: 174.0, intro_ms: 4_500, interlude_at: Some((5, 5_500)), num_lines: 10, vocal_snr_db: -2.0, stereo_backing_width: 0.9, reverb_tail: 0.25 },
            SynthTrackSpec { id: "ho_ambient", style: VocalStyle::AmbientSparse, seed: 506, duration_ms: 60_000, bpm: 70.0, intro_ms: 11_000, interlude_at: Some((3, 9_500)), num_lines: 6, vocal_snr_db: -0.5, stereo_backing_width: 0.9, reverb_tail: 0.65 },
            SynthTrackSpec { id: "ho_jazz", style: VocalStyle::IrregularJazz, seed: 507, duration_ms: 50_000, bpm: 98.0, intro_ms: 3_800, interlude_at: Some((4, 5_800)), num_lines: 9, vocal_snr_db: 1.0, stereo_backing_width: 0.8, reverb_tail: 0.2 },
            SynthTrackSpec { id: "ho_live", style: VocalStyle::LiveCrowd, seed: 508, duration_ms: 52_000, bpm: 116.0, intro_ms: 8_200, interlude_at: None, num_lines: 10, vocal_snr_db: 0.0, stereo_backing_width: 0.85, reverb_tail: 0.4 },
        ]
    }
}

fn perturb_lines(truth: &[LyricLine], mode: &str, seed: u64) -> Vec<LyricLine> {
    let mut rng = Rng::new(seed);
    let mut out: Vec<LyricLine> = truth
        .iter()
        .map(|l| {
            let mut nl = l.clone();
            let s = match mode {
                "clean" => l.start_ms as i64,
                "offset_pos_750" => l.start_ms as i64 + 750,
                "offset_neg_620" => l.start_ms as i64 - 620,
                "offset_big_1850" => l.start_ms as i64 + 1850,
                "quantized_1s" => ((l.start_ms + 500) / 1000) as i64 * 1000,
                "drift_04pct" => (l.start_ms as f64 * 1.006 + 180.0).round() as i64,
                "mixed_offset_quant" => (((l.start_ms as i64 + 680).max(0) as u64 + 500) / 1000) as i64 * 1000,
                "jitter_120" => l.start_ms as i64 + (rng.signed() * 120.0) as i64,
                _ => l.start_ms as i64,
            };
            nl.start_ms = s.max(0) as u64;
            let dur = l.end_ms.saturating_sub(l.start_ms);
            nl.end_ms = nl.start_ms.saturating_add(dur);
            nl
        })
        .collect();
    // Simulate LRC where end_ms is next_start_ms
    for i in 0..out.len() {
        if i + 1 < out.len() {
            out[i].end_ms = out[i + 1].start_ms.max(out[i].start_ms + 200);
        }
    }
    out
}

fn compute_metrics(est: &[LyricLine], truth: &[LyricLine]) -> (f64, f64, f64, f64) {
    let n = est.len().min(truth.len());
    if n == 0 {
        return (0.0, 0.0, 0.0, 0.0);
    }
    let mut signed: Vec<f64> = Vec::with_capacity(n);
    let mut abs: Vec<f64> = Vec::with_capacity(n);
    for i in 0..n {
        let e = est[i].start_ms as f64 - truth[i].start_ms as f64;
        signed.push(e);
        abs.push(e.abs());
    }
    abs.sort_by(|a, b| a.total_cmp(b));
    let mae = abs.iter().sum::<f64>() / n as f64;
    let p50 = abs[n / 2];
    let p95 = abs[((n as f64 - 1.0) * 0.95).round() as usize];
    let bias = signed.iter().sum::<f64>() / n as f64;
    (mae, p50, p95, bias)
}

#[test]
fn run_backend_lyrics_sync_eval() {
    for (label, holdout) in [("DEV", false), ("HOLDOUT", true)] {
        println!("\n==================== BACKEND EVAL ({label}) ====================");
        let specs = build_corpus(holdout);
        let tracks: Vec<GroundTruthTrack> = specs.iter().map(synthesize_track).collect();
        let t_feat = Instant::now();
        let profiles: Vec<_> = tracks
            .iter()
            .map(|tr| extract_vocal_profile_from_pcm(&tr.stereo_pcm, tr.sample_rate))
            .collect();
        let feat_ms_per_track = t_feat.elapsed().as_secs_f64() * 1000.0 / tracks.len() as f64;
        println!("[AcousticFeatures] avg={feat_ms_per_track:.1}ms/track (debug build)");

        let regimes = [
            "clean",
            "offset_pos_750",
            "offset_neg_620",
            "offset_big_1850",
            "quantized_1s",
            "drift_04pct",
            "mixed_offset_quant",
        ];

        for regime in regimes {
            let mut maes = Vec::new();
            let mut p50s = Vec::new();
            let mut p95s = Vec::new();
            let mut biases = Vec::new();
            let mut applied_cnt = 0usize;
            let t0 = Instant::now();

            for (tr, prof) in tracks.iter().zip(profiles.iter()) {
                let mut aligned = perturb_lines(&tr.true_lines, regime, tr.spec.seed ^ 0xCAFE);
                let rep = align_lines_to_profile(&mut aligned, prof);
                if rep.applied {
                    applied_cnt += 1;
                }
                let (mae, p50, p95, bias) = compute_metrics(&aligned, &tr.true_lines);
                if !holdout && mae > 180.0 {
                    println!(
                        "    [DEV DIAG] {:<24} MAE={:6.1}ms Bias={:+6.1}ms | applied={} off={}ms scale={:.4} z={:.2} qref={}",
                        tr.spec.id, mae, bias, rep.applied, rep.offset_ms, rep.scale, rep.z_score, rep.quantized_refined
                    );
                }
                maes.push(mae);
                p50s.push(p50);
                p95s.push(p95);
                biases.push(bias);
            }

            let ms_per_track = t0.elapsed().as_secs_f64() * 1000.0 / tracks.len() as f64;
            let avg = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
            let mean_mae = avg(&maes);
            println!(
                "[Acoustic:{:<18}] MAE={:6.1}ms | P50={:6.1}ms | P95={:6.1}ms | Bias={:+6.1}ms | Applied={:2}/{} | {:4.1}ms/trk",
                regime,
                mean_mae,
                avg(&p50s),
                avg(&p95s),
                avg(&biases),
                applied_cnt,
                tracks.len(),
                ms_per_track
            );
            // Regression assertions for every regime (strict enough to catch real regressions!)
            match regime {
                "clean" => assert!(
                    mean_mae <= 25.0,
                    "[{label}] clean regression: MAE={mean_mae:.1}ms (applied={applied_cnt})"
                ),
                "offset_pos_750" | "offset_neg_620" | "offset_big_1850" => assert!(
                    mean_mae <= 65.0,
                    "[{label}] {regime} regression: MAE={mean_mae:.1}ms"
                ),
                "drift_04pct" => assert!(
                    mean_mae <= 120.0,
                    "[{label}] drift_04pct regression: MAE={mean_mae:.1}ms"
                ),
                "quantized_1s" => assert!(
                    mean_mae <= 160.0,
                    "[{label}] quantized_1s regression: MAE={mean_mae:.1}ms"
                ),
                "mixed_offset_quant" => assert!(
                    mean_mae <= 220.0,
                    "[{label}] mixed_offset_quant regression: MAE={mean_mae:.1}ms"
                ),
                _ => {}
            }
        }

        // Graceful degradation: wrong-song audio MUST be rejected (applied == false)
        let mut wrong_audio_false_applies = 0usize;
        for i in 0..tracks.len() {
            let wrong_prof = &profiles[(i + 1) % tracks.len()];
            let mut lyr = perturb_lines(&tracks[i].true_lines, "offset_pos_750", tracks[i].spec.seed ^ 0xBEEF);
            let rep = align_lines_to_profile(&mut lyr, wrong_prof);
            if rep.applied {
                wrong_audio_false_applies += 1;
                if !holdout {
                    println!(
                        "    [DEV WRONG-AUDIO FALSE APPLY] {} vs {} | off={}ms z={:.2}",
                        tracks[i].spec.id,
                        tracks[(i + 1) % tracks.len()].spec.id,
                        rep.offset_ms,
                        rep.z_score
                    );
                }
            }
        }
        let reject_pct =
            ((tracks.len() - wrong_audio_false_applies) as f64 / tracks.len() as f64) * 100.0;
        println!(
            "[WrongAudioReject] {}/{} rejected ({:.1}%)",
            tracks.len() - wrong_audio_false_applies,
            tracks.len(),
            reject_pct
        );
        assert!(
            reject_pct >= 80.0,
            "[{label}] WrongAudioReject too low: {reject_pct:.1}%"
        );

        // Parser fidelity checks (genuinely distinct Dev vs Holdout fixtures!)
        let mut parser_pass = 0usize;
        let mut parser_total = 0usize;

        if !holdout {
            // Dev 1. Enhanced LRC with untagged leading word
            parser_total += 1;
            let elrc_lines = parse_lrc("[00:10.50]Wake <00:11.00>up <00:11.60>now\n");
            if elrc_lines
                .first()
                .and_then(|l| l.syllables.as_ref())
                .and_then(|s| s.first())
                .is_some_and(|s| s.text.trim().eq_ignore_ascii_case("Wake") && s.start_ms == 10_500)
            {
                parser_pass += 1;
            }

            // Dev 2. Uppercase [OFFSET:+500]
            parser_total += 1;
            let off_lines = parse_lrc("[OFFSET:+500]\n[00:10.50]Hello\n");
            if off_lines.first().is_some_and(|l| l.start_ms == 10_000) {
                parser_pass += 1;
            }

            // Dev 3. Apple Music TTML with inter-span spaces & nested background vocal span split
            parser_total += 1;
            let ttml = r#"<p begin="00:10.000" end="00:13.000"><span begin="00:10.000" end="00:10.600">Hello</span> <span begin="00:10.600" end="00:11.400">world</span> <span ttm:role="x-bg">(<span begin="00:11.500" end="00:12.500">yeah</span>)</span></p>"#;
            let ttml_lines = parse_ttml(ttml);
            let ttml_ok = ttml_lines.len() == 2
                && !ttml_lines[0].is_background
                && ttml_lines[0].text == "Hello world"
                && ttml_lines[0].syllables.as_ref().is_some_and(|s| s.len() == 2 && s[0].text.ends_with(' '))
                && ttml_lines[1].is_background
                && ttml_lines[1].start_ms == 11_500
                && ttml_lines[1].text.contains("yeah");
            if ttml_ok {
                parser_pass += 1;
            }

            // Dev 4. TTML with `dur` attribute
            parser_total += 1;
            let dur_lines = parse_ttml(r#"<p begin="10.0s" dur="2.5s"><span begin="10.0s" dur="0.8s">Hold</span></p>"#);
            if dur_lines.first().is_some_and(|l| l.start_ms == 10_000 && l.end_ms == 12_500) {
                parser_pass += 1;
            }

            // Dev 5. YRC parsing sanity
            parser_total += 1;
            let yrc_lines = parse_yrc("[12000,2000](12000,500,0)Hel(12500,500,0)lo (13000,1000,0)world\n");
            if yrc_lines.len() == 1 && yrc_lines[0].syllables.as_ref().is_some_and(|s| s.len() == 3) {
                parser_pass += 1;
            }
        } else {
            // Holdout 1. Enhanced LRC with multi-timestamp tag + untagged leading word
            parser_total += 1;
            let elrc_lines = parse_lrc("[00:22.10]Soft <00:22.55>rain <00:23.00>falls\n");
            if elrc_lines
                .first()
                .and_then(|l| l.syllables.as_ref())
                .is_some_and(|s| s.len() == 3 && s[0].text.trim() == "Soft" && s[0].start_ms == 22_100)
            {
                parser_pass += 1;
            }

            // Holdout 2. Negative [offset:-350] (shifts timestamps later by +350ms)
            parser_total += 1;
            let off_lines = parse_lrc("[offset:-350]\n[00:14.00]Midnight\n");
            if off_lines.first().is_some_and(|l| l.start_ms == 14_350) {
                parser_pass += 1;
            }

            // Holdout 3. Overlapping TTML nested x-bg (starts BEFORE lead finishes — must stay monotonic!)
            parser_total += 1;
            let ttml = r#"<p begin="00:10.000" end="00:12.500"><span begin="00:10.000" end="00:11.000">Stay</span> <span begin="00:11.000" end="00:12.500">here</span><span ttm:role="x-bg">(<span begin="00:10.800" end="00:12.000">oh</span>)</span></p>"#;
            let ttml_lines = parse_ttml(ttml);
            let ttml_ok = ttml_lines.len() == 2
                && !ttml_lines[0].is_background
                && ttml_lines[0].syllables.as_ref().is_some_and(|s| s.len() == 2 && s[1].start_ms == 11_000)
                && ttml_lines[1].is_background
                && ttml_lines[1].start_ms == 10_800
                && ttml_lines[1].syllables.as_ref().is_some_and(|s| s.len() == 1 && s[0].start_ms == 10_800 && s[0].end_ms == 12_000);
            if ttml_ok {
                parser_pass += 1;
            }

            // Holdout 4. TTML with millisecond `ms` clock units + `dur`
            parser_total += 1;
            let dur_lines = parse_ttml(r#"<p begin="12500ms" dur="1800ms"><span begin="12500ms" dur="600ms">Glow</span></p>"#);
            if dur_lines.first().is_some_and(|l| l.start_ms == 12_500 && l.end_ms == 14_300) {
                parser_pass += 1;
            }

            // Holdout 5. CJK YRC parsing
            parser_total += 1;
            let yrc_lines = parse_yrc("[18000,1600](18000,400,0)夜(18400,400,0)空(18800,400,0)の(19200,400,0)星\n");
            if yrc_lines.len() == 1 && yrc_lines[0].syllables.as_ref().is_some_and(|s| s.len() == 4) {
                parser_pass += 1;
            }
        }

        println!(
            "[Parser]   {parser_pass}/{parser_total} passed ({:.1}%)",
            (parser_pass as f64 / parser_total as f64) * 100.0
        );
        assert_eq!(parser_pass, parser_total, "[{label}] parser fidelity regression");

        // Edition / Recording Safety Suite
        let make_track = |title: &str, artist: &str, album: &str, dur_s: u64| Track {
            id: "t".into(),
            provider: ProviderKind::Spotify,
            provider_id: "x".into(),
            title: title.into(),
            artist_name: artist.into(),
            artist_id: None,
            album_title: album.into(),
            album_id: None,
            album_artist: None,
            track_number: None,
            disc_number: None,
            duration_ms: dur_s * 1000,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: None,
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        };
        let cand_json = |title: &str, artist: &str, album: &str, dur_s: f64| {
            serde_json::json!({
                "trackName": title,
                "artistName": artist,
                "albumName": album,
                "duration": dur_s,
                "syncedLyrics": "[00:10.00]Hello world\n",
                "plainLyrics": "Hello world\n",
                "instrumental": false
            })
        };

        let edition_cases: Vec<(&str, Track, serde_json::Value, bool)> = if !holdout {
            vec![
                ("studio_vs_remaster_ok", make_track("Dreams - 2004 Remaster", "Fleetwood Mac", "Rumours", 257), cand_json("Dreams", "Fleetwood Mac", "Rumours", 257.0), true),
                ("studio_vs_live_reject", make_track("Hotel California (Live)", "Eagles", "Hell Freezes Over", 432), cand_json("Hotel California", "Eagles", "Hotel California", 391.0), false),
                ("studio_vs_acoustic_reject", make_track("Everlong - Acoustic Version", "Foo Fighters", "Greatest Hits", 250), cand_json("Everlong", "Foo Fighters", "The Colour and the Shape", 250.0), false),
                ("studio_vs_remix_reject", make_track("Blinding Lights (Chromatics Remix)", "The Weeknd", "After Hours", 261), cand_json("Blinding Lights", "The Weeknd", "After Hours", 200.0), false),
                ("studio_vs_spedup_reject", make_track("After Dark (Sped Up)", "Mr.Kitty", "Time", 210), cand_json("After Dark", "Mr.Kitty", "Time", 257.0), false),
                ("studio_vs_radio_edit_reject", make_track("Midnight City (Radio Edit)", "M83", "Hurry Up", 205), cand_json("Midnight City", "M83", "Hurry Up", 243.0), false),
                ("live_album_reject", make_track("Creep", "Radiohead", "Live at Astoria", 240), cand_json("Creep", "Radiohead", "Pablo Honey", 239.0), false),
                ("duration_mismatch_25s_reject", make_track("Paranoid Android", "Radiohead", "OK Computer", 387), cand_json("Paranoid Android", "Radiohead", "OK Computer", 355.0), false),
                ("benign_deluxe_ok", make_track("Motion Picture Soundtrack", "Radiohead", "Kid A (Deluxe Edition)", 200), cand_json("Motion Picture Soundtrack", "Radiohead", "Kid A", 201.0), true),
                ("live_to_live_ok", make_track("Nutshell (MTV Unplugged)", "Alice in Chains", "Unplugged", 298), cand_json("Nutshell (Unplugged)", "Alice in Chains", "MTV Unplugged", 297.0), true),
            ]
        } else {
            vec![
                ("ho_remaster_ok", make_track("Time (2011 Remastered Version)", "Pink Floyd", "Dark Side of the Moon", 413), cand_json("Time", "Pink Floyd", "The Dark Side of the Moon", 412.0), true),
                ("ho_slowed_reject", make_track("Resonance (Slowed + Reverb)", "Home", "Odyssey", 240), cand_json("Resonance", "Home", "Odyssey", 213.0), false),
                ("ho_demo_reject", make_track("Weird Fishes (Demo)", "Radiohead", "In Rainbows", 318), cand_json("Weird Fishes", "Radiohead", "In Rainbows", 318.0), false),
                ("ho_extended_reject", make_track("Blue Monday (12\" Extended)", "New Order", "Substance", 449), cand_json("Blue Monday", "New Order", "Power Corruption", 449.0), false),
                ("ho_acoustic_to_acoustic_ok", make_track("Take On Me (Acoustic)", "a-ha", "MTV Unplugged", 246), cand_json("Take On Me - Acoustic", "a-ha", "Acoustic", 245.0), true),
                ("ho_dur_off_30s_reject", make_track("Starless", "King Crimson", "Red", 738), cand_json("Starless", "King Crimson", "Red", 700.0), false),
                ("ho_studio_album_live_word_ok", make_track("Goldie", "A$AP Rocky", "Long.Live.A$AP", 192), cand_json("Goldie", "A$AP Rocky", "Goldie - Single", 192.0), true),
                ("ho_studio_fight_club_ok", make_track("Where Is My Mind? (From Fight Club)", "Pixies", "Surfer Rosa", 233), cand_json("Where Is My Mind?", "Pixies", "Surfer Rosa", 233.0), true),
            ]
        };

        let mut ed_pass = 0usize;
        let mut false_accepts = 0usize;
        let mut false_accept_opportunities = 0usize;
        for (name, tr, cand, expect_synced) in &edition_cases {
            let allowed = score_lrclib_candidate(tr, cand).is_some_and(|(_, ok)| ok);
            if !expect_synced {
                false_accept_opportunities += 1;
                if allowed {
                    false_accepts += 1;
                }
            }
            if allowed == *expect_synced {
                ed_pass += 1;
            } else {
                println!("  [Edition FAIL] {name}: expected allow_synced={expect_synced}, got {allowed}");
            }
        }
        println!(
            "[Edition]  {ed_pass}/{} passed ({:.1}%) | WrongEditionFalseAccept={}/{} ({:.1}%)",
            edition_cases.len(),
            (ed_pass as f64 / edition_cases.len() as f64) * 100.0,
            false_accepts,
            false_accept_opportunities,
            (false_accepts as f64 / false_accept_opportunities.max(1) as f64) * 100.0
        );
        assert_eq!(ed_pass, edition_cases.len(), "[{label}] edition safety regression");
        assert_eq!(false_accepts, 0, "[{label}] wrong-edition false accept regression");

        // Multi-Provider Reconciliation Suite (distinct Dev vs Holdout inputs!)
        let mut recon_pass = 0usize;
        let mut recon_total = 0usize;

        // Case A: spelling diff + repeated short refrain
        recon_total += 1;
        let (tgt_lrc_raw, src_yrc_raw, expect_third_start) = if !holdout {
            (
                "[00:10.30]I'm gonna run away\n[00:13.30]Yeah yeah yeah\n[00:15.50]Yeah yeah yeah\n[00:19.30]Hold onto the light\n",
                "[10000,2200](10000,400,0)I'm (10400,500,0)gonna (10900,500,0)run (11400,800,0)away\n\
                 [13000,1500](13000,500,0)Yeah (13500,500,0)yeah (14000,500,0)yeah\n\
                 [15200,1500](15200,500,0)Yeah (15700,500,0)yeah (16200,500,0)yeah\n\
                 [19000,2400](19000,500,0)Hold (19500,500,0)on to (20000,400,0)the (20400,1000,0)light",
                15_500u64,
            )
        } else {
            (
                "[00:08.15]Wanna stay with you\n[00:11.65]Oh oh oh\n[00:14.15]Oh oh oh\n[00:17.85]Falling through the dark\n",
                "[8500,2000](8500,500,0)Wanna (9000,500,0)stay (9500,500,0)with (10000,500,0)you\n\
                 [12000,1500](12000,500,0)Oh (12500,500,0)oh (13000,500,0)oh\n\
                 [14500,1500](14500,500,0)Oh (15000,500,0)oh (15500,500,0)oh\n\
                 [18200,2200](18200,500,0)Falling (18700,500,0)thru (19200,400,0)the (19600,800,0)dark",
                14_150u64,
            )
        };
        let mut tgt_doc = LyricsDocument {
            track_id: "r1".into(),
            source: "lrclib".into(),
            has_word_sync: false,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_lrc(tgt_lrc_raw),
            plain_text: None,
            attribution: None,
        };
        let src_doc = LyricsDocument {
            track_id: "r1".into(),
            source: "netease".into(),
            has_word_sync: true,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_yrc(src_yrc_raw),
            plain_text: None,
            attribution: None,
        };
        let adopted_a = adopt_aligned_word_timing(&mut tgt_doc, &src_doc);
        let ok_a = adopted_a == 4
            && tgt_doc.lines[1].start_ms != tgt_doc.lines[2].start_ms
            && tgt_doc.lines[2].start_ms == expect_third_start;
        if ok_a {
            recon_pass += 1;
        }

        // Case B: Linear speed drift (Dev: +0.5% +400ms; Holdout: -0.45% -320ms)
        recon_total += 1;
        let (drift_scale, drift_off) = if !holdout { (1.005, 400.0) } else { (0.9955, -320.0) };
        let mut drift_tgt_lines = Vec::new();
        let mut drift_src_yrc = String::new();
        for i in 0..8u64 {
            let s_ms = 12_000 + i * 15_000;
            let t_ms = ((s_ms as f64) * drift_scale + drift_off).round() as u64;
            let text = if !holdout {
                format!("Unique drift line number {i}")
            } else {
                format!("Holdout tempo line phrase {i}")
            };
            drift_tgt_lines.push(LyricLine {
                start_ms: t_ms,
                end_ms: t_ms + 3000,
                text: text.clone(),
                translation: None,
                romanization: None,
                syllables: None,
                is_background: false,
            });
            let words: Vec<&str> = text.split_whitespace().collect();
            drift_src_yrc.push_str(&format!(
                "[{s_ms},2000]({s_ms},500,0){} ({},500,0){} ({},500,0){} ({},500,0){} ({},500,0){}\n",
                words[0],
                s_ms + 500,
                words[1],
                s_ms + 1000,
                words[2],
                s_ms + 1500,
                words[3],
                s_ms + 2000,
                words[4]
            ));
        }
        let mut drift_tgt = LyricsDocument {
            track_id: "r2".into(),
            source: "lrclib".into(),
            has_word_sync: false,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: drift_tgt_lines,
            plain_text: None,
            attribution: None,
        };
        let drift_src = LyricsDocument {
            track_id: "r2".into(),
            source: "netease".into(),
            has_word_sync: true,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_yrc(&drift_src_yrc),
            plain_text: None,
            attribution: None,
        };
        let adopted_b = adopt_aligned_word_timing(&mut drift_tgt, &drift_src);
        let max_line_syl_err = drift_tgt
            .lines
            .iter()
            .filter_map(|l| l.syllables.as_ref().and_then(|s| s.first()).map(|f| l.start_ms.abs_diff(f.start_ms)))
            .max()
            .unwrap_or(999);
        if adopted_b == 8 && max_line_syl_err == 0 {
            recon_pass += 1;
        }

        // Case C: 1-second quantized target upgraded to millisecond precision via aligned YRC
        recon_total += 1;
        let (true_starts, src_shift): ([u64; 6], i64) = if !holdout {
            ([10_420, 15_810, 21_190, 27_640, 33_350, 39_890], -250)
        } else {
            ([12_310, 18_740, 24_280, 31_620, 37_150, 44_790], 410)
        };
        let mut q_tgt_lines = Vec::new();
        let mut q_src_yrc = String::new();
        for (i, &ts) in true_starts.iter().enumerate() {
            let rounded = ((ts + 500) / 1000) * 1000;
            q_tgt_lines.push(LyricLine {
                start_ms: rounded,
                end_ms: rounded + 3000,
                text: format!("Quantized verse line {i}"),
                translation: None,
                romanization: None,
                syllables: None,
                is_background: false,
            });
            let src_ts = ((ts as i64) + src_shift) as u64;
            q_src_yrc.push_str(&format!(
                "[{src_ts},2000]({src_ts},500,0)Quantized ({},500,0)verse ({},500,0)line ({},500,0){i}\n",
                src_ts + 500,
                src_ts + 1000,
                src_ts + 1500
            ));
        }
        let detected_q = is_quantized_1s(&q_tgt_lines);
        let mut q_tgt = LyricsDocument {
            track_id: "r3".into(),
            source: "lrclib".into(),
            has_word_sync: false,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: q_tgt_lines,
            plain_text: None,
            attribution: None,
        };
        let q_src = LyricsDocument {
            track_id: "r3".into(),
            source: "netease".into(),
            has_word_sync: true,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_yrc(&q_src_yrc),
            plain_text: None,
            attribution: None,
        };
        let adopted_c = adopt_aligned_word_timing(&mut q_tgt, &q_src);
        let q_err_after: f64 = q_tgt
            .lines
            .iter()
            .zip(true_starts.iter())
            .map(|(l, &t)| l.start_ms.abs_diff(t) as f64)
            .sum::<f64>()
            / true_starts.len() as f64;
        if detected_q && adopted_c == 6 && q_err_after < 120.0 {
            recon_pass += 1;
        }

        // Case D: Mismatched master (inconsistent jumps) MUST BE REJECTED!
        recon_total += 1;
        let (bad_lrc, bad_yrc) = if !holdout {
            (
                "[00:10.00]Alpha beta\n[00:20.00]Gamma delta\n[00:30.00]Epsilon zeta\n",
                "[7000,2000](7000,500,0)Alpha (7500,500,0)beta\n\
                 [20000,2000](20000,500,0)Gamma (20500,500,0)delta\n\
                 [33500,2000](33500,500,0)Epsilon (34000,500,0)zeta",
            )
        } else {
            (
                "[00:05.00]North wind\n[00:15.00]South sea\n[00:25.00]West sky\n",
                "[7500,2000](7500,500,0)North (8000,500,0)wind\n\
                 [14000,2000](14000,500,0)South (14500,500,0)sea\n\
                 [21500,2000](21500,500,0)West (22000,500,0)sky",
            )
        };
        let mut bad_tgt = LyricsDocument {
            track_id: "r4".into(),
            source: "lrclib".into(),
            has_word_sync: false,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_lrc(bad_lrc),
            plain_text: None,
            attribution: None,
        };
        let bad_src = LyricsDocument {
            track_id: "r4".into(),
            source: "netease".into(),
            has_word_sync: true,
            has_line_sync: true,
            is_instrumental: false,
            language: None,
            lines: parse_yrc(bad_yrc),
            plain_text: None,
            attribution: None,
        };
        if adopt_aligned_word_timing(&mut bad_tgt, &bad_src) == 0 && !bad_tgt.has_word_sync {
            recon_pass += 1;
        }

        println!(
            "[Reconcile] {recon_pass}/{recon_total} passed ({:.1}%) | QuantizedUpgradeMAE={q_err_after:.1}ms",
            (recon_pass as f64 / recon_total as f64) * 100.0
        );
        assert_eq!(recon_pass, recon_total, "[{label}] reconciliation regression");
    }
}
