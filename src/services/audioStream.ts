import { Channel, invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './bridge';

/**
 * Binary 256-byte (64 × f32) AudioAnalysisFrame index map (docs/CONTRACTS.md):
 *  0..3   u_time    : time_sec, dt_sec, track_progress (0..1), track_seed (0..1000)
 *  4..7   u_env     : env_fast, env_med, section_energy, crest_factor
 *  8..11  u_bands0  : band_sub, band_bass, band_low_mid, band_mid
 * 12..15  u_bands1  : band_upper_mid, band_brilliance, harmonic_sustain, percussive_energy
 * 16..19  u_onsets  : onset_global, onset_low (kick), onset_mid (snare), onset_high (hat)
 * 20..23  u_timbre  : spectral_centroid, spectral_rolloff, spectral_flatness, stereo_width
 * 24..27  u_rhythm  : bpm, beat_phase (0..1), bar_phase (0..1), beat_confidence (0..1)
 * 28..31  u_macro   : macro_a, macro_b, macro_c, energy_odometer
 * 32..63  u_bark32  : 32 Bark-spaced spectral profile bands
 */

export const AUDIO_FRAME_FLOATS = 64;
export const AUDIO_FRAME_BYTES = 256;

export interface AudioTelemetrySnapshot {
  bpm: number;
  energy: number;
  bass: number;
  mid: number;
  high: number;
  onset: number;
  beatPhase: number;
  barPhase: number;
  beatConfidence: number;
  spectralCentroid: number;
  stereoWidth: number;
  captureMode: string;
  isTauri: boolean;
  isSimulatedPreview: boolean;
  isReceivingFrames: boolean;
  frameCount: number;
}

export interface PreviewPlaybackHint {
  isPlaying: boolean;
  trackId: string | null;
  positionMs: number;
  durationMs: number;
  captureModeLabel?: string;
}

function hashTrackSeed(trackId: string | null): number {
  if (!trackId) return 42.0;
  let h = 2166136261;
  for (let i = 0; i < trackId.length; i++) {
    h ^= trackId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100; // 0..1000
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

const nowPerf: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();

// Precomputed constant spectral envelope LUTs for browser preview simulation (eliminates 96 Math.exp + 64 Math.pow per frame)
const PREVIEW_LOW_LUT = new Float32Array(32);
const PREVIEW_MID_LUT = new Float32Array(32);
const PREVIEW_HI_LUT = new Float32Array(32);
for (let b = 0; b < 32; b++) {
  const f = b / 31;
  PREVIEW_LOW_LUT[b] = Math.exp(-f * 5.2);
  const dm = (f - 0.38) * 4.5;
  PREVIEW_MID_LUT[b] = Math.exp(-(dm * dm));
  const dh = (f - 0.78) * 5.0;
  PREVIEW_HI_LUT[b] = Math.exp(-(dh * dh));
}

class AudioStreamBridge {
  // Pre-allocated zero-GC Float32 buffers
  private readonly rawFrame = new Float32Array(AUDIO_FRAME_FLOATS);
  private readonly smoothedFrame = new Float32Array(AUDIO_FRAME_FLOATS);
  private readonly prevBark = new Float32Array(32);
  // Pre-allocated alignment-safe scratch buffer for unaligned ArrayBufferView payloads
  private readonly scratchBuf = new ArrayBuffer(AUDIO_FRAME_BYTES);
  private readonly scratchBytes = new Uint8Array(this.scratchBuf);
  private readonly scratchFloats = new Float32Array(this.scratchBuf);
  private readonly isTauriEnv = isTauriRuntime();

  // Tauri IPC channel state
  private started = false;
  private channel: Channel<ArrayBuffer> | null = null;
  private lastPacketPerfMs = 0;
  private frameCount = 0;
  private captureModeLabel = 'Idle';

  // Optional WebAudio AnalyserNode (browser preview real audio mode)
  private analyser: AnalyserNode | null = null;
  private analyserFreqBuf: Uint8Array<ArrayBuffer> | null = null;
  private analyserTimeBuf: Uint8Array<ArrayBuffer> | null = null;
  private readonly analyserBarkStart = new Uint16Array(32);
  private readonly analyserBarkEnd = new Uint16Array(32);
  private readonly analyserBarkInvDenom = new Float32Array(32);

  // Browser preview playback state (used ONLY when not inside Tauri desktop runtime)
  private previewPlaying = false;
  private previewTrackSeed = 137.5;
  private previewTrackProgress = 0;
  private previewBpm = 118;
  private simClockSec = 0;
  private energyOdometer = 0;
  private lastSampleNowMs = -1;

  constructor() {
    // Initialize safe defaults so shaders render cleanly before first audio frame
    this.rawFrame[3] = this.previewTrackSeed;
    this.rawFrame[24] = 120.0;
    this.smoothedFrame[3] = this.previewTrackSeed;
    this.smoothedFrame[24] = 120.0;
  }

  /**
   * Connects to the native Rust 60Hz binary audio channel in Tauri runtime.
   * In standalone browser preview mode, activates WebAudio/simulation fallback.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (this.isTauriEnv) {
      this.captureModeLabel = 'Direct PCM Tap';
      const channel = new Channel<ArrayBuffer>();
      channel.onmessage = (payload: ArrayBuffer) => {
        this.ingestNativeFrame(payload);
      };
      this.channel = channel;
      try {
        await invoke('subscribe_audio_analysis', { channel });
      } catch (err) {
        this.started = false;
        this.channel = null;
        console.warn('[SYNAPSE audioStream] Failed to subscribe to audio channel:', err);
      }
    } else {
      this.captureModeLabel = this.analyser
        ? 'WebAudio Analyser (Preview)'
        : 'Preview DSP Simulation';
    }
  }

  /**
   * Stops channel reference tracking (Tauri cleans up dropped channels automatically).
   */
  stop(): void {
    this.started = false;
    if (this.channel) {
      this.channel.onmessage = () => {};
      this.channel = null;
    }
  }

  /**
   * Attaches a WebAudio AnalyserNode for genuine live audio in standalone browser mode.
   * Ignored in Tauri desktop runtime where Rust PCM/WASAPI DSP is authoritative.
   */
  attachAnalyserNode(node: AnalyserNode | null): void {
    this.analyser = node;
    if (node) {
      const bins = node.frequencyBinCount;
      this.analyserFreqBuf = new Uint8Array(bins);
      this.analyserTimeBuf = new Uint8Array(node.fftSize);
      // Precompute 32 log-spaced Bark bin bounds once (zero Math.pow in render loop)
      for (let b = 0; b < 32; b++) {
        const startFrac = Math.pow(b / 32, 1.85);
        const endFrac = Math.pow((b + 1) / 32, 1.85);
        const startBin = Math.min(bins - 1, Math.floor(startFrac * bins));
        const endBin = Math.max(startBin + 1, Math.min(bins, Math.ceil(endFrac * bins)));
        this.analyserBarkStart[b] = startBin;
        this.analyserBarkEnd[b] = endBin;
        this.analyserBarkInvDenom[b] = 1.0 / ((endBin - startBin) * 255);
      }
      if (!this.isTauriEnv) {
        this.captureModeLabel = 'WebAudio Analyser (Preview)';
      }
    } else {
      this.analyserFreqBuf = null;
      this.analyserTimeBuf = null;
      if (!this.isTauriEnv) {
        this.captureModeLabel = 'Preview DSP Simulation';
      }
    }
  }

  /**
   * Updates capture mode label & preview playback hints from playerStore.
   */
  setCaptureModeLabel(label: string): void {
    if (label) {
      this.captureModeLabel = label;
    }
  }

  setPreviewPlaybackState(hint: PreviewPlaybackHint): void {
    this.previewPlaying = hint.isPlaying;
    const nextSeed = hashTrackSeed(hint.trackId);
    if (nextSeed !== this.previewTrackSeed) {
      this.previewTrackSeed = nextSeed;
      // Deterministic musical BPM between 86 and 142 derived from track ID
      this.previewBpm = 86 + ((Math.floor(nextSeed * 13) % 56));
    }
    this.previewTrackProgress =
      hint.durationMs > 0 ? clamp01(hint.positionMs / hint.durationMs) : 0;
    if (hint.captureModeLabel) {
      this.captureModeLabel = hint.captureModeLabel;
    }
  }

  private ingestNativeFrame(payload: ArrayBuffer | ArrayBufferView | number[]): void {
    if (payload instanceof Float32Array) {
      if (payload.length < AUDIO_FRAME_FLOATS) return;
      if (payload.length === AUDIO_FRAME_FLOATS) {
        this.rawFrame.set(payload);
      } else {
        for (let i = 0; i < AUDIO_FRAME_FLOATS; i++) {
          this.rawFrame[i] = payload[i];
        }
      }
    } else if (payload instanceof ArrayBuffer) {
      if (payload.byteLength < AUDIO_FRAME_BYTES) return;
      const view = new Float32Array(payload, 0, AUDIO_FRAME_FLOATS);
      this.rawFrame.set(view);
    } else if (ArrayBuffer.isView(payload)) {
      if (payload.byteLength < AUDIO_FRAME_BYTES) return;
      if ((payload.byteOffset & 3) === 0) {
        const view = new Float32Array(payload.buffer, payload.byteOffset, AUDIO_FRAME_FLOATS);
        this.rawFrame.set(view);
      } else {
        const srcBytes = new Uint8Array(payload.buffer, payload.byteOffset, AUDIO_FRAME_BYTES);
        this.scratchBytes.set(srcBytes);
        this.rawFrame.set(this.scratchFloats);
      }
    } else if (Array.isArray(payload) && payload.length >= AUDIO_FRAME_FLOATS) {
      for (let i = 0; i < AUDIO_FRAME_FLOATS; i++) {
        this.rawFrame[i] = Number(payload[i]) || 0;
      }
    } else {
      return;
    }

    this.lastPacketPerfMs = nowPerf();
    this.frameCount++;
  }

  /**
   * Computes a frame from an attached WebAudio AnalyserNode (zero allocations).
   */
  private updateFromWebAudioAnalyser(dtSec: number): void {
    const analyser = this.analyser;
    const freqBuf = this.analyserFreqBuf;
    const timeBuf = this.analyserTimeBuf;
    if (!analyser || !freqBuf || !timeBuf) return;

    analyser.getByteFrequencyData(freqBuf);
    analyser.getByteTimeDomainData(timeBuf);

    this.simClockSec += dtSec;
    const barkStart = this.analyserBarkStart;
    const barkEnd = this.analyserBarkEnd;
    const barkInvDenom = this.analyserBarkInvDenom;

    // 32 log-spaced Bark-like bands into indices 32..63 (using precomputed bounds)
    let totalFlux = 0;
    let weightedFreq = 0;
    let sumMag = 0;
    let logSum = 0;
    const inv31 = 1 / 31;
    for (let b = 0; b < 32; b++) {
      const startBin = barkStart[b];
      const endBin = barkEnd[b];
      let acc = 0;
      for (let k = startBin; k < endBin; k++) {
        acc += freqBuf[k];
      }
      const val = acc * barkInvDenom[b];
      const prev = this.prevBark[b];
      if (val > prev) {
        totalFlux += val - prev;
      }
      this.prevBark[b] = val;
      this.rawFrame[32 + b] = val;

      weightedFreq += val * (b * inv31);
      sumMag += val;
      logSum += Math.log(val + 1e-4);
    }

    // RMS & peak from time domain
    let rmsAcc = 0;
    let peak = 0;
    for (let i = 0; i < timeBuf.length; i++) {
      const s = (timeBuf[i] - 128) / 128;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      rmsAcc += s * s;
    }
    const rms = Math.sqrt(rmsAcc / timeBuf.length);

    const sub = (this.rawFrame[32] + this.rawFrame[33] + this.rawFrame[34]) / 3;
    const bass = (this.rawFrame[35] + this.rawFrame[36] + this.rawFrame[37] + this.rawFrame[38]) / 4;
    const lowMid =
      (this.rawFrame[39] + this.rawFrame[40] + this.rawFrame[41] + this.rawFrame[42] + this.rawFrame[43]) / 5;
    const mid =
      (this.rawFrame[44] + this.rawFrame[45] + this.rawFrame[46] + this.rawFrame[47] + this.rawFrame[48] + this.rawFrame[49]) / 6;
    const upperMid =
      (this.rawFrame[50] + this.rawFrame[51] + this.rawFrame[52] + this.rawFrame[53] + this.rawFrame[54] + this.rawFrame[55]) / 6;
    const brilliance =
      (this.rawFrame[56] + this.rawFrame[57] + this.rawFrame[58] + this.rawFrame[59] + this.rawFrame[60] + this.rawFrame[61] + this.rawFrame[62] + this.rawFrame[63]) / 8;

    const avgMag = sumMag / 32;
    const geomMean = Math.exp(logSum / 32);
    const flatness = clamp01(geomMean / (avgMag + 1e-4));
    const centroid = sumMag > 1e-4 ? clamp01(weightedFreq / sumMag) : 0.2;

    const bpm = this.previewBpm;
    const beatPos = (this.simClockSec * (bpm / 60)) % 1;
    const barPos = (this.simClockSec * (bpm / 240)) % 1;

    this.energyOdometer += rms * dtSec * 2.0;

    this.rawFrame[0] = this.simClockSec;
    this.rawFrame[1] = dtSec;
    this.rawFrame[2] = this.previewTrackProgress;
    this.rawFrame[3] = this.previewTrackSeed;
    this.rawFrame[4] = clamp01(rms * 2.2);
    this.rawFrame[5] = clamp01(avgMag * 1.6);
    this.rawFrame[6] = clamp01((rms + avgMag) * 0.9);
    this.rawFrame[7] = clamp01(peak / (rms + 0.08) * 0.35);
    this.rawFrame[8] = sub;
    this.rawFrame[9] = bass;
    this.rawFrame[10] = lowMid;
    this.rawFrame[11] = mid;
    this.rawFrame[12] = upperMid;
    this.rawFrame[13] = brilliance;
    this.rawFrame[14] = clamp01(1 - flatness) * avgMag * 1.4;
    this.rawFrame[15] = clamp01(totalFlux * 1.6);
    this.rawFrame[16] = clamp01(totalFlux * 1.8);
    this.rawFrame[17] = clamp01((sub + bass) * totalFlux * 2.4);
    this.rawFrame[18] = clamp01((lowMid + mid) * totalFlux * 2.0);
    this.rawFrame[19] = clamp01((upperMid + brilliance) * totalFlux * 2.2);
    this.rawFrame[20] = centroid;
    this.rawFrame[21] = clamp01(centroid * 1.35);
    this.rawFrame[22] = flatness;
    this.rawFrame[23] = 0.55;
    this.rawFrame[24] = bpm;
    this.rawFrame[25] = beatPos;
    this.rawFrame[26] = barPos;
    this.rawFrame[27] = this.previewPlaying ? 0.72 : 0.15;
    this.rawFrame[28] = clamp01(0.5 + 0.5 * Math.sin(this.simClockSec * 0.35));
    this.rawFrame[29] = clamp01(0.5 + 0.5 * Math.cos(this.simClockSec * 0.21));
    this.rawFrame[30] = clamp01(0.5 + 0.5 * Math.sin(this.simClockSec * 0.13 + this.previewTrackSeed));
    this.rawFrame[31] = this.energyOdometer;

    this.frameCount++;
  }

  /**
   * BROWSER PREVIEW SIMULATION ONLY (never used when native Tauri PCM/WASAPI frames arrive).
   * Synthesizes expressive, deterministic musical envelopes so headless Edge / Playwright
   * previews show genuine audio-reactive shader dynamics.
   */
  private updatePreviewSimulation(dtSec: number): void {
    this.simClockSec += dtSec;
    const t = this.simClockSec;
    const seed = this.previewTrackSeed;
    const bpm = this.previewBpm;

    const beatsPerSec = bpm / 60;
    const beatTotal = t * beatsPerSec;
    const beatPhase = beatTotal - Math.floor(beatTotal);
    const barPhase = (beatTotal * 0.25) - Math.floor(beatTotal * 0.25);
    const beatIdx = Math.floor(beatTotal) % 4;

    if (!this.previewPlaying) {
      // Gentle calm idle breath when paused in web preview
      const idleBreath = 0.03 + 0.02 * Math.sin(t * 0.9 + seed);
      this.rawFrame[0] = t;
      this.rawFrame[1] = dtSec;
      this.rawFrame[2] = this.previewTrackProgress;
      this.rawFrame[3] = seed;
      for (let i = 4; i < 24; i++) {
        this.rawFrame[i] = idleBreath * (i >= 16 && i <= 19 ? 0.2 : 1.0);
      }
      this.rawFrame[20] = 0.28;
      this.rawFrame[21] = 0.42;
      this.rawFrame[22] = 0.18;
      this.rawFrame[23] = 0.35;
      this.rawFrame[24] = bpm;
      this.rawFrame[25] = beatPhase;
      this.rawFrame[26] = barPhase;
      this.rawFrame[27] = 0.12;
      this.rawFrame[28] = 0.5 + 0.25 * Math.sin(t * 0.25);
      this.rawFrame[29] = 0.5 + 0.25 * Math.cos(t * 0.19);
      this.rawFrame[30] = 0.5 + 0.25 * Math.sin(t * 0.11 + seed);
      this.rawFrame[31] = this.energyOdometer;
      for (let b = 0; b < 32; b++) {
        this.rawFrame[32 + b] = 0.025 + 0.02 * Math.sin(t * 0.8 + b * 0.45 + seed);
      }
      return;
    }

    // Active musical dynamics simulation (kick on 0/2, snare on 1/3, syncopated hats + phrasing)
    const sectionWave = 0.55 + 0.35 * Math.sin(t * 0.18 + seed * 0.1) + 0.1 * Math.cos(t * 0.43);
    const kickEnv = Math.exp(-beatPhase * 8.5) * (beatIdx === 0 || beatIdx === 2 ? 1.0 : 0.45);
    const snareEnv = Math.exp(-beatPhase * 11.0) * (beatIdx === 1 || beatIdx === 3 ? 0.92 : 0.12);
    const eighthPhase = (beatPhase * 2) % 1;
    const hatEnv = Math.exp(-eighthPhase * 14.0) * (0.45 + 0.35 * Math.sin(t * 1.7 + seed));

    const sub = clamp01(0.22 + 0.72 * kickEnv * sectionWave);
    const bass = clamp01(0.28 + 0.62 * kickEnv + 0.16 * Math.sin(t * 1.4 + seed));
    const lowMid = clamp01(0.25 + 0.42 * snareEnv + 0.22 * sectionWave);
    const mid = clamp01(0.32 + 0.38 * snareEnv + 0.24 * Math.sin(t * 0.9 + seed * 0.3));
    const upperMid = clamp01(0.22 + 0.46 * hatEnv + 0.2 * Math.cos(t * 1.3 + seed));
    const brilliance = clamp01(0.16 + 0.58 * hatEnv * sectionWave);

    const envFast = clamp01(0.26 + 0.52 * kickEnv + 0.24 * snareEnv);
    const envMed = clamp01(0.32 + 0.45 * sectionWave + 0.15 * mid);
    const onsetGlobal = clamp01(Math.max(kickEnv, snareEnv * 0.9, hatEnv * 0.65));

    this.energyOdometer += envMed * dtSec * 1.6;

    this.rawFrame[0] = t;
    this.rawFrame[1] = dtSec;
    this.rawFrame[2] = this.previewTrackProgress;
    this.rawFrame[3] = seed;

    this.rawFrame[4] = envFast;
    this.rawFrame[5] = envMed;
    this.rawFrame[6] = clamp01(sectionWave);
    this.rawFrame[7] = clamp01(0.35 + 0.45 * kickEnv);

    this.rawFrame[8] = sub;
    this.rawFrame[9] = bass;
    this.rawFrame[10] = lowMid;
    this.rawFrame[11] = mid;
    this.rawFrame[12] = upperMid;
    this.rawFrame[13] = brilliance;
    this.rawFrame[14] = clamp01(0.42 + 0.36 * sectionWave);
    this.rawFrame[15] = clamp01(0.25 + 0.65 * onsetGlobal);

    this.rawFrame[16] = onsetGlobal;
    this.rawFrame[17] = clamp01(kickEnv);
    this.rawFrame[18] = clamp01(snareEnv);
    this.rawFrame[19] = clamp01(hatEnv);

    this.rawFrame[20] = clamp01(0.35 + 0.35 * upperMid + 0.15 * brilliance);
    this.rawFrame[21] = clamp01(0.55 + 0.3 * brilliance);
    this.rawFrame[22] = clamp01(0.18 + 0.42 * hatEnv);
    this.rawFrame[23] = clamp01(0.58 + 0.28 * Math.sin(t * 0.6 + seed));

    this.rawFrame[24] = bpm;
    this.rawFrame[25] = beatPhase;
    this.rawFrame[26] = barPhase;
    this.rawFrame[27] = 0.86;

    this.rawFrame[28] = clamp01(0.5 + 0.45 * Math.sin(t * 0.41 + seed));
    this.rawFrame[29] = clamp01(0.5 + 0.45 * Math.cos(t * 0.27 + seed * 0.5));
    this.rawFrame[30] = clamp01(0.5 + 0.45 * Math.sin(t * 0.15 + barPhase * Math.PI * 2));
    this.rawFrame[31] = this.energyOdometer;

    // 32-band Bark spectrum with musical harmonic peaks (precomputed LUTs, zero Math.exp/Math.pow)
    const lowScale = 0.35 + 0.65 * kickEnv;
    const midScale = 0.3 + 0.6 * snareEnv + 0.25 * sectionWave;
    const hiScale = 0.15 + 0.65 * hatEnv;
    for (let b = 0; b < 32; b++) {
      const lowShape = PREVIEW_LOW_LUT[b] * lowScale;
      const midShape = PREVIEW_MID_LUT[b] * midScale;
      const hiShape = PREVIEW_HI_LUT[b] * hiScale;
      const harmonicRipple = 0.06 + 0.06 * Math.sin(t * (2.5 + b * 0.35) + seed + b * 0.9);
      this.rawFrame[32 + b] = clamp01(lowShape + midShape + hiShape + harmonicRipple);
    }

    this.frameCount++;
  }

  /**
   * Samples the smoothed 64-float audio analysis frame for the current display refresh
   * (60Hz / 120Hz / 144Hz). ZERO per-frame allocations!
   *
   * Skips linear blending across wrapped phase / clock indices: 0, 1, 2, 3, 25, 26.
   */
  sampleFrame(dtSec: number): Float32Array {
    // Guard against double-clocking/double-smoothing when multiple mounts (e.g. MiniTelemetry + FullscreenStage)
    // sample in the same animation frame (< 4ms apart).
    const nowMs = nowPerf();
    if (this.lastSampleNowMs >= 0 && nowMs >= this.lastSampleNowMs && nowMs - this.lastSampleNowMs < 4) {
      return this.smoothedFrame;
    }
    this.lastSampleNowMs = nowMs;

    const dt = dtSec > 0.1 ? 0.1 : dtSec < 0.0001 ? 0.0001 : dtSec;

    if (!this.isTauriEnv) {
      if (this.analyser) {
        this.updateFromWebAudioAnalyser(dt);
      } else {
        this.updatePreviewSimulation(dt);
      }
    }

    const raw = this.rawFrame;
    const out = this.smoothedFrame;

    // Direct copy for non-interpolable clock/seed/wrapped-phase/odometer indices: 0, 1, 2, 3, 25, 26, 31
    out[0] = raw[0] > 0 ? raw[0] : (this.simClockSec += dt);
    out[1] = dt;
    out[2] = raw[2];
    out[3] = raw[3];
    out[25] = raw[25];
    out[26] = raw[26];
    out[31] = raw[31];

    // Critically-damped asymmetric exponential smoothing factors for buttery 120Hz/144Hz displays
    const alphaAttack = 1 - Math.exp(-dt * 26.0);
    const alphaRelease = 1 - Math.exp(-dt * 11.5);
    const alphaOnsetUp = 1 - Math.exp(-dt * 48.0);
    const alphaOnsetDown = 1 - Math.exp(-dt * 15.0);
    const alphaSlow = 1 - Math.exp(-dt * 6.5);

    // Unbranched contiguous range loops for envelopes, bands, timbre, macros & 32 Bark bands
    for (let i = 4; i < 16; i++) {
      const target = raw[i];
      const current = out[i];
      out[i] = current + (target - current) * (target > current ? alphaAttack : alphaRelease);
    }
    for (let i = 16; i < 20; i++) {
      const target = raw[i];
      const current = out[i];
      out[i] = current + (target - current) * (target > current ? alphaOnsetUp : alphaOnsetDown);
    }
    for (let i = 20; i < 24; i++) {
      const target = raw[i];
      const current = out[i];
      out[i] = current + (target - current) * (target > current ? alphaAttack : alphaRelease);
    }
    // Index 24: BPM (slow glide)
    out[24] = out[24] + (raw[24] - out[24]) * alphaSlow;
    for (let i = 27; i < 31; i++) {
      const target = raw[i];
      const current = out[i];
      out[i] = current + (target - current) * (target > current ? alphaAttack : alphaRelease);
    }
    for (let i = 32; i < AUDIO_FRAME_FLOATS; i++) {
      const target = raw[i];
      const current = out[i];
      out[i] = current + (target - current) * (target > current ? alphaAttack : alphaRelease);
    }

    return out;
  }

  /**
   * Zero-allocation scalar energy accessor for background AmbientCanvas.
   */
  getLatestEnergy(): number {
    return clamp01(this.smoothedFrame[5]);
  }

  /**
   * Low-rate snapshot for React HUD telemetry badges (BPM, energy, capture mode).
   */
  getLatestSnapshot(): AudioTelemetrySnapshot {
    const f = this.smoothedFrame;
    const now = nowPerf();
    const isTauri = this.isTauriEnv;
    const isReceivingFrames = isTauri
      ? now - this.lastPacketPerfMs < 1000 && this.frameCount > 0
      : this.previewPlaying || this.analyser !== null;

    return {
      bpm: Math.round(f[24] || 0),
      energy: clamp01(f[5]),
      bass: clamp01((f[8] + f[9]) * 0.5),
      mid: clamp01((f[10] + f[11]) * 0.5),
      high: clamp01((f[12] + f[13]) * 0.5),
      onset: clamp01(f[16]),
      beatPhase: clamp01(f[25]),
      barPhase: clamp01(f[26]),
      beatConfidence: clamp01(f[27]),
      spectralCentroid: clamp01(f[20]),
      stereoWidth: clamp01(f[23]),
      captureMode: this.captureModeLabel,
      isTauri,
      isSimulatedPreview: !isTauri && this.analyser === null,
      isReceivingFrames,
      frameCount: this.frameCount,
    };
  }
}

export const audioStreamBridge = new AudioStreamBridge();
