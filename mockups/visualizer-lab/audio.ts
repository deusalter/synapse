/**
 * Two sources for the 64-float AudioAnalysisFrame the shaders read:
 *  - SimAudio: a deterministic 124 BPM arrangement (intro / verse / build / drop / break), no sound
 *  - LiveAudio: a dropped audio file analysed with WebAudio, approximating the Rust analyser
 *
 * Layout (same as src-tauri AudioAnalysisFrame):
 *  0 time 1 dt 2 progress 3 seed | 4 env_fast 5 env_med 6 section 7 crest
 *  8 sub 9 bass 10 low_mid 11 mid | 12 upper_mid 13 brilliance 14 harmonic 15 percussive
 *  16 onset 17 onset_low 18 onset_mid 19 onset_high | 20 centroid 21 rolloff 22 flatness 23 width
 *  24 bpm 25 beat_phase 26 bar_phase 27 beat_conf | 28..30 macro a/b/c 31 odometer | 32..63 bark32
 */

export const SECTIONS = ['intro', 'verse', 'build', 'drop', 'break', 'paused'] as const;
export type Section = (typeof SECTIONS)[number];
const ARRANGEMENT: Section[] = ['intro', 'verse', 'build', 'drop', 'drop', 'break', 'verse', 'build', 'drop'];

const PHI = 1.618034;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (cur: number, target: number, dt: number, up: number, down: number) =>
  cur + (target - cur) * (1 - Math.exp(-dt / (target > cur ? up : down)));

function writeMacros(f: Float32Array, odo: number, seed: number): void {
  const rad = seed * 0.017453292;
  f[28] = 0.5 + 0.5 * Math.sin(odo * 0.21 + rad);
  f[29] = 0.5 + 0.5 * Math.sin(odo * (0.21 / PHI) + rad * PHI);
  f[30] = 0.5 + 0.5 * Math.sin(odo * (0.21 / (PHI * Math.SQRT2)) + rad * Math.SQRT2);
  f[31] = odo;
}

export interface AudioSource {
  frame: Float32Array;
  update(dt: number): void;
  label(): string;
}

const BASSLINE = [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0];
const BASS_BIN = [3, 3, 3, 3, 3, 3, 5, 5, 2, 2, 2, 2, 4, 4, 5, 5];
const ARP = [14, 17, 19, 22, 17, 19, 14, 12, 15, 17, 20, 22, 17, 20, 15, 12];
const SECTION_ENERGY: Record<Section, number> = { intro: 0.22, verse: 0.5, build: 0.45, drop: 0.94, break: 0.28, paused: 0 };
const SECTION_CENTROID: Record<Section, number> = { intro: 0.3, verse: 0.4, build: 0.35, drop: 0.58, break: 0.26, paused: 0.3 };

export class SimAudio implements AudioSource {
  frame = new Float32Array(64);
  t = 0;
  seed = 42.17;
  forced: Section | null = null;
  bpm = 124;
  private odo = 0;
  private envMed = 0;
  private sect = 0.2;
  private cent = 0.3;
  private conf = 0.3;
  private perc = 0;
  private harm = 0.2;
  private bark = new Float32Array(32);

  section(): Section {
    if (this.forced) return this.forced;
    const bar = Math.floor((this.t * this.bpm) / 240);
    return ARRANGEMENT[Math.floor(bar / 8) % ARRANGEMENT.length];
  }

  label(): string {
    return `sim / ${this.section()}`;
  }

  /** What the engine feeds the shaders when nothing is playing. */
  private idle(dt: number): void {
    const f = this.frame;
    const t = this.t;
    const decay = Math.exp(-dt * 3.5);
    for (let i = 4; i < 64; i++) f[i] *= decay;
    this.odo += dt * 0.16;
    f[0] = t;
    f[1] = dt;
    f[2] = (t / 240) % 1;
    f[3] = this.seed;
    f[4] = 0.08 + 0.04 * Math.sin(t * 0.7);
    f[5] = 0.1 + 0.05 * Math.sin(t * 0.45);
    f[6] = 0.14 + 0.06 * Math.sin(t * 0.21);
    f[7] = 0.35;
    f[14] = 0.24 + 0.1 * Math.sin(t * 0.31);
    f[20] = 0.32 + 0.1 * Math.sin(t * 0.19);
    f[21] = 0.4;
    f[22] = 0.18;
    f[23] = 0.35;
    f[24] = 108;
    f[25] = (t * 0.45) % 1;
    f[26] = (t * 0.1125) % 1;
    f[27] = 0;
    f[28] = Math.sin(t * 0.13);
    f[29] = Math.cos(t * 0.091);
    f[30] = Math.sin(t * 0.067 + 1.2);
    f[31] = this.odo;
    for (let b = 0; b < 32; b++) {
      const u = b / 31;
      this.bark[b] = f[32 + b] = 0.12 * (0.5 + 0.5 * Math.sin(u * 5 + t * 0.35)) * (1 - u * 0.45);
    }
    this.envMed = f[5];
    this.sect = f[6];
  }

  update(dt: number): void {
    this.t += dt;
    const f = this.frame;
    if (this.forced === 'paused') {
      this.idle(dt);
      return;
    }
    const beatDur = 60 / this.bpm;
    const beat = this.t / beatDur;
    const bar = Math.floor(beat / 4);
    const sec = this.section();
    const inSec = ((bar % 8) + (beat % 4) / 4) / 8; // 0..1 through the 8-bar section

    // seconds since the last hit of a grid with `div` hits per beat, offset in beats
    const since = (div: number, offset = 0) => ((((beat - offset) * div) % 1) / div) * beatDur;
    const hit = (s: number, tau: number) => Math.exp(-s / tau);

    let kick = 0;
    let snare = 0;
    let hat = 0;
    let bassAmt = 0;
    let arpAmt = 0;
    let padAmt = 0.3;
    let riser = 0;

    if (sec === 'intro') {
      hat = 0.45 * hit(since(2, 0.5), 0.05);
      padAmt = 0.5;
      arpAmt = 0.25 * inSec;
      if (inSec > 0.5) kick = 0.55 * hit(since(1), 0.12);
    } else if (sec === 'verse') {
      kick = 0.85 * hit(since(1), 0.12);
      snare = 0.6 * hit(since(0.5, 1), 0.11);
      hat = 0.5 * hit(since(2, 0.5), 0.05);
      bassAmt = 0.7;
      arpAmt = 0.35;
      padAmt = 0.35;
    } else if (sec === 'build') {
      const stage = Math.min(7, Math.floor(inSec * 8));
      const div = [0.5, 0.5, 1, 1, 2, 2, 4, 8][stage];
      snare = (0.45 + 0.5 * inSec) * hit(since(div, div <= 0.5 ? 1 : 0), 0.08);
      if (inSec < 0.5) kick = 0.8 * hit(since(1), 0.12);
      hat = 0.4 * hit(since(4), 0.04);
      riser = inSec * inSec;
      arpAmt = 0.3 + 0.4 * inSec;
      padAmt = 0.3 + 0.3 * inSec;
      bassAmt = inSec < 0.5 ? 0.5 : 0;
      if (inSec > 0.94) {
        snare *= 0.2; // one beat of air before the drop
        hat = 0;
        riser *= 0.3;
      }
    } else if (sec === 'drop') {
      kick = 1.0 * hit(since(1), 0.13);
      snare = 0.8 * hit(since(0.5, 1), 0.11);
      hat = 0.6 * hit(since(4), 0.04) * (Math.floor(beat * 4) % 4 === 2 ? 1 : 0.6);
      bassAmt = 1;
      arpAmt = 0.8;
      padAmt = 0.45;
    } else {
      kick = 0.5 * hit(since(0.25), 0.2);
      padAmt = 0.7;
      arpAmt = 0.2;
      hat = 0.15 * hit(since(1, 0.5), 0.06);
    }

    // Tonal voices
    const step16 = Math.floor(beat * 4) % 16;
    const bassOn = BASSLINE[step16] * bassAmt * hit(since(4), 0.16);
    const bassBin = BASS_BIN[step16];
    const arpStep = (Math.floor(beat * 4) + (bar % 2) * 8) % 16;
    const arpOn = arpAmt * hit(since(4), 0.1);
    const arpBin = ARP[arpStep] + (bar % 4 === 3 ? 2 : 0);
    const chordShift = [0, 0, 2, -1][Math.floor(bar / 2) % 4];
    const padBreath = padAmt * (0.75 + 0.25 * Math.sin(this.t * 0.9));

    // Bark spectrum as a sum of bumps
    const bark = this.bark;
    for (let i = 0; i < 32; i++) {
      const g = (c: number, w: number) => Math.exp(-((i - c) * (i - c)) / (2 * w * w));
      const jitter = 0.6 + 0.4 * Math.sin(i * 12.9898 + Math.floor(beat * 4) * 78.233);
      let v = 0;
      v += kick * 0.95 * g(0.6, 1.3);
      v += bassOn * 0.8 * g(bassBin, 1.1) + bassOn * 0.3 * g(bassBin * 2 + 1, 1.2);
      v += padBreath * 0.42 * (g(8 + chordShift, 1.2) + g(11 + chordShift, 1.1) + 0.8 * g(14 + chordShift, 1.2));
      v += arpOn * 0.85 * g(arpBin, 0.9) + arpOn * 0.3 * g(arpBin + 7, 1.0);
      v += snare * 0.55 * jitter * g(15, 6.5);
      v += hat * 0.7 * jitter * g(28, 3.0);
      v += riser * 0.45 * jitter * g(18 + 12 * riser, 5.0);
      bark[i] = smooth(bark[i], clamp01(v), dt, 0.008, 0.07);
      f[32 + i] = bark[i];
    }
    const mean = (a: number, b: number) => {
      let s = 0;
      for (let i = a; i <= b; i++) s += bark[i];
      return s / (b - a + 1);
    };
    f[8] = clamp01(mean(0, 2) * 1.25);
    f[9] = clamp01(mean(2, 6) * 1.3);
    f[10] = clamp01(mean(7, 11) * 1.4);
    f[11] = clamp01(mean(12, 17) * 1.4);
    f[12] = clamp01(mean(18, 24) * 1.5);
    f[13] = clamp01(mean(25, 31) * 1.6);

    const tonal = bassOn * 0.5 + arpOn * 0.35 + padBreath * 0.4;
    const envFast = clamp01(Math.max(kick * 0.9, snare * 0.75, hat * 0.3) * 0.75 + tonal * 0.45 + riser * 0.25);
    this.envMed = smooth(this.envMed, envFast, dt, 0.08, 0.35);
    const sectTarget = sec === 'build' ? 0.45 + 0.4 * inSec : SECTION_ENERGY[sec];
    this.sect = smooth(this.sect, sectTarget, dt, 0.5, 1.2);
    const centTarget = (sec === 'build' ? 0.35 + 0.45 * inSec : SECTION_CENTROID[sec]) + hat * 0.08;
    this.cent = smooth(this.cent, centTarget, dt, 0.15, 0.3);
    this.perc = smooth(this.perc, Math.max(kick, snare, hat * 0.6), dt, 0.012, 0.11);
    this.harm = smooth(this.harm, clamp01(padBreath * 0.8 + arpAmt * 0.4 + bassAmt * 0.2), dt, 0.05, 0.25);
    const hasKick = sec === 'verse' || sec === 'drop' || (sec === 'build' && inSec < 0.5);
    this.conf = smooth(this.conf, hasKick ? 0.92 : 0.45, dt, 0.8, 1.5);

    this.odo += dt * (0.22 + 1.85 * this.envMed + 0.75 * this.sect);

    f[0] = this.t;
    f[1] = dt;
    f[2] = (this.t / 240) % 1;
    f[3] = this.seed;
    f[4] = envFast;
    f[5] = this.envMed;
    f[6] = this.sect;
    f[7] = clamp01(0.3 + 0.5 * this.perc);
    f[14] = this.harm;
    f[15] = this.perc;
    f[16] = clamp01(Math.max(kick, snare * 0.9, hat * 0.5));
    f[17] = clamp01(kick);
    f[18] = clamp01(snare);
    f[19] = clamp01(hat);
    f[20] = clamp01(this.cent);
    f[21] = clamp01(this.cent + 0.15);
    f[22] = clamp01(0.12 + 0.45 * snare + 0.3 * hat + 0.4 * riser);
    f[23] = clamp01(0.35 + 0.3 * padBreath);
    f[24] = this.bpm;
    f[25] = beat % 1;
    f[26] = (beat % 4) / 4;
    f[27] = this.conf;
    writeMacros(f, this.odo, this.seed);
  }
}

/** A dropped audio file, analysed per display frame with an AnalyserNode. */
// (SimAudio.idle below mirrors the engine's own no-audio breathing, Engine.updateAudioAndState)
export class LiveAudio implements AudioSource {
  frame = new Float32Array(64);
  readonly el: HTMLAudioElement;
  private readonly ctx: AudioContext;
  private readonly analyser: AnalyserNode;
  private readonly db: Float32Array<ArrayBuffer>;
  private readonly prevLog: Float32Array;
  private readonly edges: number[] = [];
  private readonly bark = new Float32Array(32);
  private agc = 1e-3;
  private fluxMean = [0.02, 0.02, 0.02, 0.02];
  private onset = [0, 0, 0, 0];
  private envFast = 0;
  private envMed = 0;
  private sect = 0;
  private cent = 0.4;
  private flat = 0.2;
  private harm = 0.2;
  private perc = 0;
  private odo = 0;
  private period = 0.5;
  private beatPhase = 0;
  private beatInBar = 0;
  private conf = 0;
  private lastKick = -10;
  private kickArmed = true;
  private readonly intervals: number[] = [];
  private seed = 100 + Math.random() * 800;
  private readonly name: string;

  constructor(file: File) {
    this.name = file.name.replace(/\.[^.]+$/, '');
    this.el = new Audio(URL.createObjectURL(file));
    this.el.loop = true;
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaElementSource(this.el);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    src.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    const bins = this.analyser.frequencyBinCount;
    this.db = new Float32Array(bins);
    this.prevLog = new Float32Array(bins);
    const hzPerBin = this.ctx.sampleRate / this.analyser.fftSize;
    for (let i = 0; i <= 32; i++) {
      const hz = 40 * Math.pow(16000 / 40, i / 32);
      this.edges.push(Math.max(1, Math.min(bins - 1, Math.round(hz / hzPerBin))));
    }
    void this.el.play();
  }

  label(): string {
    return `${this.name} / ${Math.round(60 / this.period)} bpm`;
  }

  dispose(): void {
    this.el.pause();
    void this.ctx.close();
  }

  update(dt: number): void {
    const f = this.frame;
    this.analyser.getFloatFrequencyData(this.db);
    const bins = this.db.length;
    const flux = [0, 0, 0, 0];
    const fluxN = [0, 0, 0, 0];
    let total = 0;
    let weighted = 0;
    let geo = 0;
    let peak = 0;
    const raw = new Float32Array(32);
    for (let b = 0; b < 32; b++) {
      const lo = this.edges[b];
      const hi = Math.max(lo + 1, this.edges[b + 1]);
      let e = 0;
      for (let k = lo; k < hi && k < bins; k++) {
        const mag = Math.pow(10, Math.max(-120, this.db[k]) / 20);
        e += mag * mag;
        const lg = Math.log(1 + 400 * mag);
        const d = Math.max(0, lg - this.prevLog[k]);
        const region = b < 5 ? 1 : b < 20 ? 2 : 3;
        flux[0] += d;
        fluxN[0]++;
        flux[region] += d;
        fluxN[region]++;
        this.prevLog[k] = lg;
      }
      const rms = Math.sqrt(e / (hi - lo)) * (1 + b * 0.09); // gentle high-frequency tilt
      raw[b] = rms;
      peak = Math.max(peak, rms);
      total += rms;
      weighted += rms * (b / 31);
      geo += Math.log(rms + 1e-7);
    }
    this.agc = Math.max(peak, this.agc * Math.exp(-dt / 6), 1e-4);
    const gate = peak > 2e-4;
    for (let b = 0; b < 32; b++) {
      const v = gate ? clamp01(Math.log(1 + 24 * (raw[b] / this.agc)) / Math.log(25)) : 0;
      this.bark[b] = smooth(this.bark[b], v, dt, 0.008, 0.09);
      f[32 + b] = this.bark[b];
    }
    const mean = (a: number, b: number) => {
      let s = 0;
      for (let i = a; i <= b; i++) s += this.bark[i];
      return s / (b - a + 1);
    };
    f[8] = clamp01(mean(0, 2) * 1.15);
    f[9] = clamp01(mean(3, 6) * 1.15);
    f[10] = clamp01(mean(7, 11) * 1.2);
    f[11] = clamp01(mean(12, 17) * 1.25);
    f[12] = clamp01(mean(18, 24) * 1.3);
    f[13] = clamp01(mean(25, 31) * 1.4);

    const thresholds = [1.75, 1.65, 1.75, 1.8];
    for (let i = 0; i < 4; i++) {
      const fl = fluxN[i] > 0 ? flux[i] / fluxN[i] : 0;
      const over = Math.max(0, fl - this.fluxMean[i] * thresholds[i]);
      const target = gate ? clamp01(over / (this.fluxMean[i] * 2.2 + 1e-4)) : 0;
      this.onset[i] = target > this.onset[i] ? target : this.onset[i] * Math.exp(-dt / 0.11);
      this.fluxMean[i] += (fl - this.fluxMean[i]) * (1 - Math.exp(-dt / 0.45));
      f[16 + i] = this.onset[i];
    }

    const level = total / 32 / this.agc;
    this.envFast = smooth(this.envFast, clamp01(level * 2.6), dt, 0.01, 0.12);
    this.envMed = smooth(this.envMed, this.envFast, dt, 0.08, 0.4);
    this.sect = smooth(this.sect, clamp01(this.envMed * 1.25), dt, 1.5, 3.0);
    this.cent = smooth(this.cent, total > 1e-6 ? weighted / total : 0.4, dt, 0.1, 0.25);
    const flatness = total > 1e-6 ? Math.exp(geo / 32) / (total / 32) : 0.2;
    this.flat = smooth(this.flat, clamp01(flatness), dt, 0.08, 0.2);
    this.perc = smooth(this.perc, Math.max(this.onset[1], this.onset[2], this.onset[3] * 0.6), dt, 0.012, 0.11);
    this.harm = smooth(this.harm, clamp01(this.envMed * 1.2 - this.perc * 0.4), dt, 0.05, 0.25);

    // Tempo from the spacing of kick onsets, phase pulled toward each kick
    const now = this.el.currentTime;
    if (this.onset[1] > 0.45 && this.kickArmed && now - this.lastKick > 0.2) {
      let iv = now - this.lastKick;
      this.lastKick = now;
      this.kickArmed = false;
      if (iv < 2.5) {
        while (iv > 0.72) iv *= 0.5;
        while (iv < 0.36) iv *= 2;
        this.intervals.push(iv);
        if (this.intervals.length > 16) this.intervals.shift();
        const sorted = [...this.intervals].sort((a, b) => a - b);
        this.period += (sorted[sorted.length >> 1] - this.period) * 0.25;
        this.conf = Math.min(1, this.conf + 0.12);
      }
      const err = this.beatPhase - Math.round(this.beatPhase);
      this.beatPhase -= err * 0.3;
    } else if (this.onset[1] < 0.2) {
      this.kickArmed = true;
    }
    this.conf = Math.max(0, this.conf - dt * 0.06);
    this.beatPhase += dt / this.period;
    while (this.beatPhase >= 1) {
      this.beatPhase -= 1;
      this.beatInBar = (this.beatInBar + 1) % 4;
    }
    if (this.beatPhase < 0) this.beatPhase += 1;

    this.odo += dt * (gate ? 0.22 + 1.85 * this.envMed + 0.75 * this.sect : 0.06);
    f[0] = now;
    f[1] = dt;
    f[2] = this.el.duration > 0 ? now / this.el.duration : 0;
    f[3] = this.seed;
    f[4] = this.envFast;
    f[5] = this.envMed;
    f[6] = this.sect;
    f[7] = clamp01(0.3 + 0.5 * this.perc);
    f[14] = this.harm;
    f[15] = this.perc;
    f[20] = this.cent;
    f[21] = clamp01(this.cent + 0.15);
    f[22] = this.flat;
    f[23] = 0.4;
    f[24] = 60 / this.period;
    f[25] = this.beatPhase;
    f[26] = (this.beatInBar + this.beatPhase) / 4;
    f[27] = this.conf;
    writeMacros(f, this.odo, this.seed);
  }
}
