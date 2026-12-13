// Pure types and math for AudioSettings. No imports, so node can test it directly.

export type ResamplerQuality = 'fast' | 'balanced' | 'high';
export type NormalizationMode = 'off' | 'track' | 'album';
export type EqFilterKind = 'peaking' | 'lowShelf' | 'highShelf' | 'lowPass' | 'highPass';

export interface EqBand {
  kind: EqFilterKind;
  freqHz: number;
  gainDb: number;
  q: number;
  enabled: boolean;
}

export interface EqSettings {
  enabled: boolean;
  preampDb: number;
  bands: EqBand[];
}

export interface EqProfile {
  name: string;
  preampDb: number;
  bands: EqBand[];
  device: string | null;
}

export interface AudioEngineSettings {
  outputDevice: string | null;
  pauseOnDeviceLoss: boolean;
  exclusiveMode: boolean;
  resampler: ResamplerQuality;
  normalization: { mode: NormalizationMode; targetLufs: number; preventClipping: boolean };
  eq: EqSettings;
  eqProfiles: EqProfile[];
  activeProfile: string | null;
}

export interface OutputDeviceInfo {
  name: string;
  isDefault: boolean;
  sampleRate: number | null;
  channels: number | null;
  sampleFormat: string | null;
}

export interface OutputStatus {
  open: boolean;
  device: string | null;
  fallback: boolean;
  exclusive: boolean;
  sampleRate: number | null;
  channels: number | null;
  sampleFormat: string | null;
  note: string | null;
  reopenCount: number;
}

export interface AudioEngineStatus {
  local: OutputStatus;
  spotify: OutputStatus;
  localHeld: boolean;
  spotifyHeld: boolean;
  normalization: {
    gainDb: number;
    source: string;
    loudnessLufs: number | null;
    albumTracksMeasured: number | null;
  };
  resampler: ResamplerQuality;
  spotifyNormalization: NormalizationMode | null;
  spotifyNormalizationPending: boolean;
}

export const MAX_EQ_BANDS = 10;

export const FILTER_LABEL: Record<EqFilterKind, string> = {
  peaking: 'Peak',
  lowShelf: 'Low shelf',
  highShelf: 'High shelf',
  lowPass: 'Low pass',
  highPass: 'High pass',
};

export const NORMALIZATION_SOURCE_LABEL: Record<string, string> = {
  'replaygain-album': 'ReplayGain album tag',
  'replaygain-track': 'ReplayGain track tag',
  'measured-album': 'Measured album loudness',
  'measured-track': 'Measured track loudness',
  pending: 'Measuring this track…',
  none: 'Not applied',
};

export const hasGain = (kind: EqFilterKind) => kind !== 'lowPass' && kind !== 'highPass';

export function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

export function band(kind: EqFilterKind, freqHz: number, gainDb = 0, q = 1): EqBand {
  return { kind, freqHz, gainDb, q, enabled: true };
}

export const EQ_PRESETS: Array<{ name: string; preampDb: number; bands: EqBand[] }> = [
  {
    name: 'Flat',
    preampDb: 0,
    bands: [band('lowShelf', 105, 0, 0.7), band('peaking', 250), band('peaking', 1000), band('peaking', 3000), band('highShelf', 8000, 0, 0.7)],
  },
  {
    name: 'Bass boost',
    preampDb: -7,
    bands: [band('lowShelf', 105, 5, 0.7), band('peaking', 60, 1.5, 1.2)],
  },
  {
    name: 'Vocal clarity',
    preampDb: -3,
    bands: [band('peaking', 250, -2, 1), band('peaking', 2500, 3, 1.2), band('highShelf', 9000, 1, 0.7)],
  },
  {
    name: 'Tame treble',
    preampDb: 0,
    bands: [band('peaking', 6000, -3, 2), band('highShelf', 10000, -2.5, 0.7)],
  },
];

interface Coeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const IDENTITY: Coeffs = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

/** RBJ cookbook design, identical to the engine (src-tauri/src/audio/eq.rs). */
export function designBiquad(b: EqBand, sampleRate: number): Coeffs {
  const fs = Math.max(8000, sampleRate);
  if (!b.enabled || b.freqHz <= 0 || b.freqHz >= fs * 0.499) return IDENTITY;
  const q = Math.max(0.05, b.q);
  const A = 10 ** (b.gainDb / 40);
  const w0 = (2 * Math.PI * b.freqHz) / fs;
  const sw = Math.sin(w0);
  const cw = Math.cos(w0);
  const alpha = sw / (2 * q);
  let r: [number, number, number, number, number, number];
  switch (b.kind) {
    case 'peaking':
      r = [1 + alpha * A, -2 * cw, 1 - alpha * A, 1 + alpha / A, -2 * cw, 1 - alpha / A];
      break;
    case 'lowShelf': {
      const s = 2 * Math.sqrt(A) * alpha;
      r = [
        A * (A + 1 - (A - 1) * cw + s),
        2 * A * (A - 1 - (A + 1) * cw),
        A * (A + 1 - (A - 1) * cw - s),
        A + 1 + (A - 1) * cw + s,
        -2 * (A - 1 + (A + 1) * cw),
        A + 1 + (A - 1) * cw - s,
      ];
      break;
    }
    case 'highShelf': {
      const s = 2 * Math.sqrt(A) * alpha;
      r = [
        A * (A + 1 + (A - 1) * cw + s),
        -2 * A * (A - 1 + (A + 1) * cw),
        A * (A + 1 + (A - 1) * cw - s),
        A + 1 - (A - 1) * cw + s,
        2 * (A - 1 - (A + 1) * cw),
        A + 1 - (A - 1) * cw - s,
      ];
      break;
    }
    case 'lowPass':
      r = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + alpha, -2 * cw, 1 - alpha];
      break;
    case 'highPass':
      r = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + alpha, -2 * cw, 1 - alpha];
      break;
  }
  const [b0, b1, b2, a0, a1, a2] = r;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export function biquadResponseDb(c: Coeffs, freqHz: number, sampleRate: number): number {
  const w = (2 * Math.PI * freqHz) / sampleRate;
  const c1 = Math.cos(w), s1 = -Math.sin(w);
  const c2 = Math.cos(2 * w), s2 = -Math.sin(2 * w);
  const nr = c.b0 + c.b1 * c1 + c.b2 * c2;
  const ni = c.b1 * s1 + c.b2 * s2;
  const dr = 1 + c.a1 * c1 + c.a2 * c2;
  const di = c.a1 * s1 + c.a2 * s2;
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Total EQ response (with preamp) at log-spaced frequencies from 20 Hz to 20 kHz. */
export function eqCurve(eq: EqSettings, points = 160, sampleRate = 48000): Array<{ hz: number; db: number }> {
  const coeffs = eq.bands.map((b) => designBiquad(b, sampleRate));
  const out: Array<{ hz: number; db: number }> = [];
  for (let i = 0; i < points; i++) {
    const hz = 20 * Math.pow(1000, i / (points - 1));
    let db = eq.preampDb;
    for (const c of coeffs) db += biquadResponseDb(c, hz, sampleRate);
    out.push({ hz, db });
  }
  return out;
}

/** Highest point of the curve: positive values can clip, the engine's limiter catches them. */
export function peakBoostDb(eq: EqSettings): number {
  return Math.max(...eqCurve(eq, 240).map((p) => p.db));
}

export function formatHz(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz` : `${Math.round(hz)} Hz`;
}

export function formatDb(db: number): string {
  const r = Math.round(db * 10) / 10;
  return `${r > 0 ? '+' : ''}${r.toFixed(1)} dB`;
}

export function formatRate(hz: number | null | undefined): string {
  if (!hz) return '';
  const k = hz / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)} kHz`;
}

export function describeOutput(s: OutputStatus | undefined): string {
  if (!s || !s.open) return s?.note ?? 'Not open';
  const parts = [s.device ?? 'Unknown device', formatRate(s.sampleRate)];
  parts.push(s.exclusive ? `exclusive · ${s.sampleFormat ?? ''}`.trim() : 'shared');
  return parts.filter(Boolean).join(' · ');
}

/** SVG path for the curve inside a width × height box spanning ±range dB. */
export function curvePath(points: Array<{ hz: number; db: number }>, width: number, height: number, range = 15): string {
  const x = (hz: number) => (Math.log10(hz / 20) / 3) * width;
  const y = (db: number) => height / 2 - (clamp(db, -range, range) / range) * (height / 2);
  return points.map((p, i) => `${i ? 'L' : 'M'}${x(p.hz).toFixed(1)},${y(p.db).toFixed(1)}`).join(' ');
}
