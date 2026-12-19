/**
 * Shared font catalog for theme typography and visualizer lyrics.
 * Core theme fonts are bundled in main.tsx; optional catalog fonts are lazy-loaded on demand
 * via `@fontsource/*` dynamic imports so every family works offline. Add new fonts here.
 */

export type FontRole = 'display' | 'body' | 'lyrics';
export type FontCategory = 'serif' | 'grotesk' | 'display' | 'mono' | 'pixel' | 'hand';

export interface FontOption {
  id: string;
  name: string;
  /** Full CSS font-family stack. */
  stack: string;
  category: FontCategory;
  /** Variable axes the face actually supports, for expressive animation. */
  axes?: Partial<Record<'wght' | 'wdth' | 'opsz' | 'SOFT' | 'WONK', [number, number]>>;
  /** Roles this font reads well in. */
  roles: FontRole[];
}

export const FONT_CATALOG: FontOption[] = [
  { id: 'instrument-serif', name: 'Instrument Serif', stack: "'Instrument Serif', Georgia, serif", category: 'serif', roles: ['display', 'lyrics'] },
  { id: 'fraunces', name: 'Fraunces', stack: "'Fraunces Variable', 'Instrument Serif', Georgia, serif", category: 'serif', axes: { wght: [100, 900], opsz: [9, 144], SOFT: [0, 100], WONK: [0, 1] }, roles: ['display', 'body', 'lyrics'] },
  { id: 'dm-serif-display', name: 'DM Serif Display', stack: "'DM Serif Display', Georgia, serif", category: 'serif', roles: ['display', 'lyrics'] },
  { id: 'bricolage', name: 'Bricolage Grotesque', stack: "'Bricolage Grotesque', 'Space Grotesk', sans-serif", category: 'grotesk', roles: ['display', 'body', 'lyrics'] },
  { id: 'space-grotesk', name: 'Space Grotesk', stack: "'Space Grotesk', system-ui, sans-serif", category: 'grotesk', roles: ['display', 'body', 'lyrics'] },
  { id: 'archivo', name: 'Archivo', stack: "'Archivo Variable', 'Space Grotesk', sans-serif", category: 'grotesk', axes: { wght: [100, 900], wdth: [62, 125] }, roles: ['display', 'body', 'lyrics'] },
  { id: 'syne', name: 'Syne', stack: "'Syne', 'Space Grotesk', sans-serif", category: 'display', roles: ['display', 'lyrics'] },
  { id: 'unbounded', name: 'Unbounded', stack: "'Unbounded Variable', 'Syne', sans-serif", category: 'display', axes: { wght: [200, 900] }, roles: ['display', 'lyrics'] },
  { id: 'caveat', name: 'Caveat', stack: "'Caveat', 'Instrument Serif', cursive", category: 'hand', roles: ['lyrics'] },
  { id: 'jetbrains-mono', name: 'JetBrains Mono', stack: "'JetBrains Mono', monospace", category: 'mono', roles: ['body', 'lyrics'] },
  { id: 'space-mono', name: 'Space Mono', stack: "'Space Mono', 'JetBrains Mono', monospace", category: 'mono', roles: ['body', 'lyrics'] },
  { id: 'pixelify', name: 'Pixelify Sans', stack: "'Pixelify Sans', 'Silkscreen', monospace", category: 'pixel', roles: ['display', 'lyrics'] },
  { id: 'vt323', name: 'VT323', stack: "'VT323', 'Silkscreen', monospace", category: 'pixel', roles: ['display', 'lyrics'] },
];

export function fontById(id: string | null | undefined): FontOption | undefined {
  return id ? FONT_CATALOG.find((f) => f.id === id) : undefined;
}

export function fontsFor(role: FontRole): FontOption[] {
  return FONT_CATALOG.filter((f) => f.roles.includes(role));
}

// Per-family dynamic CSS loaders for optional catalog fonts (keeps ~1.5+ MB out of critical startup CSS
// while keeping every bundled @fontsource font 100% offline-ready on first use).
const OPTIONAL_FONT_LOADERS: Record<string, () => Promise<unknown>> = {
  fraunces: () =>
    Promise.all([
      import('@fontsource-variable/fraunces/full.css'),
      import('@fontsource-variable/fraunces/full-italic.css'),
    ]),
  archivo: () =>
    Promise.all([
      import('@fontsource-variable/archivo/wdth.css'),
      import('@fontsource-variable/archivo/wdth-italic.css'),
    ]),
  unbounded: () => import('@fontsource-variable/unbounded'),
  'dm-serif-display': () =>
    Promise.all([
      import('@fontsource/dm-serif-display/400.css'),
      import('@fontsource/dm-serif-display/400-italic.css'),
    ]),
  vt323: () => import('@fontsource/vt323/400.css'),
  'space-mono': () =>
    Promise.all([
      import('@fontsource/space-mono/400.css'),
      import('@fontsource/space-mono/700.css'),
    ]),
  caveat: () =>
    Promise.all([
      import('@fontsource/caveat/400.css'),
      import('@fontsource/caveat/700.css'),
    ]),
};

const loadedOptionalFonts = new Set<string>();

/** Ensures the bundled CSS for an optional catalog font is loaded (no-op for core theme fonts). */
export function ensureCatalogFont(id: string | null | undefined): void {
  if (!id || loadedOptionalFonts.has(id)) return;
  const loader = OPTIONAL_FONT_LOADERS[id];
  if (!loader) return;
  loadedOptionalFonts.add(id);
  void loader().catch(() => {
    loadedOptionalFonts.delete(id);
  });
}

/** Loads all optional catalog fonts (called when opening a font picker UI). */
export function ensureAllCatalogFonts(): void {
  for (const id of Object.keys(OPTIONAL_FONT_LOADERS)) {
    ensureCatalogFont(id);
  }
}
