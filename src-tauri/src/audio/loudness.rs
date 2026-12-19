//! Loudness normalization for the local decoder.
//!
//! Gain comes, in order of preference, from ReplayGain tags (album or track per mode),
//! then from our own ITU-R BS.1770-4 measurement (K-weighted, gated integrated loudness),
//! cached in the KV store. A track with neither starts at 0 dB while a background worker
//! measures it, and the gain glides in when the measurement lands (~1-2 s for most files).
//!
//! Album mode for local files measures every sibling file of the album (same folder and
//! album tag) so the album gain is a true combined-loudness value. For streamed tracks
//! the album value combines the album tracks measured so far (at least two).

use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

use lofty::file::TaggedFileExt;
use lofty::tag::{Accessor, ItemKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tracing::{debug, warn};

use super::settings::{live, NormalizationMode, NormalizationSettings, NormalizationStatus};

const HIST_MIN_LUFS: f32 = -70.0;
const HIST_STEP: f32 = 0.1;
const HIST_BINS: usize = 760; // -70 .. +6 LUFS
const RG_REFERENCE_LUFS: f32 = -18.0;
const KV_TRACK_PREFIX: &str = "loudness_v1:";
const KV_ALBUM_PREFIX: &str = "loudness_album_v1:";
const AUDIO_EXTS: &[&str] = &["flac", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "wav", "aiff", "aif", "alac"];
const MAX_ALBUM_SIBLINGS: usize = 60;

// ---------------------------------------------------------------------------
// BS.1770 meter
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 3],
    z: [[f64; 2]; 2],
}

impl Biquad {
    #[inline]
    fn tick(&mut self, ch: usize, x: f64) -> f64 {
        let y = self.b[0] * x + self.z[ch][0];
        self.z[ch][0] = self.b[1] * x - self.a[1] * y + self.z[ch][1];
        self.z[ch][1] = self.b[2] * x - self.a[2] * y;
        y
    }
}

/// K-weighting pre-filter + RLB high-pass, designed for any sample rate (libebur128 method).
fn k_weighting(sr: u32) -> [Biquad; 2] {
    let fs = sr as f64;
    let pi = std::f64::consts::PI;
    let (f0, g, q) = (1681.974_450_955_533, 3.999_843_853_973_347, 0.707_175_236_955_419_6);
    let k = (pi * f0 / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.499_666_774_154_541_6);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        a: [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
        z: [[0.0; 2]; 2],
    };
    let (f0, q) = (38.135_470_876_024_44, 0.500_327_037_323_877_3);
    let k = (pi * f0 / fs).tan();
    let d = 1.0 + k / q + k * k;
    let hp = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [1.0, 2.0 * (k * k - 1.0) / d, (1.0 - k / q + k * k) / d],
        z: [[0.0; 2]; 2],
    };
    [shelf, hp]
}

/// Streams stereo PCM into 400 ms gating blocks (100 ms hop) and a 0.1 LU histogram.
pub struct LoudnessMeter {
    sr: u32,
    filters: [Biquad; 2],
    sub_len: usize,
    sub_pos: usize,
    sub_acc: f64,
    subs: [f64; 4],
    subs_filled: usize,
    hist: Vec<u32>,
    peak: f32,
}

impl LoudnessMeter {
    pub fn new(sr: u32) -> Self {
        let sr = sr.max(8_000);
        Self {
            sr,
            filters: k_weighting(sr),
            sub_len: (sr / 10) as usize,
            sub_pos: 0,
            sub_acc: 0.0,
            subs: [0.0; 4],
            subs_filled: 0,
            hist: vec![0; HIST_BINS],
            peak: 0.0,
        }
    }

    pub fn sample_rate(&self) -> u32 {
        self.sr
    }

    pub fn push(&mut self, stereo: &[f32]) {
        for fr in stereo.chunks_exact(2) {
            self.peak = self.peak.max(fr[0].abs()).max(fr[1].abs());
            let mut e = 0.0;
            for ch in 0..2 {
                let mut x = fr[ch] as f64;
                for f in &mut self.filters {
                    x = f.tick(ch, x);
                }
                e += x * x;
            }
            self.sub_acc += e;
            self.sub_pos += 1;
            if self.sub_pos == self.sub_len {
                self.subs.rotate_left(1);
                self.subs[3] = self.sub_acc / self.sub_len as f64;
                self.sub_acc = 0.0;
                self.sub_pos = 0;
                self.subs_filled = (self.subs_filled + 1).min(4);
                if self.subs_filled == 4 {
                    let z = self.subs.iter().sum::<f64>() / 4.0;
                    let l = -0.691 + 10.0 * z.max(1e-20).log10();
                    if l as f32 > HIST_MIN_LUFS {
                        let bin = ((l as f32 - HIST_MIN_LUFS) / HIST_STEP) as usize;
                        self.hist[bin.min(HIST_BINS - 1)] += 1;
                    }
                }
            }
        }
    }

    pub fn finish(&self) -> TrackLoudness {
        TrackLoudness {
            hist: self
                .hist
                .iter()
                .enumerate()
                .filter(|(_, c)| **c > 0)
                .map(|(i, c)| (i as u16, *c))
                .collect(),
            peak: self.peak,
        }
    }
}

/// Measured loudness of one track: the sparse block histogram and the sample peak.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct TrackLoudness {
    pub hist: Vec<(u16, u32)>,
    pub peak: f32,
}

fn bin_energy(bin: u16) -> f64 {
    let l = HIST_MIN_LUFS + (bin as f32 + 0.5) * HIST_STEP;
    10f64.powf((l as f64 + 0.691) / 10.0)
}

/// Gated integrated loudness (absolute -70 LUFS, relative -10 LU) over histograms.
pub fn integrated_lufs<'a>(hists: impl IntoIterator<Item = &'a [(u16, u32)]> + Clone) -> Option<f32> {
    let (mut e, mut n) = (0.0f64, 0u64);
    for h in hists.clone() {
        for &(b, c) in h {
            e += bin_energy(b) * c as f64;
            n += c as u64;
        }
    }
    if n == 0 {
        return None;
    }
    let rel_gate = -0.691 + 10.0 * (e / n as f64).log10() - 10.0;
    let (mut e2, mut n2) = (0.0f64, 0u64);
    for h in hists {
        for &(b, c) in h {
            let l = (HIST_MIN_LUFS + (b as f32 + 0.5) * HIST_STEP) as f64;
            if l > rel_gate {
                e2 += bin_energy(b) * c as f64;
                n2 += c as u64;
            }
        }
    }
    (n2 > 0).then(|| (-0.691 + 10.0 * (e2 / n2 as f64).log10()) as f32)
}

impl TrackLoudness {
    pub fn lufs(&self) -> Option<f32> {
        integrated_lufs([self.hist.as_slice()])
    }
}

// ---------------------------------------------------------------------------
// Decoding for analysis
// ---------------------------------------------------------------------------

pub fn analyze_source(source: Box<dyn MediaSource>, hint: Hint) -> Result<TrackLoudness, String> {
    let mss = MediaSourceStream::new(source, Default::default());
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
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
    let mut meter: Option<LoudnessMeter> = None;
    let mut sbuf: Option<SampleBuffer<f32>> = None;
    let mut stereo = Vec::new();
    loop {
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
            Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => continue,
            Err(e) => return Err(format!("decode: {e}")),
        };
        let spec = *decoded.spec();
        let ch = spec.channels.count().max(1);
        if sbuf.as_ref().is_none_or(|b| b.capacity() < decoded.capacity() * ch) {
            sbuf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let b = sbuf.as_mut().unwrap();
        b.copy_interleaved_ref(decoded);
        stereo.clear();
        for f in b.samples().chunks_exact(ch) {
            let (l, r) = if ch == 1 { (f[0], f[0]) } else { (f[0], f[1]) };
            stereo.push(l);
            stereo.push(r);
        }
        meter.get_or_insert_with(|| LoudnessMeter::new(spec.rate)).push(&stereo);
    }
    let m = meter.ok_or("no audio decoded")?;
    let out = m.finish();
    if out.hist.is_empty() {
        // Silence or < 400 ms: nothing to normalize against.
        return Err("no gated audio".into());
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReplayGainTags {
    pub track_gain: Option<f32>,
    pub track_peak: Option<f32>,
    pub album_gain: Option<f32>,
    pub album_peak: Option<f32>,
}

/// "-6.54 dB", "+1.2", "−3,5 dB" -> dB
pub fn parse_gain(s: &str) -> Option<f32> {
    let t = s.trim().replace('\u{2212}', "-").replace(',', ".");
    let num: String = t
        .trim_end_matches(|c: char| c.is_alphabetic() || c.is_whitespace())
        .trim()
        .to_string();
    num.parse::<f32>().ok().filter(|v| v.is_finite() && v.abs() < 60.0)
}

pub fn parse_peak(s: &str) -> Option<f32> {
    s.trim().replace(',', ".").parse::<f32>().ok().filter(|v| v.is_finite() && *v > 0.0 && *v < 16.0)
}

struct FileTags {
    rg: ReplayGainTags,
    album: Option<String>,
    album_artist: Option<String>,
}

fn read_file_tags(tagged: &lofty::file::TaggedFile) -> FileTags {
    let mut rg = ReplayGainTags::default();
    let mut album = None;
    let mut album_artist = None;
    for tag in tagged.tags() {
        rg.track_gain = rg.track_gain.or_else(|| tag.get_string(&ItemKey::ReplayGainTrackGain).and_then(parse_gain));
        rg.album_gain = rg.album_gain.or_else(|| tag.get_string(&ItemKey::ReplayGainAlbumGain).and_then(parse_gain));
        rg.track_peak = rg.track_peak.or_else(|| tag.get_string(&ItemKey::ReplayGainTrackPeak).and_then(parse_peak));
        rg.album_peak = rg.album_peak.or_else(|| tag.get_string(&ItemKey::ReplayGainAlbumPeak).and_then(parse_peak));
        album = album.or_else(|| tag.album().map(|s| s.to_string()));
        album_artist = album_artist.or_else(|| {
            tag.get_string(&ItemKey::AlbumArtist)
                .map(|s| s.to_string())
                .or_else(|| tag.artist().map(|s| s.to_string()))
        });
    }
    FileTags { rg, album, album_artist }
}

fn tags_for_path(path: &Path) -> Option<FileTags> {
    lofty::read_from_path(path).ok().map(|t| read_file_tags(&t))
}

fn tags_for_bytes(bytes: &[u8]) -> Option<FileTags> {
    lofty::probe::Probe::new(Cursor::new(bytes))
        .guess_file_type()
        .ok()?
        .read()
        .ok()
        .map(|t| read_file_tags(&t))
}

// ---------------------------------------------------------------------------
// Gain decisions
// ---------------------------------------------------------------------------

pub fn gain_for(lufs: f32, peak: Option<f32>, s: &NormalizationSettings) -> f32 {
    let mut g = s.target_lufs - lufs;
    if s.prevent_clipping {
        if let Some(p) = peak.filter(|p| *p > 0.0) {
            g = g.min(-20.0 * p.log10() - 0.1);
        }
    }
    g.clamp(-24.0, 12.0)
}

/// ReplayGain values are relative to -18 LUFS; shift them to the chosen target.
fn rg_gain(gain: f32, peak: Option<f32>, s: &NormalizationSettings) -> f32 {
    gain_for(RG_REFERENCE_LUFS - gain, peak, s)
}

#[derive(Debug, Clone, Default)]
pub struct Inputs {
    pub tags: ReplayGainTags,
    pub track: Option<TrackLoudness>,
    /// Combined album measurement and how many tracks it covers.
    pub album: Option<(f32, f32, u32)>,
}

/// Picks the gain for `mode`, or `None` if a measurement is still needed.
pub fn decide(inputs: &Inputs, s: &NormalizationSettings) -> Option<NormalizationStatus> {
    let st = |gain_db: f32, source: &str, lufs: Option<f32>, n: Option<u32>| NormalizationStatus {
        gain_db,
        source: source.into(),
        loudness_lufs: lufs,
        album_tracks_measured: n,
    };
    let t = &inputs.tags;
    if s.mode == NormalizationMode::Album {
        if let Some(g) = t.album_gain {
            return Some(st(rg_gain(g, t.album_peak.or(t.track_peak), s), "replaygain-album", Some(RG_REFERENCE_LUFS - g), None));
        }
        if let Some((lufs, peak, n)) = inputs.album {
            return Some(st(gain_for(lufs, Some(peak), s), "measured-album", Some(lufs), Some(n)));
        }
    }
    if let Some(g) = t.track_gain {
        return Some(st(rg_gain(g, t.track_peak, s), "replaygain-track", Some(RG_REFERENCE_LUFS - g), None));
    }
    if let Some(tl) = &inputs.track {
        if let Some(lufs) = tl.lufs() {
            return Some(st(gain_for(lufs, Some(tl.peak), s), "measured-track", Some(lufs), None));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Cache (KV store) and album records
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct AlbumRecord {
    /// Expected member count (local folders); 0 = unknown (streams).
    expected: u32,
    members: Vec<String>,
}

fn hash_key(parts: &[&[u8]]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update((p.len() as u64).to_le_bytes());
        h.update(p);
    }
    hex::encode(&h.finalize()[..16])
}

fn kv_get<T: for<'de> Deserialize<'de>>(key: &str) -> Option<T> {
    let raw = live().db()?.get_kv(key)?;
    serde_json::from_str(&raw).ok()
}

fn kv_set<T: Serialize>(key: &str, v: &T) {
    if let (Some(db), Ok(raw)) = (live().db(), serde_json::to_string(v)) {
        if let Err(e) = db.set_kv(key, &raw) {
            warn!("loudness cache write failed: {e}");
        }
    }
}

fn mem_cache() -> &'static Mutex<HashMap<String, TrackLoudness>> {
    static C: OnceLock<Mutex<HashMap<String, TrackLoudness>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn cached_track(key: &str) -> Option<TrackLoudness> {
    if let Some(v) = mem_cache().lock().ok().and_then(|m| m.get(key).cloned()) {
        return Some(v);
    }
    let v: TrackLoudness = kv_get(&format!("{KV_TRACK_PREFIX}{key}"))?;
    if let Ok(mut m) = mem_cache().lock() {
        if m.len() > 512 {
            m.clear();
        }
        m.insert(key.to_string(), v.clone());
    }
    Some(v)
}

fn store_track(key: &str, v: &TrackLoudness) {
    kv_set(&format!("{KV_TRACK_PREFIX}{key}"), v);
    if let Ok(mut m) = mem_cache().lock() {
        if m.len() >= 512 {
            m.clear();
        }
        m.insert(key.to_string(), v.clone());
    }
}

fn add_album_members(album_key: &str, track_keys: &[String], expected: Option<u32>) {
    let k = format!("{KV_ALBUM_PREFIX}{album_key}");
    let mut rec: AlbumRecord = kv_get(&k).unwrap_or_default();
    if let Some(e) = expected {
        rec.expected = e;
    }
    for track_key in track_keys {
        if !rec.members.iter().any(|m| m == track_key) {
            rec.members.push(track_key.clone());
            if rec.members.len() > 200 {
                rec.members.remove(0);
            }
        }
    }
    kv_set(&k, &rec);
}

fn album_measurement(album_key: &str, min_members: u32) -> Option<(f32, f32, u32)> {
    let rec: AlbumRecord = kv_get(&format!("{KV_ALBUM_PREFIX}{album_key}"))?;
    let tracks: Vec<TrackLoudness> = rec.members.iter().filter_map(|k| cached_track(k)).collect();
    let n = tracks.len() as u32;
    let need = if rec.expected > 0 { rec.expected } else { min_members };
    if n == 0 || n < need {
        return None;
    }
    let lufs = integrated_lufs(tracks.iter().map(|t| t.hist.as_slice()))?;
    let peak = tracks.iter().fold(0f32, |m, t| m.max(t.peak));
    Some((lufs, peak, n))
}

fn add_album_member(album_key: &str, track_key: &str, expected: Option<u32>) {
    let k = format!("{KV_ALBUM_PREFIX}{album_key}");
    let mut rec: AlbumRecord = kv_get(&k).unwrap_or_default();
    if let Some(e) = expected {
        rec.expected = e;
    }
    if !rec.members.iter().any(|m| m == track_key) {
        rec.members.push(track_key.to_string());
        if rec.members.len() > 200 {
            rec.members.remove(0);
        }
    }
    kv_set(&k, &rec);
}

// ---------------------------------------------------------------------------
// Background analysis worker
// ---------------------------------------------------------------------------

enum Job {
    File { path: PathBuf, key: String },
    Bytes { bytes: Arc<Vec<u8>>, hint_ext: Option<String>, key: String },
    /// Deferred off-thread album sibling discovery so track start never blocks on up to 120 file reads.
    DiscoverAlbum { path: PathBuf, album: String, album_key: String, self_key: String },
}

struct Request {
    job: Job,
    /// Apply the result to this local-track token when it lands.
    apply_to: Option<(u64, Inputs, Option<String>)>,
}

fn worker() -> &'static Mutex<mpsc::Sender<Request>> {
    static W: OnceLock<Mutex<mpsc::Sender<Request>>> = OnceLock::new();
    W.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Request>();
        let _ = thread::Builder::new()
            .name("synapse-loudness".into())
            .spawn(move || {
                while let Ok(req) = rx.recv() {
                    run_job(req);
                }
            });
        Mutex::new(tx)
    })
}

fn enqueue(req: Request) {
    if let Ok(tx) = worker().lock() {
        let _ = tx.send(req);
    }
}

fn run_job(req: Request) {
    if let Job::DiscoverAlbum { path, album, album_key, self_key } = req.job {
        let siblings = album_siblings(&path, &album);
        let expected = siblings.len().max(1) as u32;
        let mut member_keys = Vec::with_capacity(siblings.len() + 1);
        let mut to_measure = Vec::with_capacity(siblings.len());
        for sib in siblings {
            let sk = file_key(&sib);
            member_keys.push(sk.clone());
            if sib != path {
                to_measure.push((sib, sk));
            }
        }
        member_keys.push(self_key);
        add_album_members(&album_key, &member_keys, Some(expected));
        for (sib, sk) in to_measure {
            if cached_track(&sk).is_none() {
                enqueue(Request { job: Job::File { path: sib, key: sk }, apply_to: None });
            }
        }
        return;
    }

    // If a streamed track was already skipped before its worker job began, release its Arc<Vec<u8>>
    // immediately instead of burning CPU decoding a superseded buffer.
    if let (Job::Bytes { .. }, Some((token, _, _))) = (&req.job, &req.apply_to) {
        if *token != live().current_track_token() {
            return;
        }
    }

    let key = match &req.job {
        Job::File { key, .. } | Job::Bytes { key, .. } => key.clone(),
        Job::DiscoverAlbum { .. } => unreachable!(),
    };
    let measured = cached_track(&key).map(Ok).unwrap_or_else(|| {
        let res = match &req.job {
            Job::File { path, .. } => {
                let mut hint = Hint::new();
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    hint.with_extension(&ext.to_ascii_lowercase());
                }
                std::fs::File::open(path)
                    .map_err(|e| e.to_string())
                    .and_then(|f| analyze_source(Box::new(f), hint))
            }
            Job::Bytes { bytes, hint_ext, .. } => {
                let mut hint = Hint::new();
                if let Some(ext) = hint_ext {
                    hint.with_extension(ext);
                }
                analyze_source(Box::new(Cursor::new(SharedBytes(Arc::clone(bytes)))), hint)
            }
            Job::DiscoverAlbum { .. } => unreachable!(),
        };
        if let Ok(v) = &res {
            store_track(&key, v);
        }
        res
    });
    let Some((token, mut inputs, album_key)) = req.apply_to else {
        return;
    };
    match measured {
        Ok(v) => {
            inputs.track = Some(v);
            let settings = live().settings().normalization;
            if let Some(ak) = &album_key {
                inputs.album = album_measurement(ak, 2);
            }
            if let Some(st) = decide(&inputs, &settings) {
                if live().set_track_gain(token, st, settings.mode != NormalizationMode::Off) {
                    emit_status();
                }
            }
        }
        Err(e) => {
            debug!("loudness analysis skipped: {e}");
            let st = NormalizationStatus { gain_db: 0.0, source: "none".into(), ..Default::default() };
            live().set_track_gain(token, st, false);
            emit_status();
        }
    }
}

/// Lets a `Cursor` read an `Arc<Vec<u8>>` without copying the stream.
struct SharedBytes(Arc<Vec<u8>>);
impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

fn emit_status() {
    if let Some(app) = live().app() {
        use tauri::Emitter;
        let _ = app.emit("synapse://audio-normalization", live().normalization_status());
    }
}

// ---------------------------------------------------------------------------
// Entry points called when a local-decoder track starts
// ---------------------------------------------------------------------------

/// Album identity for a streamed track, given by the caller before `play_bytes`.
#[derive(Debug, Clone, Default)]
pub struct StreamTrackHint {
    pub track_key: Option<String>,
    pub album_key: Option<String>,
}

fn pending_hint() -> &'static Mutex<Option<StreamTrackHint>> {
    static H: OnceLock<Mutex<Option<StreamTrackHint>>> = OnceLock::new();
    H.get_or_init(Default::default)
}

pub fn set_stream_hint(hint: StreamTrackHint) {
    if let Ok(mut h) = pending_hint().lock() {
        *h = Some(hint);
    }
}

pub fn take_stream_hint() -> Option<StreamTrackHint> {
    pending_hint().lock().ok().and_then(|mut h| h.take())
}

fn primed() -> &'static Mutex<HashMap<u64, String>> {
    static P: OnceLock<Mutex<HashMap<u64, String>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

/// Remembers which file a gapless prime token refers to.
pub fn note_primed(token: u64, path: &str) {
    if let Ok(mut m) = primed().lock() {
        if m.len() > 16 {
            m.clear();
        }
        m.insert(token, path.to_string());
    }
}

pub fn take_primed(token: u64) -> Option<String> {
    primed().lock().ok()?.remove(&token)
}

fn album_siblings(path: &Path, album: &str) -> Vec<PathBuf> {
    let Some(dir) = path.parent() else { return vec![] };
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut out: Vec<PathBuf> = rd
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        })
        .take(MAX_ALBUM_SIBLINGS * 2)
        .filter(|p| {
            tags_for_path(p)
                .and_then(|t| t.album)
                .is_some_and(|a| a.trim().eq_ignore_ascii_case(album.trim()))
        })
        .collect();
    out.sort();
    out.truncate(MAX_ALBUM_SIBLINGS);
    out
}

fn file_key(path: &Path) -> String {
    let meta = std::fs::metadata(path).ok();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!(
        "lf:{}",
        hash_key(&[path.to_string_lossy().as_bytes(), &size.to_le_bytes(), &mtime.to_le_bytes()])
    )
}

fn begin(settings: &NormalizationSettings) -> u64 {
    let token = live().begin_track();
    if settings.mode == NormalizationMode::Off {
        live().set_track_gain(token, NormalizationStatus { source: "none".into(), ..Default::default() }, false);
    }
    token
}

fn apply_now_or_measure(token: u64, inputs: Inputs, settings: &NormalizationSettings, job: Job, album_key: Option<String>) {
    if let Some(st) = decide(&inputs, settings) {
        live().set_track_gain(token, st, true);
        emit_status();
        // Still measure in the background so album records fill in for later tracks.
        if inputs.track.is_none() && settings.mode == NormalizationMode::Album && album_key.is_some() {
            enqueue(Request { job, apply_to: None });
        }
        return;
    }
    // Play at unity until the measurement lands; the chain glides to the new gain.
    live().set_track_gain(
        token,
        NormalizationStatus { gain_db: 0.0, source: "pending".into(), ..Default::default() },
        false,
    );
    emit_status();
    enqueue(Request { job, apply_to: Some((token, inputs, album_key)) });
}

/// Sets the normalization gain for a local file that is about to play.
pub fn prepare_local_file(path: &str) {
    let settings = live().settings().normalization;
    let token = begin(&settings);
    if settings.mode == NormalizationMode::Off {
        return;
    }
    let path = PathBuf::from(path);
    let key = file_key(&path);
    let tags = tags_for_path(&path);
    let rg = tags.as_ref().map(|t| t.rg.clone()).unwrap_or_default();
    let mut album_key = None;
    let mut deferred_discover: Option<(PathBuf, String, String, String)> = None;
    if settings.mode == NormalizationMode::Album && rg.album_gain.is_none() {
        if let Some(album) = tags.as_ref().and_then(|t| t.album.clone()).filter(|a| !a.trim().is_empty()) {
            let dir = path.parent().map(|d| d.to_string_lossy().to_lowercase()).unwrap_or_default();
            let artist = tags.as_ref().and_then(|t| t.album_artist.clone()).unwrap_or_default();
            let ak = format!(
                "dir:{}",
                hash_key(&[dir.as_bytes(), album.trim().to_lowercase().as_bytes(), artist.to_lowercase().as_bytes()])
            );
            // Defer sibling discovery to the background worker AFTER queuing the active track
            // so playback starts immediately without scanning up to 120 files on the caller thread.
            let rec: Option<AlbumRecord> = kv_get(&format!("{KV_ALBUM_PREFIX}{ak}"));
            if rec.as_ref().is_none_or(|r| r.expected == 0 || (r.members.len() as u32) < r.expected) {
                deferred_discover = Some((path.clone(), album, ak.clone(), key.clone()));
            }
            album_key = Some(ak);
        }
    }
    let inputs = Inputs {
        tags: rg,
        track: cached_track(&key),
        album: album_key.as_deref().and_then(|ak| album_measurement(ak, 1)),
    };
    apply_now_or_measure(token, inputs, &settings, Job::File { path, key }, album_key);
    if let Some((path, album, album_key, self_key)) = deferred_discover {
        enqueue(Request {
            job: Job::DiscoverAlbum { path, album, album_key, self_key },
            apply_to: None,
        });
    }
}

/// Sets the normalization gain for an in-memory stream that is about to play.
pub fn prepare_stream(bytes: Arc<Vec<u8>>, ext: Option<&str>, hint: &StreamTrackHint) {
    let settings = live().settings().normalization;
    let token = begin(&settings);
    if settings.mode == NormalizationMode::Off {
        return;
    }
    let key = match &hint.track_key {
        Some(k) => format!("tk:{}", hash_key(&[k.as_bytes()])),
        None => {
            let head = &bytes[..bytes.len().min(256 * 1024)];
            format!("bh:{}", hash_key(&[head, &(bytes.len() as u64).to_le_bytes()]))
        }
    };
    let rg = tags_for_bytes(&bytes).map(|t| t.rg).unwrap_or_default();
    let album_key = hint
        .album_key
        .as_ref()
        .filter(|_| settings.mode == NormalizationMode::Album)
        .map(|a| format!("ak:{}", hash_key(&[a.as_bytes()])));
    if let Some(ak) = &album_key {
        add_album_member(ak, &key, None);
    }
    let inputs = Inputs {
        tags: rg,
        track: cached_track(&key),
        album: album_key.as_deref().and_then(|ak| album_measurement(ak, 2)),
    };
    let job = Job::Bytes { bytes, hint_ext: ext.map(str::to_string), key };
    apply_now_or_measure(token, inputs, &settings, job, album_key);
}

/// Called when the decoder plays something we don't normalize (or stops).
pub fn clear() {
    let token = live().begin_track();
    live().set_track_gain(token, NormalizationStatus { source: "none".into(), ..Default::default() }, false);
}

/// Distinct-member album summary for diagnostics.
pub fn album_summary(album_key: &str) -> BTreeMap<String, u32> {
    let rec: AlbumRecord = kv_get(&format!("{KV_ALBUM_PREFIX}{album_key}")).unwrap_or_default();
    BTreeMap::from([("expected".into(), rec.expected), ("members".into(), rec.members.len() as u32)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(sr: u32, hz: f32, secs: f32, dbfs: f32) -> Vec<f32> {
        let a = 10f32.powf(dbfs / 20.0);
        (0..(sr as f32 * secs) as usize)
            .flat_map(|i| {
                let s = (2.0 * std::f32::consts::PI * hz * i as f32 / sr as f32).sin() * a;
                [s, s]
            })
            .collect()
    }

    #[test]
    fn ebu_reference_tone_measures_minus_23() {
        // EBU Tech 3341 case 1: stereo 1 kHz at -23 dBFS reads -23.0 LUFS.
        for sr in [44_100, 48_000, 96_000] {
            let mut m = LoudnessMeter::new(sr);
            m.push(&tone(sr, 1000.0, 20.0, -23.0));
            let l = m.finish().lufs().unwrap();
            assert!((l + 23.0).abs() < 0.1, "{sr}: {l}");
        }
    }

    #[test]
    fn relative_gate_ignores_quiet_passages() {
        // EBU case 3-ish: -36 dBFS then -23 dBFS then -36: the quiet parts fall under the gate.
        let sr = 48_000;
        let mut m = LoudnessMeter::new(sr);
        m.push(&tone(sr, 1000.0, 10.0, -36.0));
        m.push(&tone(sr, 1000.0, 60.0, -23.0));
        m.push(&tone(sr, 1000.0, 10.0, -36.0));
        let l = m.finish().lufs().unwrap();
        assert!((l + 23.0).abs() < 0.15, "{l}");
        let mut silent = LoudnessMeter::new(sr);
        silent.push(&vec![0.0; sr as usize * 4]);
        assert!(silent.finish().lufs().is_none());
    }

    #[test]
    fn album_loudness_combines_tracks_by_energy() {
        let sr = 48_000;
        let mut loud = LoudnessMeter::new(sr);
        loud.push(&tone(sr, 1000.0, 10.0, -14.0));
        let mut quiet = LoudnessMeter::new(sr);
        quiet.push(&tone(sr, 1000.0, 10.0, -20.0));
        let (a, b) = (loud.finish(), quiet.finish());
        let album = integrated_lufs([a.hist.as_slice(), b.hist.as_slice()]).unwrap();
        // Energy mean of -14 and -20 LUFS ≈ -16.0 LUFS, between the two but nearer the loud one.
        assert!((album + 16.03).abs() < 0.15, "{album}");
    }

    #[test]
    fn parses_replaygain_strings() {
        assert_eq!(parse_gain("-6.54 dB"), Some(-6.54));
        assert_eq!(parse_gain("+1.20 dB"), Some(1.2));
        assert_eq!(parse_gain("\u{2212}3,5 dB"), Some(-3.5));
        assert_eq!(parse_gain("loud"), None);
        assert_eq!(parse_peak("0.988"), Some(0.988));
        assert_eq!(parse_peak("-1"), None);
    }

    #[test]
    fn decision_prefers_album_tags_in_album_mode_and_limits_peaks() {
        let mut s = NormalizationSettings { mode: NormalizationMode::Album, target_lufs: -18.0, prevent_clipping: true };
        let inputs = Inputs {
            tags: ReplayGainTags { track_gain: Some(-8.0), track_peak: Some(1.0), album_gain: Some(-6.0), album_peak: Some(0.5) },
            ..Default::default()
        };
        let d = decide(&inputs, &s).unwrap();
        assert_eq!(d.source, "replaygain-album");
        assert!((d.gain_db + 6.0).abs() < 1e-4);
        s.mode = NormalizationMode::Track;
        let d = decide(&inputs, &s).unwrap();
        assert_eq!(d.source, "replaygain-track");
        assert!((d.gain_db + 8.0).abs() < 1e-4);
        // A quiet master with a hot peak is held back to avoid clipping.
        let quiet = Inputs {
            tags: ReplayGainTags { track_gain: Some(6.0), track_peak: Some(0.9), ..Default::default() },
            ..Default::default()
        };
        let d = decide(&quiet, &s).unwrap();
        assert!(d.gain_db < 1.0 && d.gain_db > 0.7, "{}", d.gain_db);
        s.prevent_clipping = false;
        assert!((decide(&quiet, &s).unwrap().gain_db - 6.0).abs() < 1e-4);
        // A different target shifts tag gains.
        s.target_lufs = -14.0;
        assert!((decide(&quiet, &s).unwrap().gain_db - 10.0).abs() < 1e-4);
    }

    #[test]
    fn album_mode_falls_back_to_measured_album_then_track() {
        let s = NormalizationSettings { mode: NormalizationMode::Album, ..Default::default() };
        let mut m = LoudnessMeter::new(48_000);
        m.push(&tone(48_000, 1000.0, 5.0, -10.0));
        let mut inputs = Inputs { track: Some(m.finish()), ..Default::default() };
        assert_eq!(decide(&inputs, &s).unwrap().source, "measured-track");
        inputs.album = Some((-12.0, 0.5, 9));
        let d = decide(&inputs, &s).unwrap();
        assert_eq!(d.source, "measured-album");
        assert!((d.gain_db + 6.0).abs() < 1e-4);
        assert_eq!(d.album_tracks_measured, Some(9));
        assert!(decide(&Inputs::default(), &s).is_none(), "needs measurement");
    }

    #[test]
    fn analyzes_a_real_wav_stream() {
        // 16-bit stereo WAV of a -20 dBFS 1 kHz tone -> -20 LUFS.
        let sr = 44_100u32;
        let pcm = tone(sr, 1000.0, 3.0, -20.0);
        let mut wav = Vec::new();
        let data_len = (pcm.len() * 2) as u32;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&sr.to_le_bytes());
        wav.extend_from_slice(&(sr * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for s in &pcm {
            wav.extend_from_slice(&((s * 32767.0) as i16).to_le_bytes());
        }
        let mut hint = Hint::new();
        hint.with_extension("wav");
        let t = analyze_source(Box::new(Cursor::new(wav)), hint).unwrap();
        assert!((t.lufs().unwrap() + 20.0).abs() < 0.15);
        assert!((t.peak - 0.1).abs() < 0.002);
    }
}
