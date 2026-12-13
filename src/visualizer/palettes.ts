import type { VisualizerPalette } from '../types/synapse';

export type RgbTuple = [number, number, number];
export type FiveStopPalette = [RgbTuple, RgbTuple, RgbTuple, RgbTuple, RgbTuple];

type FiveHex = [string, string, string, string, string];

export interface PaletteDefinition {
  id: VisualizerPalette;
  name: string;
  description: string;
  hexStops: FiveHex;
  /** 5 stops ordered from C0 (Deep Ground/Ink) to C4 (Paper/Highlight), sRGB [0..1] */
  stops: FiveStopPalette;
}

function hexToRgb(hex: string): RgbTuple {
  const num = parseInt(hex.replace('#', ''), 16);
  return [((num >> 16) & 0xff) / 255.0, ((num >> 8) & 0xff) / 255.0, (num & 0xff) / 255.0];
}

function makePalette(id: VisualizerPalette, name: string, description: string, hexStops: FiveHex): PaletteDefinition {
  return { id, name, description, hexStops, stops: hexStops.map(hexToRgb) as FiveStopPalette };
}

// album_auto shows these until the cover's spot inks are extracted (or for tracks without art)
const NOUS_PARCHMENT_HEX: FiveHex = [
  '#0B0D0A', // Obsidian Moss
  '#262F21', // Deep Olive
  '#8A9A7B', // Nous Sage
  '#E2A84B', // Alchemical Ochre
  '#F2ECE0', // Warm Parchment
];

export const VISUALIZER_PALETTES: Record<VisualizerPalette, PaletteDefinition> = {
  album_auto: makePalette(
    'album_auto',
    'Album Spot-Ink',
    'Dynamic 5-stop OKLab spot-ink palette extracted from active album artwork',
    NOUS_PARCHMENT_HEX
  ),
  nous_parchment: makePalette(
    'nous_parchment',
    'Nous Parchment',
    'Obsidian moss, botanical sage, alchemical ochre & archival rag paper',
    NOUS_PARCHMENT_HEX
  ),
  acid_riso: makePalette(
    'acid_riso',
    'Acid Riso',
    'Soy black, federal blue, fluorescent pink & sunflower overprint on rag stock',
    ['#121114', '#243F8C', '#FF48B0', '#FFB511', '#F5EFE4']
  ),
  phosphor_crt: makePalette(
    'phosphor_crt',
    'Phosphor CRT',
    'Void black, deep oscilloscope phosphor, electric teal & acid lime telemetry',
    ['#050908', '#0E3B2E', '#18A999', '#C8FF00', '#EFFCE8']
  ),
  cobalt_xerox: makePalette(
    'cobalt_xerox',
    'Cobalt Xerox',
    'Blueprint abyss, deep cobalt, Nous electric blue & cyanotype cream stock',
    ['#07143A', '#0E2D82', '#0053FD', '#6BB8FF', '#FFEAD0']
  ),
  infrared_signal: makePalette(
    'infrared_signal',
    'Infrared Signal',
    'Carbon black, crimson shadow, hazard vermilion & amber flare lithograph',
    ['#0A080C', '#4E0E24', '#FF3B1F', '#FFA32A', '#F5EFE6']
  ),
  monochrome_woodcut: makePalette(
    'monochrome_woodcut',
    'Monochrome Woodcut',
    'Sumi ink, charcoal, ash, archival newsprint & bleached rag paper',
    ['#0A0A0A', '#353533', '#77756E', '#C9C3B4', '#F6F2E8']
  ),
};

export const VISUALIZER_PALETTE_LIST: PaletteDefinition[] = Object.values(VISUALIZER_PALETTES);

// ---------------------------------------------------------------------------
// Perceptual OKLab Color Conversion & Zero-Allocation Palette Interpolation
// ---------------------------------------------------------------------------

function srgbChannelToLinear(c: number): number {
  const clamped = c < 0 ? 0 : c > 1 ? 1 : c;
  return clamped <= 0.04045
    ? clamped / 12.92
    : Math.pow((clamped + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb(c: number): number {
  const clamped = c < 0 ? 0 : c > 1 ? 1 : c;
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1.0 / 2.4) - 0.055;
}

/** Convert sRGB [0..1] triple to OKLab (L, a, b) into out[offset..offset+2] */
function srgbToOklabInto(
  r: number,
  g: number,
  b: number,
  out: Float32Array,
  offset: number
): void {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l_ = Math.cbrt(l < 0 ? 0 : l);
  const m_ = Math.cbrt(m < 0 ? 0 : m);
  const s_ = Math.cbrt(s < 0 ? 0 : s);

  out[offset] = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  out[offset + 1] = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  out[offset + 2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
}

/** Convert OKLab (L, a, b) to sRGB [0..1] into out[offset..offset+2] */
function oklabToSrgbInto(
  L: number,
  a: number,
  b: number,
  out: Float32Array,
  offset: number
): void {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  out[offset] = linearChannelToSrgb(lr);
  out[offset + 1] = linearChannelToSrgb(lg);
  out[offset + 2] = linearChannelToSrgb(lb);
}

/** Pack a 5-stop sRGB palette into a 15-float OKLab Float32Array */
export function packPaletteToOklab(stops: FiveStopPalette, out15: Float32Array): void {
  for (let i = 0; i < 5; i++) {
    const c = stops[i];
    srgbToOklabInto(c[0], c[1], c[2], out15, i * 3);
  }
}

/**
 * Exponentially interpolate current 15-float OKLab palette toward target 15-float OKLab palette
 * and write both OKLab and converted sRGB into pre-allocated 15-float buffers (zero heap allocations).
 * Returns true if any channel changed (so caller can skip redundant GL uniform uploads once settled).
 */
export function stepPaletteOklab(
  currentLab15: Float32Array,
  targetLab15: Float32Array,
  outSrgb15: Float32Array,
  alpha: number
): boolean {
  let changed = alpha >= 1.0;
  for (let i = 0; i < 15; i++) {
    const diff = targetLab15[i] - currentLab15[i];
    if (diff !== 0) {
      const absDiff = diff < 0 ? -diff : diff;
      if (alpha >= 1.0 || absDiff <= 1e-5) {
        currentLab15[i] = targetLab15[i];
      } else {
        currentLab15[i] += diff * alpha;
      }
      changed = true;
    }
  }
  if (!changed) {
    return false;
  }
  for (let s = 0; s < 5; s++) {
    const o = s * 3;
    oklabToSrgbInto(
      currentLab15[o],
      currentLab15[o + 1],
      currentLab15[o + 2],
      outSrgb15,
      o
    );
  }
  return true;
}
