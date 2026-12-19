import React, { useEffect } from 'react';
import { useThemeStore } from '../../../stores/themeStore';
import { prefersReducedMotion } from '../../../hooks/usePresence';
import { ensureAllCatalogFonts } from '../../../services/fontCatalog';
import {
  LYRIC_MOTION_PRESETS,
  LYRIC_TEXT_STYLES,
  lyricFontOptions,
  lyricFontPreview,
  useLyricsPrefs,
  type LyricTextStyle,
} from './lyricsPrefs';

/** The subset of the studio palette this section draws with. */
export interface LyricsStudioColors {
  accent: string;
  accentInk: string;
  secondary: string;
  border: string;
  cardBg: string;
  text: string;
  muted: string;
  radius: number;
}

interface LyricsStudioSectionProps {
  st: LyricsStudioColors;
  headerStyle: React.CSSProperties;
}

const PAPER = '#F6F2E8';
const INK = '12, 10, 20';
/** A loud little swatch of "art" so each treatment shows how it holds up on busy colour. */
const SWATCH_BG =
  'linear-gradient(120deg, #F3C64B 0%, #EE7A3A 34%, #D9472F 52%, #3A2E6B 78%, #141225 100%)';

function stylePreview(id: LyricTextStyle, accent: string, secondary: string): React.CSSProperties {
  switch (id) {
    case 'glow':
      return {
        color: '#FFFDF6',
        textShadow: `0 0 4px ${accent}, 0 0 12px ${accent}, 0 0 22px ${accent}, 0 1px 6px rgba(${INK}, 0.7)`,
      };
    case 'outline':
      return {
        color: `rgba(${INK}, 0.35)`,
        WebkitTextStroke: `1.1px ${PAPER}`,
        textShadow: `0 0 1px rgba(${INK}, 0.9), 0 2px 10px rgba(${INK}, 0.6)`,
      };
    case 'riso':
      return {
        color: accent,
        textShadow: `0.07em 0.05em 0 ${secondary}, 0 2px 10px rgba(${INK}, 0.7)`,
      };
    case 'plate':
      return {
        color: `rgb(${INK})`,
        background: PAPER,
        padding: '0 5px 1px',
        boxShadow: `2px 2px 0 rgba(${INK}, 0.6)`,
        rotate: '-1.5deg',
      };
    case 'ink':
    default:
      return {
        color: PAPER,
        textShadow: `0 2px 14px rgba(${INK}, 0.55)`,
      };
  }
}

export const LyricsStudioSection: React.FC<LyricsStudioSectionProps> = ({ st, headerStyle }) => {
  useEffect(() => {
    ensureAllCatalogFonts();
  }, []);
  const font = useLyricsPrefs((s) => s.font);
  const textStyle = useLyricsPrefs((s) => s.textStyle);
  const motion = useLyricsPrefs((s) => s.motion);
  const setFont = useLyricsPrefs((s) => s.setFont);
  const setTextStyle = useLyricsPrefs((s) => s.setTextStyle);
  const setMotion = useLyricsPrefs((s) => s.setMotion);
  // Subscribed so the reduced-motion note updates with the sensory mode
  useThemeStore((s) => s.sensoryLevel);
  const reduced = prefersReducedMotion();

  const fonts = lyricFontOptions();
  const motionMeta = LYRIC_MOTION_PRESETS.find((m) => m.id === motion);
  const styleMeta = LYRIC_TEXT_STYLES.find((s) => s.id === textStyle);

  const labelStyle: React.CSSProperties = { fontFamily: 'var(--font-body)', fontSize: 11, color: st.muted };
  const hintStyle: React.CSSProperties = {
    fontFamily: 'var(--font-body)',
    fontSize: 10.5,
    lineHeight: 1.35,
    color: st.muted,
    minHeight: 14,
  };
  const chip = (active: boolean): React.CSSProperties => ({
    border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
    background: active ? st.accent : st.cardBg,
    color: active ? st.accentInk : st.text,
    borderRadius: st.radius,
    cursor: 'pointer',
  });

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-lyrics-studio="1">
      <div style={{ ...headerStyle, marginBottom: 2 }}>
        <span>Lyrics</span>
      </div>

      {/* TEXT STYLE */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={labelStyle}>Text Style</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4 }}>
          {LYRIC_TEXT_STYLES.map((opt) => {
            const active = textStyle === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-lyrics-style={opt.id}
                aria-pressed={active}
                title={opt.hint}
                onClick={() => setTextStyle(opt.id)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: 3,
                  padding: 3,
                  border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                  boxShadow: active ? `inset 0 0 0 1px ${st.accent}` : 'none',
                  background: st.cardBg,
                  borderRadius: st.radius,
                  cursor: 'pointer',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    height: 30,
                    background: SWATCH_BG,
                    borderRadius: Math.max(0, st.radius - 1),
                    overflow: 'hidden',
                  }}
                >
                  <span
                    style={{
                      fontFamily: "'Fraunces Variable', 'Instrument Serif', Georgia, serif",
                      fontSize: 17,
                      fontWeight: 600,
                      lineHeight: 1,
                      ...stylePreview(opt.id, st.accent, st.secondary),
                    }}
                  >
                    Aa
                  </span>
                </span>
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 9.5,
                    fontWeight: active ? 700 : 500,
                    color: active ? st.accent : st.text,
                    textAlign: 'center',
                  }}
                >
                  {opt.name}
                </span>
              </button>
            );
          })}
        </div>
        <span style={hintStyle}>{styleMeta?.hint}</span>
      </div>

      {/* MOTION */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={labelStyle}>Motion</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
          {LYRIC_MOTION_PRESETS.map((opt) => {
            const active = motion === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-lyrics-motion={opt.id}
                aria-pressed={active}
                title={opt.hint}
                onClick={() => setMotion(opt.id)}
                style={{
                  ...chip(active),
                  padding: '5px 4px',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10,
                  fontWeight: active ? 700 : 500,
                  opacity: reduced && opt.id !== 'still' ? 0.6 : 1,
                }}
              >
                {opt.name}
              </button>
            );
          })}
        </div>
        <span style={hintStyle}>
          {reduced ? 'Reduced motion is on, so lyrics stay still.' : motionMeta?.hint}
        </span>
      </div>

      {/* FONT */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={labelStyle}>Font</span>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
          <button
            type="button"
            data-lyrics-font="auto"
            aria-pressed={font === 'auto'}
            title="Follow the stage layout and world theme"
            onClick={() => setFont('auto')}
            style={{
              ...chip(font === 'auto'),
              padding: '6px 8px',
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              fontWeight: font === 'auto' ? 700 : 500,
              textAlign: 'left',
            }}
          >
            Auto
          </button>
          {fonts.map((opt) => {
            const active = font === opt.id;
            const pv = lyricFontPreview(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                data-lyrics-font={opt.id}
                aria-pressed={active}
                title={opt.axes ? `${opt.name} (variable: words morph as they are sung)` : opt.name}
                onClick={() => setFont(opt.id)}
                style={{
                  ...chip(active),
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 4,
                  padding: '4px 8px',
                  minHeight: 28,
                  fontFamily: pv.family,
                  fontWeight: pv.weight,
                  fontSize: Math.round(14.5 * pv.sizeScale * 10) / 10,
                  lineHeight: 1.1,
                  textAlign: 'left',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{opt.name}</span>
                {opt.axes && (
                  <span
                    aria-label="variable font"
                    style={{
                      flex: 'none',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 8.5,
                      fontWeight: 600,
                      letterSpacing: '0.04em',
                      opacity: 0.7,
                    }}
                  >
                    VAR
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
};
