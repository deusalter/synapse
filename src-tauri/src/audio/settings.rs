//! Audio engine settings: the persisted model, validation, and the process-wide live state
//! that the real-time output paths (local decoder and the Spotify sink) read.
//!
//! Real-time code never takes a blocking lock here: EQ parameters are copied out with
//! `try_lock` when their generation counter moves, everything else is atomics.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use serde::{Deserialize, Serialize};

use crate::db::Database;

/// KV key the settings are stored under (JSON).
pub const KV_AUDIO_SETTINGS: &str = "audio_engine_settings_v1";
pub const MAX_EQ_BANDS: usize = 10;
pub const MAX_EQ_PROFILES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ResamplerQuality {
    /// Linear interpolation, the old behaviour. Cheapest, audible aliasing on bright material.
    Fast,
    /// 32-tap Kaiser-windowed sinc.
    Balanced,
    /// 64-tap Kaiser-windowed sinc, ~-90 dB stopband.
    #[default]
    High,
}

impl ResamplerQuality {
    pub fn as_u8(self) -> u8 {
        match self {
            Self::Fast => 0,
            Self::Balanced => 1,
            Self::High => 2,
        }
    }
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Fast,
            1 => Self::Balanced,
            _ => Self::High,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum NormalizationMode {
    #[default]
    Off,
    /// Every track at the same loudness.
    Track,
    /// One gain per album so quiet and loud songs on the same album keep their difference.
    Album,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NormalizationSettings {
    pub mode: NormalizationMode,
    /// Loudness target in LUFS. ReplayGain 2 reference is -18.
    pub target_lufs: f32,
    /// Lower the gain so the track's measured peak never clips.
    pub prevent_clipping: bool,
}

impl Default for NormalizationSettings {
    fn default() -> Self {
        Self {
            mode: NormalizationMode::Off,
            target_lufs: -18.0,
            prevent_clipping: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum EqFilterKind {
    #[default]
    Peaking,
    LowShelf,
    HighShelf,
    LowPass,
    HighPass,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqBand {
    pub kind: EqFilterKind,
    pub freq_hz: f32,
    pub gain_db: f32,
    pub q: f32,
    pub enabled: bool,
}

impl Default for EqBand {
    fn default() -> Self {
        Self {
            kind: EqFilterKind::Peaking,
            freq_hz: 1000.0,
            gain_db: 0.0,
            q: 1.0,
            enabled: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqSettings {
    pub enabled: bool,
    pub preamp_db: f32,
    pub bands: Vec<EqBand>,
}

impl Default for EqSettings {
    fn default() -> Self {
        let bands = [
            (EqFilterKind::LowShelf, 105.0, 0.7),
            (EqFilterKind::Peaking, 250.0, 1.0),
            (EqFilterKind::Peaking, 1000.0, 1.0),
            (EqFilterKind::Peaking, 3000.0, 1.0),
            (EqFilterKind::HighShelf, 8000.0, 0.7),
        ]
        .into_iter()
        .map(|(kind, freq_hz, q)| EqBand {
            kind,
            freq_hz,
            gain_db: 0.0,
            q,
            enabled: true,
        })
        .collect();
        Self {
            enabled: false,
            preamp_db: 0.0,
            bands,
        }
    }
}

/// A saved EQ curve, optionally bound to an output device so it switches in automatically.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqProfile {
    pub name: String,
    pub preamp_db: f32,
    pub bands: Vec<EqBand>,
    /// Output device name (as listed by `audio_list_output_devices`).
    pub device: Option<String>,
}

impl Default for EqProfile {
    fn default() -> Self {
        Self {
            name: String::new(),
            preamp_db: 0.0,
            bands: Vec::new(),
            device: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioSettings {
    /// `None` follows the Windows default output, switching with it.
    pub output_device: Option<String>,
    /// Pause when the device playing goes away (e.g. Bluetooth headphones disconnect).
    pub pause_on_device_loss: bool,
    /// Try WASAPI exclusive mode; falls back to shared mode when the device refuses.
    pub exclusive_mode: bool,
    pub resampler: ResamplerQuality,
    pub normalization: NormalizationSettings,
    pub eq: EqSettings,
    pub eq_profiles: Vec<EqProfile>,
    /// Name of the profile the current EQ curve was loaded from, if any.
    pub active_profile: Option<String>,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            output_device: None,
            pause_on_device_loss: true,
            exclusive_mode: false,
            resampler: ResamplerQuality::High,
            normalization: NormalizationSettings::default(),
            eq: EqSettings::default(),
            eq_profiles: Vec::new(),
            active_profile: None,
        }
    }
}

fn finite_or(v: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

fn sanitize_band(b: &mut EqBand) {
    b.freq_hz = finite_or(b.freq_hz, 1000.0).clamp(20.0, 20_000.0);
    b.gain_db = finite_or(b.gain_db, 0.0).clamp(-24.0, 24.0);
    b.q = finite_or(b.q, 1.0).clamp(0.1, 18.0);
}

fn sanitize_bands(bands: &mut Vec<EqBand>) {
    bands.truncate(MAX_EQ_BANDS);
    bands.iter_mut().for_each(sanitize_band);
}

impl AudioSettings {
    /// Clamps every value into a range the engine can play safely.
    pub fn sanitized(mut self) -> Self {
        self.output_device = self
            .output_device
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        self.normalization.target_lufs =
            finite_or(self.normalization.target_lufs, -18.0).clamp(-30.0, -6.0);
        self.eq.preamp_db = finite_or(self.eq.preamp_db, 0.0).clamp(-24.0, 12.0);
        sanitize_bands(&mut self.eq.bands);
        let mut seen = std::collections::HashSet::new();
        self.eq_profiles.retain_mut(|p| {
            p.name = p.name.trim().chars().take(60).collect();
            p.preamp_db = finite_or(p.preamp_db, 0.0).clamp(-24.0, 12.0);
            sanitize_bands(&mut p.bands);
            p.device = p.device.take().map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
            !p.name.is_empty() && seen.insert(p.name.to_lowercase())
        });
        self.eq_profiles.truncate(MAX_EQ_PROFILES);
        if let Some(active) = &self.active_profile {
            if !self.eq_profiles.iter().any(|p| &p.name == active) {
                self.active_profile = None;
            }
        }
        self
    }

    /// The profile bound to `device`, if any.
    pub fn profile_for_device(&self, device: &str) -> Option<&EqProfile> {
        self.eq_profiles
            .iter()
            .find(|p| p.device.as_deref().is_some_and(|d| d.eq_ignore_ascii_case(device)))
    }

    /// Loads `profile`'s curve into the live EQ (and turns the EQ on).
    pub fn apply_profile(&mut self, name: &str) -> bool {
        let Some(p) = self.eq_profiles.iter().find(|p| p.name == name).cloned() else {
            return false;
        };
        self.eq.preamp_db = p.preamp_db;
        self.eq.bands = p.bands;
        self.eq.enabled = true;
        self.active_profile = Some(p.name);
        true
    }
}

/// Copyable EQ parameters for the real-time path.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EqSnapshot {
    pub enabled: bool,
    pub preamp_db: f32,
    pub bands: [EqBand; MAX_EQ_BANDS],
    pub len: usize,
}

impl EqSnapshot {
    pub fn from_settings(eq: &EqSettings) -> Self {
        let mut bands = [EqBand::default(); MAX_EQ_BANDS];
        let len = eq.bands.len().min(MAX_EQ_BANDS);
        bands[..len].copy_from_slice(&eq.bands[..len]);
        Self {
            enabled: eq.enabled,
            preamp_db: eq.preamp_db,
            bands,
            len,
        }
    }

    /// True when the EQ would change the signal at all.
    pub fn is_active(&self) -> bool {
        self.enabled
            && (self.preamp_db.abs() > 0.01
                || self.bands[..self.len].iter().any(|b| {
                    b.enabled
                        && (matches!(b.kind, EqFilterKind::LowPass | EqFilterKind::HighPass)
                            || b.gain_db.abs() > 0.01)
                }))
    }
}

/// Which output path an event or status refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputRole {
    Local,
    Spotify,
}

/// What a live output stream is actually doing, as opened.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputStatus {
    pub open: bool,
    pub device: Option<String>,
    /// True when the device in use is not the one the settings ask for.
    pub fallback: bool,
    pub exclusive: bool,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    pub sample_format: Option<String>,
    /// Why exclusive mode, or the requested device, is not in use.
    pub note: Option<String>,
    /// Number of times the stream was reopened after a device change.
    pub reopen_count: u32,
}

/// Normalization gain applied to the track playing in the local decoder.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizationStatus {
    pub gain_db: f32,
    /// "replaygain-album", "replaygain-track", "measured-album", "measured-track", "pending", "none"
    pub source: String,
    pub loudness_lufs: Option<f32>,
    pub album_tracks_measured: Option<u32>,
}

/// Callback the app registers to pause playback when an output disappears.
pub type DeviceLostHandler = Arc<dyn Fn(OutputRole, Option<String>) + Send + Sync>;

pub struct LiveAudio {
    settings: RwLock<AudioSettings>,
    eq: Mutex<EqSnapshot>,
    eq_gen: AtomicU64,
    output_gen: AtomicU64,
    resampler: AtomicU8,
    /// Precomputed linear decoder track gain (f32 bits) and whether normalization is on at all.
    track_gain_lin: AtomicU32,
    track_gain_active: AtomicBool,
    /// Bumped per local track start so late loudness analysis can't apply to the wrong track.
    track_token: AtomicU64,
    norm_status: Mutex<NormalizationStatus>,
    status_local: Mutex<OutputStatus>,
    status_spotify: Mutex<OutputStatus>,
    db: OnceLock<Arc<Database>>,
    app: OnceLock<tauri::AppHandle>,
    device_lost: Mutex<Option<DeviceLostHandler>>,
}

impl LiveAudio {
    fn new() -> Self {
        let s = AudioSettings::default();
        Self {
            eq: Mutex::new(EqSnapshot::from_settings(&s.eq)),
            resampler: AtomicU8::new(s.resampler.as_u8()),
            settings: RwLock::new(s),
            eq_gen: AtomicU64::new(1),
            output_gen: AtomicU64::new(1),
            track_gain_lin: AtomicU32::new(1.0f32.to_bits()),
            track_gain_active: AtomicBool::new(false),
            track_token: AtomicU64::new(0),
            norm_status: Mutex::new(NormalizationStatus {
                source: "none".into(),
                ..Default::default()
            }),
            status_local: Mutex::new(OutputStatus::default()),
            status_spotify: Mutex::new(OutputStatus::default()),
            db: OnceLock::new(),
            app: OnceLock::new(),
            device_lost: Mutex::new(None),
        }
    }

    pub fn settings(&self) -> AudioSettings {
        self.settings.read().map(|s| s.clone()).unwrap_or_default()
    }

    /// Replaces the settings, bumping only the generations whose inputs changed.
    pub fn apply(&self, next: AudioSettings) -> AudioSettings {
        let next = next.sanitized();
        let prev = self.settings();
        if prev.output_device != next.output_device || prev.exclusive_mode != next.exclusive_mode {
            self.output_gen.fetch_add(1, Ordering::AcqRel);
        }
        if prev.eq != next.eq {
            if let Ok(mut eq) = self.eq.lock() {
                *eq = EqSnapshot::from_settings(&next.eq);
            }
            self.eq_gen.fetch_add(1, Ordering::AcqRel);
        }
        self.resampler
            .store(next.resampler.as_u8(), Ordering::Release);
        if next.normalization.mode == NormalizationMode::Off {
            self.track_gain_active.store(false, Ordering::Release);
        }
        if let Ok(mut s) = self.settings.write() {
            *s = next.clone();
        }
        next
    }

    pub fn update(&self, f: impl FnOnce(&mut AudioSettings)) -> AudioSettings {
        let mut s = self.settings();
        f(&mut s);
        self.apply(s)
    }

    pub fn eq_generation(&self) -> u64 {
        self.eq_gen.load(Ordering::Acquire)
    }
    /// Non-blocking: `None` if a writer holds the lock right now (try again next block).
    pub fn try_eq_snapshot(&self) -> Option<EqSnapshot> {
        self.eq.try_lock().ok().map(|g| *g)
    }
    pub fn output_generation(&self) -> u64 {
        self.output_gen.load(Ordering::Acquire)
    }
    pub fn resampler_quality(&self) -> ResamplerQuality {
        ResamplerQuality::from_u8(self.resampler.load(Ordering::Acquire))
    }

    /// Linear gain the local decoder applies for loudness normalization (1.0 when off).
    /// Lock-free and `powf`-free: linear gain is precomputed once on track change.
    #[inline]
    pub fn track_gain_linear(&self) -> f32 {
        if !self.track_gain_active.load(Ordering::Acquire) {
            return 1.0;
        }
        f32::from_bits(self.track_gain_lin.load(Ordering::Acquire))
    }

    pub fn begin_track(&self) -> u64 {
        self.track_token.fetch_add(1, Ordering::AcqRel) + 1
    }
    pub fn current_track_token(&self) -> u64 {
        self.track_token.load(Ordering::Acquire)
    }

    /// Sets the decoder gain for the track identified by `token`; ignored if a newer track started.
    pub fn set_track_gain(&self, token: u64, status: NormalizationStatus, active: bool) -> bool {
        if token != self.current_track_token() {
            return false;
        }
        let lin = db_to_linear(status.gain_db);
        self.track_gain_lin.store(lin.to_bits(), Ordering::Release);
        self.track_gain_active.store(active, Ordering::Release);
        if let Ok(mut s) = self.norm_status.lock() {
            *s = status;
        }
        true
    }
    pub fn normalization_status(&self) -> NormalizationStatus {
        self.norm_status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn set_output_status(&self, role: OutputRole, status: OutputStatus) {
        let slot = match role {
            OutputRole::Local => &self.status_local,
            OutputRole::Spotify => &self.status_spotify,
        };
        if let Ok(mut s) = slot.lock() {
            *s = status;
        }
    }
    pub fn update_output_status(&self, role: OutputRole, f: impl FnOnce(&mut OutputStatus)) {
        let slot = match role {
            OutputRole::Local => &self.status_local,
            OutputRole::Spotify => &self.status_spotify,
        };
        if let Ok(mut s) = slot.lock() {
            f(&mut s);
        }
    }
    pub fn output_status(&self, role: OutputRole) -> OutputStatus {
        let slot = match role {
            OutputRole::Local => &self.status_local,
            OutputRole::Spotify => &self.status_spotify,
        };
        slot.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn attach(&self, db: Arc<Database>, app: Option<tauri::AppHandle>) {
        let _ = self.db.set(db);
        if let Some(app) = app {
            let _ = self.app.set(app);
        }
    }
    pub fn db(&self) -> Option<&Arc<Database>> {
        self.db.get()
    }
    pub fn app(&self) -> Option<&tauri::AppHandle> {
        self.app.get()
    }

    pub fn set_device_lost_handler(&self, handler: DeviceLostHandler) {
        if let Ok(mut h) = self.device_lost.lock() {
            *h = Some(handler);
        }
    }
    pub fn device_lost_handler(&self) -> Option<DeviceLostHandler> {
        self.device_lost.lock().ok().and_then(|h| h.clone())
    }

    /// Writes the current settings to the KV store (no-op before `attach`).
    pub fn persist(&self) -> Result<(), String> {
        let Some(db) = self.db() else {
            return Ok(());
        };
        let raw = serde_json::to_string(&self.settings()).map_err(|e| e.to_string())?;
        db.set_kv(KV_AUDIO_SETTINGS, &raw)
    }
}

pub fn live() -> &'static LiveAudio {
    static LIVE: OnceLock<LiveAudio> = OnceLock::new();
    LIVE.get_or_init(LiveAudio::new)
}

pub fn db_to_linear(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// Parses stored settings, keeping defaults for anything missing or malformed.
pub fn parse_stored(raw: &str) -> AudioSettings {
    serde_json::from_str::<AudioSettings>(raw)
        .map(AudioSettings::sanitized)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_out_of_range_values() {
        let mut s = AudioSettings::default();
        s.output_device = Some("   ".into());
        s.normalization.target_lufs = f32::NAN;
        s.eq.preamp_db = 99.0;
        s.eq.bands = vec![
            EqBand {
                freq_hz: 5.0,
                gain_db: -60.0,
                q: 0.0,
                ..Default::default()
            };
            14
        ];
        s.eq_profiles = vec![
            EqProfile {
                name: " HD 650 ".into(),
                ..Default::default()
            },
            EqProfile {
                name: "hd 650".into(),
                ..Default::default()
            },
            EqProfile::default(),
        ];
        s.active_profile = Some("missing".into());
        let s = s.sanitized();
        assert_eq!(s.output_device, None);
        assert_eq!(s.normalization.target_lufs, -18.0);
        assert_eq!(s.eq.preamp_db, 12.0);
        assert_eq!(s.eq.bands.len(), MAX_EQ_BANDS);
        assert_eq!(s.eq.bands[0].freq_hz, 20.0);
        assert_eq!(s.eq.bands[0].gain_db, -24.0);
        assert_eq!(s.eq.bands[0].q, 0.1);
        assert_eq!(s.eq_profiles.len(), 1, "blank and duplicate names dropped");
        assert_eq!(s.eq_profiles[0].name, "HD 650");
        assert_eq!(s.active_profile, None);
    }

    #[test]
    fn stored_settings_roundtrip_and_tolerate_garbage() {
        let mut s = AudioSettings::default();
        s.exclusive_mode = true;
        s.normalization.mode = NormalizationMode::Album;
        s.resampler = ResamplerQuality::Balanced;
        let raw = serde_json::to_string(&s).unwrap();
        assert!(raw.contains("\"normalization\":{\"mode\":\"album\""));
        assert_eq!(parse_stored(&raw), s);
        assert_eq!(parse_stored("not json"), AudioSettings::default());
        // Partial documents keep defaults for the rest.
        let partial = parse_stored(r#"{"exclusiveMode":true}"#);
        assert!(partial.exclusive_mode);
        assert_eq!(partial.eq, EqSettings::default());
    }

    #[test]
    fn device_profiles_match_case_insensitively_and_apply() {
        let mut s = AudioSettings::default();
        s.eq_profiles.push(EqProfile {
            name: "Buds".into(),
            preamp_db: -3.0,
            bands: vec![EqBand {
                gain_db: 4.0,
                ..Default::default()
            }],
            device: Some("Headphones (Galaxy Buds)".into()),
        });
        assert_eq!(
            s.profile_for_device("headphones (galaxy buds)").map(|p| p.name.as_str()),
            Some("Buds")
        );
        assert!(s.profile_for_device("Speakers").is_none());
        assert!(s.apply_profile("Buds"));
        assert!(s.eq.enabled);
        assert_eq!(s.eq.preamp_db, -3.0);
        assert_eq!(s.active_profile.as_deref(), Some("Buds"));
        assert!(!s.apply_profile("nope"));
    }

    #[test]
    fn eq_snapshot_activity() {
        let mut eq = EqSettings::default();
        assert!(!EqSnapshot::from_settings(&eq).is_active(), "disabled");
        eq.enabled = true;
        assert!(!EqSnapshot::from_settings(&eq).is_active(), "flat");
        eq.bands[2].gain_db = 3.0;
        assert!(EqSnapshot::from_settings(&eq).is_active());
    }

    #[test]
    fn stale_track_tokens_cannot_set_gain() {
        let live = LiveAudio::new();
        let first = live.begin_track();
        let second = live.begin_track();
        let st = NormalizationStatus {
            gain_db: -6.0,
            source: "measured-track".into(),
            ..Default::default()
        };
        assert!(!live.set_track_gain(first, st.clone(), true));
        assert_eq!(live.track_gain_linear(), 1.0);
        assert!(live.set_track_gain(second, st, true));
        assert!((live.track_gain_linear() - 0.501).abs() < 0.01);
    }
}
