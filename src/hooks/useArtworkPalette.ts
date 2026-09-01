import { useEffect, useState } from 'react';
import {
  extractAlbumPalette,
  getCachedAlbumPalette,
  hexToRgb01,
  oklabToRgb01,
  rgb01ToHex,
  rgb01ToOklab,
  type AlbumPalette,
  type Rgb01,
} from '../services/artPipeline';

/**
 * The album palette for an artwork URL. It comes from the shared OKLab k-means
 * extractor in artPipeline (LRU-cached, persisted, in-flight deduped), so the
 * player store's own extraction on track change is reused, never repeated.
 * Returns null when there's no URL or while the palette is still unknown.
 */
export function useArtworkPalette(url: string | null | undefined): AlbumPalette | null {
  const [resolved, setResolved] = useState<{ url: string; palette: AlbumPalette } | null>(null);

  useEffect(() => {
    if (!url) return;
    if (getCachedAlbumPalette(url)) return;
    let alive = true;
    void extractAlbumPalette(url)
      .then((palette) => {
        if (alive) setResolved({ url, palette });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [url]);

  if (!url) return null;
  if (resolved && resolved.url === url) return resolved.palette;
  return getCachedAlbumPalette(url) ?? null;
}

/* ---------------------------------------------------------------------------
   Surface tints: turn a 5-stop album palette into colors a panel can sit on
   with readable text. All shaping happens in OKLab (lightness and chroma
   clamps on the extracted hue), so every album lands in the same calm range.
   --------------------------------------------------------------------------- */

export type SurfaceTone = 'dark' | 'light';

export interface SurfaceTint {
  /** Panel base, near-black (dark) or near-paper (light), faintly hued. */
  base: string;
  /** Deeper base for the bottom of the panel. */
  baseDeep: string;
  /** Mesh glows behind the content. */
  glowA: string;
  glowB: string;
  glowC: string;
  /** Fills: progress, markers, focus rings. */
  accent: string;
  /** Accent for text on the panel (AA on the base). */
  accentInk: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Re-shape a color: clamp lightness, cap and scale chroma, keep hue. Pulls chroma in until it fits sRGB. */
function shape(rgb: Rgb01, lMin: number, lMax: number, cMax: number, cScale = 1): string {
  const [L0, a0, b0] = rgb01ToOklab(rgb[0], rgb[1], rgb[2]);
  const hue = Math.atan2(b0, a0);
  const L = clamp(L0, lMin, lMax);
  let c = Math.min(cMax, Math.hypot(a0, b0) * cScale);
  for (let i = 0; i < 8; i += 1) {
    const out = oklabToRgb01(L, Math.cos(hue) * c, Math.sin(hue) * c);
    const [L1] = rgb01ToOklab(out[0], out[1], out[2]);
    if (Math.abs(L1 - L) < 0.01 || c < 0.005) return rgb01ToHex(out);
    c *= 0.8;
  }
  return rgb01ToHex(oklabToRgb01(L, Math.cos(hue) * c, Math.sin(hue) * c));
}

export function deriveSurfaceTint(stops: readonly Rgb01[], tone: SurfaceTone): SurfaceTint {
  const [shadow, deepMid, spotA, spotB, highlight] = stops;
  if (tone === 'light') {
    return {
      base: shape(highlight, 0.955, 0.965, 0.018),
      baseDeep: shape(highlight, 0.93, 0.94, 0.022),
      glowA: shape(spotA, 0.8, 0.86, 0.11, 0.8),
      glowB: shape(spotB, 0.82, 0.88, 0.1, 0.8),
      glowC: shape(deepMid, 0.86, 0.9, 0.05),
      accent: shape(spotA, 0.5, 0.58, 0.19),
      accentInk: shape(spotA, 0.4, 0.44, 0.15),
    };
  }
  return {
    base: shape(shadow, 0.17, 0.2, 0.045),
    baseDeep: shape(shadow, 0.12, 0.14, 0.035),
    glowA: shape(spotA, 0.5, 0.6, 0.15, 0.95),
    glowB: shape(spotB, 0.46, 0.56, 0.13, 0.9),
    glowC: shape(deepMid, 0.32, 0.4, 0.08),
    accent: shape(spotA, 0.72, 0.8, 0.16),
    accentInk: shape(spotA, 0.88, 0.9, 0.085),
  };
}

/** Stand-in palette from theme colors, for tracks without artwork. */
export function themeStops(surfaceHex: string, spotA: string, spotB: string): Rgb01[] {
  const surface = hexToRgb01(surfaceHex);
  const a = hexToRgb01(spotA);
  const mid: Rgb01 = [
    surface[0] * 0.7 + a[0] * 0.3,
    surface[1] * 0.7 + a[1] * 0.3,
    surface[2] * 0.7 + a[2] * 0.3,
  ];
  return [surface, mid, a, hexToRgb01(spotB), [0.96, 0.95, 0.93]];
}

/** Relative luminance of a hex color, to tell light themes from dark ones. */
export function hexLuminance(hex: string): number {
  const [r, g, b] = hexToRgb01(hex);
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
