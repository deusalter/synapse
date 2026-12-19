import type { ThemeFontOverride, ThemeId } from '../types/synapse';
import { FONT_CATALOG, ensureCatalogFont, fontById, type FontOption } from './fontCatalog';
import { usePlayerStore } from '../stores/playerStore';
import { useThemeStore } from '../stores/themeStore';

// ============================================================================
// CUSTOM FONTS
// Per-theme Display and Body font overrides, painted as CSS variables on
// <html> (inline style beats the [data-theme] token blocks), the same way
// customPalette.ts paints colors.
//
//   Display -> --font-display, --font-syne   (headings, titles, track names)
//   Body    -> --font-sans, --font-body       (all running UI text, buttons, inputs)
//
// --font-editorial (serif accents), --font-mono (labels, numbers) and
// --font-pixel (OS chrome) stay with the theme on purpose: they carry its
// character and are not general-purpose reading faces.
// ============================================================================

export type FontSlot = 'display' | 'body';

const SLOT_VARS: Record<FontSlot, string[]> = {
  display: ['--font-display', '--font-syne'],
  body: ['--font-sans', '--font-body'],
};

/** Faces that ship a single weight: let them render at their real weight
 * instead of a smeared synthetic bold when UI asks for 700/800. */
const SINGLE_WEIGHT = new Set(['instrument-serif', 'dm-serif-display', 'vt323']);

/** First family name of a CSS font stack, without quotes. */
export function primaryFamily(stack: string): string {
  return (stack.split(',')[0] ?? '').trim().replace(/^['"]|['"]$/g, '');
}

/** Captured before any override is applied, so it reflects the stylesheet. */
let baseBodyStack = "'Space Grotesk', system-ui, sans-serif";
const themeDefaultStackCache = new Map<string, string>();

/** The theme's own stack for a slot (as written in index.css), memoized per theme. */
export function themeDefaultStack(theme: ThemeId, slot: FontSlot): string {
  if (slot === 'body' || typeof document === 'undefined') return slot === 'body' ? baseBodyStack : '';
  const hit = themeDefaultStackCache.get(theme);
  if (hit !== undefined) return hit;
  // Every [data-theme] block defines --font-display itself, so a probe reads it
  // straight from the stylesheet even while <html> carries an override.
  const probe = document.createElement('div');
  probe.setAttribute('data-theme', theme);
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).getPropertyValue('--font-display').trim();
  probe.remove();
  const resolved = value || "'Bricolage Grotesque', 'Space Grotesk', sans-serif";
  themeDefaultStackCache.set(theme, resolved);
  return resolved;
}

/** Catalog entry matching the theme default, if the catalog has that family. */
export function themeDefaultFont(theme: ThemeId, slot: FontSlot): FontOption | undefined {
  const family = primaryFamily(themeDefaultStack(theme, slot)).toLowerCase();
  return FONT_CATALOG.find((f) => primaryFamily(f.stack).toLowerCase().replace(' variable', '') === family.replace(' variable', ''));
}

function applyFonts(override: ThemeFontOverride | undefined): void {
  const root = document.documentElement;
  const slots: FontSlot[] = ['display', 'body'];
  let any = false;
  for (const slot of slots) {
    const font = fontById(override?.[slot]);
    if (font) ensureCatalogFont(font.id);
    for (const name of SLOT_VARS[slot]) {
      if (font) root.style.setProperty(name, font.stack);
      else root.style.removeProperty(name);
    }
    if (font) any = true;
  }
  const display = fontById(override?.display);
  if (display && SINGLE_WEIGHT.has(display.id)) root.setAttribute('data-display-synth', 'none');
  else root.removeAttribute('data-display-synth');
  root.toggleAttribute('data-custom-fonts', any);
}

let lastKey = '';

export function refreshCustomFonts(): void {
  if (typeof document === 'undefined') return;
  const theme = useThemeStore.getState().theme;
  const override = usePlayerStore.getState().settings?.customFonts?.[theme];
  const key = `${theme}|${override?.display ?? ''}|${override?.body ?? ''}`;
  if (key === lastKey) return;
  lastKey = key;
  applyFonts(override);
}

/** Sets (or clears, with null) one slot of a theme's font override. Applies instantly. */
export async function saveFontChoice(theme: ThemeId, slot: FontSlot, fontId: string | null): Promise<void> {
  const current = usePlayerStore.getState().settings?.customFonts ?? {};
  const entry: ThemeFontOverride = { ...(current[theme] ?? {}) };
  if (fontId) entry[slot] = fontId;
  else delete entry[slot];
  const next = { ...current };
  if (entry.display || entry.body) next[theme] = entry;
  else delete next[theme];
  await persist(next);
}

/** Drops all font overrides for a theme. */
export async function resetThemeFonts(theme: ThemeId): Promise<void> {
  const current = usePlayerStore.getState().settings?.customFonts ?? {};
  const next = { ...current };
  delete next[theme];
  await persist(next);
}

/** Puts the choice in the store first (repaints and updates the pickers at once), then saves. */
async function persist(next: Partial<Record<ThemeId, ThemeFontOverride>>): Promise<void> {
  usePlayerStore.setState((s) => (s.settings ? { settings: { ...s.settings, customFonts: next } } : s));
  refreshCustomFonts();
  await usePlayerStore.getState().updateSettings({ customFonts: next });
}

let started = false;
export function startCustomFonts(): void {
  if (started || typeof document === 'undefined') return;
  started = true;
  refreshCustomFonts();
  useThemeStore.subscribe((s, prev) => {
    if (s.theme !== prev.theme) refreshCustomFonts();
  });
  usePlayerStore.subscribe((s, prev) => {
    if (s.settings?.customFonts !== prev.settings?.customFonts) refreshCustomFonts();
  });
}
