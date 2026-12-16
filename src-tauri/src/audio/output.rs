//! Output device selection and a self-healing output stream.
//!
//! An [`OutputHost`] owns one output stream on a supervisor thread and pulls audio from a
//! render callback. It opens the device the settings ask for (or the Windows default),
//! optionally in WASAPI exclusive mode, and reopens it when:
//! - the stream dies (Bluetooth headphones switched off, USB DAC unplugged),
//! - the Windows default changes while following the default,
//! - a chosen device that had gone missing comes back,
//! - the device or exclusive-mode setting changes.
//!
//! When a playing device is lost and "pause on device loss" is on, the host holds the
//! output silent (the render callback is not pulled, so position doesn't advance) and calls
//! the registered device-lost handler so the app pauses; the hold clears on the next
//! resume/start (see [`release_hold`]).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use serde::Serialize;
use tracing::{info, warn};

use super::settings::{live, OutputRole, OutputStatus};

/// Fills interleaved stereo `f32` (len = frames * 2) at the given device rate.
pub type RenderFn = Box<dyn FnMut(&mut [f32], u32) + Send + 'static>;
/// Called on the supervisor thread when the device rate changes after a reopen.
pub type RateChangeFn = Box<dyn FnMut(u32) + Send + 'static>;

const RENDER_CHUNK_FRAMES: usize = 4096;
const POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputDeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    pub sample_format: Option<String>,
}

fn holds() -> &'static [AtomicBool; 2] {
    static H: OnceLock<[AtomicBool; 2]> = OnceLock::new();
    H.get_or_init(|| [AtomicBool::new(false), AtomicBool::new(false)])
}
fn hold_flag(role: OutputRole) -> &'static AtomicBool {
    &holds()[match role {
        OutputRole::Local => 0,
        OutputRole::Spotify => 1,
    }]
}
/// Clears the post-disconnect silence hold (call on resume / new track).
pub fn release_hold(role: OutputRole) {
    hold_flag(role).store(false, Ordering::Release);
}
pub fn is_held(role: OutputRole) -> bool {
    hold_flag(role).load(Ordering::Acquire)
}

pub fn list_output_devices() -> Vec<OutputDeviceInfo> {
    let host = cpal::default_host();
    let default_name = host.default_output_device().and_then(|d| d.name().ok());
    let Ok(devices) = host.output_devices() else {
        return Vec::new();
    };
    let mut out: Vec<OutputDeviceInfo> = devices
        .filter_map(|d| {
            let name = d.name().ok()?;
            let cfg = d.default_output_config().ok();
            Some(OutputDeviceInfo {
                is_default: default_name.as_deref() == Some(name.as_str()),
                sample_rate: cfg.as_ref().map(|c| c.sample_rate().0),
                channels: cfg.as_ref().map(|c| c.channels()),
                sample_format: cfg.as_ref().map(|c| format!("{:?}", c.sample_format())),
                name,
            })
        })
        .collect();
    out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.name.cmp(&b.name)));
    out.dedup_by(|a, b| a.name == b.name);
    out
}

/// Which device to open: the requested one when present, otherwise the default.
/// Returns `(device name, is_fallback)`; `None` when nothing can play.
pub fn choose_device(
    requested: Option<&str>,
    available: &[String],
    default: Option<&str>,
) -> Option<(String, bool)> {
    if let Some(req) = requested {
        if let Some(found) = available
            .iter()
            .find(|n| n.as_str() == req)
            .or_else(|| available.iter().find(|n| n.eq_ignore_ascii_case(req)))
        {
            return Some((found.clone(), false));
        }
    }
    let fallback = requested.is_some();
    default
        .map(|d| (d.to_string(), fallback))
        .or_else(|| available.first().map(|n| (n.clone(), fallback)))
}

fn device_names(host: &cpal::Host) -> Vec<String> {
    host.output_devices()
        .map(|it| it.filter_map(|d| d.name().ok()).collect())
        .unwrap_or_default()
}

fn find_device(host: &cpal::Host, name: &str) -> Option<cpal::Device> {
    host.output_devices()
        .ok()?
        .find(|d| d.name().ok().as_deref() == Some(name))
}

struct HostShared {
    role: OutputRole,
    render: Mutex<RenderFn>,
    rate: AtomicU32,
    /// Smoothed OS/hardware output delivery latency in microseconds (updated on audio thread).
    latency_us: AtomicU32,
    preferred_rate: AtomicU32,
    preferred_gen: AtomicU64,
    stop: AtomicBool,
    stream_failed: AtomicBool,
    exclusive: AtomicBool,
}

impl HostShared {
    /// Updates smoothed output delivery latency (lock-free, real-time safe).
    #[inline]
    fn record_latency_us(&self, measured_us: u32) {
        let clamped = measured_us.min(2_000_000);
        if clamped == 0 {
            return;
        }
        let prev = self.latency_us.load(Ordering::Relaxed);
        let next = if prev == 0 {
            clamped
        } else {
            // 1/8 EMA: responsive to device changes, immune to single-callback jitter.
            ((prev as u64 * 7 + clamped as u64) / 8) as u32
        };
        self.latency_us.store(next, Ordering::Relaxed);
    }

    /// Pulls `frames` of stereo from the render callback, or silence while held/contended.
    #[inline]
    fn pull(&self, buf: &mut [f32], rate: u32) {
        if is_held(self.role) {
            buf.fill(0.0);
            return;
        }
        match self.render.try_lock() {
            Ok(mut r) => (r)(buf, rate),
            Err(_) => buf.fill(0.0),
        }
    }
}

/// A self-healing output stream; dropping it stops and closes the device.
pub struct OutputHost {
    shared: Arc<HostShared>,
    thread: Option<JoinHandle<()>>,
}

impl OutputHost {
    /// Opens the configured device and starts pulling from `render`.
    /// `preferred_rate` is used in exclusive mode (and for shared mode when the device
    /// offers it), so a 44.1 kHz file can reach a DAC unresampled.
    pub fn open(
        role: OutputRole,
        preferred_rate: Option<u32>,
        render: RenderFn,
        on_rate_change: Option<RateChangeFn>,
    ) -> Result<Self, String> {
        let shared = Arc::new(HostShared {
            role,
            render: Mutex::new(render),
            rate: AtomicU32::new(0),
            latency_us: AtomicU32::new(0),
            preferred_rate: AtomicU32::new(preferred_rate.unwrap_or(0)),
            preferred_gen: AtomicU64::new(0),
            stop: AtomicBool::new(false),
            stream_failed: AtomicBool::new(false),
            exclusive: AtomicBool::new(false),
        });
        let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let sup_shared = Arc::clone(&shared);
        let thread = thread::Builder::new()
            .name(format!("synapse-output-{role:?}").to_lowercase())
            .spawn(move || supervise(sup_shared, on_rate_change, tx))
            .map_err(|e| format!("Failed to spawn output thread: {e}"))?;
        match rx.recv() {
            Ok(Ok(())) => Ok(Self {
                shared,
                thread: Some(thread),
            }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                let _ = thread.join();
                Err("Output thread exited during startup".into())
            }
        }
    }

    /// Device rate audio must be rendered at (changes after a reopen).
    pub fn sample_rate(&self) -> u32 {
        self.shared.rate.load(Ordering::Acquire)
    }

    pub fn rate_handle(&self) -> RateHandle {
        RateHandle(Arc::clone(&self.shared))
    }

    /// Live smoothed OS/hardware output delivery latency in milliseconds.
    pub fn latency_ms(&self) -> u32 {
        (self.shared.latency_us.load(Ordering::Relaxed) + 500) / 1000
    }

    pub fn latency_handle(&self) -> LatencyHandle {
        LatencyHandle(Arc::clone(&self.shared))
    }

    pub fn is_exclusive(&self) -> bool {
        self.shared.exclusive.load(Ordering::Acquire)
    }

    /// Asks for a new source rate; in exclusive mode this reopens the device at that rate.
    pub fn set_preferred_rate(&self, rate: u32) {
        if self.shared.preferred_rate.swap(rate, Ordering::AcqRel) != rate {
            self.shared.preferred_gen.fetch_add(1, Ordering::AcqRel);
        }
    }
}

impl Drop for OutputHost {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Cheap clonable view of the live device rate.
#[derive(Clone)]
pub struct RateHandle(Arc<HostShared>);
impl RateHandle {
    pub fn get(&self) -> u32 {
        self.0.rate.load(Ordering::Acquire)
    }
}

/// Cheap clonable view of the live OS/hardware output delivery latency.
#[derive(Clone)]
pub struct LatencyHandle(Arc<HostShared>);
impl LatencyHandle {
    pub fn latency_ms(&self) -> u32 {
        (self.0.latency_us.load(Ordering::Relaxed) + 500) / 1000
    }
    pub fn latency_us(&self) -> u32 {
        self.0.latency_us.load(Ordering::Relaxed)
    }
}

/// Held only to keep the stream alive; dropping it closes the device.
#[allow(dead_code)]
enum Backend {
    Shared(cpal::Stream),
    #[cfg(target_os = "windows")]
    Exclusive(exclusive::ExclusiveStream),
}

struct Opened {
    backend: Backend,
    status: OutputStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Reason {
    Opened,
    DeviceLost,
    DefaultChanged,
    DeviceReturned,
    Settings,
    Retry,
    RateChange,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OutputEvent {
    role: OutputRole,
    reason: Reason,
    previous_device: Option<String>,
    held: bool,
    status: OutputStatus,
}

fn emit(role: OutputRole, reason: Reason, previous: Option<String>, status: &OutputStatus) {
    if let Some(app) = live().app() {
        use tauri::Emitter;
        let _ = app.emit(
            "synapse://audio-output",
            OutputEvent {
                role,
                reason,
                previous_device: previous,
                held: is_held(role),
                status: status.clone(),
            },
        );
    }
}

fn open_best(host: &cpal::Host, shared: &Arc<HostShared>) -> Result<Opened, String> {
    let settings = live().settings();
    let names = device_names(host);
    let default = host.default_output_device().and_then(|d| d.name().ok());
    let (name, fallback) = choose_device(settings.output_device.as_deref(), &names, default.as_deref())
        .ok_or("No audio output device available")?;
    let mut note = fallback.then(|| {
        format!(
            "{} isn't connected; playing on {name}",
            settings.output_device.as_deref().unwrap_or("The chosen device")
        )
    });
    let preferred = Some(shared.preferred_rate.load(Ordering::Acquire)).filter(|r| *r > 0);

    #[cfg(target_os = "windows")]
    if settings.exclusive_mode {
        match exclusive::open(&name, preferred, Arc::clone(shared)) {
            Ok((stream, mut status)) => {
                status.fallback = fallback;
                status.note = note;
                shared.exclusive.store(true, Ordering::Release);
                return Ok(Opened {
                    backend: Backend::Exclusive(stream),
                    status,
                });
            }
            Err(e) => {
                warn!("WASAPI exclusive open on '{name}' failed: {e}; using shared mode");
                let msg = format!("Exclusive mode unavailable ({e}); using shared mode");
                note = Some(match note {
                    Some(n) => format!("{n}. {msg}"),
                    None => msg,
                });
            }
        }
    }
    // Exclusive mode is a WASAPI feature: elsewhere the setting is ignored and the status
    // note says so, instead of failing the open.
    #[cfg(not(target_os = "windows"))]
    if settings.exclusive_mode {
        let msg = "Exclusive mode is only available on Windows; using shared mode";
        note = Some(match note {
            Some(n) => format!("{n}. {msg}"),
            None => msg.to_string(),
        });
    }
    shared.exclusive.store(false, Ordering::Release);

    let device = find_device(host, &name)
        .or_else(|| host.default_output_device())
        .ok_or("No audio output device available")?;
    let (stream, mut status) = open_shared(&device, preferred, Arc::clone(shared))?;
    status.fallback = fallback;
    status.note = note;
    Ok(Opened {
        backend: Backend::Shared(stream),
        status,
    })
}

fn open_shared(
    device: &cpal::Device,
    preferred: Option<u32>,
    shared: Arc<HostShared>,
) -> Result<(cpal::Stream, OutputStatus), String> {
    let default_cfg = device
        .default_output_config()
        .map_err(|e| format!("Failed to query output device config: {e}"))?;
    let mut format = default_cfg.sample_format();
    let mut config: StreamConfig = default_cfg.into();
    if let Some(rate) = preferred.filter(|r| *r != config.sample_rate.0) {
        if let Ok(ranges) = device.supported_output_configs() {
            if let Some(r) = ranges.into_iter().find(|r| {
                r.channels() >= 2
                    && r.sample_format() == format
                    && r.min_sample_rate().0 <= rate
                    && r.max_sample_rate().0 >= rate
            }) {
                let c = r.with_sample_rate(cpal::SampleRate(rate));
                format = c.sample_format();
                config = c.into();
            }
        }
    }
    let rate = config.sample_rate.0;
    shared.rate.store(rate, Ordering::Release);
    let stream = match format {
        SampleFormat::F32 => build_shared::<f32>(device, &config, shared),
        SampleFormat::I16 => build_shared::<i16>(device, &config, shared),
        SampleFormat::U16 => build_shared::<u16>(device, &config, shared),
        SampleFormat::I32 => build_shared::<i32>(device, &config, shared),
        SampleFormat::F64 => build_shared::<f64>(device, &config, shared),
        other => Err(format!("Unsupported output sample format: {other:?}")),
    }?;
    stream
        .play()
        .map_err(|e| format!("Failed to start audio stream: {e}"))?;
    Ok((
        stream,
        OutputStatus {
            open: true,
            device: device.name().ok(),
            exclusive: false,
            sample_rate: Some(rate),
            channels: Some(config.channels),
            sample_format: Some(format!("{format:?}")),
            ..Default::default()
        },
    ))
}

fn build_shared<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    shared: Arc<HostShared>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let ch = (config.channels as usize).max(1);
    let rate = config.sample_rate.0;
    let mut scratch = vec![0f32; RENDER_CHUNK_FRAMES * 2];
    let err_shared = Arc::clone(&shared);
    device
        .build_output_stream(
            config,
            move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
                let frames = data.len() / ch;
                let ts = info.timestamp();
                let measured_us = ts
                    .playback
                    .duration_since(&ts.callback)
                    .map(|d| d.as_micros().min(2_000_000) as u32)
                    .filter(|&us| us > 0)
                    .unwrap_or_else(|| {
                        ((frames as u64 * 1_000_000) / (rate.max(1) as u64)) as u32
                    });
                shared.record_latency_us(measured_us);
                let mut done = 0;
                while done < frames {
                    let n = (frames - done).min(RENDER_CHUNK_FRAMES);
                    let buf = &mut scratch[..n * 2];
                    shared.pull(buf, rate);
                    write_frames(&mut data[done * ch..(done + n) * ch], ch, buf);
                    done += n;
                }
            },
            move |err| {
                warn!("Output stream error: {err}");
                err_shared.stream_failed.store(true, Ordering::Release);
            },
            None,
        )
        .map_err(|e| format!("Failed to build output stream: {e}"))
}

#[inline]
fn write_frames<T: SizedSample + FromSample<f32>>(out: &mut [T], ch: usize, stereo: &[f32]) {
    for (frame, lr) in out.chunks_exact_mut(ch).zip(stereo.chunks_exact(2)) {
        match ch {
            1 => frame[0] = T::from_sample(0.5 * (lr[0] + lr[1])),
            _ => {
                frame[0] = T::from_sample(lr[0]);
                frame[1] = T::from_sample(lr[1]);
                for s in &mut frame[2..] {
                    *s = T::from_sample(0.0f32);
                }
            }
        }
    }
}

fn apply_device_profile(device: &str) {
    let settings = live().settings();
    if let Some(p) = settings.profile_for_device(device) {
        if settings.active_profile.as_deref() != Some(p.name.as_str()) || !settings.eq.enabled {
            let name = p.name.clone();
            let next = live().update(|s| {
                s.apply_profile(&name);
            });
            let _ = live().persist();
            info!("EQ profile '{name}' loaded for {device}");
            if let Some(app) = live().app() {
                use tauri::Emitter;
                let _ = app.emit("synapse://audio-settings", next);
            }
        }
    }
}

fn supervise(
    shared: Arc<HostShared>,
    mut on_rate_change: Option<RateChangeFn>,
    ready: mpsc::SyncSender<Result<(), String>>,
) {
    let role = shared.role;
    let host = cpal::default_host();
    let current = match open_best(&host, &shared) {
        Ok(o) => o,
        Err(e) => {
            live().set_output_status(role, OutputStatus { note: Some(e.clone()), ..Default::default() });
            let _ = ready.send(Err(e));
            return;
        }
    };
    let mut status = current.status.clone();
    let mut rate = shared.rate.load(Ordering::Acquire);
    info!(
        "{role:?} output on '{}' at {} Hz ({})",
        status.device.as_deref().unwrap_or("?"),
        rate,
        if status.exclusive { "exclusive" } else { "shared" }
    );
    live().set_output_status(role, status.clone());
    if let Some(d) = &status.device {
        apply_device_profile(d);
    }
    emit(role, Reason::Opened, None, &status);
    let _ = ready.send(Ok(()));

    let mut out_gen = live().output_generation();
    let mut pref_gen = shared.preferred_gen.load(Ordering::Acquire);
    let mut backend = Some(current.backend);
    let mut last_default_check = Instant::now();
    let mut last_presence_check = Instant::now();
    let mut last_retry = Instant::now();
    let mut reopen_count = 0u32;

    while !shared.stop.load(Ordering::Acquire) {
        thread::sleep(POLL);
        let mut reason = None;
        if shared.stream_failed.swap(false, Ordering::AcqRel) {
            reason = Some(Reason::DeviceLost);
        } else if live().output_generation() != out_gen {
            reason = Some(Reason::Settings);
        } else if shared.preferred_gen.load(Ordering::Acquire) != pref_gen && status.exclusive {
            reason = Some(Reason::RateChange);
        } else if backend.is_none() {
            if last_retry.elapsed() >= Duration::from_secs(1) {
                last_retry = Instant::now();
                reason = Some(Reason::Retry);
            }
        } else {
            let requested = live().settings().output_device;
            if requested.is_none() && last_default_check.elapsed() >= Duration::from_millis(700) {
                last_default_check = Instant::now();
                let def = host.default_output_device().and_then(|d| d.name().ok());
                if def.is_some() && def != status.device {
                    let still_there = status
                        .device
                        .as_ref()
                        .is_some_and(|d| device_names(&host).iter().any(|n| n == d));
                    reason = Some(if still_there { Reason::DefaultChanged } else { Reason::DeviceLost });
                }
            } else if status.fallback && last_presence_check.elapsed() >= Duration::from_millis(1500) {
                last_presence_check = Instant::now();
                if let Some(req) = requested {
                    if device_names(&host).iter().any(|n| n.eq_ignore_ascii_case(&req)) {
                        reason = Some(Reason::DeviceReturned);
                    }
                }
            }
        }
        let Some(reason) = reason else { continue };
        out_gen = live().output_generation();
        pref_gen = shared.preferred_gen.load(Ordering::Acquire);

        let previous = status.device.clone();
        if reason == Reason::DeviceLost && live().settings().pause_on_device_loss && !is_held(role) {
            hold_flag(role).store(true, Ordering::Release);
            if let Some(handler) = live().device_lost_handler() {
                let prev = previous.clone();
                // Detached: the handler may stop/pause the engine, which joins this thread.
                let _ = thread::Builder::new()
                    .name("synapse-device-lost".into())
                    .spawn(move || handler(role, prev));
            }
        }
        // Close before reopening: exclusive mode needs the device released.
        drop(backend.take());
        shared.exclusive.store(false, Ordering::Release);
        match open_best(&host, &shared) {
            Ok(o) => {
                reopen_count += 1;
                status = o.status;
                status.reopen_count = reopen_count;
                backend = Some(o.backend);
                let new_rate = shared.rate.load(Ordering::Acquire);
                if new_rate != rate {
                    rate = new_rate;
                    if let Some(cb) = on_rate_change.as_mut() {
                        cb(new_rate);
                    }
                }
                info!(
                    "{role:?} output reopened ({reason:?}) on '{}' at {} Hz",
                    status.device.as_deref().unwrap_or("?"),
                    rate
                );
                if let Some(d) = &status.device {
                    apply_device_profile(d);
                }
            }
            Err(e) => {
                warn!("{role:?} output reopen failed ({reason:?}): {e}");
                status = OutputStatus {
                    open: false,
                    note: Some(format!("Waiting for an output device: {e}")),
                    reopen_count,
                    ..Default::default()
                };
                last_retry = Instant::now();
            }
        }
        live().set_output_status(role, status.clone());
        if reason != Reason::Retry || status.open {
            emit(role, reason, previous, &status);
        }
    }
    drop(backend.take());
    live().update_output_status(role, |s| s.open = false);
}

#[cfg(target_os = "windows")]
mod exclusive {
    use super::*;
    use wasapi::{
        calculate_period_100ns, get_default_device, initialize_mta, DeviceCollection, Direction,
        SampleType, ShareMode, WasapiError, WaveFormat,
    };

    const AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED: i32 = 0x8889_0019u32 as i32;

    pub struct ExclusiveStream {
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Drop for ExclusiveStream {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum Fmt {
        F32,
        I32,
        I24In32,
        I24,
        I16,
    }

    impl Fmt {
        fn wave(self, rate: u32) -> WaveFormat {
            let (store, valid, ty) = match self {
                Fmt::F32 => (32, 32, SampleType::Float),
                Fmt::I32 => (32, 32, SampleType::Int),
                Fmt::I24In32 => (32, 24, SampleType::Int),
                Fmt::I24 => (24, 24, SampleType::Int),
                Fmt::I16 => (16, 16, SampleType::Int),
            };
            WaveFormat::new(store, valid, &ty, rate as usize, 2, None)
        }
        fn label(self) -> &'static str {
            match self {
                Fmt::F32 => "F32",
                Fmt::I32 => "I32",
                Fmt::I24In32 => "I24 (32-bit container)",
                Fmt::I24 => "I24",
                Fmt::I16 => "I16",
            }
        }
    }

    pub(super) fn encode(fmt_store: u16, fmt_valid: u16, float: bool, src: &[f32], out: &mut Vec<u8>) {
        out.clear();
        for &s in src {
            let s = s.clamp(-1.0, 1.0);
            match (float, fmt_store, fmt_valid) {
                (true, _, _) => out.extend_from_slice(&s.to_le_bytes()),
                (false, 32, 32) => out.extend_from_slice(&((s as f64 * 2_147_483_647.0) as i32).to_le_bytes()),
                (false, 32, _) => out.extend_from_slice(&(((s * 8_388_607.0) as i32) << 8).to_le_bytes()),
                (false, 24, _) => out.extend_from_slice(&((s * 8_388_607.0) as i32).to_le_bytes()[..3]),
                _ => out.extend_from_slice(&((s * 32_767.0) as i16).to_le_bytes()),
            }
        }
    }

    fn is_unaligned(e: &WasapiError) -> bool {
        matches!(e, WasapiError::Windows(w) if w.code().0 == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED)
    }

    pub fn open(
        name: &str,
        preferred: Option<u32>,
        shared: Arc<HostShared>,
    ) -> Result<(ExclusiveStream, OutputStatus), String> {
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::sync_channel::<Result<OutputStatus, String>>(1);
        let name = name.to_string();
        let t_stop = Arc::clone(&stop);
        let thread = thread::Builder::new()
            .name("synapse-wasapi-exclusive".into())
            .spawn(move || run(name, preferred, shared, t_stop, tx))
            .map_err(|e| e.to_string())?;
        match rx.recv() {
            Ok(Ok(status)) => Ok((
                ExclusiveStream {
                    stop,
                    thread: Some(thread),
                },
                status,
            )),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                let _ = thread.join();
                Err("exclusive output thread exited".into())
            }
        }
    }

    fn run(
        name: String,
        preferred: Option<u32>,
        shared: Arc<HostShared>,
        stop: Arc<AtomicBool>,
        ready: mpsc::SyncSender<Result<OutputStatus, String>>,
    ) {
        let hr = initialize_mta();
        let com_ok = hr.is_ok();
        let res = (|| -> Result<(), String> {
            let device = DeviceCollection::new(&Direction::Render)
                .and_then(|c| c.get_device_with_name(&name))
                .or_else(|_| get_default_device(&Direction::Render))
                .map_err(|e| format!("device: {e}"))?;
            let mut client = device.get_iaudioclient().map_err(|e| format!("client: {e}"))?;
            let mut rates = vec![];
            for r in [preferred.unwrap_or(0), 48_000, 44_100, 96_000, 88_200, 192_000] {
                if r > 0 && !rates.contains(&r) {
                    rates.push(r);
                }
            }
            let mut chosen = None;
            'outer: for &rate in &rates {
                for f in [Fmt::F32, Fmt::I32, Fmt::I24In32, Fmt::I24, Fmt::I16] {
                    if let Ok(wf) = client.is_supported_exclusive_with_quirks(&f.wave(rate)) {
                        chosen = Some((wf, f, rate));
                        break 'outer;
                    }
                }
            }
            let (wf, fmt, rate) = chosen.ok_or("the device accepts no stereo PCM format in exclusive mode")?;
            let (def_period, _) = client.get_periods().map_err(|e| e.to_string())?;
            let period = client
                .calculate_aligned_period_near(def_period, Some(128), &wf)
                .map_err(|e| e.to_string())?;
            if let Err(e) = client.initialize_client(&wf, period, &Direction::Render, &ShareMode::Exclusive, false) {
                if !is_unaligned(&e) {
                    return Err(format!("{e}"));
                }
                let frames = client.get_bufferframecount().map_err(|e| e.to_string())?;
                let aligned = calculate_period_100ns(frames as i64, rate as i64);
                client = device.get_iaudioclient().map_err(|e| e.to_string())?;
                client
                    .initialize_client(&wf, aligned, &Direction::Render, &ShareMode::Exclusive, false)
                    .map_err(|e| format!("{e}"))?;
            }
            let event = client.set_get_eventhandle().map_err(|e| e.to_string())?;
            let render = client.get_audiorenderclient().map_err(|e| e.to_string())?;
            let block = wf.get_blockalign() as usize;
            let store = wf.get_bitspersample();
            let valid = wf.get_validbitspersample();
            let float = matches!(fmt, Fmt::F32);
            let buf_frames = client.get_bufferframecount().map_err(|e| e.to_string())? as usize;
            // Exclusive event mode needs the buffer filled once before start.
            render
                .write_to_device(buf_frames, &vec![0u8; buf_frames * block], None)
                .map_err(|e| e.to_string())?;
            shared.rate.store(rate, Ordering::Release);
            let buf_latency_us = ((buf_frames as u64 * 1_000_000) / (rate.max(1) as u64)) as u32;
            shared.record_latency_us(buf_latency_us);
            client.start_stream().map_err(|e| e.to_string())?;
            let _ = ready.send(Ok(OutputStatus {
                open: true,
                device: device.get_friendlyname().ok().or(Some(name.clone())),
                exclusive: true,
                sample_rate: Some(rate),
                channels: Some(2),
                sample_format: Some(fmt.label().into()),
                ..Default::default()
            }));
            let mut stereo = vec![0f32; buf_frames * 2];
            let mut bytes = Vec::with_capacity(buf_frames * block);
            let mut timeouts = 0;
            while !stop.load(Ordering::Acquire) {
                if event.wait_for_event(250).is_err() {
                    timeouts += 1;
                    if timeouts >= 8 {
                        return Err("device stopped responding".into());
                    }
                    continue;
                }
                timeouts = 0;
                let frames = client
                    .get_available_space_in_frames()
                    .map_err(|e| e.to_string())? as usize;
                if frames == 0 {
                    continue;
                }
                if stereo.len() < frames * 2 {
                    stereo.resize(frames * 2, 0.0);
                }
                let s = &mut stereo[..frames * 2];
                shared.pull(s, rate);
                encode(store, valid, float, s, &mut bytes);
                render.write_to_device(frames, &bytes, None).map_err(|e| e.to_string())?;
                if let Ok(padding) = client.get_current_padding() {
                    let pad_us = ((padding as u64 * 1_000_000) / (rate.max(1) as u64)) as u32;
                    shared.record_latency_us(pad_us.max(buf_latency_us / 2));
                }
            }
            let _ = client.stop_stream();
            Ok(())
        })();
        if let Err(e) = res {
            // Either the open failed (reported to the caller) or the device died mid-stream.
            if ready.try_send(Err(e.clone())).is_err() {
                warn!("Exclusive output ended: {e}");
                shared.stream_failed.store(true, Ordering::Release);
            }
        }
        if com_ok {
            wasapi::deinitialize();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::encode;

        #[test]
        fn encodes_each_exclusive_format() {
            let src = [1.0f32, -1.0, 0.5, 2.0];
            let mut out = Vec::new();
            encode(16, 16, false, &src, &mut out);
            assert_eq!(out.len(), 8);
            assert_eq!(i16::from_le_bytes([out[0], out[1]]), 32_767);
            assert_eq!(i16::from_le_bytes([out[2], out[3]]), -32_767);
            assert_eq!(i16::from_le_bytes([out[6], out[7]]), 32_767, "clamped");
            encode(24, 24, false, &src, &mut out);
            assert_eq!(out.len(), 12);
            assert_eq!(&out[..3], &[0xFF, 0xFF, 0x7F]);
            encode(32, 24, false, &src, &mut out);
            assert_eq!(i32::from_le_bytes(out[..4].try_into().unwrap()), 8_388_607 << 8);
            encode(32, 32, true, &src, &mut out);
            assert_eq!(f32::from_le_bytes(out[8..12].try_into().unwrap()), 0.5);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn follows_default_when_nothing_is_chosen() {
        let avail = names(&["Speakers (Realtek)", "Headphones (WH-1000XM5)"]);
        assert_eq!(
            choose_device(None, &avail, Some("Headphones (WH-1000XM5)")),
            Some(("Headphones (WH-1000XM5)".into(), false))
        );
    }

    #[test]
    fn uses_the_chosen_device_and_falls_back_when_it_is_gone() {
        let avail = names(&["Speakers (Realtek)", "DAC (Topping E30)"]);
        assert_eq!(
            choose_device(Some("dac (topping e30)"), &avail, Some("Speakers (Realtek)")),
            Some(("DAC (Topping E30)".into(), false))
        );
        // Bluetooth headphones switched off: play on the default, flagged as fallback.
        assert_eq!(
            choose_device(Some("Headphones (Buds)"), &avail, Some("Speakers (Realtek)")),
            Some(("Speakers (Realtek)".into(), true))
        );
        assert_eq!(choose_device(None, &[], None), None);
        assert_eq!(
            choose_device(Some("x"), &avail, None),
            Some(("Speakers (Realtek)".into(), true))
        );
    }

    #[test]
    fn mono_and_multichannel_mapping() {
        let stereo = [0.5f32, -0.5, 1.0, 0.0];
        let mut mono = [0f32; 2];
        write_frames(&mut mono, 1, &stereo);
        assert_eq!(mono, [0.0, 0.5]);
        let mut six = [9f32; 12];
        write_frames(&mut six, 6, &stereo);
        assert_eq!(&six[..6], &[0.5, -0.5, 0.0, 0.0, 0.0, 0.0]);
        let mut i16s = [0i16; 4];
        write_frames(&mut i16s, 2, &stereo);
        assert_eq!(i16s[2], i16::MAX);
    }

    #[test]
    fn hold_flags_are_per_role() {
        hold_flag(OutputRole::Spotify).store(true, Ordering::Release);
        assert!(is_held(OutputRole::Spotify));
        assert!(!is_held(OutputRole::Local));
        release_hold(OutputRole::Spotify);
        assert!(!is_held(OutputRole::Spotify));
    }
}
