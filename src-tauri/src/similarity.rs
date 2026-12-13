//! On-device acoustic similarity for the local library ("Sounds Like This" on Discover).
//!
//! Each local file is decoded once with Symphonia (a ~30 s window from the body of the track, not
//! the intro), reduced to a small feature vector (loudness and dynamics, spectral shape, band
//! balance, rhythm, pitch-class profile) and cached in `acoustic.db` next to `synapse.db`, keyed by
//! track id and invalidated by file mtime or a feature-version bump. Queries z-normalize against
//! the analyzed library and rank by a weighted distance. Nothing here touches the network or the
//! audio device.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use realfft::RealFftPlanner;
use rusqlite::{params, Connection};
use serde::Serialize;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tauri::State;

use crate::commands::AppState;
use crate::models::{ProviderKind, Track};

/// Bump when the feature extraction changes: every cached vector is recomputed.
const FEATURE_VERSION: i64 = 1;
const ANALYZE_SECONDS: f64 = 30.0;
/// Onset-envelope frame rate, independent of the file's sample rate.
const FRAMES_PER_SECOND: f64 = 86.0;
const SILENCE_DB: f32 = -60.0;

// Feature layout.
const F_RMS: usize = 0;
const F_RMS_STD: usize = 1;
const F_DYN_RANGE: usize = 2;
const F_CENTROID: usize = 3;
const F_CENTROID_STD: usize = 4;
const F_ROLLOFF: usize = 5;
const F_FLATNESS: usize = 6;
const F_ZCR: usize = 7;
const F_FLUX: usize = 8;
const F_TEMPO: usize = 9;
const F_PULSE: usize = 10;
const F_BANDS: usize = 11; // 8 bands: 11..19
const N_BANDS: usize = 8;
const F_TONAL: usize = 19;
const F_CHROMA: usize = 20; // 12 pitch classes: 20..32
pub const FEATURE_DIM: usize = 32;

const BAND_EDGES_HZ: [f32; N_BANDS + 1] = [20.0, 60.0, 150.0, 400.0, 1000.0, 2500.0, 5000.0, 10000.0, 20000.0];

/// Per-dimension spread used when the library is still too small to estimate its own.
const PRIOR_STD: [f32; F_CHROMA] = [
    6.0, 2.0, 6.0, // rms, rms std, dynamic range (dB)
    0.6, 0.35, 0.6, // centroid, centroid std, rolloff (octaves)
    0.08, 0.03, 0.15, // flatness, zcr, flux
    0.35, 0.12, // tempo (octaves), pulse clarity
    0.04, 0.06, 0.06, 0.06, 0.05, 0.04, 0.03, 0.02, // bands
    0.6, // tonalness
];

const WEIGHTS: [f32; F_CHROMA] = [
    0.6, 0.6, 0.7, // loudness & dynamics
    1.2, 0.6, 1.0, // brightness
    1.0, 0.6, 0.9, // texture & onset density
    1.4, 0.9, // rhythm
    0.6, 0.7, 0.7, 0.6, 0.6, 0.6, 0.5, 0.4, // band balance
    0.6, // tonalness
];
const CHROMA_WEIGHT: f32 = 1.0;

// ---------------------------------------------------------------------------------------------
// Feature extraction (pure)
// ---------------------------------------------------------------------------------------------

fn hann(n: usize) -> Vec<f32> {
    (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / n as f32).cos())
        .collect()
}

fn mean_std(v: &[f32]) -> (f32, f32) {
    if v.is_empty() {
        return (0.0, 0.0);
    }
    let m = v.iter().sum::<f32>() / v.len() as f32;
    let var = v.iter().map(|x| (x - m) * (x - m)).sum::<f32>() / v.len() as f32;
    (m, var.sqrt())
}

fn percentile(v: &[f32], p: f32) -> f32 {
    if v.is_empty() {
        return 0.0;
    }
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    s[((s.len() - 1) as f32 * p).round() as usize]
}

/// Tempo (BPM) and pulse clarity (0..1) from an onset envelope sampled at `fps`.
fn estimate_tempo(onset: &[f32], fps: f64) -> (f32, f32) {
    if onset.len() < (fps * 4.0) as usize {
        return (120.0, 0.0);
    }
    // Remove the slow trend (≈1 s moving mean) and half-wave rectify: only rises mark beats.
    let w = (fps as usize).max(1);
    let mut prefix = vec![0f64; onset.len() + 1];
    for (i, v) in onset.iter().enumerate() {
        prefix[i + 1] = prefix[i] + *v as f64;
    }
    let env: Vec<f32> = (0..onset.len())
        .map(|i| {
            let lo = i.saturating_sub(w / 2);
            let hi = (i + w / 2 + 1).min(onset.len());
            let local = (prefix[hi] - prefix[lo]) / (hi - lo) as f64;
            (onset[i] as f64 - local).max(0.0) as f32
        })
        .collect();
    let ac = |lag: usize| -> f32 { env.iter().zip(&env[lag..]).map(|(a, b)| a * b).sum::<f32>() / (env.len() - lag) as f32 };
    let zero = ac(0);
    if zero <= 1e-12 {
        return (120.0, 0.0);
    }
    let min_lag = (fps * 60.0 / 190.0).floor().max(1.0) as usize;
    let max_lag = ((fps * 60.0 / 60.0).ceil() as usize).min(env.len() / 2);
    if max_lag <= min_lag + 2 {
        return (120.0, 0.0);
    }
    let raw: Vec<f32> = (min_lag - 1..=max_lag + 1).map(ac).collect();
    let mut best = (0usize, f32::MIN);
    for lag in min_lag..=max_lag {
        let bpm = 60.0 * fps / lag as f64;
        // Mild perceptual prior toward ~120 BPM resolves octave ties without overruling the signal.
        let prior = (-0.5 * ((bpm / 120.0).log2() / 1.0).powi(2)).exp() as f32;
        let v = raw[lag - (min_lag - 1)] * (0.6 + 0.4 * prior);
        if v > best.1 {
            best = (lag, v);
        }
    }
    let lag = best.0;
    let (y0, y1, y2) = (
        raw[lag - 1 - (min_lag - 1)],
        raw[lag - (min_lag - 1)],
        raw[lag + 1 - (min_lag - 1)],
    );
    let denom = y0 - 2.0 * y1 + y2;
    let shift = if denom.abs() > 1e-12 { (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5) } else { 0.0 };
    let bpm = (60.0 * fps / (lag as f64 + shift as f64)) as f32;
    (bpm, (y1 / zero).clamp(0.0, 1.0))
}

/// Feature vector from mono samples. `None` when there's too little non-silent audio.
pub fn features_from_samples(samples: &[f32], sample_rate: u32) -> Option<Vec<f32>> {
    let sr = sample_rate as f32;
    if sample_rate < 8_000 || samples.len() < sample_rate as usize * 3 {
        return None;
    }
    let frame = if sample_rate > 50_000 { 4096 } else { 2048 };
    let hop = ((sample_rate as f64 / FRAMES_PER_SECOND).round() as usize).max(64);
    let fps = sample_rate as f64 / hop as f64;
    let window = hann(frame);
    let mut planner = RealFftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(frame);
    let mut input = fft.make_input_vec();
    let mut spectrum = fft.make_output_vec();
    let bins = spectrum.len();
    let bin_hz = sr / frame as f32;

    let band_of: Vec<Option<usize>> = (0..bins)
        .map(|k| {
            let f = k as f32 * bin_hz;
            (0..N_BANDS).find(|&b| f >= BAND_EDGES_HZ[b] && f < BAND_EDGES_HZ[b + 1])
        })
        .collect();
    let chroma_of: Vec<Option<usize>> = (0..bins)
        .map(|k| {
            let f = k as f32 * bin_hz;
            if !(80.0..=5000.0).contains(&f) {
                return None;
            }
            let midi = 69.0 + 12.0 * (f / 440.0).log2();
            Some((midi.round() as i64).rem_euclid(12) as usize)
        })
        .collect();

    let mut rms_db = Vec::new();
    let mut centroids = Vec::new();
    let mut rolloffs = Vec::new();
    let mut flatness = Vec::new();
    let mut zcrs = Vec::new();
    let mut fluxes = Vec::new();
    let mut onset = Vec::new();
    let mut bands = [0f64; N_BANDS];
    let mut chroma = [0f64; 12];
    let mut prev_mag: Vec<f32> = vec![0.0; bins];
    let mut mag = vec![0f32; bins];

    let mut start = 0;
    while start + frame <= samples.len() {
        let chunk = &samples[start..start + frame];
        start += hop;

        let energy = chunk.iter().map(|x| x * x).sum::<f32>() / frame as f32;
        let db = 10.0 * (energy + 1e-12).log10();
        for (i, x) in chunk.iter().enumerate() {
            input[i] = x * window[i];
        }
        if fft.process(&mut input, &mut spectrum).is_err() {
            return None;
        }
        let mut total = 0f32;
        for (k, c) in spectrum.iter().enumerate() {
            mag[k] = c.norm();
            total += mag[k];
        }
        // Onset strength: positive change of the log-compressed spectrum.
        let mut flux = 0f32;
        for k in 1..bins {
            let a = (1.0 + 100.0 * mag[k]).ln();
            let b = (1.0 + 100.0 * prev_mag[k]).ln();
            flux += (a - b).max(0.0);
        }
        prev_mag.copy_from_slice(&mag);
        let flux = flux / bins as f32;
        onset.push(flux);

        if db < SILENCE_DB || total <= 1e-9 {
            continue;
        }
        rms_db.push(db);
        fluxes.push(flux);

        let mut weighted = 0f32;
        let mut log_sum = 0f64;
        let mut lin_sum = 0f64;
        let mut frame_chroma = [0f64; 12];
        for k in 1..bins {
            let m = mag[k];
            weighted += m * k as f32 * bin_hz;
            let p = (m as f64) * (m as f64) + 1e-12;
            log_sum += p.ln();
            lin_sum += p;
            if let Some(b) = band_of[k] {
                bands[b] += p;
            }
            if let Some(c) = chroma_of[k] {
                frame_chroma[c] += m as f64;
            }
        }
        let centroid = (weighted / total).max(20.0);
        centroids.push(centroid.log2());
        let n = (bins - 1) as f64;
        flatness.push(((log_sum / n).exp() / (lin_sum / n)) as f32);
        let target = total * 0.85;
        let mut acc = 0f32;
        let mut roll = bins - 1;
        for (k, m) in mag.iter().enumerate() {
            acc += m;
            if acc >= target {
                roll = k;
                break;
            }
        }
        rolloffs.push(((roll as f32 * bin_hz).max(20.0)).log2());
        let crossings = chunk.windows(2).filter(|w| (w[0] >= 0.0) != (w[1] >= 0.0)).count();
        zcrs.push(crossings as f32 / frame as f32);
        let cs: f64 = frame_chroma.iter().sum();
        if cs > 0.0 {
            for c in 0..12 {
                chroma[c] += frame_chroma[c] / cs;
            }
        }
    }

    if rms_db.len() < (fps * 2.0) as usize {
        return None;
    }
    let mut out = vec![0f32; FEATURE_DIM];
    let (rms_m, rms_s) = mean_std(&rms_db);
    out[F_RMS] = rms_m;
    out[F_RMS_STD] = rms_s;
    out[F_DYN_RANGE] = percentile(&rms_db, 0.95) - percentile(&rms_db, 0.10);
    let (c_m, c_s) = mean_std(&centroids);
    out[F_CENTROID] = c_m;
    out[F_CENTROID_STD] = c_s;
    out[F_ROLLOFF] = mean_std(&rolloffs).0;
    out[F_FLATNESS] = mean_std(&flatness).0;
    out[F_ZCR] = mean_std(&zcrs).0;
    out[F_FLUX] = mean_std(&fluxes).0;
    let (bpm, clarity) = estimate_tempo(&onset, fps);
    out[F_TEMPO] = bpm.max(1.0).log2();
    out[F_PULSE] = clarity;
    let band_total: f64 = bands.iter().sum::<f64>().max(1e-12);
    for b in 0..N_BANDS {
        out[F_BANDS + b] = (bands[b] / band_total) as f32;
    }
    let chroma_total: f64 = chroma.iter().sum::<f64>().max(1e-12);
    let mut cmax = 0f32;
    for c in 0..12 {
        let v = (chroma[c] / chroma_total) as f32;
        out[F_CHROMA + c] = v;
        cmax = cmax.max(v);
    }
    out[F_TONAL] = cmax * 12.0 - 1.0; // 0 for a flat profile
    Some(out)
}

/// Decode a window from the body of a file to mono and extract its features.
pub fn analyze_file(path: &Path) -> Result<Vec<f32>, String> {
    let file = File::open(path).map_err(|e| format!("open: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("probe: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("no audio track")?;
    let track_id = track.id;
    let sample_rate = track.codec_params.sample_rate.ok_or("unknown sample rate")?;
    let total_secs = track.codec_params.n_frames.map(|n| n as f64 / sample_rate as f64);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("codec: {e}"))?;

    // Skip intros: start a third of the way in when the track is long enough.
    if let Some(total) = total_secs {
        if total > ANALYZE_SECONDS * 1.5 + 10.0 {
            let start = (total * 0.33).min(total - ANALYZE_SECONDS - 2.0).max(0.0);
            let secs = start.floor();
            let seek = format.seek(
                SeekMode::Coarse,
                SeekTo::Time { time: Time::new(secs as u64, start - secs), track_id: Some(track_id) },
            );
            if seek.is_ok() {
                decoder.reset();
            }
        }
    }

    let want = (ANALYZE_SECONDS * sample_rate as f64) as usize;
    let mut mono: Vec<f32> = Vec::with_capacity(want);
    let mut buf: Option<SampleBuffer<f32>> = None;
    while mono.len() < want {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break, // end of stream or unreadable tail: use what we have
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        let needed = decoded.capacity() as u64;
        if buf.as_ref().map_or(true, |b| (b.capacity() as u64) < needed * channels as u64) {
            buf = Some(SampleBuffer::<f32>::new(needed, spec));
        }
        let sb = buf.as_mut().expect("sample buffer");
        sb.copy_interleaved_ref(decoded);
        for frame in sb.samples().chunks(channels) {
            mono.push(frame.iter().sum::<f32>() / channels as f32);
        }
    }
    features_from_samples(&mono, sample_rate).ok_or_else(|| "not enough audio".to_string())
}

// ---------------------------------------------------------------------------------------------
// Ranking (pure)
// ---------------------------------------------------------------------------------------------

/// Per-dimension spread of the analyzed library, shrunk toward `PRIOR_STD` while it's small.
pub fn library_spread(vectors: &[&[f32]]) -> [f32; F_CHROMA] {
    let n = vectors.len() as f32;
    let k = 8.0f32;
    let mut out = PRIOR_STD;
    for d in 0..F_CHROMA {
        let vals: Vec<f32> = vectors.iter().map(|v| v[d]).collect();
        let s = if vals.len() >= 2 { mean_std(&vals).1 } else { PRIOR_STD[d] };
        let blended = ((n * s * s + k * PRIOR_STD[d] * PRIOR_STD[d]) / (n + k)).sqrt();
        out[d] = blended.max(PRIOR_STD[d] * 0.25).max(1e-4);
    }
    out
}

/// Tempo difference in octaves, treating half/double time as close (with a small penalty).
fn tempo_gap(a: f32, b: f32) -> f32 {
    let d = a - b;
    d.abs().min((d - 1.0).abs() + 0.12).min((d + 1.0).abs() + 0.12)
}

fn chroma_cosine(a: &[f32], b: &[f32]) -> f32 {
    let (mut dot, mut na, mut nb) = (0f32, 0f32, 0f32);
    for c in 0..12 {
        dot += a[F_CHROMA + c] * b[F_CHROMA + c];
        na += a[F_CHROMA + c].powi(2);
        nb += b[F_CHROMA + c].powi(2);
    }
    if na <= 0.0 || nb <= 0.0 {
        0.0
    } else {
        dot / (na.sqrt() * nb.sqrt())
    }
}

/// Per-dimension standardized gaps (index-aligned with the feature layout, chroma excluded).
fn z_gaps(a: &[f32], b: &[f32], spread: &[f32; F_CHROMA]) -> [f32; F_CHROMA] {
    let mut z = [0f32; F_CHROMA];
    for d in 0..F_CHROMA {
        let gap = if d == F_TEMPO { tempo_gap(a[d], b[d]) } else { (a[d] - b[d]).abs() };
        z[d] = gap / spread[d];
    }
    z
}

/// Similarity in 0..1 (1 = identical).
pub fn similarity(a: &[f32], b: &[f32], spread: &[f32; F_CHROMA]) -> f32 {
    let z = z_gaps(a, b, spread);
    let mut num = 0f32;
    let mut den = 0f32;
    for d in 0..F_CHROMA {
        num += WEIGHTS[d] * z[d].min(6.0).powi(2);
        den += WEIGHTS[d];
    }
    // A pitch-class profile mismatch counts like a ~2-sigma gap at worst.
    num += CHROMA_WEIGHT * (1.0 - chroma_cosine(a, b)).clamp(0.0, 1.0) * 16.0;
    den += CHROMA_WEIGHT;
    (-(num / den) / 2.0).exp()
}

/// Up to three plain-language reasons two tracks sound alike.
pub fn shared_traits(a: &[f32], b: &[f32], spread: &[f32; F_CHROMA]) -> Vec<String> {
    let z = z_gaps(a, b, spread);
    let bpm = 2f32.powf(b[F_TEMPO]).round();
    let mut c: Vec<(f32, String)> = Vec::new();
    if a[F_PULSE] > 0.15 && b[F_PULSE] > 0.15 {
        c.push((z[F_TEMPO], format!("~{bpm} bpm")));
    }
    c.push(((z[F_CENTROID] + z[F_ROLLOFF]) / 2.0, if b[F_CENTROID] > 11.0 { "bright".into() } else { "warm tone".into() }));
    let low = (z[F_BANDS] + z[F_BANDS + 1] + z[F_BANDS + 2]) / 3.0;
    c.push((low, "same low end".into()));
    c.push(((z[F_FLATNESS] + z[F_ZCR]) / 2.0, if b[F_FLATNESS] > 0.25 { "noisy texture".into() } else { "similar texture".into() }));
    c.push(((z[F_RMS_STD] + z[F_DYN_RANGE]) / 2.0, if b[F_DYN_RANGE] > 14.0 { "wide dynamics".into() } else { "dense, even level".into() }));
    if chroma_cosine(a, b) > 0.97 && b[F_TONAL] > 0.4 {
        c.push((0.2, "shared key center".into()));
    }
    c.push((z[F_FLUX], if b[F_FLUX] > 0.08 { "busy attack".into() } else { "gentle attack".into() }));
    c.retain(|(z, _)| *z < 0.6);
    c.sort_by(|x, y| x.0.partial_cmp(&y.0).unwrap_or(std::cmp::Ordering::Equal));
    c.into_iter().take(3).map(|(_, s)| s).collect()
}

// ---------------------------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------------------------

struct FeatureStore {
    conn: Mutex<Connection>,
}

struct CachedRow {
    mtime: i64,
    version: i64,
    /// Empty when the file couldn't be analyzed (cached so it isn't retried every time).
    features: Vec<f32>,
}

impl FeatureStore {
    fn open(path: &Path) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("open acoustic db: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS acoustic_features (
                 track_id TEXT PRIMARY KEY,
                 file_path TEXT NOT NULL,
                 mtime INTEGER NOT NULL,
                 version INTEGER NOT NULL,
                 features BLOB NOT NULL,
                 analyzed_at INTEGER NOT NULL
             );",
        )
        .map_err(|e| format!("migrate acoustic db: {e}"))?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    fn all(&self) -> HashMap<String, CachedRow> {
        let mut out = HashMap::new();
        let Ok(conn) = self.conn.lock() else { return out };
        let Ok(mut stmt) = conn.prepare("SELECT track_id, mtime, version, features FROM acoustic_features") else {
            return out;
        };
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, Vec<u8>>(3)?))
        });
        if let Ok(rows) = rows {
            for (id, mtime, version, blob) in rows.flatten() {
                out.insert(id, CachedRow { mtime, version, features: decode_blob(&blob) });
            }
        }
        out
    }

    fn put(&self, track_id: &str, path: &str, mtime: i64, features: &[f32]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO acoustic_features (track_id, file_path, mtime, version, features, analyzed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(track_id) DO UPDATE SET file_path=excluded.file_path, mtime=excluded.mtime,
                version=excluded.version, features=excluded.features, analyzed_at=excluded.analyzed_at",
            params![track_id, path, mtime, FEATURE_VERSION, encode_blob(features), chrono::Utc::now().timestamp()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn encode_blob(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

fn decode_blob(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

static STORE: OnceLock<FeatureStore> = OnceLock::new();

fn store(data_dir: &Path) -> Result<&'static FeatureStore, String> {
    if let Some(s) = STORE.get() {
        return Ok(s);
    }
    let opened = FeatureStore::open(&data_dir.join("acoustic.db"))?;
    let _ = STORE.set(opened);
    Ok(STORE.get().expect("acoustic store"))
}

fn file_mtime(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_secs() as i64)
}

fn local_path(track: &Track) -> Option<PathBuf> {
    if track.provider != ProviderKind::Local {
        return None;
    }
    let p = PathBuf::from(track.stream_uri.as_deref()?);
    p.is_file().then_some(p)
}

/// A cached vector is fresh when it was made by this feature version from this file revision.
fn is_fresh(row: Option<&CachedRow>, mtime: i64) -> bool {
    row.is_some_and(|r| r.version == FEATURE_VERSION && r.mtime == mtime)
}

/// Analyze one track and cache the result (failures cached as empty so they aren't retried).
fn analyze_and_store(store: &FeatureStore, track: &Track, path: &Path, mtime: i64) -> Option<Vec<f32>> {
    let features = match analyze_file(path) {
        Ok(f) => f,
        Err(e) => {
            tracing::debug!("acoustic: skipped {}: {e}", path.display());
            Vec::new()
        }
    };
    if let Err(e) = store.put(&track.id, &path.to_string_lossy(), mtime, &features) {
        tracing::warn!("acoustic: cache write failed: {e}");
    }
    (features.len() == FEATURE_DIM).then_some(features)
}

// ---------------------------------------------------------------------------------------------
// Background indexing
// ---------------------------------------------------------------------------------------------

static INDEX_RUNNING: AtomicBool = AtomicBool::new(false);
static INDEX_DONE: AtomicUsize = AtomicUsize::new(0);
static INDEX_TOTAL: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcousticIndexStatus {
    pub analyzed: usize,
    pub total: usize,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcousticMatch {
    pub track: Track,
    pub score: f32,
    pub traits: Vec<String>,
}

fn status() -> AcousticIndexStatus {
    AcousticIndexStatus {
        analyzed: INDEX_DONE.load(Ordering::Relaxed),
        total: INDEX_TOTAL.load(Ordering::Relaxed),
        running: INDEX_RUNNING.load(Ordering::Relaxed),
    }
}

/// Fingerprint every local file that has no fresh vector, on one low-key background thread.
/// Idempotent: a second call while it runs just reports progress.
fn start_indexing(tracks: Vec<Track>, data_dir: PathBuf) -> AcousticIndexStatus {
    let Ok(store) = store(&data_dir) else { return status() };
    let cached = store.all();
    let mut fresh = 0usize;
    let mut todo: Vec<(Track, PathBuf, i64)> = Vec::new();
    for t in tracks {
        let Some(path) = local_path(&t) else { continue };
        let Some(mtime) = file_mtime(&path) else { continue };
        if is_fresh(cached.get(&t.id), mtime) {
            fresh += 1;
        } else {
            todo.push((t, path, mtime));
        }
    }
    if INDEX_RUNNING.load(Ordering::Acquire) {
        return status();
    }
    INDEX_DONE.store(fresh, Ordering::Relaxed);
    INDEX_TOTAL.store(fresh + todo.len(), Ordering::Relaxed);
    if todo.is_empty() || INDEX_RUNNING.swap(true, Ordering::AcqRel) {
        return status();
    }
    let spawned = std::thread::Builder::new().name("synapse-acoustic-index".into()).spawn(move || {
        for (track, path, mtime) in todo {
            let _ = analyze_and_store(store, &track, &path, mtime);
            INDEX_DONE.fetch_add(1, Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(15)); // leave the CPU to playback
        }
        INDEX_RUNNING.store(false, Ordering::Release);
    });
    if spawned.is_err() {
        INDEX_RUNNING.store(false, Ordering::Release);
    }
    status()
}

fn norm_key(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Rank local tracks by acoustic closeness to `seed_id`. Analyzes the seed on demand.
fn similar_blocking(tracks: Vec<Track>, data_dir: &Path, seed_id: &str, limit: usize) -> Result<Vec<AcousticMatch>, String> {
    let store = store(data_dir)?;
    let seed = tracks.iter().find(|t| t.id == seed_id).ok_or("seed is not in the local library")?;
    let seed_path = local_path(seed).ok_or("seed file is missing")?;
    let seed_mtime = file_mtime(&seed_path).unwrap_or(0);
    let mut cached = store.all();
    let seed_vec = match cached.get(seed_id) {
        Some(r) if is_fresh(Some(r), seed_mtime) && r.features.len() == FEATURE_DIM => r.features.clone(),
        Some(r) if is_fresh(Some(r), seed_mtime) => return Ok(Vec::new()), // known-unanalyzable
        _ => match analyze_and_store(store, seed, &seed_path, seed_mtime) {
            Some(v) => {
                cached = store.all();
                v
            }
            None => return Ok(Vec::new()),
        },
    };
    Ok(rank_similar(seed, &seed_vec, &tracks, &cached, limit))
}

fn rank_similar(
    seed: &Track,
    seed_vec: &[f32],
    tracks: &[Track],
    cached: &HashMap<String, CachedRow>,
    limit: usize,
) -> Vec<AcousticMatch> {
    // Vectors may be stale by mtime here; fine for ranking, the indexer refreshes them.
    let library: Vec<(&Track, &[f32])> = tracks
        .iter()
        .filter_map(|t| {
            let row = cached.get(&t.id)?;
            (row.version == FEATURE_VERSION && row.features.len() == FEATURE_DIM).then_some((t, row.features.as_slice()))
        })
        .collect();
    let spread = library_spread(&library.iter().map(|(_, v)| *v).collect::<Vec<_>>());
    let seed_key = (norm_key(&seed.title), norm_key(&seed.artist_name));
    let mut scored: Vec<(f32, &Track, &[f32])> = library
        .iter()
        .filter(|(t, _)| t.id != seed.id && (norm_key(&t.title), norm_key(&t.artist_name)) != seed_key)
        .map(|(t, v)| (similarity(seed_vec, v, &spread), *t, *v))
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    // Variety: at most two from any one album, and no duplicate recordings.
    let mut per_album: HashMap<String, usize> = HashMap::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut out = Vec::new();
    for (score, t, v) in scored {
        if out.len() >= limit {
            break;
        }
        let album = t.album_id.clone().unwrap_or_else(|| norm_key(&t.album_title));
        let n = per_album.entry(album).or_default();
        if *n >= 2 || !seen.insert((norm_key(&t.title), norm_key(&t.artist_name))) {
            continue;
        }
        *n += 1;
        out.push(AcousticMatch { track: t.clone(), score, traits: shared_traits(seed_vec, v, &spread) });
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// Local tracks that sound like `track_id`, best first. Also tops up the background index.
#[tauri::command]
pub async fn acoustic_similar_tracks(
    state: State<'_, Arc<AppState>>,
    track_id: String,
    limit: Option<usize>,
) -> Result<Vec<AcousticMatch>, String> {
    let db = state.db.clone();
    let limit = limit.unwrap_or(12).clamp(1, 50);
    tokio::task::spawn_blocking(move || {
        let tracks = db.get_local_tracks();
        let data_dir = db.data_dir.clone();
        let result = similar_blocking(tracks.clone(), &data_dir, &track_id, limit);
        start_indexing(tracks, data_dir);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Start (or report) fingerprinting of every local file without a fresh cached vector.
#[tauri::command]
pub async fn acoustic_index_library(state: State<'_, Arc<AppState>>) -> Result<AcousticIndexStatus, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || start_indexing(db.get_local_tracks(), db.data_dir.clone()))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: u32 = 22_050;

    fn noise(seed: &mut u32) -> f32 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 17;
        *seed ^= *seed << 5;
        (*seed as f32 / u32::MAX as f32) * 2.0 - 1.0
    }

    fn tone(freq: f32, secs: f32) -> Vec<f32> {
        (0..(SR as f32 * secs) as usize)
            .map(|i| 0.4 * (2.0 * std::f32::consts::PI * freq * i as f32 / SR as f32).sin())
            .collect()
    }

    fn clicks(bpm: f32, secs: f32) -> Vec<f32> {
        let mut s = 7u32;
        let period = (SR as f32 * 60.0 / bpm) as usize;
        (0..(SR as f32 * secs) as usize)
            .map(|i| {
                let phase = i % period;
                let env = if phase < 400 { 1.0 - phase as f32 / 400.0 } else { 0.0 };
                0.02 * noise(&mut s) + 0.8 * env * noise(&mut s)
            })
            .collect()
    }

    #[test]
    fn detects_tempo_of_a_click_track() {
        for bpm in [90.0f32, 120.0, 140.0] {
            let f = features_from_samples(&clicks(bpm, 20.0), SR).expect("features");
            let got = 2f32.powf(f[F_TEMPO]);
            assert!((got - bpm).abs() < 4.0, "expected ~{bpm}, got {got}");
            assert!(f[F_PULSE] > 0.2, "clear pulse expected, got {}", f[F_PULSE]);
        }
    }

    #[test]
    fn tone_is_brighter_and_more_tonal_than_its_octave_below_and_noise_is_flat() {
        let low = features_from_samples(&tone(220.0, 8.0), SR).unwrap();
        let high = features_from_samples(&tone(1760.0, 8.0), SR).unwrap();
        let mut s = 3u32;
        let n: Vec<f32> = (0..SR as usize * 8).map(|_| 0.3 * noise(&mut s)).collect();
        let noise_f = features_from_samples(&n, SR).unwrap();
        assert!(high[F_CENTROID] > low[F_CENTROID]);
        assert!(noise_f[F_FLATNESS] > 5.0 * low[F_FLATNESS]);
        assert!(low[F_TONAL] > noise_f[F_TONAL] + 1.0);
        // 220 Hz is an A: the A pitch class (index 9) dominates.
        let a = &low[F_CHROMA..F_CHROMA + 12];
        let max_idx = a.iter().enumerate().max_by(|x, y| x.1.partial_cmp(y.1).unwrap()).unwrap().0;
        assert_eq!(max_idx, 9);
    }

    #[test]
    fn ranks_like_with_like() {
        let mut s = 11u32;
        let a1 = features_from_samples(&tone(440.0, 8.0), SR).unwrap();
        let a2 = features_from_samples(&tone(445.0, 8.0), SR).unwrap();
        let n: Vec<f32> = (0..SR as usize * 8).map(|_| 0.3 * noise(&mut s)).collect();
        let nz = features_from_samples(&n, SR).unwrap();
        let c = features_from_samples(&clicks(128.0, 8.0), SR).unwrap();
        let lib: Vec<&[f32]> = vec![&a1, &a2, &nz, &c];
        let spread = library_spread(&lib);
        let close = similarity(&a1, &a2, &spread);
        assert!(close > similarity(&a1, &nz, &spread));
        assert!(close > similarity(&a1, &c, &spread));
        assert!((similarity(&a1, &a1, &spread) - 1.0).abs() < 1e-5);
        assert!(close > 0.0 && close <= 1.0);
    }

    #[test]
    fn half_time_counts_as_close_tempo() {
        let t = |bpm: f32| bpm.log2();
        assert!(tempo_gap(t(140.0), t(70.0)) < 0.15);
        assert!(tempo_gap(t(140.0), t(100.0)) > 0.4);
    }

    #[test]
    fn rejects_too_little_audio() {
        assert!(features_from_samples(&tone(440.0, 1.0), SR).is_none());
        assert!(features_from_samples(&vec![0.0; SR as usize * 10], SR).is_none(), "silence");
    }

    fn write_wav(path: &Path, samples: &[f32]) {
        let data: Vec<u8> = samples
            .iter()
            .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
            .collect();
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&1u16.to_le_bytes()); // mono
        out.extend_from_slice(&SR.to_le_bytes());
        out.extend_from_slice(&(SR * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&data);
        std::fs::write(path, out).unwrap();
    }

    #[test]
    fn decodes_a_file_and_round_trips_the_cache() {
        let dir = std::env::temp_dir().join(format!("synapse-acoustic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        write_wav(&wav, &tone(330.0, 6.0));
        let from_file = analyze_file(&wav).expect("analyze wav");
        let direct = features_from_samples(&tone(330.0, 6.0), SR).unwrap();
        assert_eq!(from_file.len(), FEATURE_DIM);
        assert!((from_file[F_CENTROID] - direct[F_CENTROID]).abs() < 0.05);

        let st = FeatureStore::open(&dir.join("acoustic.db")).unwrap();
        st.put("local:t1", "x", 42, &from_file).unwrap();
        st.put("local:bad", "y", 7, &[]).unwrap();
        let all = st.all();
        assert_eq!(all["local:t1"].features, from_file);
        assert!(is_fresh(all.get("local:t1"), 42));
        assert!(!is_fresh(all.get("local:t1"), 43), "file changed");
        assert!(all["local:bad"].features.is_empty());
        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
