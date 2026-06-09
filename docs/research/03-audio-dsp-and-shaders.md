# SYNAPSE Technical Research & Architecture Specification
## 03 — Fullscreen Immersion, Real-Time Audio DSP & Generative Shader Engine (Windows)

> **Scope:** Real-time audio capture (Direct PCM Tap + Windows WASAPI Loopback), 60Hz perceptual audio feature extraction in Rust, zero-jitter Tauri v2 binary IPC, five museum-grade WebGL2 / GLSL ES 3.00 generative art visualizer families, the unified Nous Optical Print post-processing pipeline, and adaptive fullscreen lyrics/instrumental editorial compositions.
> **Target Platform:** Windows 10 (2004+ / Build 20348+) & Windows 11 · Tauri v2 (Rust backend + Chromium WebView2 / ANGLE D3D11 frontend).

---

## 1. Executive Architecture Overview

SYNAPSE's audiovisual engine rejects generic audio visualization clichés (spectrum bars, pulsing concentric rings, oscillating oscilloscope lines). Instead, it functions as a **real-time computational printmaking instrument**: musical structure drives continuous physical, biological, and geometric GPU simulations, which are then resolved through an optical print compositor inspired by risograph plates, archival xerography, ordered dithering, and Nous Research's computational-art aesthetic.

```mermaid
flowchart LR
    subgraph Sources["Audio Ingestion Layer (Rust)"]
        S1["librespot Custom Sink\n(Direct PCM Tap)"]
        S2["Symphonia Local / NetEase\n(Direct PCM Tap)"]
        S3["WASAPI Process Loopback\n(Win10 20348+ / Win11)"]
        S4["WASAPI Default Endpoint\nLoopback (Fallback / Global)"]
    end

    subgraph Sync["Lock-Free Transport"]
        RB["rtrb SPSC RingBuffer\n(Interleaved f32 Stereo)"]
    end

    subgraph DSP["60Hz DSP Worker Thread (Rust)"]
        STFT["Dual-Resolution realfft\n(4096-pt Sub/Tonal + 1024-pt Transient)"]
        BANDS["6 Bark Bands + 32-Band Profile"]
        ONSET["SuperFlux ODF + Streaming HPSS"]
        TIMBRE["Centroid / Rolloff / Flatness / M-S Width"]
        ENV["Multi-Timescale Envelopes + AGC"]
        BEAT["Comb-Filter BPM + PLL Beat Phase"]
        MACRO["Macro Evolution Clock (Track Seed)"]
    end

    subgraph IPC["Tauri v2 Binary IPC"]
        CH["Channel<ipc::Response>\n256-byte Packed Float32 Frame @ 60Hz"]
    end

    subgraph GPU["WebView2 / WebGL2 (ANGLE D3D11)"]
        UBO["Single std140 UBO\nAudioUniforms (64 floats)"]
        SIM["Active Generative Family\n(Ping-Pong RGBA16F FBOs)"]
        PRINT["Nous Optical Print Stage\n(Pixelate -> Bayer/BlueNoise -> OKLab Palette -> Grain)"]
        COMP["Fullscreen Composition\n(Editorial Lyrics OR Gallery Canvas)"]
    end

    S1 & S2 & S3 & S4 --> RB --> STFT
    STFT --> BANDS & ONSET & TIMBRE
    BANDS & ONSET --> ENV & BEAT
    ENV & BEAT --> MACRO
    BANDS & ONSET & TIMBRE & ENV & BEAT & MACRO --> CH
    CH --> UBO --> SIM --> PRINT --> COMP
```

### Design Invariants
1. **Zero Audio Thread Blocking:** Audio capture callbacks (both Direct PCM Taps and WASAPI capture loops) perform zero heap allocations, zero mutex locks, and zero I/O—writing exclusively into pre-allocated lock-free SPSC ring buffers (`rtrb`).
2. **Audio-Visual Synchronization:** Direct PCM taps sit upstream of the OS audio buffer (~40–150 ms ahead of speakers). The DSP engine maintains a configurable delay ring matched to the active output sink's latency so transients visually detonate on the *heard* acoustic beat.
3. **Zero Main-Thread GC Jitter:** Audio frames stream over Tauri v2 binary `Channel<tauri::ipc::Response>` (256 bytes/frame = ~15.3 KB/s), bypass React state entirely, and upload into a single WebGL2 Uniform Buffer Object (`UBO`) once per `requestAnimationFrame`.
4. **Integrated-GPU First (60fps Locked):** All five visualizer families maintain 60fps at 1080p/1440p on Intel Iris Xe and AMD Radeon 780M iGPUs via `RGBA16F` simulation textures, decoupled internal simulation grids, and a dynamic frame-time governor.

---

## 2. Real-Time Audio Capture on Windows (Rust)

SYNAPSE implements a **Dual-Mode Audio Ingestion Router** (`AudioTapRouter`) with automatic priority selection and seamless hot-switching when playback source changes.

| Priority | Capture Mode | When Active | Latency | Isolation | OS Requirement |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1 (Primary)** | **Direct PCM Tap** | `librespot` native playback, local FLAC/MP3/WAV (`symphonia`), NetEase HTTP stream decoder | **0 ms** (sample-accurate; delay-compensated to speaker clock) | **100% isolated** (immune to Discord, Windows chimes, browser tabs) | All Windows |
| **2 (Fallback A)** | **WASAPI Process Loopback** | Embedded WebView playback (e.g., DRM/web player) or targeted external Spotify Desktop PID | ~10–20 ms | **Process-tree isolated** (`PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`) | Windows 10 Build 20348+ / Windows 11 |
| **3 (Fallback B)** | **WASAPI Default Endpoint Loopback** | External Spotify Connect device on same PC, system-wide visualizer mode, or older Win10 builds | ~10–25 ms | System output mix | Windows 10+ |

---

### 2.1 Mode A: Direct PCM Tap (Internal Audio Pipeline)

Whenever SYNAPSE owns the decoding pipeline, PCM frames are tapped *post-decode, pre-volume-attenuation* (or post-ReplayGain normalization, pre-user-volume slider) so that turning Windows/app volume down to quiet late-night listening levels **does not kill the visualizer**.

#### A1. `librespot` Custom Tap Sink (`librespot-playback` 0.6–0.8+)
In modern `librespot-playback` (Rust 1.85 / 2024 edition), decoded audio arrives at the `Sink` trait as `AudioPacket::Samples(Vec<f64>)` (interleaved stereo at 44.1 kHz). Instead of replacing the OS audio backend, SYNAPSE implements a transparent **Decorator Sink (`TapSink<S: Sink>`)** that wraps the real output sink (e.g., `rodio` / `cpal` / WASAPI sink):

```rust
use librespot_playback::audio_backend::{Sink, SinkResult};
use librespot_playback::convert::Converter;
use librespot_playback::decoder::AudioPacket;
use rtrb::Producer;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

pub struct TapSink<S: Sink> {
    inner: S,
    pcm_tx: Producer<f32>,          // Lock-free SPSC ring buffer to DSP thread
    sample_rate_hz: Arc<AtomicU32>, // Shared metadata (44100 for librespot)
    tap_enabled: Arc<std::sync::atomic::AtomicBool>,
}

impl<S: Sink> Sink for TapSink<S> {
    fn start(&mut self) -> SinkResult<()> {
        self.sample_rate_hz.store(44_100, Ordering::Relaxed);
        self.inner.start()
    }

    fn stop(&mut self) -> SinkResult<()> {
        self.inner.stop()
    }

    fn write(&mut self, packet: AudioPacket, converter: &mut Converter) -> SinkResult<()> {
        if self.tap_enabled.load(Ordering::Relaxed) {
            if let AudioPacket::Samples(ref samples) = packet {
                // Non-blocking chunk push into rtrb. Never stall playback if DSP lags.
                let count = samples.len();
                if let Ok(mut chunk) = self.pcm_tx.write_chunk_uninit(count) {
                    let (first, second) = chunk.as_mut_slices();
                    let split = first.len();
                    for (dst, &src) in first.iter_mut().zip(&samples[..split]) {
                        dst.write(src as f32);
                    }
                    for (dst, &src) in second.iter_mut().zip(&samples[split..]) {
                        dst.write(src as f32);
                    }
                    unsafe { chunk.commit_all(); }
                }
            }
        }
        // Forward unaltered packet to actual audio output sink
        self.inner.write(packet, converter)
    }
}
```

#### A2. Local Files (`symphonia`) & NetEase HTTP Stream Tap
Both local file decoding and NetEase Cloud Music progressive HTTP/FLAC/MP3 streams route through SYNAPSE's unified `SymphoniaDecoder` into a shared `AudioOutputEngine` (built on `cpal` WASAPI shared-mode render stream).
- **Exact Tap Point:** Inside the `cpal` render callback (or immediately prior to the output ring buffer with known latency `L_out`), convert decoded `AudioBufferRef` via `symphonia::core::audio::SampleBuffer<f32>` into interleaved stereo `f32` at the output device rate (44.1 kHz or 48 kHz).
- **Tapping Pre-Master-Volume:** Apply Track ReplayGain / LUFS normalization *before* tapping, and apply the user's master volume attenuation *after* tapping. This keeps visual reactivity calibrated at 10% listening volume identically to 100% volume.
- **Latency Compensation (Visual-Acoustic Alignment):** Because `librespot` / `symphonia` write packets into an output buffer ahead of DAC playback (typically 60–140 ms), the DSP worker maintains a circular delay line of `D = round(sink_latency_sec * sample_rate)` samples (or delays the emitted 60Hz `AudioAnalysisFrame` by `k = round(sink_latency_sec * 60.0)` frames, ~4–8 frames). Delaying the compact 256-byte analysis frames by 4–8 slots in a tiny ring buffer uses < 2 KB RAM and aligns visual transients within ±8 ms of acoustic output!

---

### 2.2 Mode B: Windows WASAPI Loopback Capture

When audio plays outside SYNAPSE's Rust decoders (e.g., an embedded WebView player, Spotify Connect on the local machine, or when the user enables **System Ambient Visualizer Mode**), SYNAPSE engages Windows WASAPI Loopback.

#### B1. Tier 1: Process Loopback (`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`)
Introduced in **Windows 10 Build 20348 / Windows 11**, Windows supports isolating loopback capture to a specific PID and its child process tree via `ActivateAudioInterfaceAsync` with `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` and `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`.

Using the `wasapi` crate (`AudioClient::new_application_loopback_client`):

```rust
use wasapi::{
    initialize_mta, AudioClient, Direction, SampleType, StreamMode, WaveFormat,
};

pub fn spawn_process_loopback(
    target_pid: u32,
    include_tree: bool,
    mut pcm_tx: rtrb::Producer<f32>,
    stop_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<(), Box<dyn std::error::Error>> {
    // COM must be initialized as MTA on the capture thread
    let _ = initialize_mta();

    // 1. Activate process loopback client (requires Win10 Build 20348+ / Win11)
    let mut audio_client =
        AudioClient::new_application_loopback_client(target_pid, include_tree)?;

    // 2. CRITICAL CAVEAT: GetMixFormat() and GetDevicePeriod() return E_NOTIMPL
    //    in process loopback mode! Supply an explicit 32-bit float stereo format.
    let desired_format = WaveFormat::new(32, 32, SampleType::Float, 48_000, 2, None);

    // 3. Initialize in Shared Event-Driven mode (10ms buffer = 100,000 hns)
    let mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: 100_000,
    };
    audio_client.initialize_client(&desired_format, Direction::Capture, mode, None)?;

    let h_event = audio_client.set_get_eventhandle()?;
    let capture_client = audio_client.get_audiocaptureclient()?;
    audio_client.start_stream()?;

    // Pre-allocated scratch buffer (no allocations in capture loop)
    let mut scratch = std::collections::VecDeque::<u8>::with_capacity(48_000 * 8);

    while !stop_flag.load(std::sync::atomic::Ordering::Relaxed) {
        // Timeout after 50ms so silence does not hang the loop or freeze decay envelopes
        if h_event.wait_for_event(50).is_ok() {
            while let Ok(Some(frames)) = capture_client.get_next_packet_size() {
                if frames == 0 {
                    break;
                }
                let (_read, flags) = capture_client.read_from_device_to_deque(&mut scratch)?;
                if flags.silent {
                    // AUDCLNT_BUFFERFLAGS_SILENT: push explicit zeros so envelopes decay cleanly
                    let samples = (frames as usize) * 2;
                    for _ in 0..samples {
                        let _ = pcm_tx.push(0.0);
                    }
                    scratch.clear();
                } else {
                    // Interpret raw little-endian f32 bytes and push to rtrb
                    while scratch.len() >= 4 {
                        let b = [
                            scratch.pop_front().unwrap(),
                            scratch.pop_front().unwrap(),
                            scratch.pop_front().unwrap(),
                            scratch.pop_front().unwrap(),
                        ];
                        let _ = pcm_tx.push(f32::from_le_bytes(b));
                    }
                }
            }
        } else {
            // Event timeout: target process is silent / paused. Push 16ms of zeros
            // so the DSP engine smoothly decays envelopes instead of freezing.
            for _ in 0..(48_000 / 60 * 2) {
                let _ = pcm_tx.push(0.0);
            }
        }
    }

    audio_client.stop_stream()?;
    Ok(())
}
```

**Critical Windows Process Loopback Engineering Notes:**
1. **Unsupported `IAudioClient` APIs:** `GetMixFormat()`, `GetDevicePeriod()`, `GetAudioClock()`, and `IAudioSessionControl` return `E_NOTIMPL` or `E_NOINTERFACE`. Always hard-specify `48000 Hz, 32-bit float, 2ch` with `autoconvert: true` (Windows Audio Engine handles SRC automatically via `AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM`).
2. **WebView2 PID Targeting:** WebView2 hosts audio playback in a child utility process (`msedgewebview2.exe --utility-sub-type=audio.mojom.AudioService`). Passing SYNAPSE's root PID with `include_tree = true` automatically captures all WebView2 audio children while excluding external OS notifications.
3. **OS Build Detection & Graceful Fallback:** Check Windows build number via `RtlGetVersion` (or catch `E_NOTIMPL` / `E_INVALIDARG` from `new_application_loopback_client`). On Windows 10 builds `< 20348`, transparently fall back to Tier 2 (Default Endpoint Loopback).

#### B2. Tier 2: Default Endpoint Loopback + Dynamic Device Switching
For global/external audio or older Windows 10 builds, SYNAPSE captures the default render endpoint with `AUDCLNT_STREAMFLAGS_LOOPBACK` (supported via `wasapi::AudioClient::new_default_device_client(Direction::Render)` or `cpal`'s `default_output_device()` + `default_output_config()` + `build_input_stream()`).

**Two Mandatory Windows WASAPI Loopback Guardrails:**
1. **The WASAPI Loopback Silence Stall:** In standard endpoint loopback mode, Windows stops delivering packets and stops signaling the capture event handle whenever *no* render client is actively streaming to the endpoint. SYNAPSE solves this cleanly by using `wait_for_event(25ms)` timeouts that synthesize zero-sample packets into `rtrb` (avoiding the power-draw hack of opening a dummy silent render stream, which can prevent Windows Modern Standby / audio DAC sleep).
2. **Hot-Swapping Default Output Devices (`IMMNotificationClient`):** When a user plugs in USB headphones or switches Bluetooth output, an endpoint-bound WASAPI loopback client does **not** follow the default device. SYNAPSE registers a lightweight `#[implement(IMMNotificationClient)]` COM listener via `windows-rs` on `IMMDeviceEnumerator::RegisterEndpointNotificationCallback`:
   - Listen for `OnDefaultDeviceChanged(eRender, role, _)`.
   - **Debounce 150 ms:** Windows fires `OnDefaultDeviceChanged` three times in rapid succession (`eConsole`, `eMultimedia`, `eCommunications`). Debouncing coalesces all three into a single clean teardown → re-bind cycle.
   - Also catch `AUDCLNT_E_DEVICE_INVALIDATED` inside the capture loop to immediately trigger re-initialization.

---

## 3. 60Hz Real-Time Audio Feature Extraction Engine (Rust)

The DSP engine runs on a dedicated high-priority OS thread (`THREAD_PRIORITY_ABOVE_NORMAL` on Windows) consuming interleaved stereo `f32` frames from `rtrb` and emitting a fixed 60Hz stream of perceptual, rhythmic, timbral, and structural features.

### 3.1 Dual-Resolution STFT (`realfft`)

A single FFT size forces a painful time-frequency tradeoff:
- A `1024`-sample FFT at 48 kHz has `46.875 Hz/bin`—far too coarse to resolve `20–60 Hz` sub-bass (only 1 bin!).
- A `4096`-sample FFT at 48 kHz has `11.72 Hz/bin`—excellent bass resolution, but its `85.3 ms` window smears crisp hi-hat and snare transients.

**SYNAPSE Solution — Dual-Resolution `realfft` Pipeline:**
Both transforms run in < **0.18 ms total per 60Hz tick** on a single modern x64 core using `realfft::RealFftPlanner<f32>` (which leverages `rustfft` AVX2/FMA SIMD kernels):

| Stream | FFT Size ($N$) | Window Function | Bin Width @ 48 kHz | Time Span | Used For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Long Spectral** | `4096` (2049 bins) | Blackman-Harris (4-term, -92 dB sidelobe) | `11.72 Hz` | `85.3 ms` | Sub-bass (`20–60 Hz`), Bass, 6 Bark Bands, 32-Band Bark Profile, Centroid, Rolloff, Flatness, Harmonic Sustain |
| **Short Transient** | `1024` (513 bins) | Hann | `46.88 Hz` | `21.3 ms` | SuperFlux Onset Detection, Kick/Snare/Hi-Hat Transient Impulses, Comb-Filter Beat Tracker |

**Hop Cadence:** At 60Hz (`16.667 ms`), the DSP thread drains newly arrived stereo samples (`~800` stereo frames at 48 kHz or `~735` at 44.1 kHz) into a sliding 4096-sample ring history (storing both **Mono Sum** $M = \frac{L+R}{2}$ and **Side Difference** $S = \frac{L-R}{2}$).

---

### 3.2 Perceptually Weighted 6-Band Bark/Mel Energy Bank

Raw linear FFT magnitude heavily over-weights bass due to the $\approx 1/f$ pink-noise spectral slope of recorded music. SYNAPSE integrates power spectral density across **6 perceptually spaced bands**, applies **per-band pink-tilt compensation** ($+3\text{ dB/octave}$ reference weighting relative to 1 kHz) plus **logarithmic compression** $\log_2(1 + \gamma \cdot E_b)$:

| Index | Band Name | Frequency Range | Bark Range | Pink Tilt Comp. | Primary Musical Content |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0` | **Sub-Bass** | `20 – 60 Hz` | `0.2 – 0.6` | `-3.0 dB` | 808 sub, kick fundamental, organ pedals |
| `1` | **Bass** | `60 – 250 Hz` | `0.6 – 2.5` | `-1.5 dB` | Kick punch, bass guitar, cello low end |
| `2` | **Low-Mid** | `250 – 500 Hz` | `2.5 – 4.8` | `0.0 dB` | Warmth, snare body, piano/guitar fundamentals |
| `3` | **Mid** | `500 – 2000 Hz` | `4.8 – 12.7` | `+1.5 dB` | Lead vocals, synth leads, harmonic core |
| `4` | **Upper-Mid** | `2000 – 6000 Hz` | `12.7 – 20.1` | `+3.0 dB` | Vocal presence, guitar bite, snare crack |
| `5` | **Brilliance** | `6000 – 16000 Hz` | `20.1 – 24.0` | `+4.5 dB` | Hi-hats, cymbals, air, reverb shimmer |

Additionally, a **32-band triangular Mel/Bark filterbank** (`20 Hz – 16 kHz`) is computed from the 4096-pt spectrum and compressed into `u_bark32[8]` (`vec4[8]` in the GPU UBO). This is **never** rendered as bars—instead, shaders sample it as a continuous 1D harmonic texture to modulate spatial frequencies, curl harmonics, and fractal fold weights.

---

### 3.3 SuperFlux Onset Detection & Streaming HPSS (Percussive vs Harmonic)

Standard spectral flux triggers incessant false onsets during sustained vocal vibrato, violin bow shifts, and analog synth LFOs. SYNAPSE implements **SuperFlux (Böck & Widmer, 2013)** with frequency-axis maximum filtering on the 32-band log-compressed short-window (`1024-pt`) spectrogram $X_{\text{log}}(n, m)$:

1. **Vibrato-Suppressing Max Filter (width = 3 bands):**
   $$X_{\text{max}}(n, m) = \max\Big(X_{\text{log}}(n, m-1),\; X_{\text{log}}(n, m),\; X_{\text{log}}(n, m+1)\Big)$$
2. **Half-Wave Rectified SuperFlux Novelty (history lag $\mu = 2$ frames $\approx 33\text{ ms}$):**
   $$SF^*(n) = \sum_{m=0}^{31} \max\!\Big(0,\; X_{\text{log}}(n, m) - X_{\text{max}}(n - \mu, m)\Big)$$
3. **Band-Split Percussive Onsets:** Computing $SF^*$ over sub-ranges isolates rhythmic instruments cleanly:
   - `onset_low` (`20–180 Hz`): Kick drum / sub impacts.
   - `onset_mid` (`180–2500 Hz`): Snare / clap / percussive chord stabs.
   - `onset_high` (`2500–16000 Hz`): Hi-hats / shakers / metallic clicks.
4. **Adaptive Thresholding & Peak Picking:**
   An onset impulse fires when $SF^*(n)$ is a local maximum over $[n-1, n]$, exceeds $\text{median}_{W=25}(SF^*) + \delta \cdot \text{MAD}_{W=25}(SF^*) + \epsilon_{\text{floor}}$ (where $W=25 \approx 416\text{ ms}$, $\delta = 1.6$), and respects a minimum inter-onset interval (IOI) of `70 ms` (`4` frames). Impulses are shaped with a fast exponential decay ($\tau = 110\text{ ms}$) for smooth shader consumption alongside a 1-frame impulse trigger.

#### Real-Time Causal Harmonic / Percussive Separation (Streaming HPSS)
To distinguish **sustained melodic pads/vocals** from **percussive attacks**, SYNAPSE maintains a causal 11-frame (`183 ms`) sliding ring of the 32 Bark log-magnitudes:
- **Harmonic Estimate** $H(n, m)$: Running temporal median of band $m$ over the last 11 frames (sustained notes persist across time).
- **Percussive Estimate** $P(n, m)$: Running spectral median across neighboring bands $[m-3 \dots m+3]$ at current frame $n$ (broadband drum hits span frequency instantaneously).
- **Wiener Soft Masks ($p=2$):**
  $$M_H(n,m) = \frac{H^2}{H^2 + P^2 + \varepsilon}, \qquad M_P(n,m) = \frac{P^2}{H^2 + P^2 + \varepsilon}$$
- Integrating weighted energies yields two orthogonal continuous signals:
  - **`harmonic_sustain` (`0.0–1.0`)**: Drives slow morphological drift, color saturation, fluid warmth, and camera glide.
  - **`percussive_energy` (`0.0–1.0`)**: Drives chromatic plate misregistration, PDE seeding bursts, contour fractures, and particle impulse kicks.

---

### 3.4 Timbral, Stereo & Multi-Timescale Dynamic Range Descriptors

| Feature | Mathematical Definition | Visual Role |
| :--- | :--- | :--- |
| **Spectral Centroid** | $C = \frac{\sum_k \log_2(f_k / 20) \cdot |X_k|}{\sum_k |X_k|}$, normalized to `[0, 1]` over `20 Hz – 12 kHz` | Shifts temperature/palette bias, spatial detail density, and raymarch fold angle |
| **Spectral Rolloff (85%)** | Smallest $f_R$ where $\sum_{k \le R} |X_k|^2 \ge 0.85 \sum |X_k|^2$, log-normalized `[0, 1]` | Modulates high-frequency stipple density & edge sharpening |
| **Spectral Flatness** | $\text{SFM} = \frac{\exp(\frac{1}{K}\sum \ln(|X_k|+\varepsilon))}{\frac{1}{K}\sum |X_k| + \varepsilon} \in [0, 1]$ | `0` = crystalline tonal geometry; `1` = xerographic grain / noise turbulence / static interference |
| **Stereo Width** | $W = \text{clamp}\!\left(\frac{\text{RMS}(L-R)}{\text{RMS}(L+R) + \text{RMS}(L-R) + \varepsilon} \cdot 2,\; 0, 1\right)$ | Widens curl flow divergence, fluid vorticity symmetry, and camera FOV |
| **Fast Envelope (`env_fast`)** | Asymmetric EMA on RMS: $\tau_{\text{atk}} = 6\text{ ms}$, $\tau_{\text{rel}} = 35\text{ ms}$ | Immediate rhythmic micro-breathing |
| **Groove Envelope (`env_med`)** | Asymmetric EMA on RMS: $\tau_{\text{atk}} = 30\text{ ms}$, $\tau_{\text{rel}} = 260\text{ ms}$ | Phrase-level kinetic momentum |
| **Section Intensity (`section_energy`)** | Slow EMA on perceptual loudness: $\tau_{\text{atk}} = 3.5\text{ s}$, $\tau_{\text{rel}} = 7.5\text{ s}$ | Governs **macro state**: quiet verses stay contemplative & sparse; climaxes transform density, contrast, and speed |
| **Dynamic Contrast (`crest_factor`)** | $\text{env\_fast} / (\text{section\_energy} + 0.05)$ clamped `[0, 2]` | Detects sudden drops & dramatic quiet-to-loud transitions |

#### Silence-Safe Automatic Gain Control (AGC)
To handle both heavily brickwalled electronic tracks (-5 LUFS) and quiet acoustic/classical recordings (-22 LUFS) without amplifying silence:
- Maintain a slow **running peak ceiling** $P_{\text{ref}}$ with fast attack ($\tau = 0.5\text{ s}$) and very slow release ($\tau = 18.0\text{ s}$), floored at `-42 dBFS` (`0.008` linear RMS).
- Apply a **noise gate** below `-58 dBFS` (`0.0012` linear RMS): when gated, `is_silent` smoothly ramps to `1.0`, letting all envelopes decay gracefully to a tranquil idle breathing state rather than pumping background noise.

---

### 3.5 Beat Phase, Tempo Estimation & Macro Evolution Clock

#### Comb-Filter Resonator Bank + Phase-Locked Loop (PLL)
Rather than brittle threshold-only BPM counters, SYNAPSE feeds the 60Hz SuperFlux ODF $SF^*(n)$ into a bank of **121 resonant comb filters** spanning `60–180 BPM` (`1 BPM` resolution):
- For each candidate lag $T_b = \text{round}(60 \cdot f_{\text{frame}} / \text{BPM})$ (with fractional linear interpolation), compute exponentially weighted comb energy:
  $$R_b(n) = (1 - \alpha) \cdot SF^*(n) + \alpha \cdot R_b(n - T_b), \qquad \alpha = 0.86$$
- Multiply $R_b$ by a log-Gaussian perceptual tempo prior centered at **120 BPM** ($\sigma = 0.45$ octaves) to resolve half-time/double-time octave ambiguity.
- **Beat Confidence (`beat_confidence` $\in [0, 1]$):** Ratio of peak comb resonance to mean resonance across all lags. When `beat_confidence < 0.35` (ambient, drone, rubato classical, intro), shaders seamlessly blend from phase-locked motion to continuous harmonic-drift motion—preventing artificial metronomic pulsing on beatless music!
- **Phase-Locked Loop (PLL):** Tracks `beat_phase` $\in [0, 1)$ advancing at $\Delta \phi = \frac{\text{BPM}}{60 \cdot 60}$, gently nudging phase error toward zero whenever a strong `onset_low` / `onset_global` coincides within $\pm 0.18$ of beat `0.0`. `bar_phase` tracks 4-beat measures $\in [0, 1)$.

#### Macro Evolution Clock (3–6 Minute Organic Arc)
Even with identical audio features, a 5-minute track feels stale if the visual system stays locked in one parameter basin. SYNAPSE computes a **Macro Evolution State**:
- **`track_seed` (`f32`):** Deterministic hash of `track_id` (or artist+title) mapped to `[0, 1000)`—so every song starts in a unique visual signature and color/morphological coordinate.
- **`track_progress` (`0.0–1.0`):** Playback position divided by track duration (falls back to slow 240s wrap when duration unknown).
- **`energy_odometer` (`f32`):** Monotonically increasing integral $\int_0^t (0.15 + 0.85 \cdot \text{section\_energy}(\tau))\, d\tau$ — advances slowly during quiet intros and sweeps rapidly through generative parameter space during energetic choruses.
- **`macro_vec` (`vec4`):** Four smooth, non-repeating incommensurate coordinates derived from `energy_odometer`, `track_seed`, and golden-ratio harmonics ($\phi = 1.6180339$, $\sqrt{2}$, $\sqrt{3}$), ensuring continuous visual metamorphosis over the full duration of a track.

---

### 3.6 Low-Overhead IPC Transport: Rust → WebGL2 (Tauri v2)

#### Transport Benchmark & Selection for Windows WebView2
| Transport Mechanism | Per-Frame Overhead (256 B @ 60Hz) | Serialization Cost | Latency | GC Pressure | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Tauri `app.emit()` (JSON) | High (JSON stringify + parse + UTF-8) | ~0.4–1.2 ms | 2–5 ms | High (temp objects/strings) | ❌ Reject |
| Localhost WebSocket (`127.0.0.1`) | Medium (TCP stack + WS framing + port mgmt) | Low (binary) | 1.0–3.5 ms | Low | ⚠️ Unnecessary stack overhead |
| **Tauri v2 `Channel<ipc::Response>` (Raw Binary)** | **Minimal (`chrome.webview.postMessage` binary bridge)** | **Zero (raw bytes → `ArrayBuffer`)** | **< 0.5 ms** | **Near-zero** | **✅ Selected** |

> **Critical Tauri v2 Pitfall:** Never type the channel as `Channel<Vec<u8>>`—because `Vec<u8>` implements `serde::Serialize`, Tauri serializes it into a JSON array of decimal integers (`[0, 128, 63, ...]`), causing catastrophic GC churn. Always send **`tauri::ipc::Response::new(bytes)`** (which uses `InvokeResponseBody::Raw` internally) and declare **`new Channel<ArrayBuffer>()`** on the TypeScript side.

#### Fixed 256-Byte Binary Frame Layout (`#[repr(C)]`, 64 × `f32`)
Designed to match WebGL2 `std140` Uniform Buffer Object alignment **byte-for-byte** (zero unpacking math in JS!):

```rust
use bytemuck::{Pod, Zeroable};

#[repr(C)]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct AudioAnalysisFrame {
    // vec4 0: Timing & Global State
    pub time_sec: f32,           // Monotonic render time
    pub dt_sec: f32,             // Frame delta (~0.01667)
    pub track_progress: f32,     // 0.0..1.0
    pub track_seed: f32,         // Deterministic per-track seed

    // vec4 1: Envelopes & Dynamics
    pub env_fast: f32,           // 35ms transient envelope
    pub env_med: f32,            // 260ms groove envelope
    pub section_energy: f32,     // 4-10s macro musical intensity
    pub crest_factor: f32,       // Dynamic punch / drop detector

    // vec4 2: 6 Perceptual Bands (0..3)
    pub band_sub: f32,           // 20-60 Hz
    pub band_bass: f32,          // 60-250 Hz
    pub band_low_mid: f32,       // 250-500 Hz
    pub band_mid: f32,           // 500-2000 Hz

    // vec4 3: 6 Perceptual Bands (4..5) + HPSS Separation
    pub band_upper_mid: f32,     // 2000-6000 Hz
    pub band_brilliance: f32,    // 6000-16000 Hz
    pub harmonic_sustain: f32,   // Streaming HPSS harmonic energy
    pub percussive_energy: f32,  // Streaming HPSS percussive energy

    // vec4 4: SuperFlux Onsets (decayed envelopes 0..1)
    pub onset_global: f32,
    pub onset_low: f32,          // Kick
    pub onset_mid: f32,          // Snare / stab
    pub onset_high: f32,         // Hi-hat / transient click

    // vec4 5: Timbre & Spatial
    pub spectral_centroid: f32,  // Brightness 0..1
    pub spectral_rolloff: f32,   // 85% energy cutoff 0..1
    pub spectral_flatness: f32,  // Tonal (0) vs Noise (1)
    pub stereo_width: f32,       // Mono (0) vs Wide Stereo (1)

    // vec4 6: Rhythm & Tempo
    pub bpm: f32,                // Estimated BPM (60..180)
    pub beat_phase: f32,         // 0..1 sawtooth per beat
    pub bar_phase: f32,          // 0..1 sawtooth per 4-beat bar
    pub beat_confidence: f32,    // 0..1 reliability weight

    // vec4 7: Macro Evolution Coordinates
    pub macro_a: f32,            // Smooth slow oscillator A
    pub macro_b: f32,            // Smooth slow oscillator B
    pub macro_c: f32,            // Smooth slow oscillator C
    pub energy_odometer: f32,    // Cumulative integrated intensity

    // vec4 8..15: 32-Band Bark/Mel Harmonic Texture (32 floats)
    pub bark32: [f32; 32],
}
// Exact size: 64 * 4 = 256 bytes (16 x vec4, native WebGL2 std140 UBO layout!)
```

#### Zero-GC Frontend Consumption & UBO Upload
```typescript
import { Channel, invoke } from '@tauri-apps/api/core';

export class AudioStreamBridge {
  // Pre-allocated persistent buffers: ZERO allocations per frame!
  private readonly latest = new Float32Array(64);
  private readonly interpolated = new Float32Array(64);
  private readonly channel = new Channel<ArrayBuffer>();
  private hasData = false;

  async start(): Promise<void> {
    this.channel.onmessage = (buf: ArrayBuffer) => {
      if (buf.byteLength === 256) {
        this.latest.set(new Float32Array(buf));
        this.hasData = true;
      }
    };
    await invoke('subscribe_audio_analysis', { channel: this.channel });
  }

  /** Called once per requestAnimationFrame — NEVER touches React state */
  uploadToUBO(gl: WebGL2RenderingContext, ubo: WebGLBuffer, displayDt: number): Float32Array {
    if (this.hasData) {
      // Smooth 120Hz/144Hz/240Hz monitor interpolation (critically damped lerp)
      const alpha = 1.0 - Math.exp(-displayDt * 38.0);
      for (let i = 0; i < 64; i++) {
        // Do not lerp wrapped phase sawtooths (indices 25, 26) or track_seed (3)
        if (i === 0 || i === 1 || i === 2 || i === 3 || i === 25 || i === 26) {
          this.interpolated[i] = this.latest[i];
        } else {
          this.interpolated[i] += (this.latest[i] - this.interpolated[i]) * alpha;
        }
      }
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.interpolated);
    }
    return this.interpolated;
  }
}
```
*Note on High-Refresh Monitors (120Hz / 144Hz / 240Hz):* Because the DSP streams at 60Hz while the display may refresh at 144Hz, exponential smoothing inside `uploadToUBO` keeps shader motion silky at native monitor refresh rate with zero stepping artifacts.

---

## 4. WebGL2 / ANGLE D3D11 Engineering Foundation

On Windows, Tauri v2's WebView2 executes WebGL2 through **Chromium ANGLE → Direct3D 11**. Designing specifically for ANGLE D3D11 avoids silent precision bugs and driver stalls:

1. **Mandatory Extensions & Format Capability Probe:**
   - Enable `EXT_color_buffer_float` (required to attach `RGBA16F` / `RG32F` / `R16F` textures to FBOs).
   - Enable `OES_texture_float_linear` (and verify `RGBA16F` linear filtering, which is core in WebGL2).
   - **Default Simulation Precision:** **`RGBA16F`** (`DXGI_FORMAT_R16G16B16A16_FLOAT` natively on D3D11). Half-float provides 11 bits of mantissa precision (~0.0005 resolution around `1.0`) at half the memory bandwidth of `RGBA32F` and supports hardware bilinear filtering everywhere. (For Gray-Scott, `RG16F` or `RGBA16F` avoids the 8-bit quantization stalling bug where $v$ freezes prematurely.)
2. **Strict Ping-Pong Resource Hazard Prevention:**
   - D3D11 forbids reading a texture while it is bound as an active render target view. Every ping-pong buffer encapsulates `{ readTex, writeFbo, swap() }` and explicitly unbinds texture slots only when necessary while ensuring `readTex !== writeFbo.attachment`.
3. **Full-Screen Triangle VAO (Zero Quad Seam):**
   - Render all passes using a single oversized clip-space triangle (`gl.drawArrays(gl.TRIANGLES, 0, 3)` with vertex positions generated procedurally from `gl_VertexID`—no vertex buffer needed, eliminates diagonal quad-seam overdraw).
4. **Unified GLSL ES 3.00 Audio UBO Header (Injected into Every Visualizer):**
   ```glsl
   #version 300 es
   precision highp float;

   layout(std140) uniform AudioUniforms {
       vec4 u_time;       // x: time_sec, y: dt, z: track_progress, w: track_seed
       vec4 u_env;        // x: env_fast, y: env_med, z: section_energy, w: crest_factor
       vec4 u_bands0;     // x: sub, y: bass, z: low_mid, w: mid
       vec4 u_bands1;     // x: upper_mid, y: brilliance, z: harmonic_sustain, w: percussive
       vec4 u_onsets;     // x: global, y: low(kick), z: mid(snare), w: high(hat)
       vec4 u_timbre;     // x: centroid, y: rolloff, z: flatness, w: stereo_width
       vec4 u_rhythm;     // x: bpm, y: beat_phase, z: bar_phase, w: beat_confidence
       vec4 u_macro;      // x: macro_a, y: macro_b, z: macro_c, w: energy_odometer
       vec4 u_bark32[8];  // 32 Bark-spaced spectral energy bands
   };

   layout(std140) uniform SceneUniforms {
       vec4 u_resolution; // xy: canvas px, zw: 1.0 / canvas px
       vec4 u_safe_zone;  // xy: normalized focal center offset, zw: lyric mask rect width/fade
       vec4 u_morph;      // x: family_blend, y: intensity_scale, z: motion_scale, w: is_silent
   };
   ```

---

## 5. Five Museum-Grade Generative Art Visualizer Families

All five families output a **continuous HDR/linear scalar & structural field** (`RGBA16F` scene buffer: `RGB` = pre-quantized linear color/luminance + structural accents, `A` = edge/depth/ink density mask) that feeds directly into **The Nous Optical Print Stage (§6)**.

---

### Family 1: MORPHOGENESIS (Anisotropic Gray-Scott Reaction-Diffusion)

**Aesthetic & Conceptual Identity:** Living biological woodcut / Turing printmaking. Organic cellular coral, dividing mitosis colonies, and labyrinthine brain-coral ridges that grow, bifurcate, and breathe like ink diffusing across damp archival paper—never static, never chaotic white noise.

#### Render Graph & FBO Topology
- **Simulation Grid:** Decoupled resolution (`512 × 288` at 16:9, scaling up to `640 × 360` on dGPU) in **`RGBA16F`** ping-pong buffers (`R = U` substrate, `G = V` catalyst, `B = temporal velocity ∂V/∂t`, `A = age/history trail`).
- **Sub-Stepping:** `6 to 10` PDE integration passes per rendered frame (auto-scaled to keep pattern growth velocity musical and numerically stable under explicit Euler integration).
- **Render Pass:** Upsamples `RGBA16F` state with bicubic/smooth gradient shading, computing surface normals $\nabla V$, Laplacian ridge curvature, and chemical age into the scene buffer.

#### Mathematical Formulation & Verified Pearson $F$-$k$ Regimes
$$\frac{\partial U}{\partial t} = D_u \nabla^2_{\mathbf{A}} U - UV^2 + F(1 - U), \qquad \frac{\partial V}{\partial t} = D_v \nabla^2_{\mathbf{A}} V + UV^2 - (F + k)V$$
where $D_u = 0.210$, $D_v = 0.105$ ($D_u = 2 D_v$), $\Delta t = 1.0$, and $\nabla^2_{\mathbf{A}}$ is an **anisotropic 9-point Laplacian** (center `-1.0`, cardinal `0.2 ± a`, diagonal `0.05 ∓ a`) where anisotropy angle $\theta$ slowly rotates with `u_macro.x` and `u_timbre.w` (stereo width), stretching cells into flowing directional striations!

SYNAPSE constrains $(F, k)$ strictly along a **safe spline inside Pearson's living crescent** so the simulation never dies out into blankness or floods solid:

| Musical Regime (`section_energy` + `macro_a`) | Pearson Morphology | Verified $(F, k)$ Anchor | Visual Behavior |
| :--- | :--- | :--- | :--- |
| Quiet / Contemplative (`0.0–0.25`) | **Solitons / Floating Spores** | `(0.030, 0.062)` | Isolated, breathing ink spores drifting serenely |
| Building Verse (`0.25–0.50`) | **Mitosis (Cell Division)** | `(0.0367, 0.0649)` | Cells pinch and split cleanly on harmonic swells |
| Driving Groove (`0.50–0.75`) | **Coral / Branching Dendrites** | `(0.0545, 0.0620)` | Branching botanical ink fronds expanding outward |
| Dense Climax (`0.75–1.00`) | **Labyrinth / Fingerprints** | `(0.042, 0.059)` ↔ `(0.029, 0.057)` | Tight, electric high-contrast maze ridges pulsing on beats |

#### Audio-to-Visual Mapping & Stability Guardrails
- **Sub-Bass (`u_bands0.x`)**: Slightly lowers kill rate $k$ by `-0.0025 * sub` (thickening coral walls) and increases diffusion radius subtly.
- **Harmonic Sustain (`u_bands1.z`)**: Drives smooth traversal along the Pearson $(F, k)$ spline + slow anisotropic rotation.
- **Percussive Onsets (`u_onsets.y` kick, `u_onsets.z` snare)**: Injects tiny, localized catalyst seeds (`V += 0.35`) at golden-angle spiral coordinates around the focal point (shifted away from `u_safe_zone`), triggering fresh expanding morphogenesis ripples!
- **Extinction Prevention Guardrail:** A lightweight periodic check (or analytical fallback inside the PDE shader: if `max_neighbor_V < 0.05` at 4 canonical seed loci, gently re-seed `V = 0.25`) guarantees the living colony can **never** permanently extinguish even after 30 seconds of silence.

---

### Family 2: CYBERNETIC TOPOGRAPHY (Domain-Warped fBM + Curl Flow + Quantized Strata)

**Aesthetic & Conceptual Identity:** Cartographic instrumentation meets cybernetic terrain print. Flowing elevation contours, iso-line terraces, sheared tectonic strata, and hair-thin mathematical datum reticles (crosshairs, coordinate ticks, slope vectors) etched directly into the shader field.

#### Render Graph & FBO Topology
- **Pass 1 — Curl-Advected Elevation Field (`RGBA16F` ping-pong, half-res `960 × 540`):**
  Computes a divergence-free 2D curl velocity field $\mathbf{v}(p) = (\frac{\partial \psi}{\partial y}, -\frac{\partial \psi}{\partial x})$ from 3-octave simplex potential $\psi$, advecting a multi-octave domain-warped fBM scalar heightfield $h(p, t) = \text{fBM}(p + \alpha\,\text{fBM}(p + \beta\,\mathbf{v}))$.
- **Pass 2 — Iso-Contour Extraction, Strata Quantization & Reticle Synthesis (full-res):**
  Derives screen-space analytical elevation derivatives (`fwidth(h)` for resolution-independent crisp contour lines!), terrace quantization bands, transient shear-glitch offsets, and procedural cartographic ticks/crosshairs locked to local elevation extrema.

#### Core GLSL ES 3.00 Contour & Tectonic Shear Kernel
```glsl
// Domain-warped elevation heightfield h in [0, 1]
float strataCount = mix(6.0, 22.0, clamp(u_env.z * 0.7 + u_timbre.x * 0.4, 0.0, 1.0));
// Tectonic horizontal pixel-strata fracture on snare/percussive hit
float bandId = floor(uv.y * mix(18.0, 64.0, u_timbre.z));
float shear = (hash11(bandId + floor(u_time.x * 12.0)) - 0.5)
              * u_onsets.z * 0.06 * smoothstep(0.25, 0.9, u_env.w);
float h = sampleHeight(uv + vec2(shear, 0.0));

// Resolution-independent crisp topographic iso-lines via screen-space derivatives
float contourVal = h * strataCount;
float contourDist = abs(fract(contourVal - 0.5) - 0.5) / max(fwidth(contourVal), 1e-4);
float isoLine = 1.0 - smoothstep(0.65, 1.45, contourDist);

// Major index contour every 4th level (thicker ink weight)
float majorDist = abs(fract(contourVal * 0.25 - 0.5) - 0.5) / max(fwidth(contourVal * 0.25), 1e-4);
float majorLine = 1.0 - smoothstep(0.9, 1.8, majorDist);

// Quantized terraced elevation fill + cartographic reticle grid
float terrace = floor(contourVal) / strataCount;
```

#### Audio-to-Visual Mapping
- **Section Energy (`u_env.z`)**: Controls topographic relief height and iso-contour density (`6` sparse serene rings in verses → `22` dense tectonic ridges in climaxes).
- **Spectral Centroid (`u_timbre.x`)**: Stretches domain-warp frequency and shifts camera elevation/zoom.
- **Harmonic Sustain (`u_bands1.z`)**: Smoothly drives curl-flow advection velocity so contours flow like liquid mercury without jitter.
- **Transient Hits (`u_onsets.y/z`)**: Triggers brief tectonic horizontal strata fractures along quantized bands + illuminates index contour lines and reticle crosshairs.
- **32-Band Bark Texture (`u_bark32`)**: Modulates octave weights of the elevation fBM so bass forms broad continental swells while upper-mids etch delicate micro-ridges.

---

### Family 3: SYNAPTIC FLUID / INK BLEED (Navier-Stokes + Chromatic Xerographic Feedback)

**Aesthetic & Conceptual Identity:** Risograph ink suspended in heavy mineral spirit. Tactile, viscous fluid clouds with unmistakable vorticity curls, where percussive energy splits cyan/magenta/ochre (or album-palette) ink plates slightly apart before capillary drag pulls them back into stippled halftone crystallization.

#### Render Graph & FBO Topology (Jos Stam Stable Fluids — WebGL2 Optimized)
To maintain locked 60fps on integrated GPUs, velocity/pressure solve at **`256 × 144`** (`RG16F` / `R16F`), while the advected chromatic ink/dye field runs at **`960 × 540`** (`RGBA16F`):

1. **Splat / Force Injection Pass:** Injects dipole vortex jets and ink plumes driven by audio transients & continuous orbital emitters (positioned away from `u_safe_zone`).
2. **Curl Pass (`R16F`, 256×144):** Computes scalar vorticity $\omega = \frac{\partial v_y}{\partial x} - \frac{\partial v_x}{\partial y}$.
3. **Vorticity Confinement Pass (`RG16F`, 256×144):** Reinjects swirling small-scale eddies lost to numerical diffusion: $\mathbf{f}_{\text{vort}} = \varepsilon_{\text{vort}} \cdot (\hat{\mathbf{N}} \times \omega)$ where $\hat{\mathbf{N}} = \frac{\nabla |\omega|}{|\nabla |\omega|| + \epsilon}$.
4. **Divergence Pass (`R16F`, 256×144):** $\nabla \cdot \mathbf{u}$.
5. **Pressure Jacobi Solver (`R16F` ping-pong, 256×144, `14` iterations):** Solves $\nabla^2 p = \nabla \cdot \mathbf{u}$ (14 Jacobi steps is visually indistinguishable from 40 for artistic ink advection while saving 65% GPU time).
6. **Gradient Subtract Pass (`RG16F`, 256×144):** Projects velocity onto divergence-free space $\mathbf{u} \leftarrow \mathbf{u} - \nabla p$.
7. **Velocity Advection (`RG16F`, 256×144)** + **Chromatic Split Ink Advection (`RGBA16F`, 960×540):**
   *Signature SYNAPSE Twist:* Instead of advecting RGB identically, R, G, and B channels sample velocity at slightly shifted curl offsets (`±u_onsets.x * 0.008`) and slightly differing dissipation rates—creating organic **risograph ink bleed halos** at fluid boundaries!

#### Audio-to-Visual Mapping & Stability Guardrails
- **Kick (`u_onsets.y`) & Sub-Bass (`u_bands0.x`)**: Fires deep low-frequency radial pressure impulses from rotating golden-angle emitters.
- **Snare / Hi-Hat (`u_onsets.z/w`)**: Spikes vorticity confinement ($\varepsilon_{\text{vort}}: 12 \rightarrow 38$) and chromatic channel-separation drift, tearing smooth ink ribbons into filigree curls.
- **Spectral Flatness (`u_timbre.z`)**: Modulates capillary ink-bleed diffusion (noisy distortion/cymbals cause fine xerographic ink feathering).
- **Section Energy (`u_env.z`)**: Controls dye dissipation half-life (quiet passages hold slow ghostly washes; climaxes saturate dense overlapping ink plates).
- **Numerical Guardrail:** Clamp velocity magnitude $\|\mathbf{u}\| \le 4.5$ and dye channels to `[0.0, 2.5]` every advection step to guarantee zero NaN/Inf blowup under extreme transient spikes.

---

### Family 4: HYPERBOLIC LATTICE / FRACTAL GEOMETER (Folded KIFS Raymarcher)

**Aesthetic & Conceptual Identity:** Brutalist mathematical sculpture rendered on an archival phosphor plotter. Infinite folded Kaleidoscopic Iterated Function Systems (KIFS / Mandelbox-inspired octahedral & icosahedral lattices) viewed through a slow orbital camera—stripped of shiny plastic 3D Phong shading and instead rendered via **ambient occlusion, distance-field contour hatching, and Sobel/normal phosphor edge-detection**.

#### Render Graph & FBO Topology
- **Pass 1 — Coarse Dynamic Raymarch (`RGBA16F`, scaled `0.5x` to `0.67x` viewport, e.g., `640 × 360` – `960 × 540`):**
  Because the Nous Optical Print stage intentionally applies coarse pixelation & dithering, raymarching at `0.5x–0.67x` native resolution looks *sharper and more authentically computational* while cutting raymarch fragment load by **55–75%**!
  - Outputs `R`: AO-modulated matte clay luminance, `G`: orbit-trap color index (maps cleanly into OKLab palette), `B`: normalized log-depth, `A`: analytical edge/curvature factor.
- **Pass 2 — Edge & Cross-Hatch Compositor (full-res):**
  Runs a 3×3 Roberts/Sobel edge operator over the depth (`B`) and normal/orbit-trap (`G`) buffers to extract razor-crisp architectural wireframe silhouettes and depth-fogged phosphor highlights.

#### Core GLSL ES 3.00 KIFS Folded Distance Estimator
```glsl
vec2 mapKIFS(vec3 p) {
    float scale = mix(1.85, 2.35, u_env.z * 0.6 + u_macro.x * 0.4);
    vec3 offset = vec3(
        1.0 + 0.25 * sin(u_macro.y * 6.2831),
        0.9 + 0.30 * u_bands0.y,            // Bass swells lattice ribs
        1.1 + 0.22 * u_timbre.x             // Centroid sharpens fold pitch
    );
    float rotA = u_macro.x * 0.65 + u_bands1.z * 0.28; // Harmonic sustain rotation
    float rotB = u_macro.z * 0.45 + u_onsets.y * 0.14; // Subtle kick fold pulse
    mat2 mA = rot2(rotA);
    mat2 mB = rot2(rotB);

    float trap = 1e6;
    float s = 1.0;
    // Fixed 7 iterations (strictly bounded for predictable GPU frame time!)
    for (int i = 0; i < 7; i++) {
        p = abs(p);
        if (p.x < p.y) p.xy = p.yx;
        if (p.x < p.z) p.xz = p.zx;
        if (p.y < p.z) p.yz = p.zy;
        p.xy = mA * p.xy;
        p.yz = mB * p.yz;
        p = p * scale - offset * (scale - 1.0);
        // Box-fold clamp prevents unbounded divergence
        p.z = max(p.z, -0.5 * offset.z * (scale - 1.0));
        s *= scale;
        trap = min(trap, dot(p, p));
    }
    float dist = (length(p) - 1.15) / s;
    return vec2(dist, clamp(log2(trap + 1.0) * 0.28, 0.0, 1.0));
}
```

#### Audio-to-Visual Mapping & Performance Budget
- **Step Budget:** Hard cap of **44 raymarch steps** with distance-proportional hit epsilon ($\epsilon(t) = 0.0018 \cdot t$) and early far-plane bailout ($t > 14.0$). Combined with `0.55x` render scale, this holds **< 4.2 ms** on Intel Iris Xe.
- **Bar Phase (`u_rhythm.z`) & Harmonic Sustain (`u_bands1.z`)**: Drives smooth camera orbital flight through the hyperbolic cavern (weighted by `beat_confidence` so ambient tracks float weightlessly).
- **Spectral Centroid (`u_timbre.x`)**: Morphs KIFS symmetry from monolithic Brutalist slabs (dark low centroid) to intricate cathedral-like filigree (bright high centroid).
- **Percussive Hits (`u_onsets.x`)**: Flashes the depth-edge phosphor contour lines and triggers a brief FOV/focal-plane shift.

---

### Family 5: CELLULAR STRATA / STIPPLED PARTICLE SWARM (GPU Feedback Pointillism + Voronoi Interference)

**Aesthetic & Conceptual Identity:** Archival stipple engraving meets generative stochastic pointillism & Voronoi crystal interference. During quiet acoustic passages, tens of thousands of delicate ink grains drift like dust motes over subtle Voronoi cell ridges; during climaxes, phase-locked Moiré interference patterns and cellular crystallization erupt across the canvas in high-contrast acid-risograph waves.

#### Render Graph & FBO Topology
- **Pass 1 — GPU Particle Advection (Ping-Pong State Textures `128 × 128 = 16,384` particles, `RGBA32F`):**
  *Why `RGBA32F` for particle state?* Only `16,384` texels (`256 KB` total VRAM!)—negligible bandwidth, while 32-bit float guarantees smooth sub-pixel particle coordinates `(pos.x, pos.y, vel.x, vel.y)` without half-float snapping!
  - Particles are guided by a curl-noise vector field + Voronoi cell-edge attractors (crystallizing along cell boundaries during tonal passages, scattering into stochastic stipple clouds during noisy/flatness-high passages).
- **Pass 2 — Point-Sprite Splatter (`gl.POINTS` with additive `RGBA16F` trail accumulation buffer, `0.75x` viewport):**
  - Renders all `16,384` particles in a **single instanced/point draw call** into a decayed feedback buffer (`trail *= mix(0.86, 0.96, harmonic_sustain)`), yielding dense stippled ink trails with almost zero GPU cost (< 0.8 ms).
- **Pass 3 — Dual-Scale Voronoi & Moiré Interference Compositor (full-res):**
  - Evaluates smooth Worley/Voronoi distance-to-edge ($F_2 - F_1$) modulated by `u_bark32` spatial frequencies, compositing the stippled particle density over crystallographic strata and climax-reactive halftone Moiré rings.

#### Audio-to-Visual Mapping
- **Quiet Passages (`section_energy < 0.25`)**: Low particle velocity, sparse fine ink stippling, subtle slow Voronoi cell drift—airy negative space dominates.
- **Spectral Flatness (`u_timbre.z`)**: Blends between **Crystal Lattice Lock** (tonal notes snap particles onto clean Voronoi cell edges) and **Stochastic Ink Cloud** (cymbals/noise disperse particles into organic stipple storms).
- **Percussive Onsets (`u_onsets.y/z/w`)**: Applies radial shockwave velocity impulses to particles and briefly flips Voronoi ridge polarity (ink-on-paper ↔ paper-on-ink flash on major drops).
- **Climax (`section_energy > 0.75`)**: Activates dual-frequency Moiré interference waves coupled to `u_rhythm.y` (beat phase), producing vivid acid-risograph op-art strata.

---

### Summary Comparison of the 5 Visualizer Families

| Family | Core Mathematical Engine | Internal Sim Cost (Iris Xe 1080p) | Quiet Passage Feel | Climax Transformation |
| :--- | :--- | :--- | :--- | :--- |
| **1. Morphogenesis** | Anisotropic Gray-Scott PDE (8 substeps) | ~3.1 ms | Floating breathing ink spores | Dense electric labyrinth coral |
| **2. Cybernetic Topography** | Domain-Warped fBM + Curl Flow + `fwidth` Contours | ~2.4 ms | Sparse serene cartographic elevation rings | Fractured multi-strata terrain + glowing reticles |
| **3. Synaptic Fluid** | Stable Fluids Navier-Stokes + Chromatic Bleed | ~3.6 ms | Translucent watercolor / ink washes | High-vorticity split-plate risograph storms |
| **4. Hyperbolic Lattice** | 7-Iter KIFS Raymarcher + Edge Plotter | ~4.2 ms | Monolithic dark Brutalist monoliths | Intricate glowing wireframe fractal cathedral |
| **5. Cellular Strata** | 16k GPU Particle Swarm + Voronoi Moiré | ~2.1 ms | Delicate drifting archival ink dust | High-contrast crystallized op-art interference |

---

## 6. Unified Post-Processing Pipeline: "The Nous Optical Print Stage"

Every visualizer family terminates in a **single unified GLSL ES 3.00 fragment compositor** (`nous_optical_print.frag`) that enforces SYNAPSE's cohesive computational-art visual language while exposing per-family defaults and user-tunable sliders.

```mermaid
flowchart LR
    IN["Scene FBO (RGBA16F)\nRGB: Linear Color/Luma\nA: Edge/Ink Density"]
    S1["1. Coarse Pixelation\nGrid (1x–6x Block Quantize)"]
    S2["2. Transient Chromatic\nPlate Misregistration (R/G/B)"]
    S3["3. Ordered 8×8 Bayer &\n64×64 Blue-Noise Stippling"]
    S4["4. Perceptual OKLab\n5-Stop Palette Quantization"]
    S5["5. Paper Fiber Grain,\nHalftone & Subtle CRT Scanline"]
    S6["6. Safe-Zone Contrast\nVignette (Lyrics Mode)"]
    OUT["Display Backbuffer"]

    IN --> S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> OUT
```

### Stage-by-Stage Technical Specification

#### Stage 1: Variable Coarse Pixelation Grid (`u_pixel_size`: `1.0` – `6.0` CSS px)
Snaps sampling coordinates to discrete virtual print cells before dithering and palette lookup:
```glsl
float cellPx = max(1.0, round(u_pixel_size * u_dpr));
vec2 gridCoord = floor(gl_FragCoord.xy / cellPx);
vec2 sampleUV = (gridCoord + 0.5) * cellPx * u_resolution.zw;
```
- User slider: `Fine (1x)` · `Crisp Print (2x, default)` · `Editorial Block (3x)` · `Chunky Bit-Art (4x–6x)`.
- Optional audio-reactive micro-quantize: subtle momentary `+1x` coarse step on heavy snare drops when `dynamic_pixel_pulse` is enabled.

#### Stage 2: Transient-Driven Chromatic Plate Displacement
Simulates physical misregistration of offset risograph ink plates when struck by percussive transients:
- Radial + directional offset vector $\vec{\delta} = \hat{\mathbf{r}} \cdot (0.0015 + 0.011 \cdot \text{onset\_global} \cdot \text{crest\_factor}) \cdot u_{\text{chroma\_strength}}$.
- Samples Red at `sampleUV + δ`, Green at `sampleUV`, Blue at `sampleUV - δ` (re-quantized to `gridCoord` so chromatic fringes stay razor-pixelated rather than blurry!).

#### Stage 3: Ordered 8×8 Bayer Dithering & Pre-Baked Blue-Noise Stippling
Rather than smooth 8-bit banding, gradients resolve into tactile halftone patterns. SYNAPSE supports blending between two deterministic dither matrices (indexed by `gridCoord` so dithering operates cleanly at the pixelated block level):
1. **8×8 Ordered Bayer Matrix** (computational retro/plotter aesthetic, computed via bit-interleaving math or a `8×8 R8` nearest-repeat texture):
   - Zero temporal flicker on static regions, iconic crosshatch tonal transitions.
2. **64×64 Pre-Baked Void-and-Cluster Blue-Noise Texture (`R8`, `GL_REPEAT`)**:
   - Eliminates visible low-frequency grid symmetry, producing museum-grade **stochastic archival ink stippling** (approximating Atkinson/Floyd-Steinberg print texture in $O(1)$ parallel fragment shader time!).
   - Subtle temporal phase shift only when `u_timbre.z` (spectral flatness) is high to mimic analog xerographic grain shimmer.

#### Stage 4: Perceptual OKLab Palette Quantization
Standard sRGB Euclidean distance produces muddy greens and wrong perceptual brightness matches. SYNAPSE converts linear sRGB to **Björn Ottosson's OKLab space** `(L, a, b)` directly in GLSL (~12 ALU ops), applies the scaled Bayer/Blue-Noise dither threshold along the luminance & chroma ramp, and selects the closest color from an active **5-Color Ordered Ink Palette** (`C0` Deep Ground/Ink → `C1` Shadow → `C2` Midtone → `C3` Primary Accent → `C4` Paper/Highlight):

```glsl
vec3 linearSrgbToOklab(vec3 c) {
    float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
    float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
    float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
    float l_ = pow(max(l, 0.0), 1.0 / 3.0);
    float m_ = pow(max(m, 0.0), 1.0 / 3.0);
    float s_ = pow(max(s, 0.0), 1.0 / 3.0);
    return vec3(
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    );
}
```

##### Auto-Extracted Album Cover Palette (Rust Backend)
When a new track loads, Rust downsamples the album cover to `64 × 64`, converts pixels to OKLab, and runs **weighted k-means++ (`k = 6`, 12 iterations, < 1 ms)** with a **Cognitive Maximalism Legibility Constraint**:
1. Sort clusters by OKLab lightness $L$.
2. Enforce minimum luminance contrast between `C0` (ground, clamped $L \in [0.08, 0.18]$ for dark-mode safety unless light parchment theme chosen) and `C4` (highlight, $L \in [0.84, 0.96]$).
3. Select the highest-chroma surviving cluster as `C3` (Primary Accent) and boost saturation slightly if the album cover is washed out—ensuring even muddy or low-contrast album art yields crisp, gallery-worthy prints.

##### 6 Curated Cognitive Maximalism Palettes
| Palette Name | `C0` Deep Ground | `C1` Shadow Ink | `C2` Midtone | `C3` Signal Accent | `C4` Highlight / Paper | Aesthetic Reference |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Nous Parchment / Olive** | `#141813` | `#2E3A28` | `#606F49` | `#B5C48B` | `#EFECE2` | Botanical monograph / Nous editorial |
| **Acid Riso** | `#0E0D14` | `#2C1B5E` | `#00A878` | `#FF3B6B` | `#F4F1DE` | Dual-drum fluorescent risograph |
| **Phosphor CRT** | `#070B08` | `#0E2B18` | `#1F6E3D` | `#4BF27E` | `#D8FFE4` | Tektronix / P31 green oscilloscope |
| **Cobalt Xerograph** | `#0A1024` | `#162E7A` | `#2E62D6` | `#84B3FF` | `#F2F4F8` | Klein blue / cyanotype blueprint |
| **Infrared Signal** | `#120A0D` | `#4B1221` | `#B02124` | `#FF6B2B` | `#FBE8C8` | Thermal telemetry / darkroom litho |
| **Monochrome Woodcut** | `#0D0D0C` | `#2B2A27` | `#66645E` | `#B5B2A8` | `#F3EFE6` | Japanese woodblock / archival ink |

#### Stage 5: Xerographic Paper Fiber, Halftone & Subtle CRT Modulation
- **Archival Paper Fiber (`u_grain_amount`):** Multiplies final output by a seamless `256 × 256` tileable paper-fiber & dry-toner noise texture (`±3.5%` luminance modulation) so flat solid regions feel tactile like matte cotton stock rather than sterile digital RGB.
- **Optional CRT Scanline / Halftone Dot Mask (`u_scanline_amount`, default `0.12`):** Gentle sinusoidal horizontal scanline modulation scaled to display pixel density (strictly avoiding Moiré aliasing against `u_pixel_size` by locking scanline period to `cellPx`).

#### Stage 6: Seamless Transitions (Track-to-Track & Family-to-Family)
1. **Track-to-Track Morphing (1.8 seconds):**
   - Interpolate all 5 palette colors smoothly in **OKLab space** (avoids muddy gray midpoints seen in RGB lerps!).
   - Crossfade `track_seed` influence while gently resetting `energy_odometer` drift, so the current generative simulation *evolves* into the new track's mood rather than hard-cutting to black.
2. **Visualizer Family Crossfade (1.2 seconds — Bayer Dither-Dissolve):**
   - When switching from Family A → Family B, SYNAPSE briefly runs both simulation engines for `1.2 s` and transitions via an **ordered Bayer threshold dissolve** (`step(bayer8x8(gridCoord), easeInOutCubic(t))`) rather than muddy alpha blending! The outgoing print dissolves pixel-by-pixel into the incoming print plate like a computational screen-wipe, then Family A's FBOs are immediately released to free VRAM.

---

## 7. Fullscreen Composition System: Lyrics & Instrumental Modes

Fullscreen Immersion adapts cleanly to both **synced-lyrics tracks** and **instrumental / no-lyrics tracks** without treating lyrics as an awkward floating overlay pasted on top of an unrelated shader.

```mermaid
flowchart TD
    TRACK["Active Track Loaded"] --> CHECK{"Synced Lyrics\nAvailable & Enabled?"}
    CHECK -- Yes --> LYRIC["Mode 1: Asymmetric Editorial Lyrics\n- 62/38 split (Shader focal shifted via u_safe_zone)\n- Word-by-word kinetic sweep + Translation + Romanization\n- Automatic Contrast Protection Scrim"]
    CHECK -- No / Instrumental / User Pure Canvas --> GALLERY["Mode 2: Uninterrupted Gallery Canvas\n- u_safe_zone = vec4(0) (Full-bleed centered art)\n- Auto-hiding Corner Telemetry HUD (4s idle fade)\n- Optional Pinned Micro-Telemetry Strip"]
```

### 7.1 Mode 1: Synced Lyrics Composition (Asymmetric Editorial Layout)

#### Layout Geometry & Shader Safe-Zone Coupling
- **16:9 / 16:10 Desktop:** Asymmetric **62% Art Canvas (left) / 38% Editorial Typography Rail (right)** (or mirrored user preference), with the WebGL2 canvas remaining **100% full-bleed behind the entire viewport**—never boxed in a hard rectangle!
- **21:9 Ultrawide:** **66% Art Canvas / 34% Typography Rail** with generous editorial margins (`clamp(48px, 6vw, 112px)`).
- **Dynamic Focal Shift (`u_safe_zone`):** Passing `u_safe_zone = vec4(-0.18, 0.0, 0.38, 1.0)` tells all 5 visualizer families to bias their PDE seeding loci, fluid emitters, raymarch camera look-at target, and particle attractors toward the open 62% canvas area, leaving calmer negative space beneath the lyric column!

#### Expressive Kinetic Typography (Zero-Jank 60fps Sync)
- **Typographic Hierarchy:**
  - *Active Line (Primary):* Large editorial grotesque or serif display (`clamp(28px, 3.2vw, 48px)`, weight 600, tight tracking `-0.025em`).
  - *Word-by-Word / Syllable Highlight:* Driven directly from the playback clock inside a `requestAnimationFrame` loop updating a single CSS custom property (`--word-progress: 0..1`) on the active word spans—using GPU-composited `linear-gradient` + `background-clip: text` for silky ink-fill sweeps with **zero React re-renders during playback**.
  - *Romanization (e.g., Pinyin / Romaji / Revised Romanization):* Crisp small-caps monospace (`13–15px`, `0.06em` tracking, 68% opacity) tucked directly above or beneath the primary line.
  - *Translation:* Clean secondary editorial text (`18–22px`, 78% opacity) gliding smoothly in lockstep with the active line via GPU `transform: translate3d()` spring curves.
  - *Past / Upcoming Context Lines:* 2 lines above, 3 lines below with progressive opacity attenuation (`0.38 → 0.18`) and subtle vertical blur (`0px → 1.5px`) so focus remains effortlessly anchored.

#### Automatic Real-Time Contrast Protection (WCAG AAA / APCA Lc ≥ 75)
Bright climax bursts in generative shaders can render white or dark text unreadable if left unguarded. SYNAPSE enforces **three-layer contrast protection**:
1. **Palette-Derived Ink Polarity:** Text color automatically binds to the active palette's highest-luminance tone (`C4`, e.g., `#EFECE2` on dark ground) or deepest ink (`C0`) if the user selects an inverted parchment-ground mode.
2. **Directional Optical Ink-Veil (Inside Shader Stage 6):** Across the typography rail (`u_safe_zone.z`), the final post-pass applies a smooth cosine-eased darkening/desaturation veil (`mix(color, C0, 0.62 * mask)`) that preserves the dithered texture & paper grain underneath while capping background luminance behind lyrics to OKLab $L \le 0.22$.
3. **Micro-Halo Fallback:** Subtle `text-shadow: 0 1px 12px rgba(C0, 0.45)` ensures glyphs remain razor-sharp even if a sharp transient edge crosses the margin.

---

### 7.2 Mode 2: Instrumental / No-Lyrics Gallery Canvas

When a track has no synced lyrics (instrumental, ambient, electronic, classical) or when the user presses `L` / `Pure Canvas`:
- `u_safe_zone` smoothly interpolates to `vec4(0.0)` over `0.8 s`: the generative artwork expands to a symmetrical, full-bleed museum canvas with zero text clutter and zero contrast veil.
- **Collapsible Minimal Telemetry HUD:**
  - Anchored bottom-left & bottom-right in crisp `11px` tabular monospace (`JetBrains Mono` / `IBM Plex Mono`) styled like scientific archival print registration marks:
    - *Bottom-Left:* Miniature dither-framed album cover (`44 × 44 px`), Track Title, Artist, sleek 2px progress hair-line.
    - *Bottom-Right (Technical Telemetry):* Live readouts of engine state — e.g.:
      `MORPHOGENESIS // F:0.054 k:0.062 // 124 BPM // DIRECT PCM · 48kHz`
  - **Auto-Hide Behavior:** Fades smoothly to `opacity: 0` after `4.0 s` of pointer/keyboard inactivity (unless user pins the HUD with `I` key), leaving a 100% pure audiovisual artwork.

---

## 8. Performance Budget, Thermal Guardrails & Failure Modes

### Frame Time Budget (Target: 60.0 fps = `16.67 ms`, Guardrail: `< 12.0 ms`)

| Subsystem | Thread | Target Budget | Peak Budget (iGPU) |
| :--- | :--- | :--- | :--- |
| Audio Capture (`rtrb` push) | Audio / WASAPI Thread | `< 0.05 ms` | `0.15 ms` |
| Dual `realfft` + SuperFlux + HPSS + Comb BPM | Dedicated Rust DSP Thread | `0.25 ms` | `0.60 ms` |
| Tauri v2 Binary `Channel` IPC (256 B) | IPC Bridge | `0.10 ms` | `0.30 ms` |
| JS `UBO` Interpolation & Upload | WebView2 Main Thread | `0.15 ms` | `0.35 ms` |
| Active Visualizer Family (Ping-Pong FBOs) | GPU (ANGLE D3D11) | `2.5–4.2 ms` | `6.5 ms` |
| Nous Optical Print Post-Pass | GPU (ANGLE D3D11) | `1.1 ms` | `2.0 ms` |
| Lyrics Kinetic Typography / HUD | Browser Compositor | `0.4 ms` | `0.9 ms` |
| **Total Frame Time** | **End-to-End** | **`~5.5 ms`** | **`< 11.0 ms`** |

### Dynamic Resolution Governor & Power Hygiene
1. **Adaptive Simulation Scaling:** Track rolling 60-frame `requestAnimationFrame` delta. If frame time exceeds `15.0 ms` for 2 consecutive seconds, step internal simulation resolution multiplier down smoothly (`1.0 → 0.8 → 0.65`) and reduce Gray-Scott substeps (`8 → 6`) or KIFS max steps (`44 → 32`). Step back up after 5 seconds of `< 10.0 ms` frames.
2. **Occlusion & Minimized Suspension:** Listen to `document.visibilityState` and Tauri window minimize/occlusion events. When hidden, pause the WebGL2 render loop and throttle DSP IPC emissions to `0 Hz` (leaving audio playback completely unaffected) so SYNAPSE consumes `< 0.5%` CPU and `0%` GPU in the background!
3. **WebGL Context Loss Recovery (`webglcontextlost`):** Windows GPU driver resets (TDR) or docking-station switches can invalidate the ANGLE D3D11 context. SYNAPSE traps `webglcontextlost` (`e.preventDefault()`), pauses simulation passes, and cleanly rebuilds shaders, FBOs, UBOs, and blue-noise textures on `webglcontextrestored` with zero UI crash.

---

## 9. Recommended Rust & Frontend Dependency Stack

| Layer | Crate / Package | Purpose | Notes |
| :--- | :--- | :--- | :--- |
| **Audio Ring Buffer** | `rtrb = "0.3"` | Lock-free SPSC PCM transport | Zero-alloc, real-time safe |
| **FFT / DSP** | `realfft = "3.4"` (`rustfft`) | SIMD-accelerated real-to-complex STFT | AVX2/FMA automatic dispatch |
| **Binary Casting** | `bytemuck = { version = "1", features = ["derive"] }` | Zero-copy `AudioAnalysisFrame` → `&[u8]` | Guaranteed `#[repr(C)]` Pod safety |
| **WASAPI Capture** | `wasapi = "0.17+"` + `windows = "0.58+"` | Process Loopback (`20348+`) + `IMMNotificationClient` | Direct COM control & clean error handling |
| **Audio Output / Fallback** | `cpal = "0.15+"` | WASAPI shared output & endpoint loopback fallback | Shared across `symphonia` & `librespot` |
| **Color Extraction** | `palette = "0.7"` (or lightweight internal OKLab) | Album art k-means++ OKLab 5-color extraction | < 1ms on 64×64 downsampled cover |
| **Frontend WebGL2** | **Custom Minimal WebGL2 Engine (~900 LOC TS)** | Ping-pong FBOs, UBO, shader hot-reload, post-stage | Prefer zero-overhead raw WebGL2 over Three.js for full FBO/D3D11 hazard control & tiny bundle size |

---

## 10. Implementation Sequence Checklist

1. **Phase 1 — Rust Audio Ingestion & DSP Core:** Implement `rtrb` PCM router, `TapSink<S>` for `librespot`, `symphonia` PCM tap, WASAPI Process Loopback + `IMMNotificationClient` fallback, and the 60Hz `realfft` + SuperFlux + HPSS + Comb-Filter DSP worker emitting the 256-byte `AudioAnalysisFrame`.
2. **Phase 2 — Tauri v2 Binary IPC & WebGL2 Runtime:** Wire `Channel<tauri::ipc::Response>` → `AudioStreamBridge` → `AudioUniforms` UBO; build the ping-pong FBO manager, full-screen triangle pipeline, and **Nous Optical Print Stage** (with blue-noise texture + 6 curated OKLab palettes + album-art OKLab extractor).
3. **Phase 3 — Five Generative Art Families:** Implement and artistically tune *Morphogenesis*, *Cybernetic Topography*, *Synaptic Fluid*, *Hyperbolic Lattice*, and *Cellular Strata* with Bayer dither-dissolve transitions.
4. **Phase 4 — Fullscreen Editorial Compositions & Telemetry HUD:** Build the asymmetric synced-lyrics layout (`u_safe_zone` coupling + `rAF` word-highlight sweep + contrast veil), the instrumental gallery canvas, and the dynamic resolution governor.
