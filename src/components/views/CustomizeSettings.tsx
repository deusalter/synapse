import React from 'react';
import type { ArtworkMode, SensoryLevel, ThemeId } from '../../types/synapse';
import { useThemeStore } from '../../stores/themeStore';
import { AlbumBackdropControl, PaletteEditor, TypographyEditor } from './AppearanceControls';

/* ===========================================================================
   CUSTOMIZE SEGMENT
   Everything about how Synapse looks: theme, colors, type, texture.
   Colors and fonts are saved per theme.
   =========================================================================== */

export const VISUAL_WORLDS: Array<{
  id: ThemeId;
  name: string;
  isDefault?: boolean;
  swatches: [string, string, string, string];
}> = [
  { id: 'art_flood', name: 'Art-Flood Tapestry', isDefault: true, swatches: ['#0C0B16', '#293E7A', '#D64C34', '#E8A23C'] },
  { id: 'nous_os', name: 'Nous Pixel OS', swatches: ['#141226', '#415FD6', '#E85838', '#F2B84B'] },
  { id: 'tdr_y2k', name: 'WipEout / tDR Y2K', swatches: ['#08090E', '#00E5FF', '#CCFF00', '#FF3344'] },
  { id: 'te_deck', name: 'Hardware Deck', swatches: ['#191B1F', '#E6E3DA', '#FF4F17', '#00C4A7'] },
  { id: 'acid_riso', name: 'Acid Risograph', swatches: ['#F0E9D8', '#111014', '#FF2A85', '#F5E628'] },
  { id: 'prismatic', name: 'Prismatic Dither', swatches: ['#0E081C', '#FF2E88', '#00F0FF', '#FFD60A'] },
];

const TEXTURE_LEVELS: Array<{ id: SensoryLevel; label: string }> = [
  { id: 'hyperfocus', label: 'Calm' },
  { id: 'standard', label: 'Rich' },
  { id: 'overdrive', label: 'Vivid' },
];

const ARTWORK_FILTERS: Array<{ id: ArtworkMode; label: string }> = [
  { id: 'raw', label: 'Original' },
  { id: 'bayer', label: 'Bayer' },
  { id: 'xerox', label: 'Xerox' },
  { id: 'riso_2p', label: 'Risograph' },
];

const eyebrow: React.CSSProperties = {
  fontSize: 11,
  color: 'var(--ink-muted)',
  textTransform: 'uppercase',
};

const CustomizeSection: React.FC<{
  id: string;
  title: string;
  description: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}> = ({ id, title, description, aside, children }) => (
  <section className="print-plate customize-section" data-customize-section={id} aria-labelledby={`customize-${id}`}>
    <header className="customize-section__head">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
        <h2 id={`customize-${id}`} className="font-display" style={{ fontSize: 18, fontWeight: 800, lineHeight: 1.1 }}>
          {title}
        </h2>
        <p className="customize-section__desc">{description}</p>
      </div>
      {aside}
    </header>
    {children}
  </section>
);

/** Small tag saying which theme a per-theme setting belongs to. */
const ThemeScopeTag: React.FC<{ name: string }> = ({ name }) => (
  <span className="font-mono customize-scope-tag" title="Saved separately for each theme">
    For {name}
  </span>
);

export const CustomizeSettings: React.FC = () => {
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const setTheme = useThemeStore((s) => s.setTheme);
  const setSensoryLevel = useThemeStore((s) => s.setSensoryLevel);
  const setArtworkMode = useThemeStore((s) => s.setArtworkMode);

  const themeName = VISUAL_WORLDS.find((w) => w.id === theme)?.name ?? 'Theme';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-customize-root>
      {/* THEME */}
      <CustomizeSection
        id="theme"
        title="Theme"
        description="Six visual worlds. Colors and fonts you set below are remembered for each one."
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
          {VISUAL_WORLDS.map((w) => {
            const active = theme === w.id;
            return (
              <button
                key={w.id}
                type="button"
                data-theme-btn={w.id}
                aria-pressed={active}
                onClick={() => setTheme(w.id)}
                style={{
                  textAlign: 'left',
                  padding: '12px 14px',
                  background: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                  border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-hairline)',
                  boxShadow: active ? '3px 3px 0 0 var(--accent-primary)' : 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  transition: 'border-color 110ms ease, background 110ms ease',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    className="font-display"
                    style={{ fontSize: 14.5, fontWeight: 800, color: active ? 'var(--accent-primary)' : 'var(--ink-primary)' }}
                  >
                    {w.name}
                  </span>
                  {w.isDefault && (
                    <span className="font-mono" style={{ fontSize: 9.5, color: 'var(--ink-muted)' }}>
                      DEFAULT
                    </span>
                  )}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
                  {w.swatches.map((hex, i) => (
                    <span
                      key={i}
                      style={{ height: 14, background: hex, border: '1px solid var(--border-strong)', display: 'block' }}
                    />
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      </CustomizeSection>

      {/* COLORS */}
      <CustomizeSection
        id="colors"
        title="Colors"
        description="Five seed colors drive every surface, text and accent. Text is kept readable automatically."
        aside={<ThemeScopeTag name={themeName} />}
      >
        <PaletteEditor themeName={themeName} />
      </CustomizeSection>

      {/* TYPOGRAPHY */}
      <CustomizeSection
        id="typography"
        title="Typography"
        description="Pick a display face for headings and a body face for everything you read. Labels and numbers keep the theme's mono."
        aside={<ThemeScopeTag name={themeName} />}
      >
        <TypographyEditor />
      </CustomizeSection>

      {/* TEXTURE & ARTWORK */}
      <CustomizeSection
        id="texture"
        title="Texture & Artwork"
        description="How much grain and motion the interface carries, and how album art is treated."
      >
        <div className="customize-effects-grid">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="font-mono" style={eyebrow}>
              Texture Intensity
            </span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 0 }}>
              {TEXTURE_LEVELS.map((s, idx) => (
                <button
                  key={s.id}
                  type="button"
                  className={sensoryLevel === s.id ? 'btn btn--active' : 'btn'}
                  onClick={() => setSensoryLevel(s.id)}
                  style={{ marginLeft: idx > 0 ? -1 : 0, padding: '8px 10px', fontSize: 12, boxShadow: 'none' }}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <span className="customize-hint">Calm also turns off decorative motion.</span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="font-mono" style={eyebrow}>
              Artwork Filter
            </span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 0 }}>
              {ARTWORK_FILTERS.map((m, idx) => (
                <button
                  key={m.id}
                  type="button"
                  data-artwork-btn={m.id}
                  className={artworkMode === m.id ? 'btn btn--active' : 'btn'}
                  onClick={() => setArtworkMode(m.id)}
                  style={{ marginLeft: idx > 0 ? -1 : 0, padding: '8px 8px', fontSize: 12, boxShadow: 'none' }}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <span className="customize-hint">Print-style treatment applied to covers across the app.</span>
          </div>

          <AlbumBackdropControl />
        </div>
      </CustomizeSection>
    </div>
  );
};
