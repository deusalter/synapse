import { create } from 'zustand';
import { ensureCatalogFont, fontById, fontsFor, type FontOption } from '../../../services/fontCatalog';

/* ============================================================================
   LYRICS PREFERENCES
   Font, text treatment and motion preset for the visualizer lyrics. Persisted in
   localStorage (the font key predates this store and is migrated in place).
   ============================================================================ */

export type LyricTextStyle = 'ink' | 'glow' | 'outline' | 'riso' | 'plate';
export type LyricMotionPreset = 'still' | 'calm' | 'expressive' | 'kinetic';
/** 'auto' follows the stage layout / world; anything else is a font catalog id. */
export type LyricsFontChoice = 'auto' | (string & {});

export const LYRIC_TEXT_STYLES: Array<{ id: LyricTextStyle; name: string; hint: string }> = [
  { id: 'ink', name: 'Ink', hint: 'Clean paper-white type on a soft shadow, no outline' },
  { id: 'glow', name: 'Glow', hint: 'A soft bloom that follows the sung word and lingers' },
  { id: 'outline', name: 'Outline', hint: 'Hollow keyline letters that fill in as they are sung' },
  { id: 'riso', name: 'Riso', hint: 'Two-ink print, misregistered harder on the beat' },
  { id: 'plate', name: 'Plate', hint: 'Words printed on cut blocks that flip as they are sung' },
];

export const LYRIC_MOTION_PRESETS: Array<{ id: LyricMotionPreset; name: string; hint: string }> = [
  { id: 'still', name: 'Still', hint: 'Highlight only, no movement' },
  { id: 'calm', name: 'Calm', hint: 'Gentle lift and slow breathing on held notes' },
  { id: 'expressive', name: 'Expressive', hint: 'Words swell, punch and drift with how they are sung' },
  { id: 'kinetic', name: 'Kinetic', hint: 'Big typographic moments that hit with the beat' },
];

const FONT_KEY = 'synapse_stage_lyrics_font';
const STYLE_KEY = 'synapse_stage_lyrics_style';
const MOTION_KEY = 'synapse_stage_lyrics_motion';

export const DEFAULT_TEXT_STYLE: LyricTextStyle = 'ink';
export const DEFAULT_MOTION: LyricMotionPreset = 'expressive';

function readKey(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // ignore storage access issues
  }
}

/** Maps stored values (including the legacy 'serif' / 'grotesk' modes) onto catalog ids. */
export function migrateLyricsFont(raw: string | null): LyricsFontChoice {
  if (!raw || raw === 'auto') return 'auto';
  if (raw === 'serif') return 'instrument-serif';
  if (raw === 'grotesk') return 'bricolage';
  return fontsFor('lyrics').some((f) => f.id === raw) ? raw : 'auto';
}

function readFont(): LyricsFontChoice {
  const raw = readKey(FONT_KEY);
  const migrated = migrateLyricsFont(raw);
  if (raw !== null && raw !== migrated) writeKey(FONT_KEY, migrated);
  return migrated;
}

function readStyle(): LyricTextStyle {
  const raw = readKey(STYLE_KEY);
  return LYRIC_TEXT_STYLES.some((s) => s.id === raw) ? (raw as LyricTextStyle) : DEFAULT_TEXT_STYLE;
}

function readMotion(): LyricMotionPreset {
  const raw = readKey(MOTION_KEY);
  return LYRIC_MOTION_PRESETS.some((m) => m.id === raw) ? (raw as LyricMotionPreset) : DEFAULT_MOTION;
}

interface LyricsPrefsState {
  font: LyricsFontChoice;
  textStyle: LyricTextStyle;
  motion: LyricMotionPreset;
  setFont: (font: LyricsFontChoice) => void;
  setTextStyle: (style: LyricTextStyle) => void;
  setMotion: (motion: LyricMotionPreset) => void;
}

export const useLyricsPrefs = create<LyricsPrefsState>((set) => ({
  font: readFont(),
  textStyle: readStyle(),
  motion: readMotion(),
  setFont: (font) => {
    const next = migrateLyricsFont(font);
    set({ font: next });
    writeKey(FONT_KEY, next);
  },
  setTextStyle: (textStyle) => {
    set({ textStyle });
    writeKey(STYLE_KEY, textStyle);
  },
  setMotion: (motion) => {
    set({ motion });
    writeKey(MOTION_KEY, motion);
  },
}));

/* ============================================================================
   FONT SPECS
   Per-family tuning so every option sits at a comparable optical size and weight.
   ============================================================================ */

export interface LyricFontSpec {
  family: string;
  /** Resting weight (also the resting wght axis value for variable faces). */
  weight: number;
  /** Multiplier on the base lyric size (faces differ wildly in x-height and width). */
  sizeScale: number;
  tracking: string;
  lineHeight: number;
  axes: NonNullable<FontOption['axes']> | null;
}

const FONT_TUNING: Record<string, Omit<LyricFontSpec, 'family' | 'axes'>> = {
  'instrument-serif': { weight: 400, sizeScale: 1.04, tracking: '-0.01em', lineHeight: 1.16 },
  fraunces: { weight: 360, sizeScale: 0.9, tracking: '-0.02em', lineHeight: 1.16 },
  'dm-serif-display': { weight: 400, sizeScale: 0.9, tracking: '-0.01em', lineHeight: 1.16 },
  bricolage: { weight: 600, sizeScale: 0.88, tracking: '-0.025em', lineHeight: 1.14 },
  'space-grotesk': { weight: 500, sizeScale: 0.86, tracking: '-0.025em', lineHeight: 1.16 },
  archivo: { weight: 540, sizeScale: 0.88, tracking: '-0.015em', lineHeight: 1.14 },
  syne: { weight: 700, sizeScale: 0.84, tracking: '-0.01em', lineHeight: 1.18 },
  unbounded: { weight: 480, sizeScale: 0.72, tracking: '-0.02em', lineHeight: 1.22 },
  caveat: { weight: 700, sizeScale: 1.14, tracking: '0em', lineHeight: 1.08 },
  'jetbrains-mono': { weight: 500, sizeScale: 0.74, tracking: '-0.03em', lineHeight: 1.26 },
  'space-mono': { weight: 400, sizeScale: 0.76, tracking: '-0.03em', lineHeight: 1.26 },
  pixelify: { weight: 400, sizeScale: 0.86, tracking: '0em', lineHeight: 1.2 },
  vt323: { weight: 400, sizeScale: 1.22, tracking: '0.01em', lineHeight: 1.02 },
};

/**
 * Resolves the user's choice to concrete type settings. 'auto' (or an unknown id)
 * falls back to the world's own lyric face.
 */
export function resolveLyricFont(
  choice: LyricsFontChoice,
  worldFallback: { family: string; weight: number }
): LyricFontSpec {
  const opt = choice === 'auto' ? undefined : fontById(choice);
  if (!opt) {
    return {
      family: worldFallback.family,
      weight: worldFallback.weight,
      sizeScale: 1,
      tracking: '-0.015em',
      lineHeight: 1.18,
      axes: null,
    };
  }
  ensureCatalogFont(opt.id);
  const tune = FONT_TUNING[opt.id] ?? { weight: 400, sizeScale: 1, tracking: '-0.015em', lineHeight: 1.18 };
  return { family: opt.stack, axes: opt.axes ?? null, ...tune };
}

export function lyricFontOptions(): FontOption[] {
  return fontsFor('lyrics');
}

export function lyricFontPreview(id: string): { family: string; weight: number; sizeScale: number } {
  const opt = fontById(id);
  const tune = FONT_TUNING[id];
  return {
    family: opt?.stack ?? 'inherit',
    weight: tune?.weight ?? 400,
    sizeScale: tune?.sizeScale ?? 1,
  };
}
