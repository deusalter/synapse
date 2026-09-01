import { create } from 'zustand';
import type { PaletteSeeds, ThemeId, ThemePaletteOverride } from '../types/synapse';
import type { Rgb01 } from './artPipeline';
import { usePlayerStore } from '../stores/playerStore';
import { useThemeStore } from '../stores/themeStore';

// ============================================================================
// CUSTOM PALETTES
// Five seed colors (background, surface, text, accent, accent 2) per theme. Every
// other color token is derived from them, so any combination stays coherent, and
// text is nudged until it meets a readable contrast ratio.
// ============================================================================

type Rgb = [number, number, number]; // 0..255

export const SEED_KEYS: Array<{ key: keyof PaletteSeeds; label: string; hint: string }> = [
  { key: 'background', label: 'Background', hint: 'The deepest layer behind everything' },
  { key: 'surface', label: 'Surface', hint: 'Panels, cards and drawers' },
  { key: 'text', label: 'Text', hint: 'Body copy and titles' },
  { key: 'accent', label: 'Accent', hint: 'Highlights, active states, buttons' },
  { key: 'accent2', label: 'Accent 2', hint: 'Secondary highlights and links' },
];

/** Every token a palette override writes (cleared again when the override goes away). */
const TOKEN_NAMES = [
  '--bg-void',
  '--bg-surface',
  '--bg-surface-solid',
  '--bg-elevated',
  '--bg-hover',
  '--bg-paper-plate',
  '--bg-inverted',
  '--ink-primary',
  '--ink-secondary',
  '--ink-muted',
  '--ink-inverted',
  '--ink-on-primary',
  '--ink-on-secondary',
  '--accent-primary',
  '--accent-secondary',
  '--border-hairline',
  '--border-strong',
  '--plate-shadow',
  '--plate-shadow-alt',
] as const;

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

export function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function toHex([r, g, b]: Rgb): string {
  const c = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function channelLum(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLum(r) + 0.7152 * channelLum(g) + 0.0722 * channelLum(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Pushes `fg` toward white or black until it reaches `min` contrast against `bg`. */
function ensureContrast(fg: Rgb, bg: Rgb, min: number): { color: Rgb; adjusted: boolean } {
  if (contrastRatio(fg, bg) >= min) return { color: fg, adjusted: false };
  const target: Rgb = luminance(bg) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const c = mix(fg, target, t);
    if (contrastRatio(c, bg) >= min) return { color: c, adjusted: true };
  }
  return { color: target, adjusted: true };
}

function rgba([r, g, b]: Rgb, a: number): string {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
}

function bestInkOn(bg: Rgb, dark: Rgb, light: Rgb): Rgb {
  return contrastRatio(dark, bg) >= contrastRatio(light, bg) ? dark : light;
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

export interface DerivedPalette {
  tokens: Record<(typeof TOKEN_NAMES)[number], string>;
  isLight: boolean;
  /** True when text colors were nudged for readability. */
  contrastAdjusted: boolean;
  /** Five stops (0..1 rgb) for the ambient field and other shaders, dark to bright. */
  stops: [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01];
}

export function derivePalette(seeds: PaletteSeeds): DerivedPalette | null {
  const bg = parseHex(seeds.background);
  const surface = parseHex(seeds.surface);
  const textIn = parseHex(seeds.text);
  const accent = parseHex(seeds.accent);
  const accent2 = parseHex(seeds.accent2);
  if (!bg || !surface || !textIn || !accent || !accent2) return null;

  const isLight = luminance(surface) > 0.45;
  const black: Rgb = [12, 11, 16];
  const white: Rgb = [250, 248, 244];

  const textFix = ensureContrast(textIn, surface, 7);
  const text = textFix.color;
  const secondaryFix = ensureContrast(mix(text, surface, 0.3), surface, 4.5);
  const mutedFix = ensureContrast(mix(text, surface, 0.46), surface, 3);

  const elevated = mix(surface, text, isLight ? 0.05 : 0.06);
  const hover = mix(surface, text, isLight ? 0.09 : 0.12);
  const strong = isLight ? mix(text, bg, 0.1) : mix(bg, black, 0.55);

  const tokens: DerivedPalette['tokens'] = {
    '--bg-void': toHex(bg),
    '--bg-surface': rgba(surface, 0.95),
    '--bg-surface-solid': toHex(surface),
    '--bg-elevated': toHex(elevated),
    '--bg-hover': toHex(hover),
    '--bg-paper-plate': rgba(surface, 0.96),
    '--bg-inverted': toHex(text),
    '--ink-primary': toHex(text),
    '--ink-secondary': toHex(secondaryFix.color),
    '--ink-muted': toHex(mutedFix.color),
    '--ink-inverted': toHex(surface),
    '--ink-on-primary': toHex(bestInkOn(accent, black, white)),
    '--ink-on-secondary': toHex(bestInkOn(accent2, black, white)),
    '--accent-primary': toHex(accent),
    '--accent-secondary': toHex(accent2),
    '--border-hairline': rgba(text, isLight ? 0.16 : 0.14),
    '--border-strong': toHex(strong),
    '--plate-shadow': isLight ? rgba(text, 0.85) : rgba(mix(bg, black, 0.6), 0.78),
    '--plate-shadow-alt': toHex(accent),
  };

  const to01 = (c: Rgb): Rgb01 => [c[0] / 255, c[1] / 255, c[2] / 255];
  const stops: DerivedPalette['stops'] = isLight
    ? [to01(bg), to01(mix(bg, surface, 0.6)), to01(mix(bg, accent2, 0.28)), to01(mix(bg, accent, 0.3)), to01(mix(bg, accent2, 0.42))]
    : [to01(bg), to01(mix(bg, accent2, 0.35)), to01(accent2), to01(mix(accent2, accent, 0.5)), to01(accent)];

  return {
    tokens,
    isLight,
    contrastAdjusted: textFix.adjusted || secondaryFix.adjusted || mutedFix.adjusted,
    stops,
  };
}

/** Seeds from the playing album's 5-stop palette (darkest .. brightest). */
export function seedsFromAlbum(stops: Rgb01[], light: boolean): PaletteSeeds | null {
  if (!stops || stops.length < 5) return null;
  const to255 = (c: Rgb01): Rgb => [c[0] * 255, c[1] * 255, c[2] * 255];
  const sorted = [...stops].map(to255).sort((a, b) => luminance(a) - luminance(b));
  const sat = (c: Rgb) => Math.max(...c) - Math.min(...c);
  const vivid = [...sorted].sort((a, b) => sat(b) - sat(a));
  const darkest = sorted[0];
  const lightest = sorted[sorted.length - 1];
  if (light) {
    const bg = mix(lightest, [255, 252, 245], 0.7);
    return {
      background: toHex(bg),
      surface: toHex(mix(bg, [255, 255, 255], 0.5)),
      text: toHex(mix(darkest, [10, 10, 14], 0.7)),
      accent: toHex(vivid[0]),
      accent2: toHex(vivid[1]),
    };
  }
  const bg = mix(darkest, [8, 8, 12], 0.55);
  return {
    background: toHex(bg),
    surface: toHex(mix(bg, vivid[1], 0.08)),
    text: toHex(mix(lightest, [250, 248, 244], 0.75)),
    accent: toHex(vivid[0]),
    accent2: toHex(vivid[1]),
  };
}

/** Reads a theme's built-in seed colors from its CSS tokens. */
export function defaultSeedsFor(theme: ThemeId): PaletteSeeds {
  const probe = document.createElement('div');
  probe.setAttribute('data-theme', theme);
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const cs = getComputedStyle(probe);
  const read = (name: string, fallback: string) => {
    const raw = cs.getPropertyValue(name).trim();
    return normalizeCssColor(raw) ?? fallback;
  };
  const seeds: PaletteSeeds = {
    background: read('--bg-void', '#141226'),
    surface: read('--bg-surface-solid', '#131222'),
    text: read('--ink-primary', '#f3f1ff'),
    accent: read('--accent-primary', '#f2b84b'),
    accent2: read('--accent-secondary', '#415fd6'),
  };
  probe.remove();
  return seeds;
}

function normalizeCssColor(value: string): string | null {
  if (!value) return null;
  if (parseHex(value)) return toHex(parseHex(value)!);
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value);
  if (m) return toHex([Number(m[1]), Number(m[2]), Number(m[3])]);
  return null;
}

// ---------------------------------------------------------------------------
// Share codes: "SYN1-" + five 6-digit hex values, e.g. SYN1-141226-131222-f3f1ff-f2b84b-415fd6
// ---------------------------------------------------------------------------

export function encodePaletteCode(seeds: PaletteSeeds): string {
  return 'SYN1-' + SEED_KEYS.map(({ key }) => seeds[key].replace('#', '').toLowerCase()).join('-');
}

export function decodePaletteCode(code: string): PaletteSeeds | null {
  const m = /^SYN1-([0-9a-f]{6})-([0-9a-f]{6})-([0-9a-f]{6})-([0-9a-f]{6})-([0-9a-f]{6})$/i.exec(code.trim());
  if (!m) return null;
  return {
    background: `#${m[1]}`,
    surface: `#${m[2]}`,
    text: `#${m[3]}`,
    accent: `#${m[4]}`,
    accent2: `#${m[5]}`,
  };
}

// ---------------------------------------------------------------------------
// Live application
// ---------------------------------------------------------------------------

interface ActivePaletteState {
  /** The palette currently painted over the theme, or null for the theme's own colors. */
  active: DerivedPalette | null;
  seeds: PaletteSeeds | null;
}

export const useActivePaletteStore = create<ActivePaletteState>(() => ({ active: null, seeds: null }));

function applyTokens(derived: DerivedPalette | null): void {
  const root = document.documentElement;
  for (const name of TOKEN_NAMES) root.style.removeProperty(name);
  if (derived) {
    for (const name of TOKEN_NAMES) root.style.setProperty(name, derived.tokens[name]);
  }
  root.toggleAttribute('data-custom-palette', Boolean(derived));
}

let lastKey = '';

function resolveOverride(): { seeds: PaletteSeeds | null; key: string } {
  const theme = useThemeStore.getState().theme;
  const override: ThemePaletteOverride | undefined = usePlayerStore.getState().settings?.customPalettes?.[theme];
  if (!override) return { seeds: null, key: `${theme}|none` };
  if (override.source === 'album') {
    const stops = useThemeStore.getState().activeAlbumPalette5;
    const light = luminance(parseHex(override.seeds.surface) ?? [0, 0, 0]) > 0.45;
    const seeds = seedsFromAlbum(stops, light) ?? override.seeds;
    return { seeds, key: `${theme}|album|${JSON.stringify(seeds)}` };
  }
  return { seeds: override.seeds, key: `${theme}|custom|${JSON.stringify(override.seeds)}` };
}

export function refreshCustomPalette(): void {
  if (typeof document === 'undefined') return;
  const { seeds, key } = resolveOverride();
  if (key === lastKey) return;
  lastKey = key;
  const derived = seeds ? derivePalette(seeds) : null;
  applyTokens(derived);
  useActivePaletteStore.setState({ active: derived, seeds: derived ? seeds : null });
}

/** Live preview while editing; does not persist. Pass null to drop back to the saved state. */
export function previewPalette(seeds: PaletteSeeds | null): void {
  if (seeds === null) {
    lastKey = '';
    refreshCustomPalette();
    return;
  }
  const derived = derivePalette(seeds);
  if (!derived) return;
  lastKey = `preview|${JSON.stringify(seeds)}`;
  applyTokens(derived);
  useActivePaletteStore.setState({ active: derived, seeds });
}

/** Saves (or clears, with null) the palette override for a theme. */
export async function savePaletteOverride(theme: ThemeId, override: ThemePaletteOverride | null): Promise<void> {
  const current = usePlayerStore.getState().settings?.customPalettes ?? {};
  const next = { ...current };
  if (override) next[theme] = override;
  else delete next[theme];
  await usePlayerStore.getState().updateSettings({ customPalettes: next });
  lastKey = '';
  refreshCustomPalette();
}

let started = false;
export function startCustomPalettes(): void {
  if (started || typeof document === 'undefined') return;
  started = true;
  refreshCustomPalette();
  useThemeStore.subscribe((s, prev) => {
    if (s.theme !== prev.theme || s.activeAlbumPalette5 !== prev.activeAlbumPalette5) refreshCustomPalette();
  });
  usePlayerStore.subscribe((s, prev) => {
    if (s.settings?.customPalettes !== prev.settings?.customPalettes) refreshCustomPalette();
  });
}
