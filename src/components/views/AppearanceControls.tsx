import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ClipboardPaste, Copy, Disc3, RotateCcw, TriangleAlert } from 'lucide-react';
import type { AlbumBackdropMode, PaletteSeeds } from '../../types/synapse';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import {
  SEED_KEYS,
  decodePaletteCode,
  defaultSeedsFor,
  derivePalette,
  encodePaletteCode,
  parseHex,
  previewPalette,
  savePaletteOverride,
  seedsFromAlbum,
  toHex,
  useActivePaletteStore,
} from '../../services/customPalette';
import { ColorPicker } from './ColorPicker';
import { ensureAllCatalogFonts, fontsFor, type FontCategory } from '../../services/fontCatalog';
import {
  primaryFamily,
  resetThemeFonts,
  saveFontChoice,
  themeDefaultFont,
  themeDefaultStack,
  type FontSlot,
} from '../../services/customFonts';

const eyebrow: React.CSSProperties = {
  fontSize: 11,
  color: 'var(--ink-muted)',
  textTransform: 'uppercase',
};

/* ===========================================================================
   ALBUM BACKDROP
   =========================================================================== */

const BACKDROP_MODES: Array<{ id: AlbumBackdropMode; label: string; hint: string }> = [
  { id: 'off', label: 'Off', hint: 'Theme backdrop only' },
  { id: 'subtle', label: 'Subtle', hint: 'Cover shows through the backdrop' },
  { id: 'full', label: 'Full', hint: 'Cover becomes the backdrop' },
];

export const AlbumBackdropControl: React.FC = () => {
  const mode = usePlayerStore((s) => s.settings?.albumBackdrop ?? 'subtle');
  const savedIntensity = usePlayerStore((s) => s.settings?.albumBackdropIntensity ?? 0.6);
  const updateSettings = usePlayerStore((s) => s.updateSettings);
  const [intensity, setIntensity] = useState(savedIntensity);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => setIntensity(savedIntensity), [savedIntensity]);

  const onIntensity = (v: number) => {
    setIntensity(v);
    // Apply live through the store, persist once the slider settles
    usePlayerStore.setState((s) => (s.settings ? { settings: { ...s.settings, albumBackdropIntensity: v } } : s));
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void updateSettings({ albumBackdropIntensity: v }), 350);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span className="font-mono" style={eyebrow}>
        Album Backdrop
      </span>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 0 }}>
        {BACKDROP_MODES.map((m, idx) => (
          <button
            key={m.id}
            type="button"
            data-backdrop-btn={m.id}
            title={m.hint}
            className={mode === m.id ? 'btn btn--active' : 'btn'}
            onClick={() => void updateSettings({ albumBackdrop: m.id })}
            style={{ marginLeft: idx > 0 ? -1 : 0, padding: '8px 10px', fontSize: 12, boxShadow: 'none' }}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          opacity: mode === 'off' ? 0.4 : 1,
          transition: 'opacity 160ms ease',
        }}
      >
        <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', width: 64 }}>
          Strength
        </span>
        <input
          type="range"
          className="synapse-fader"
          min={0}
          max={1}
          step={0.01}
          value={intensity}
          disabled={mode === 'off'}
          onChange={(e) => onIntensity(Number(e.target.value))}
          style={{ flex: 1 }}
          aria-label="Album backdrop strength"
        />
        <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-secondary)', width: 34, textAlign: 'right' }}>
          {Math.round(intensity * 100)}%
        </span>
      </div>
      <span style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
        The playing cover, dithered in this theme's inks, behind the app and under the visualizer.
      </span>
    </div>
  );
};

/* ===========================================================================
   PALETTE EDITOR
   =========================================================================== */

const PRESETS: Array<{ name: string; seeds: PaletteSeeds }> = [
  { name: 'Midnight', seeds: { background: '#0b0d17', surface: '#12152a', text: '#eef0ff', accent: '#7c8cff', accent2: '#ff7ab6' } },
  { name: 'Ember', seeds: { background: '#140b08', surface: '#1e120d', text: '#fbeee4', accent: '#ff6a2b', accent2: '#ffc24a' } },
  { name: 'Moss', seeds: { background: '#0c120d', surface: '#141c15', text: '#e9f3e6', accent: '#9ad86b', accent2: '#4fb3a1' } },
  { name: 'Paper', seeds: { background: '#ece6d9', surface: '#f7f3ea', text: '#1b1a17', accent: '#d6402b', accent2: '#2b54d6' } },
  { name: 'Ice', seeds: { background: '#0a1418', surface: '#102026', text: '#e8fbff', accent: '#4fe3ff', accent2: '#b8a4ff' } },
  { name: 'Rose', seeds: { background: '#170b12', surface: '#22111b', text: '#fdebf3', accent: '#ff4f8b', accent2: '#ffd36e' } },
];

type Source = 'default' | 'custom' | 'album';

export const PaletteEditor: React.FC<{ themeName: string }> = ({ themeName }) => {
  const theme = useThemeStore((s) => s.theme);
  const albumStops = useThemeStore((s) => s.activeAlbumPalette5);
  const override = usePlayerStore((s) => s.settings?.customPalettes?.[theme]);
  const contrastAdjusted = useActivePaletteStore((s) => Boolean(s.active?.contrastAdjusted));

  const source: Source = override ? override.source : 'default';
  const themeDefaults = useMemo(() => defaultSeedsFor(theme), [theme]);
  const [draft, setDraft] = useState<PaletteSeeds>(() => override?.seeds ?? themeDefaults);
  const [codeInput, setCodeInput] = useState('');
  const [copied, setCopied] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Re-seed the editor whenever the theme or the saved override changes from elsewhere
  useEffect(() => {
    if (source === 'album') {
      const light = derivePalette(override?.seeds ?? themeDefaults)?.isLight ?? false;
      setDraft(seedsFromAlbum(albumStops, light) ?? override?.seeds ?? themeDefaults);
    } else {
      setDraft(override?.seeds ?? themeDefaults);
    }
  }, [theme, override, themeDefaults, source, albumStops]);

  const commitCustom = (next: PaletteSeeds) => {
    setDraft(next);
    previewPalette(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void savePaletteOverride(theme, { source: 'custom', seeds: next }), 400);
  };

  const setSeed = (key: keyof PaletteSeeds, value: string) => {
    const parsed = parseHex(value);
    if (!parsed) return;
    commitCustom({ ...draft, [key]: toHex(parsed) });
  };

  const chooseSource = (next: Source) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (next === 'default') void savePaletteOverride(theme, null);
    else if (next === 'album') void savePaletteOverride(theme, { source: 'album', seeds: draft });
    else void savePaletteOverride(theme, { source: 'custom', seeds: draft });
  };

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(encodePaletteCode(draft));
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // clipboard can be unavailable; the code is still visible in the field below
    }
  };

  const applyCode = () => {
    const seeds = decodePaletteCode(codeInput);
    if (!seeds) return;
    setCodeInput('');
    commitCustom(seeds);
  };

  const codeValid = codeInput.trim() === '' || Boolean(decodePaletteCode(codeInput));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-palette-editor>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <span className="font-mono" style={eyebrow} title={`Palette for ${themeName}`}>
          Source
        </span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, auto)', gap: 0 }}>
          {(
            [
              { id: 'default', label: 'Theme' },
              { id: 'custom', label: 'Custom' },
              { id: 'album', label: 'Match album' },
            ] as Array<{ id: Source; label: string }>
          ).map((opt, idx) => (
            <button
              key={opt.id}
              type="button"
              data-palette-source={opt.id}
              className={source === opt.id ? 'btn btn--active' : 'btn'}
              onClick={() => chooseSource(opt.id)}
              style={{ marginLeft: idx > 0 ? -1 : 0, padding: '6px 11px', fontSize: 11.5, boxShadow: 'none' }}
            >
              {opt.id === 'album' && <Disc3 size={12} />}
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 220px', gap: 16, alignItems: 'start' }}>
        {/* Seed rows */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, opacity: source === 'album' ? 0.6 : 1 }}>
          {SEED_KEYS.map(({ key, label, hint }) => (
            <SeedRow
              key={key}
              label={label}
              hint={hint}
              value={draft[key]}
              disabled={source === 'album'}
              swatches={[...SEED_KEYS.map((k) => draft[k.key]), ...SEED_KEYS.map((k) => themeDefaults[k.key])]}
              onChange={(v) => setSeed(key, v)}
            />
          ))}
          {source === 'album' && (
            <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              Following the playing cover. Pick Custom to edit from here.
            </span>
          )}
        </div>

        {/* Live preview */}
        <PalettePreview />
      </div>

      {contrastAdjusted && source !== 'default' && (
        <div
          className="font-mono"
          style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11, color: 'var(--ink-secondary)' }}
        >
          <TriangleAlert size={13} style={{ color: 'var(--accent-primary)' }} />
          Text colors were adjusted so they stay readable on your surface color.
        </div>
      )}

      {/* Presets */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span className="font-mono" style={{ ...eyebrow, fontSize: 10 }}>
          Presets
        </span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))', gap: 8 }}>
          <PresetButton name="Theme default" seeds={themeDefaults} onPick={() => chooseSource('default')} />
          {PRESETS.map((p) => (
            <PresetButton key={p.name} name={p.name} seeds={p.seeds} onPick={() => commitCustom(p.seeds)} />
          ))}
        </div>
      </div>

      {/* Share */}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" className="btn" onClick={() => void copyCode()} style={{ padding: '6px 10px', fontSize: 11.5, boxShadow: 'none' }}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy palette code'}
        </button>
        <input
          className="synapse-input font-mono"
          value={codeInput}
          onChange={(e) => setCodeInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applyCode();
          }}
          placeholder="Paste a SYN1-… code"
          aria-invalid={!codeValid}
          style={{
            flex: '1 1 220px',
            padding: '6px 9px',
            fontSize: 11.5,
            borderColor: codeValid ? undefined : 'var(--accent-tertiary)',
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={!codeInput.trim() || !codeValid}
          onClick={applyCode}
          style={{ padding: '6px 10px', fontSize: 11.5, boxShadow: 'none' }}
        >
          <ClipboardPaste size={12} />
          Apply
        </button>
        {source !== 'default' && (
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => chooseSource('default')}
            style={{ padding: '6px 10px', fontSize: 11.5, boxShadow: 'none' }}
          >
            <RotateCcw size={12} />
            Reset
          </button>
        )}
      </div>
    </div>
  );
};

const SeedRow: React.FC<{
  label: string;
  hint: string;
  value: string;
  disabled: boolean;
  swatches: string[];
  onChange: (hex: string) => void;
}> = ({ label, hint, value, disabled, swatches, onChange }) => {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '34px minmax(0, 1fr) 92px', gap: 10, alignItems: 'center' }}>
      <ColorPicker value={value} label={label} disabled={disabled} swatches={swatches} onChange={onChange} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink-primary)' }}>{label}</div>
        <div style={{ fontSize: 11, color: 'var(--ink-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {hint}
        </div>
      </div>
      <input
        className="synapse-input font-mono"
        value={text}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          if (parseHex(e.target.value) && e.target.value.replace('#', '').length === 6) onChange(e.target.value);
        }}
        onBlur={() => setText(value)}
        spellCheck={false}
        aria-label={`${label} hex`}
        style={{ padding: '5px 8px', fontSize: 11.5, width: '100%' }}
      />
    </div>
  );
};

const PresetButton: React.FC<{ name: string; seeds: PaletteSeeds; onPick: () => void }> = ({ name, seeds, onPick }) => (
  <button
    type="button"
    onClick={onPick}
    title={name}
    style={{
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
      padding: 7,
      textAlign: 'left',
      background: seeds.surface,
      border: '1px solid var(--border-hairline)',
      borderRadius: 'var(--radius-btn)',
      cursor: 'pointer',
    }}
  >
    <span style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 3, height: 12 }}>
      <span style={{ background: seeds.background }} />
      <span style={{ background: seeds.accent }} />
      <span style={{ background: seeds.accent2 }} />
    </span>
    <span style={{ fontSize: 11, fontWeight: 600, color: seeds.text }}>{name}</span>
  </button>
);

/** A miniature of the UI in the live tokens, so changes read instantly. */
const PalettePreview: React.FC = () => (
  <div
    aria-hidden="true"
    style={{
      background: 'var(--bg-void)',
      border: '1px solid var(--border-strong)',
      padding: 10,
      borderRadius: 'var(--radius-panel)',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      transition: 'background 200ms ease',
    }}
  >
    <div
      style={{
        background: 'var(--bg-surface-solid)',
        border: '1px solid var(--border-hairline)',
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        borderRadius: 'var(--radius-btn)',
      }}
    >
      <span className="font-display" style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink-primary)' }}>
        Now playing
      </span>
      <span style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>Secondary text</span>
      <span style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>Muted details · 3:42</span>
      <div style={{ height: 3, background: 'var(--border-hairline)', position: 'relative' }}>
        <div style={{ position: 'absolute', inset: '0 40% 0 0', background: 'var(--accent-primary)' }} />
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            padding: '3px 8px',
            background: 'var(--accent-primary)',
            color: 'var(--ink-on-primary)',
            borderRadius: 'var(--radius-btn)',
          }}
        >
          Play
        </span>
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            padding: '3px 8px',
            background: 'var(--accent-secondary)',
            color: 'var(--ink-on-secondary)',
            borderRadius: 'var(--radius-btn)',
          }}
        >
          Queue
        </span>
      </div>
    </div>
    <div style={{ background: 'var(--bg-hover)', padding: '6px 8px', fontSize: 10.5, color: 'var(--ink-primary)', borderRadius: 'var(--radius-btn)' }}>
      Hovered row
    </div>
  </div>
);

/* ===========================================================================
   TYPOGRAPHY
   =========================================================================== */

const SLOTS: Array<{ slot: FontSlot; label: string; hint: string }> = [
  { slot: 'display', label: 'Display', hint: 'Page titles, headings, album and track names' },
  { slot: 'body', label: 'Body', hint: 'Lists, buttons, menus and everything you read' },
];

const CATEGORY_LABEL: Record<FontCategory, string> = {
  serif: 'Serif',
  grotesk: 'Grotesk',
  display: 'Display',
  mono: 'Mono',
  pixel: 'Pixel',
  hand: 'Hand',
};

export const TypographyEditor: React.FC = () => {
  const theme = useThemeStore((s) => s.theme);
  const override = usePlayerStore((s) => s.settings?.customFonts?.[theme]);
  const hasOverride = Boolean(override?.display || override?.body);

  return (
    <div className="type-editor" data-typography-editor>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
        {SLOTS.map(({ slot, label, hint }) => (
          <FontSlotPicker
            key={slot}
            slot={slot}
            label={label}
            hint={hint}
            selected={override?.[slot] ?? null}
            onPick={(id) => void saveFontChoice(theme, slot, id)}
          />
        ))}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 30 }}>
          {hasOverride ? (
            <button
              type="button"
              className="btn btn--ghost"
              data-font-reset
              onClick={() => void resetThemeFonts(theme)}
              style={{ padding: '6px 10px', fontSize: 11.5, boxShadow: 'none' }}
            >
              <RotateCcw size={12} />
              Reset to theme fonts
            </button>
          ) : (
            <span className="customize-hint">Using this theme's own fonts.</span>
          )}
        </div>
      </div>
      <TypePreview />
    </div>
  );
};

const FontSlotPicker: React.FC<{
  slot: FontSlot;
  label: string;
  hint: string;
  selected: string | null;
  onPick: (id: string | null) => void;
}> = ({ slot, label, hint, selected, onPick }) => {
  const theme = useThemeStore((s) => s.theme);
  useEffect(() => {
    ensureAllCatalogFonts();
  }, []);
  const options = useMemo(() => fontsFor(slot), [slot]);
  const themeStack = useMemo(() => themeDefaultStack(theme, slot), [theme, slot]);
  const themeFamily = useMemo(() => themeDefaultFont(theme, slot)?.name ?? primaryFamily(themeStack), [theme, slot, themeStack]);
  const weight = slot === 'display' ? 700 : 500;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-font-slot={slot}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span className="font-mono" style={eyebrow}>
          {label}
        </span>
        <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>{hint}</span>
      </div>
      <div className="font-grid" role="radiogroup" aria-label={`${label} font`}>
        <FontTile
          id="default"
          name="Theme default"
          meta={themeFamily}
          stack={themeStack}
          weight={weight}
          active={!selected}
          onPick={() => onPick(null)}
        />
        {options.map((f) => (
          <FontTile
            key={f.id}
            id={f.id}
            name={f.name}
            meta={CATEGORY_LABEL[f.category]}
            stack={f.stack}
            weight={weight}
            active={selected === f.id}
            onPick={() => onPick(f.id)}
          />
        ))}
      </div>
    </div>
  );
};

const FontTile: React.FC<{
  id: string;
  name: string;
  meta: string;
  stack: string;
  weight: number;
  active: boolean;
  onPick: () => void;
}> = ({ id, name, meta, stack, weight, active, onPick }) => (
  <button
    type="button"
    role="radio"
    aria-checked={active}
    data-font-option={id}
    className={active ? 'font-tile font-tile--active' : 'font-tile'}
    onClick={onPick}
    title={name}
  >
    <span className="font-tile__name" style={{ fontFamily: stack, fontWeight: weight }}>
      {name}
    </span>
    <span className="font-tile__meta font-mono">
      {active && <Check size={10} strokeWidth={3} />}
      <span className="font-tile__meta-text">{meta}</span>
    </span>
  </button>
);

/** Live sample in the current tokens, so every pick reads instantly. */
const TypePreview: React.FC = () => (
  <div className="type-preview" aria-hidden="true" data-type-preview>
    <span className="font-mono" style={{ ...eyebrow, fontSize: 10 }}>
      Preview
    </span>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="font-display type-preview__headline">Music for Airports</span>
      <span style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>Brian Eno · 1978 · 4 tracks</span>
    </div>
    <p className="type-preview__body">
      Four long pieces built from tape loops that drift in and out of phase. Quiet enough to ignore, rich enough to
      listen to closely.
    </p>
    <div className="type-preview__rows">
      {[
        { n: '01', title: '1/1', time: '17:21' },
        { n: '02', title: '2/1', time: '8:57' },
      ].map((r, i) => (
        <div key={r.n} className={i === 0 ? 'type-preview__row type-preview__row--active' : 'type-preview__row'}>
          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
            {r.n}
          </span>
          <span style={{ fontSize: 13, fontWeight: 600, color: i === 0 ? 'var(--accent-primary)' : 'var(--ink-primary)' }}>
            {r.title}
          </span>
          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', marginLeft: 'auto' }}>
            {r.time}
          </span>
        </div>
      ))}
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <span className="btn btn--primary" style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none', pointerEvents: 'none' }}>
        Play album
      </span>
      <span className="btn" style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none', pointerEvents: 'none' }}>
        Add to queue
      </span>
    </div>
  </div>
);
