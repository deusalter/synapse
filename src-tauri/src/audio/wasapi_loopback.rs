use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

use crate::audio::dsp::PcmTapHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasapiMode {
    /// Windows 10 20348+ / Windows 11 per-process audio tree loopback.
    /// Gracefully falls back to `SystemDefault` if unsupported by OS or endpoint.
    ProcessLoopback(u32),
    /// Default render endpoint system-wide WASAPI loopback.
    SystemDefault,
}

/// Manages a background Windows WASAPI loopback capture thread with clean stop/restart semantics.
pub struct WasapiLoopbackHandle {
    stop_flag: Arc<AtomicBool>,
    join_handle: Option<JoinHandle<()>>,
    active_label: String,
}

impl WasapiLoopbackHandle {
    /// Starts WASAPI loopback capture on a dedicated thread and waits synchronously for
    /// initialization to succeed (or fail) so the caller immediately knows the active capture label.
    pub fn start(mode: WasapiMode, tap: PcmTapHandle) -> Result<(Self, String), String> {
        #[cfg(target_os = "windows")]
        {
            win_impl::start_wasapi(mode, tap)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (mode, tap);
            Err("WASAPI loopback capture is only supported on Windows".to_string())
        }
    }

    pub fn active_label(&self) -> &str {
        &self.active_label
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for WasapiLoopbackHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(target_os = "windows")]
mod win_impl {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;

    use tracing::{info, warn};
    use wasapi::{
        deinitialize, get_default_device, initialize_mta, AudioClient, Direction, SampleType,
        ShareMode, WaveFormat,
    };

    use super::{WasapiLoopbackHandle, WasapiMode};
    use crate::audio::dsp::PcmTapHandle;

    const BUFFER_DURATION_HNS: i64 = 100_000; // 10ms in 100ns units
    const EVENT_TIMEOUT_MS: u32 = 25;

    /// Ensures COM MTA is cleanly uninitialized when the capture thread exits.
    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init_mta() -> Self {
            let hr = initialize_mta();
            // S_OK (0) or S_FALSE (1) mean COM was initialized for this thread and needs CoUninitialize.
            // RPC_E_CHANGED_MODE (negative HRESULT) means COM was already initialized in another mode.
            Self {
                should_uninit: hr.is_ok(),
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                deinitialize();
            }
        }
    }

    fn init_system_default_loopback() -> Result<(AudioClient, u32, usize, String), String> {
        let device = get_default_device(&Direction::Render)
            .map_err(|e| format!("Failed to get default WASAPI render device: {e}"))?;
        let mut audio_client = device
            .get_iaudioclient()
            .map_err(|e| format!("Failed to activate IAudioClient: {e}"))?;

        let sample_rate = audio_client
            .get_mixformat()
            .map(|wf| wf.get_samplespersec())
            .unwrap_or(48_000)
            .clamp(8_000, 192_000);

        let desired_format =
            WaveFormat::new(32, 32, &SampleType::Float, sample_rate as usize, 2, None);
        let block_align = desired_format.get_blockalign() as usize;

        audio_client
            .initialize_client(
                &desired_format,
                BUFFER_DURATION_HNS,
                &Direction::Capture,
                &ShareMode::Shared,
                true,
            )
            .map_err(|e| format!("Failed to initialize WASAPI system loopback client: {e}"))?;

        Ok((
            audio_client,
            sample_rate,
            block_align,
            "WASAPI System Loopback".to_string(),
        ))
    }

    fn init_process_loopback(pid: u32) -> Result<(AudioClient, u32, usize, String), String> {
        let sample_rate = 48_000_u32;
        let desired_format =
            WaveFormat::new(32, 32, &SampleType::Float, sample_rate as usize, 2, None);
        let block_align = desired_format.get_blockalign() as usize;

        let mut audio_client = AudioClient::new_application_loopback_client(pid, true)
            .map_err(|e| format!("Process loopback client activation failed for PID {pid}: {e}"))?;

        audio_client
            .initialize_client(
                &desired_format,
                BUFFER_DURATION_HNS,
                &Direction::Capture,
                &ShareMode::Shared,
                true,
            )
            .map_err(|e| format!("Process loopback initialize_client failed for PID {pid}: {e}"))?;

        Ok((
            audio_client,
            sample_rate,
            block_align,
            "WASAPI Process Loopback".to_string(),
        ))
    }

    pub fn start_wasapi(
        mode: WasapiMode,
        tap: PcmTapHandle,
    ) -> Result<(WasapiLoopbackHandle, String), String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop_flag);
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<String, String>>(1);

        let join_handle = thread::Builder::new()
            .name("synapse-wasapi-loopback".to_string())
            .spawn(move || {
                let _com = ComGuard::init_mta();

                let init_result = match mode {
                    WasapiMode::ProcessLoopback(pid) => match init_process_loopback(pid) {
                        Ok(ok) => Ok(ok),
                        Err(err) => {
                            warn!(
                                "WASAPI process loopback unavailable ({err}); falling back to system default loopback"
                            );
                            init_system_default_loopback()
                        }
                    },
                    WasapiMode::SystemDefault => init_system_default_loopback(),
                };

                let (audio_client, sample_rate, block_align, label) = match init_result {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = init_tx.send(Err(e));
                        return;
                    }
                };

                let h_event = match audio_client.set_get_eventhandle() {
                    Ok(h) => h,
                    Err(e) => {
                        let _ = init_tx.send(Err(format!("Failed to set WASAPI event handle: {e}")));
                        return;
                    }
                };

                let capture_client = match audio_client.get_audiocaptureclient() {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = init_tx
                            .send(Err(format!("Failed to acquire IAudioCaptureClient: {e}")));
                        return;
                    }
                };

                if let Err(e) = audio_client.start_stream() {
                    let _ = init_tx.send(Err(format!("Failed to start WASAPI loopback stream: {e}")));
                    return;
                }

                info!("Started {label} at {sample_rate}Hz stereo f32");
                let _ = init_tx.send(Ok(label.clone()));

                let silence_frames_timeout = ((sample_rate as usize * EVENT_TIMEOUT_MS as usize)
                    / 1000)
                    .max(256);
                let silence_buf = vec![0.0_f32; silence_frames_timeout * 2];
                let mut raw_buf: Vec<u8> = vec![0u8; 4096 * block_align];
                let mut f32_buf: Vec<f32> = Vec::with_capacity(8192);

                while !worker_stop.load(Ordering::Relaxed) {
                    // Wait up to 25ms for an audio packet event.
                    // On timeout (no audio rendering on system/process), push zeros so DSP envelopes decay cleanly.
                    if h_event.wait_for_event(EVENT_TIMEOUT_MS).is_err() {
                        if worker_stop.load(Ordering::Relaxed) {
                            break;
                        }
                        tap.push_wasapi_interleaved(&silence_buf, sample_rate);
                        continue;
                    }

                    // Drain all queued capture packets
                    while !worker_stop.load(Ordering::Relaxed) {
                        let next_frames = match capture_client.get_next_nbr_frames() {
                            Ok(Some(n)) if n > 0 => n as usize,
                            Ok(_) => break,
                            Err(e) => {
                                warn!("WASAPI get_next_nbr_frames error: {e}");
                                break;
                            }
                        };

                        let needed_bytes = next_frames * block_align;
                        if raw_buf.len() < needed_bytes {
                            raw_buf.resize(needed_bytes, 0);
                        }

                        match capture_client.read_from_device(&mut raw_buf[..needed_bytes]) {
                            Ok((frames_read, flags)) => {
                                let frames = frames_read as usize;
                                if frames == 0 {
                                    break;
                                }
                                let float_count = frames * 2;
                                if flags.silent {
                                    if f32_buf.len() < float_count {
                                        f32_buf.resize(float_count, 0.0);
                                    } else {
                                        f32_buf[..float_count].fill(0.0);
                                    }
                                    tap.push_wasapi_interleaved(&f32_buf[..float_count], sample_rate);
                                } else {
                                    f32_buf.clear();
                                    let byte_len = frames * block_align;
                                    for chunk in raw_buf[..byte_len].chunks_exact(4) {
                                        let sample = f32::from_le_bytes([
                                            chunk[0], chunk[1], chunk[2], chunk[3],
                                        ]);
                                        f32_buf.push(if sample.is_finite() { sample } else { 0.0 });
                                    }
                                    tap.push_wasapi_interleaved(&f32_buf, sample_rate);
                                }
                            }
                            Err(e) => {
                                warn!("WASAPI read_from_device error: {e}");
                                break;
                            }
                        }
                    }
                }

                let _ = audio_client.stop_stream();
                info!("Stopped {label}");
            })
            .map_err(|e| format!("Failed to spawn WASAPI loopback thread: {e}"))?;

        match init_rx.recv() {
            Ok(Ok(label)) => Ok((
                WasapiLoopbackHandle {
                    stop_flag,
                    join_handle: Some(join_handle),
                    active_label: label.clone(),
                },
                label,
            )),
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = join_handle.join();
                Err(e)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = join_handle.join();
                Err("WASAPI loopback thread exited unexpectedly during initialization".to_string())
            }
        }
    }
}
