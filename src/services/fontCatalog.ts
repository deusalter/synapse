/**
 * Shared font catalog for theme typography and visualizer lyrics.
 * Every family listed here is bundled via @fontsource (imported in fontCatalog.css),
 * so it works offline. Add new fonts here, not ad hoc in components.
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
