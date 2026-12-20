import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEffectiveLyricOffset } from './lyrics/lyricSync';
import { PlaybackClock } from '../../services/playbackClock';
import { openExternalUrl } from '../../services/bridge';
import type { LyricLine, LyricsAttribution, LyricsDocument, ThemeId } from '../../types/synapse';
import { useThemeStore } from '../../stores/themeStore';
import { usePlayerStore } from '../../stores/playerStore';
import { buildTimeline, type TimedLine } from './lyricTimeline';
import { formatSourceCaption, isSafeAttributionUrl } from './lyrics/lyricSource';
import { prefersReducedMotion } from '../../hooks/usePresence';
import {
  resolveLyricFont,
  useLyricsPrefs,
  type LyricFontSpec,
  type LyricsFontChoice,
  type LyricTextStyle,
} from './lyrics/lyricsPrefs';
import { analyzeLyrics, MOTION_PRESETS, type LineExpr, type MotionParams } from './lyrics/lyricExpression';
import { LyricMotionEngine } from './lyrics/lyricMotionEngine';
import './lyrics/lyricStyles.css';

export interface LyricsOverlayProps {
  lyrics: LyricsDocument;
  showTranslations: boolean;
  showRomanization: boolean;
  onToggleTranslations?: () => void;
  onToggleRomanization?: () => void;
  onSeek: (ms: number) => void;
  paddingBottom?: number;
  centered?: boolean;
  /** Portrait monitor layout: center-aligned editorial lyrics in a softly masked reading zone. */
  portrait?: boolean;
  /** 'auto' (world face) or a font catalog id; the stage resolves layout-dependent auto. */
  fontOverride?: LyricsFontChoice;
  hideControls?: boolean;
  /** Room kept free to the right of the sync/translation strip (window buttons share its row). */
  controlsRight?: number;
}

const CJK_REGEX = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * Perceptual visual lead (ms): accounts for DWM/WebView2 swapchain + display half-frame +
 * auditory-visual simultaneity window so the sweep visually hits right as the voice lands.
 */
export const VISUAL_ONSET_LEAD_MS = 45;
/**
 * Anticipatory scroll lead (ms): begins gliding the upcoming line toward the focal position
 * slightly before vocal onset (clamped so an actively sung previous line is never cut short).
 */
export const SCROLL_ANTICIPATION_MS = 180;

/**
 * Finds the active line index at `ms`, preserving an actively singing primary line if an
 * overlapping parenthesized background vocal starts before the primary line's vocal ends.
 */
export function findActiveLineIndex(
  lines: LyricLine[],
  ms: number,
  timeline?: readonly TimedLine[]
): number {
  const n = lines.length;
  if (n === 0) return -1;
  if (ms < lines[0].startMs) return -1;

  let lo = 0;
  let hi = n - 1;
  let result = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].startMs <= ms) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // If the latest started line is a background vocal overlapping an actively singing lead line,
  // keep the lead line focused until its vocal finishes so its sweep is not cut off prematurely.
  if (lines[result].isBackground && result > 0) {
    for (let k = result - 1; k >= 0 && k >= result - 3; k--) {
      if (!lines[k].isBackground) {
        const vocalEnd = timeline?.[k]?.vocalEndMs ?? lines[k].endMs;
        if (ms < vocalEnd) return k;
        break;
      }
    }
  }

  return result;
}

/**
 * Computes which line index the scroll container should target at `ms`, anticipating the next
 * line's arrival by up to `SCROLL_ANTICIPATION_MS` once the current line finishes singing.
 */
export function findScrollTargetIndex(
  lines: LyricLine[],
  timeline: readonly TimedLine[],
  ms: number,
  activeIdx: number
): number {
  const nextIdx = activeIdx + 1;
  if (nextIdx >= lines.length) return activeIdx;
  const next = lines[nextIdx];
  if (next.isBackground) return activeIdx;

  const untilNext = next.startMs - ms;
  if (untilNext <= 0 || untilNext > SCROLL_ANTICIPATION_MS) return activeIdx;

  if (activeIdx < 0) {
    return nextIdx;
  }
  const curVocalEnd = timeline[activeIdx]?.vocalEndMs ?? lines[activeIdx].endMs;
  // Advance scroll once current vocal has finished (or within 85ms of back-to-back next line)
  if (ms >= curVocalEnd - 40 || untilNext <= 85) {
    return nextIdx;
  }
  return activeIdx;
}

export { formatSourceCaption };

const LyricsAttributionFooter: React.FC<{
  attribution: LyricsAttribution;
  color: string;
  accentColor: string;
}> = ({ attribution, color, accentColor }) => {
  const providerHref = isSafeAttributionUrl(attribution.providerUrl) ? attribution.providerUrl : null;
  const submitterHref = isSafeAttributionUrl(attribution.submitterUrl) ? attribution.submitterUrl : null;

  const linkStyle: React.CSSProperties = {
    background: 'none',
    border: 'none',
    padding: 0,
    margin: 0,
    font: 'inherit',
    color: accentColor,
    textDecoration: 'underline',
    textUnderlineOffset: 3,
    cursor: 'pointer',
    opacity: 0.9,
  };

  return (
    <div
      data-lyr-attribution=""
      style={{
        marginTop: 20,
        fontFamily: 'var(--font-mono)',
        fontSize: 11,
        letterSpacing: '0.04em',
        color,
        opacity: 0.72,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 6,
      }}
    >
      {providerHref ? (
        <button
          type="button"
          onClick={() => {
            void openExternalUrl(providerHref);
          }}
          style={linkStyle}
        >
          Lyrics from {attribution.providerName}
        </button>
      ) : (
        <span>Lyrics from {attribution.providerName}</span>
      )}
      {attribution.submitterName && (
        <>
          <span aria-hidden="true">·</span>
          <span>
            submitted by{' '}
            {submitterHref ? (
              <button
                type="button"
                onClick={() => {
                  void openExternalUrl(submitterHref);
                }}
                style={linkStyle}
              >
                {attribution.submitterName}
              </button>
            ) : (
              <span>{attribution.submitterName}</span>
            )}
          </span>
        </>
      )}
    </div>
  );
};

function formatStampMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

interface WorldLyricsTheme {
  veilBg: string;
  stripBg: string;
  stripBorder: string;
  stripShadow: string;
  stripText: string;
  stripMuted: string;
  stripActiveBg: string;
  stripActiveInk: string;
  stripRadius: number;
  stripFont: string;
  activeAccent: string;
  activeGlow: string;
  secondaryAccent: string;
  activeText: string;
  upcomingText: string;
  pastText: string;
  translationActive: string;
  translationIdle: string;
  romanActive: string;
  romanIdle: string;
  lyricFontLatin: string;
  lyricWeightActive: number;
  lyricWeightIdle: number;
  blockHighlightBg: string | null;
  blockHighlightInk: string | null;
  activeUnderline: string | null;
  rgbSplit: boolean;
  borderAccentLeft: boolean;
}

function getWorldLyricsTheme(theme: ThemeId): WorldLyricsTheme {
  switch (theme) {
    case 'art_flood':
      return {
        veilBg:
          'radial-gradient(ellipse 75% 75% at 50% 48%, rgba(12, 10, 9, 0.56) 0%, rgba(12, 10, 9, 0.28) 65%, transparent 100%)',
        stripBg: 'rgba(18, 15, 13, 0.78)',
        stripBorder: '1px solid rgba(250, 245, 236, 0.16)',
        stripShadow: 'none',
        stripText: '#FAF5EC',
        stripMuted: 'rgba(250, 245, 236, 0.56)',
        stripActiveBg: '#D64C34',
        stripActiveInk: '#FAF5EC',
        stripRadius: 0,
        stripFont: 'var(--font-body)',
        activeAccent: '#E8A23C',
        activeGlow: 'rgba(232, 162, 60, 0.50)',
        secondaryAccent: '#D64C34',
        activeText: '#FAF5EC',
        upcomingText: 'rgba(250, 245, 236, 0.80)',
        pastText: 'rgba(250, 245, 236, 0.48)',
        translationActive: 'rgba(250, 245, 236, 0.90)',
        translationIdle: 'rgba(250, 245, 236, 0.54)',
        romanActive: '#E8A23C',
        romanIdle: 'rgba(250, 245, 236, 0.52)',
        lyricFontLatin: 'var(--font-editorial)',
        lyricWeightActive: 400,
        lyricWeightIdle: 400,
        blockHighlightBg: null,
        blockHighlightInk: null,
        activeUnderline: null,
        rgbSplit: false,
        borderAccentLeft: false,
      };

    case 'tdr_y2k':
      return {
        veilBg:
          'linear-gradient(90deg, transparent 0%, rgba(8, 9, 14, 0.52) 14%, rgba(8, 9, 14, 0.70) 100%)',
        stripBg: '#08090E',
        stripBorder: '1px solid rgba(0, 229, 255, 0.42)',
        stripShadow: 'none',
        stripText: '#E8F7FF',
        stripMuted: 'rgba(0, 229, 255, 0.72)',
        stripActiveBg: '#CCFF00',
        stripActiveInk: '#08090E',
        stripRadius: 0,
        stripFont: 'var(--font-pixel-micro)',
        activeAccent: '#CCFF00',
        activeGlow: 'rgba(204, 255, 0, 0.45)',
        secondaryAccent: '#00E5FF',
        activeText: '#F2F9FF',
        upcomingText: 'rgba(220, 240, 255, 0.82)',
        pastText: 'rgba(148, 178, 198, 0.54)',
        translationActive: '#00E5FF',
        translationIdle: 'rgba(180, 220, 238, 0.54)',
        romanActive: '#00E5FF',
        romanIdle: 'rgba(180, 220, 238, 0.52)',
        lyricFontLatin: 'var(--font-display)',
        lyricWeightActive: 700,
        lyricWeightIdle: 700,
        blockHighlightBg: '#CCFF00',
        blockHighlightInk: '#08090E',
        activeUnderline: null,
        rgbSplit: false,
        borderAccentLeft: true,
      };

    case 'te_deck':
      return {
        veilBg:
          'radial-gradient(ellipse 76% 78% at 50% 44%, rgba(16, 16, 14, 0.58) 0%, rgba(16, 16, 14, 0.28) 68%, transparent 100%)',
        stripBg: '#252522',
        stripBorder: '1px solid #44433D',
        stripShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.10)',
        stripText: '#F5F2EA',
        stripMuted: '#A8A59B',
        stripActiveBg: '#FF4F17',
        stripActiveInk: '#121210',
        stripRadius: 2,
        stripFont: 'var(--font-mono)',
        activeAccent: '#FF4F17',
        activeGlow: 'rgba(255, 79, 23, 0.48)',
        secondaryAccent: '#00C4A7',
        activeText: '#F5F2EA',
        upcomingText: 'rgba(245, 242, 234, 0.80)',
        pastText: 'rgba(210, 206, 196, 0.52)',
        translationActive: '#00C4A7',
        translationIdle: 'rgba(218, 214, 204, 0.55)',
        romanActive: '#00C4A7',
        romanIdle: 'rgba(218, 214, 204, 0.52)',
        lyricFontLatin: 'var(--font-body)',
        lyricWeightActive: 700,
        lyricWeightIdle: 700,
        blockHighlightBg: null,
        blockHighlightInk: null,
        activeUnderline: '#00C4A7',
        rgbSplit: false,
        borderAccentLeft: true,
      };

    case 'acid_riso':
      return {
        veilBg:
          'radial-gradient(ellipse 80% 80% at 50% 45%, rgba(17, 16, 20, 0.62) 0%, rgba(17, 16, 20, 0.30) 70%, transparent 100%)',
        stripBg: '#111014',
        stripBorder: '1px solid #F5E628',
        stripShadow: '2px 2px 0 #FF2A85',
        stripText: '#F7F4EC',
        stripMuted: 'rgba(247, 244, 236, 0.64)',
        stripActiveBg: '#FF2A85',
        stripActiveInk: '#111014',
        stripRadius: 0,
        stripFont: 'var(--font-mono)',
        activeAccent: '#F5E628',
        activeGlow: 'rgba(245, 230, 40, 0.45)',
        secondaryAccent: '#FF2A85',
        activeText: '#F7F4EC',
        upcomingText: 'rgba(247, 244, 236, 0.86)',
        pastText: 'rgba(220, 215, 204, 0.56)',
        translationActive: '#FF2A85',
        translationIdle: 'rgba(240, 232, 218, 0.60)',
        romanActive: '#FF2A85',
        romanIdle: 'rgba(240, 232, 218, 0.56)',
        lyricFontLatin: 'var(--font-display)',
        lyricWeightActive: 700,
        lyricWeightIdle: 700,
        blockHighlightBg: '#F5E628',
        blockHighlightInk: '#111014',
        activeUnderline: '#FF2A85',
        rgbSplit: false,
        borderAccentLeft: true,
      };

    case 'prismatic':
      return {
        veilBg:
          'radial-gradient(ellipse 78% 78% at 50% 46%, rgba(10, 6, 22, 0.64) 0%, rgba(10, 6, 22, 0.30) 70%, transparent 100%)',
        stripBg: 'rgba(10, 6, 22, 0.88)',
        stripBorder: '1px solid #00F0FF',
        stripShadow: '2px 2px 0 rgba(255, 46, 136, 0.65)',
        stripText: '#FAF7FF',
        stripMuted: 'rgba(218, 210, 242, 0.70)',
        stripActiveBg: '#FF2E88',
        stripActiveInk: '#FAF7FF',
        stripRadius: 0,
        stripFont: 'var(--font-mono)',
        activeAccent: '#00F0FF',
        activeGlow: 'rgba(0, 240, 255, 0.55)',
        secondaryAccent: '#FF2E88',
        activeText: '#FAF7FF',
        upcomingText: 'rgba(242, 236, 255, 0.84)',
        pastText: 'rgba(202, 192, 230, 0.54)',
        translationActive: 'rgba(240, 234, 255, 0.92)',
        translationIdle: 'rgba(210, 200, 236, 0.56)',
        romanActive: '#00F0FF',
        romanIdle: 'rgba(210, 200, 236, 0.56)',
        lyricFontLatin: 'var(--font-display)',
        lyricWeightActive: 700,
        lyricWeightIdle: 700,
        blockHighlightBg: null,
        blockHighlightInk: null,
        activeUnderline: null,
        rgbSplit: true,
        borderAccentLeft: true,
      };

    case 'nous_os':
    default:
      return {
        veilBg:
          'linear-gradient(90deg, transparent 0%, rgba(10, 9, 20, 0.44) 14%, rgba(10, 9, 20, 0.60) 100%)',
        stripBg: '#151428',
        stripBorder: '1px solid rgba(244, 241, 234, 0.32)',
        stripShadow: 'inset 1px 1px 0 rgba(244, 241, 234, 0.10), 2px 2px 0 rgba(5, 4, 12, 0.72)',
        stripText: '#F4F1EA',
        stripMuted: 'rgba(244, 241, 234, 0.62)',
        stripActiveBg: '#F2B84B',
        stripActiveInk: '#121122',
        stripRadius: 0,
        stripFont: 'var(--font-pixel-micro)',
        activeAccent: '#F2B84B',
        activeGlow: 'rgba(242, 184, 75, 0.50)',
        secondaryAccent: '#415FD6',
        activeText: '#F4F1EA',
        upcomingText: 'rgba(244, 241, 234, 0.84)',
        pastText: 'rgba(220, 216, 206, 0.56)',
        translationActive: 'rgba(244, 241, 234, 0.90)',
        translationIdle: 'rgba(232, 226, 214, 0.56)',
        romanActive: '#F2B84B',
        romanIdle: 'rgba(244, 241, 234, 0.54)',
        lyricFontLatin: 'var(--font-editorial)',
        lyricWeightActive: 400,
        lyricWeightIdle: 400,
        blockHighlightBg: null,
        blockHighlightInk: null,
        activeUnderline: '#415FD6',
        rgbSplit: false,
        borderAccentLeft: false,
      };
  }
}

/* ============================================================================
   LEGIBILITY VEIL
   Painted full-bleed by the stage (never clipped to the lyrics box), so it fades
   smoothly into the art instead of cutting a hard-edged band through it.
   ============================================================================ */

export type LyricsVeilLayout = 'side' | 'stacked' | 'centered' | 'portrait';

const VEIL_TINT: Record<ThemeId, [rgb: string, alpha: number]> = {
  art_flood: ['12, 10, 9', 0.56],
  tdr_y2k: ['8, 9, 14', 0.62],
  te_deck: ['16, 16, 14', 0.58],
  acid_riso: ['17, 16, 20', 0.6],
  prismatic: ['10, 6, 22', 0.6],
  nous_os: ['10, 9, 20', 0.56],
};

export function getLyricsVeilBackground(theme: ThemeId, layout: LyricsVeilLayout): string {
  const [rgb, alpha] = VEIL_TINT[theme] ?? VEIL_TINT.nous_os;
  const c = (k: number) => `rgba(${rgb}, ${(alpha * k).toFixed(3)})`;
  switch (layout) {
    case 'side':
      // Identity + lyrics sit as one centred group: pool the veil behind the group instead of
      // splitting the screen into a bright half and a dark half.
      return `radial-gradient(ellipse 78% 82% at 50% 50%, ${c(1)} 0%, ${c(0.86)} 48%, ${c(0.5)} 82%, ${c(0.3)} 100%)`;
    case 'portrait':
      // Vertical monitor: keep the top visualizer vibrant around the hero sleeve, then deepen
      // smoothly across the lower reading zone so lyrics stay crisp even over bright shaders.
      return `linear-gradient(180deg, ${c(0.18)} 0%, ${c(0.32)} 28%, ${c(0.84)} 46%, ${c(0.96)} 76%, ${c(0.88)} 100%)`;
    case 'stacked':
      // Narrow windows: identity banner on top, lyrics below
      return `linear-gradient(180deg, ${c(0.15)} 0%, ${c(0.55)} 18%, ${c(0.85)} 38%, ${c(0.9)} 72%, ${c(0.7)} 100%)`;
    case 'centered':
    default:
      return `radial-gradient(ellipse 85% 75% at 50% 48%, ${c(1)} 0%, ${c(0.7)} 45%, ${c(0.3)} 78%, ${c(0.08)} 100%)`;
  }
}

/* ============================================================================
   LINE ROW (memoized: only rows whose visual state changes re-render)
   ============================================================================ */

interface LyricRowProps {
  idx: number;
  line: LyricLine;
  timed: TimedLine;
  isActive: boolean;
  isPast: boolean;
  opacity: number;
  theme: ThemeId;
  style: WorldLyricsTheme;
  font: LyricFontSpec;
  textStyle: LyricTextStyle;
  /** Morph variable-font axes on this line (font has axes and motion uses them). */
  morphAxes: boolean;
  activeScale: number;
  activeShift: number;
  isMostlyCjk: boolean;
  isBlockWorld: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  showInterlude: boolean;
  showIntro: boolean;
  portrait: boolean;
  onSeekLine: (startMs: number) => void;
}

const LyricRow = React.memo(function LyricRow({
  idx,
  line,
  timed,
  isActive,
  isPast,
  opacity,
  theme,
  style,
  font,
  textStyle,
  morphAxes,
  activeScale,
  activeShift,
  isMostlyCjk,
  isBlockWorld,
  showTranslations,
  showRomanization,
  showInterlude,
  showIntro,
  portrait,
  onSeekLine,
}: LyricRowProps) {
  const lineHasCjk = isMostlyCjk || CJK_REGEX.test(line.text);

  // Single stable font size per line: zero glyph re-rasterization, zero reflow on activation
  const baseSize = line.isBackground
    ? portrait
      ? 18
      : 20
    : lineHasCjk
      ? portrait
        ? 27
        : 30
      : theme === 'tdr_y2k' || theme === 'acid_riso' || theme === 'prismatic'
        ? portrait
          ? 28
          : 32
        : portrait
          ? 32
          : 36;
  const fontSize = lineHasCjk ? baseSize : Math.round(baseSize * font.sizeScale * 10) / 10;
  const lineHeight = (lineHasCjk ? 1.36 : font.lineHeight) + (textStyle === 'plate' ? 0.16 : 0);

  const baseColor = isActive ? style.pastText : isPast ? style.pastText : style.upcomingText;
  const accentLeft = style.borderAccentLeft && !portrait;

  return (
    <div className="lyr-row" data-line-idx={idx}>
      {showIntro && (
        <div
          className="lyr-breath lyr-breath--intro"
          style={{
            paddingLeft: accentLeft ? 18 : 0,
            justifyContent: portrait ? 'center' : undefined,
            fontFamily:
              theme === 'tdr_y2k' || theme === 'nous_os'
                ? 'var(--font-pixel-micro)'
                : 'var(--font-editorial)',
            fontStyle: theme === 'art_flood' ? 'italic' : 'normal',
            fontSize: theme === 'tdr_y2k' || theme === 'nous_os' ? 11 : 17,
            color: style.activeAccent,
          }}
        >
          <BreathDots color={style.activeAccent} />
          {theme === 'tdr_y2k' && <span>PRELUDE // SYNC</span>}
        </div>
      )}

      <button
        type="button"
        className="lyr-inner"
        data-active={isActive ? '1' : '0'}
        onClick={() => onSeekLine(line.startMs)}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: portrait ? 'center' : 'flex-start',
          gap: 5,
          textAlign: portrait ? 'center' : 'left',
          width: '100%',
          maxWidth: portrait ? '100%' : '92%',
          padding: accentLeft ? '6px 0 6px 18px' : '6px 0',
          borderLeft: accentLeft
            ? `3px solid ${isActive ? style.activeAccent : 'transparent'}`
            : 'none',
          opacity,
          transform: isActive
            ? `translate3d(${portrait ? 0 : activeShift}px, 0, 0) scale(${activeScale})`
            : 'translate3d(0, 0, 0) scale(1)',
          transformOrigin: portrait ? 'center center' : 'left center',
          cursor: 'pointer',
          position: 'relative',
        }}
      >
        {/* TE Deck / TDR active timestamp micro-annotation (out-of-flow so zero vertical shift) */}
        {isActive && (theme === 'te_deck' || theme === 'tdr_y2k') && (
          <span
            style={{
              position: 'absolute',
              top: -10,
              left: portrait ? '50%' : accentLeft ? 18 : 0,
              transform: portrait ? 'translateX(-50%)' : undefined,
              fontFamily: theme === 'tdr_y2k' ? 'var(--font-pixel-micro)' : 'var(--font-mono)',
              fontSize: 9.5,
              letterSpacing: '0.08em',
              color: style.secondaryAccent,
              fontVariantNumeric: 'tabular-nums',
              pointerEvents: 'none',
            }}
          >
            {formatStampMs(line.startMs)}
          </span>
        )}

        {showRomanization && line.romanization && (
          <span
            className="synapse-rise-in"
            style={{
              display: 'block',
              fontFamily: 'var(--font-body)',
              fontSize: 12,
              fontWeight: 500,
              letterSpacing: '0.02em',
              color: isActive ? style.romanActive : style.romanIdle,
              lineHeight: 1.38,
              textShadow: '0 1px 12px rgba(0, 0, 0, 0.6)',
              userSelect: 'text',
              WebkitUserSelect: 'text',
              transition: 'color 420ms ease',
            }}
          >
            {line.romanization}
          </span>
        )}

        <span
          className={`lyr-text lyr-text--${theme}${isBlockWorld ? ' lyr-text--block' : ''}${
            style.rgbSplit ? ' lyr-text--rgb' : ''
          }`}
          data-axes={morphAxes && !lineHasCjk ? '1' : undefined}
          style={
            {
              display: 'block',
              fontFamily: lineHasCjk ? 'var(--font-body)' : font.family,
              fontWeight: lineHasCjk ? 600 : font.weight,
              fontStyle: line.isBackground ? 'italic' : 'normal',
              fontSize,
              lineHeight,
              letterSpacing: lineHasCjk ? '0.01em' : font.tracking,
              paddingBottom: 2,
              '--lyr-base': baseColor,
              wordBreak: 'break-word',
              userSelect: 'text',
              WebkitUserSelect: 'text',
            } as React.CSSProperties
          }
        >
          {timed.groups.map((group, gIdx) => (
            <React.Fragment key={gIdx}>
              {group.spaceBefore ? ' ' : null}
              <span className="lyr-g">
                {group.syllables.map((syl, sIdx) => (
                  <span key={sIdx} className="lyr-w" data-long={syl.long ? '1' : undefined}>
                    {syl.text}
                    <span className="lyr-lit" aria-hidden="true">
                      {syl.text}
                    </span>
                  </span>
                ))}
              </span>
            </React.Fragment>
          ))}
        </span>

        {showTranslations && line.translation && (
          <span
            className="synapse-rise-in"
            style={{
              display: 'block',
              fontFamily:
                theme === 'tdr_y2k' || theme === 'te_deck' ? 'var(--font-body)' : 'var(--font-editorial)',
              fontStyle: theme === 'tdr_y2k' || theme === 'te_deck' ? 'normal' : 'italic',
              fontSize: 17,
              lineHeight: 1.38,
              color: isActive ? style.translationActive : style.translationIdle,
              marginTop: 2,
              textShadow: '0 2px 16px rgba(6, 5, 14, 0.6)',
              userSelect: 'text',
              WebkitUserSelect: 'text',
              transition: 'color 420ms ease',
            }}
          >
            {line.translation}
          </span>
        )}

        {/* Interlude breath indicator: out of flow so it never shifts the lines below */}
        {showInterlude && (
          <span
            className="lyr-breath lyr-breath--gap"
            style={{
              left: portrait ? '50%' : accentLeft ? 18 : 0,
              transform: portrait ? 'translateX(-50%)' : undefined,
              color: style.activeAccent,
            }}
          >
            <BreathDots color={style.activeAccent} />
          </span>
        )}
      </button>
    </div>
  );
});

const BreathDots: React.FC<{ color: string }> = ({ color }) => (
  <span className="lyr-dots" aria-hidden="true">
    <i style={{ background: color }} />
    <i style={{ background: color }} />
    <i style={{ background: color }} />
  </span>
);

/* ============================================================================
   OVERLAY
   ============================================================================ */

/** Active line rests ~36% from the top of the lyrics viewport. */
const FOCAL_RATIO = 0.36;
/** Exported so the stage can anchor its layout glide on the active line's resting point. */
export const LYRICS_FOCAL_RATIO = FOCAL_RATIO;
const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';

type ScrollMode = 'instant' | 'follow' | 'jump' | 'manual';

export const LyricsOverlay = React.memo(function LyricsOverlay({
  lyrics,
  showTranslations,
  showRomanization,
  onToggleTranslations,
  onToggleRomanization,
  onSeek,
  paddingBottom = 120,
  centered = false,
  portrait = false,
  fontOverride = 'auto',
  hideControls = false,
  controlsRight = 20,
}: LyricsOverlayProps) {
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const style = useMemo(() => getWorldLyricsTheme(theme), [theme]);
  const textStyle = useLyricsPrefs((s) => s.textStyle);
  const motionPref = useLyricsPrefs((s) => s.motion);

  // Reduced motion (OS setting or the hyperfocus sensory mode) always means Still.
  const reducedMotion = useMemo(() => prefersReducedMotion(), [sensoryLevel]);
  const motion: MotionParams = MOTION_PRESETS[reducedMotion ? 'still' : motionPref];

  const font = useMemo(
    () =>
      resolveLyricFont(fontOverride, {
        family: style.lyricFontLatin,
        weight: style.lyricWeightActive,
      }),
    [fontOverride, style.lyricFontLatin, style.lyricWeightActive]
  );
  const morphAxes = motion.animate && motion.axis > 0 && font.axes !== null;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Position clock: adaptive monotonic rate-modulated PLL + NTP IPC delay filter.
  // Subscribing directly (instead of via props) keeps the 10Hz playback ticks from
  // re-rendering the whole lyric sheet.
  const initialPlayer = usePlayerStore.getState();
  const clockRef = useRef<PlaybackClock | null>(null);
  if (clockRef.current === null) {
    clockRef.current = new PlaybackClock(
      {
        positionMs: initialPlayer.positionMs,
        isPlaying: initialPlayer.isPlaying,
        isBuffering: initialPlayer.isBuffering,
        trackId: initialPlayer.currentTrack?.id ?? null,
        clockMonoMs: initialPlayer.snapshot.clockMonoMs,
        durationMs: initialPlayer.durationMs,
      },
      performance.now()
    );
  }
  const isPlayingRef = useRef<boolean>(initialPlayer.isPlaying && !initialPlayer.isBuffering);

  const userScrollingUntilRef = useRef<number>(0);
  const scrollStateRef = useRef<{
    offset: number;
    manualOffset: number | null;
    lastIdx: number;
    lastFollowAt: number;
  }>({ offset: 0, manualOffset: null, lastIdx: -2, lastFollowAt: 0 });

  const engineRef = useRef<LyricMotionEngine | null>(null);
  if (engineRef.current === null) engineRef.current = new LyricMotionEngine();

  const isSynced = (lyrics.hasLineSync || lyrics.hasWordSync) && lyrics.lines.length > 0;
  const hasAnyContent =
    !lyrics.isInstrumental && (lyrics.lines.length > 0 || Boolean(lyrics.plainText?.trim()));

  const timeline = useMemo(
    () => (isSynced ? buildTimeline(lyrics.lines) : []),
    [isSynced, lyrics.lines]
  );
  const expressions = useMemo<LineExpr[]>(
    () => (isSynced ? analyzeLyrics(lyrics.lines, timeline) : []),
    [isSynced, lyrics.lines, timeline]
  );

  // Combined manual sync offset (per-device + per-track, ms), edited from Settings.
  const syncOffsetMs = useEffectiveLyricOffset(lyrics.trackId);
  const syncOffsetRef = useRef<number>(syncOffsetMs);
  syncOffsetRef.current = syncOffsetMs;

  const currentTimeMs = useCallback((nowPerf: number) => {
    const pos = clockRef.current ? clockRef.current.sample(nowPerf) : 0;
    return Math.max(0, pos + syncOffsetRef.current + VISUAL_ONSET_LEAD_MS);
  }, []);

  const [activeLineIdx, setActiveLineIdx] = useState<number>(() =>
    isSynced ? findActiveLineIndex(lyrics.lines, currentTimeMs(performance.now()), timeline) : -1
  );
  const activeLineIdxRef = useRef<number>(activeLineIdx);
  const [scrollLineIdx, setScrollLineIdx] = useState<number>(activeLineIdx);
  const scrollLineIdxRef = useRef<number>(activeLineIdx);
  const [inInterlude, setInInterlude] = useState<boolean>(false);
  const inInterludeRef = useRef<boolean>(false);

  // Adaptive monotonic PLL + NTP IPC offset sync: eliminates both negative-drift stalls
  // and positive-jitter ratcheting while keeping sweeps strictly monotonic during playback.
  useEffect(() => {
    return usePlayerStore.subscribe((state, prev) => {
      if (
        state.positionMs !== prev.positionMs ||
        state.isPlaying !== prev.isPlaying ||
        state.isBuffering !== prev.isBuffering ||
        state.currentTrack?.id !== prev.currentTrack?.id ||
        state.snapshot.clockMonoMs !== prev.snapshot.clockMonoMs
      ) {
        clockRef.current?.onSnapshot(
          {
            positionMs: state.positionMs,
            isPlaying: state.isPlaying,
            isBuffering: state.isBuffering,
            trackId: state.currentTrack?.id ?? null,
            clockMonoMs: state.snapshot.clockMonoMs,
            durationMs: state.durationMs,
          },
          performance.now()
        );
        isPlayingRef.current = state.isPlaying && !state.isBuffering;
      }
    });
  }, []);

  /* ---------------------------- Scroll engine ---------------------------- */

  const rowElements = useCallback((): HTMLElement[] => {
    const list = listRef.current;
    return list ? (Array.from(list.children) as HTMLElement[]) : [];
  }, []);

  const focalRatio = portrait ? 0.42 : FOCAL_RATIO;
  const followOffsetFor = useCallback(
    (idx: number): number => {
      const viewport = viewportRef.current;
      const rows = rowElements();
      const row = rows[Math.max(0, Math.min(rows.length - 1, idx))];
      if (!viewport || !row) return 0;
      return row.offsetTop + row.offsetHeight / 2 - viewport.clientHeight * focalRatio;
    },
    [focalRatio, rowElements]
  );

  const applyOffset = useCallback(
    (offset: number, mode: ScrollMode, anchorIdx: number) => {
      const rows = rowElements();
      const transform = `translate3d(0, ${(-offset).toFixed(1)}px, 0)`;
      const now = performance.now();
      const st = scrollStateRef.current;
      // Rapid-fire lines get a tighter, quicker wave so transitions never pile up
      const rapid = now - st.lastFollowAt < 900;
      if (mode === 'follow') st.lastFollowAt = now;
      const step = rapid ? Math.min(14, motion.scrollStep) : motion.scrollStep;
      const duration = rapid ? Math.min(520, motion.scrollMs) : motion.scrollMs;

      for (let i = 0; i < rows.length; i++) {
        const el = rows[i];
        let transition: string;
        if (mode === 'instant' || motion.scrollInstant) {
          transition = 'none';
        } else if (mode === 'manual') {
          transition = `transform 200ms ${EASE_OUT_EXPO}`;
        } else if (mode === 'jump') {
          transition = `transform 520ms ${EASE_OUT_EXPO}`;
        } else {
          // Staggered wave: lines below the new active line trail slightly behind
          const d = i - (anchorIdx - 1);
          const delay = d > 0 ? Math.min(d, 9) * step : 0;
          transition = `transform ${duration}ms ${motion.scrollEase} ${delay}ms`;
        }
        if (el.style.transition !== transition) el.style.transition = transition;
        el.style.transform = transform;
      }
    },
    [motion, rowElements]
  );

  const setBrowsing = useCallback((on: boolean) => {
    const list = listRef.current;
    if (!list) return;
    if (on) list.dataset.browsing = '1';
    else delete list.dataset.browsing;
  }, []);

  // Follow the anticipated scroll target (decoupled from activeLineIdx so the incoming line
  // glides into the focal position right as the singer enters)
  useLayoutEffect(() => {
    if (!isSynced) return;
    const st = scrollStateRef.current;
    const delta = scrollLineIdx - st.lastIdx;
    const mode: ScrollMode =
      st.lastIdx === -2 ? 'instant' : delta >= 1 && delta <= 2 ? 'follow' : 'jump';
    st.lastIdx = scrollLineIdx;
    if (st.manualOffset !== null) return;
    const offset = followOffsetFor(scrollLineIdx);
    st.offset = offset;
    applyOffset(offset, mode, scrollLineIdx);
  }, [
    scrollLineIdx,
    applyOffset,
    followOffsetFor,
    isSynced,
    showRomanization,
    showTranslations,
    font,
    textStyle,
    theme,
    timeline,
  ]);

  // Re-measure the active line in place (word widths / wrap rows feed the motion engine)
  const rebuildActiveLine = useCallback(() => {
    const engine = engineRef.current;
    const idx = activeLineIdxRef.current;
    if (!engine) return;
    engine.setLine(
      idx >= 0 ? (rowElements()[idx] ?? null) : null,
      timeline[idx] ?? null,
      expressions[idx] ?? null,
      performance.now(),
      true
    );
  }, [expressions, rowElements, timeline]);

  // Keep the focal line pinned through window resizes and late font loads
  useEffect(() => {
    if (!isSynced) return;
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (!viewport || !list || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const realignNow = () => {
      cancelAnimationFrame(raf);
      const st = scrollStateRef.current;
      rebuildActiveLine();
      if (st.manualOffset !== null) return;
      st.offset = followOffsetFor(activeLineIdxRef.current);
      applyOffset(st.offset, 'instant', activeLineIdxRef.current);
    };
    const realign = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(realignNow);
    };
    // Resize observations land after layout but before paint: re-pin in the same frame, so a
    // box resize (the stage's settle/restore glide) never shows the focal line a frame off.
    const ro = new ResizeObserver(realignNow);
    ro.observe(viewport);
    ro.observe(list);
    void document.fonts?.ready.then(realign);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [applyOffset, followOffsetFor, isSynced, rebuildActiveLine]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (!isSynced) return;
      const viewport = viewportRef.current;
      const rows = rowElements();
      if (!viewport || rows.length === 0) return;
      const dy =
        e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * viewport.clientHeight : e.deltaY;
      const st = scrollStateRef.current;
      const minOffset = followOffsetFor(0);
      const maxOffset = followOffsetFor(rows.length - 1);
      const base = st.manualOffset ?? st.offset;
      st.manualOffset = Math.max(minOffset, Math.min(maxOffset, base + dy));
      userScrollingUntilRef.current = performance.now() + 3200;
      setBrowsing(true);
      applyOffset(st.manualOffset, 'manual', 0);
    },
    [applyOffset, followOffsetFor, isSynced, rowElements, setBrowsing]
  );

  const handleLineClick = useCallback(
    (startMs: number) => {
      const st = scrollStateRef.current;
      userScrollingUntilRef.current = 0;
      if (st.manualOffset !== null) {
        st.manualOffset = null;
        setBrowsing(false);
      }
      const target = Math.max(0, startMs - syncOffsetRef.current);
      clockRef.current?.onOptimisticSeek(target, performance.now());
      onSeek(target);
    },
    [onSeek, setBrowsing]
  );

  /* ------------------------- Motion engine wiring ------------------------ */

  // Anything that changes how the active line is built: on change the line is
  // rebuilt in place instead of playing an exit/entrance.
  const engineConfig = useMemo(
    () => ({ motion, textStyle, font, timeline, expressions, showTranslations, showRomanization }),
    [motion, textStyle, font, timeline, expressions, showTranslations, showRomanization]
  );
  const engineLineRef = useRef<{ idx: number; config: typeof engineConfig | null }>({
    idx: -2,
    config: null,
  });

  useLayoutEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const prev = engineLineRef.current;
    const rebuild = prev.config !== engineConfig || prev.idx === activeLineIdx;
    prev.config = engineConfig;
    prev.idx = activeLineIdx;
    engine.configure(motion, textStyle, font.axes, font.weight, font.family);
    const row = isSynced && activeLineIdx >= 0 ? rowElements()[activeLineIdx] : undefined;
    const now = performance.now();
    engine.setLine(
      row ?? null,
      timeline[activeLineIdx] ?? null,
      expressions[activeLineIdx] ?? null,
      now,
      rebuild
    );
    // Paint the first frame immediately in the same layout commit (zero 1-frame blank lag!)
    if (row) {
      engine.frame(currentTimeMs(now), now, isPlayingRef.current);
    }
  }, [activeLineIdx, currentTimeMs, engineConfig, expressions, font, isSynced, motion, rowElements, textStyle, timeline]);

  // Width locks are measured from real glyphs: re-measure once late fonts arrive.
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts || !isSynced) return;
    const onLoaded = () => rebuildActiveLine();
    fonts.addEventListener('loadingdone', onLoaded);
    return () => fonts.removeEventListener('loadingdone', onLoaded);
  }, [isSynced, rebuildActiveLine]);

  useEffect(() => () => engineRef.current?.dispose(), []);

  /* ------------------------------ Frame loop ----------------------------- */

  useEffect(() => {
    if (!isSynced || !hasAnyContent) return;
    let rafId = 0;
    const lines = lyrics.lines;

    const tick = (nowPerf: number) => {
      rafId = requestAnimationFrame(tick);
      const t = currentTimeMs(nowPerf);

      // 1. Active line & anticipatory scroll target at display refresh rate
      const nextIdx = findActiveLineIndex(lines, t, timeline);
      if (nextIdx !== activeLineIdxRef.current) {
        activeLineIdxRef.current = nextIdx;
        setActiveLineIdx(nextIdx);
      }
      const nextScrollIdx = findScrollTargetIndex(lines, timeline, t, nextIdx);
      if (nextScrollIdx !== scrollLineIdxRef.current) {
        scrollLineIdxRef.current = nextScrollIdx;
        setScrollLineIdx(nextScrollIdx);
      }

      // 2. Instrumental intro / interlude detection (uses the estimated vocal end)
      let interlude = false;
      const firstLine = lines[0];
      if (nextIdx < 0) {
        interlude = Boolean(firstLine && firstLine.startMs - t > 1800);
      } else {
        const following = lines[nextIdx + 1];
        const vocalEnd = timeline[nextIdx]?.vocalEndMs ?? lines[nextIdx].endMs;
        interlude = Boolean(
          following &&
            following.startMs - vocalEnd > 4500 &&
            t > vocalEnd + 1200 &&
            following.startMs - t > 1400
        );
      }
      if (interlude !== inInterludeRef.current) {
        inInterludeRef.current = interlude;
        setInInterlude(interlude);
      }

      // 3. Return to auto-follow after the user stops browsing
      const st = scrollStateRef.current;
      if (st.manualOffset !== null && nowPerf > userScrollingUntilRef.current) {
        st.manualOffset = null;
        setBrowsing(false);
        st.offset = followOffsetFor(activeLineIdxRef.current);
        applyOffset(st.offset, 'jump', activeLineIdxRef.current);
      }

      // 4. Word sweep + expressive motion
      engineRef.current?.frame(t, nowPerf, isPlayingRef.current);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    applyOffset,
    currentTimeMs,
    followOffsetFor,
    hasAnyContent,
    isSynced,
    lyrics.lines,
    setBrowsing,
    timeline,
  ]);


  const plainParagraphs = useMemo(() => {
    if (isSynced || !lyrics.plainText) return [];
    return lyrics.plainText.replace(/\r\n/g, '\n').split('\n');
  }, [isSynced, lyrics.plainText]);

  const isMostlyCjk = useMemo(() => {
    if (lyrics.language && /^(zh|ja|ko)/i.test(lyrics.language)) return true;
    const sample = isSynced
      ? lyrics.lines
          .slice(0, 8)
          .map((l) => l.text)
          .join('')
      : (lyrics.plainText ?? '').slice(0, 120);
    return CJK_REGEX.test(sample);
  }, [isSynced, lyrics.language, lyrics.lines, lyrics.plainText]);

  const hasAnyTranslation = useMemo(
    () => lyrics.lines.some((l) => Boolean(l.translation?.trim())),
    [lyrics.lines]
  );
  const hasAnyRomanization = useMemo(
    () => lyrics.lines.some((l) => Boolean(l.romanization?.trim())),
    [lyrics.lines]
  );

  const rootVars = useMemo(
    () =>
      ({
        '--lyr-ink': (VEIL_TINT[theme] ?? VEIL_TINT.nous_os)[0],
        '--lyr-paper': style.activeText,
        '--lyr-accent': style.activeAccent,
        '--lyr-accent2': style.secondaryAccent,
        '--lyr-row-ms': `${motion.rowMs}ms`,
        '--lyr-row-ease': motion.rowEase,
        '--syl-lit': style.activeText,
        '--syl-accent': style.activeAccent,
        '--syl-glow': style.activeGlow,
        '--syl-under': style.activeUnderline ?? 'transparent',
        '--syl-block-bg': style.blockHighlightBg ?? 'transparent',
        '--syl-block-ink': style.blockHighlightInk ?? style.activeText,
      }) as React.CSSProperties,
    [motion.rowEase, motion.rowMs, style, theme]
  );

  // Zero empty lyrics message when instrumental or absent
  if (!hasAnyContent) return null;

  const isBlockWorld = Boolean(style.blockHighlightBg);
  const activeExpr = activeLineIdx >= 0 ? expressions[activeLineIdx] : undefined;
  // Emotional lines (shouts, exclamations, repeats) land bigger; whispers smaller.
  const activeScale =
    Math.round((1 + (motion.activeScale - 1) * Math.min(1.4, activeExpr?.intensity ?? 1)) * 10000) / 10000;

  return (
    <div
      className="lyr-root"
      data-lyr-style={textStyle}
      data-lyr-motion={motion.id}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        isolation: 'isolate',
        fontKerning: 'normal',
        textRendering: 'optimizeLegibility',
        WebkitFontSmoothing: 'antialiased',
        ...rootVars,
      }}
    >
      {isSynced ? (
        /* Kinetic lyric stage: lines glide on compositor transforms (no native scroll) */
        <div
          ref={viewportRef}
          data-lyr-viewport="synced"
          data-lyr-focal={String(focalRatio)}
          onWheel={handleWheel}
          style={{
            flex: 1,
            position: 'relative',
            overflow: 'hidden',
            padding: portrait ? '0 36px' : centered ? '0 56px' : '0 48px 0 40px',
            maskImage: portrait
              ? 'linear-gradient(180deg, transparent 0%, #000 13%, #000 84%, transparent 100%)'
              : undefined,
            WebkitMaskImage: portrait
              ? 'linear-gradient(180deg, transparent 0%, #000 13%, #000 84%, transparent 100%)'
              : undefined,
          }}
        >
          <div
            ref={listRef}
            className="lyr-list"
            data-lyr-col=""
            style={{
              position: 'relative',
              display: 'flex',
              flexDirection: 'column',
              gap: portrait ? 22 : 26,
              // Same measure in both layouts, so lines keep their wrap when the stage glides
              // the column between centered and side.
              maxWidth: portrait ? 680 : 820,
              margin: centered || portrait ? '0 auto' : undefined,
              paddingBottom: Math.max(120, paddingBottom),
            }}
          >
            {lyrics.lines.map((line, idx) => {
              const isActive = idx === activeLineIdx;
              const isPast = activeLineIdx >= 0 && idx < activeLineIdx;
              const dist = activeLineIdx >= 0 ? Math.abs(idx - activeLineIdx) : idx;

              // Distance-based focal falloff (tighter in portrait so tall screens don't show a 20-line wall)
              const opacity = isActive
                ? 1
                : activeLineIdx < 0
                  ? idx === 0
                    ? 0.72
                    : idx === 1
                      ? 0.54
                      : idx === 2
                        ? 0.36
                        : portrait
                          ? 0.14
                          : 0.2
                  : dist === 1
                    ? isPast
                      ? 0.44
                      : 0.68
                    : dist === 2
                      ? isPast
                        ? 0.28
                        : 0.46
                      : dist === 3
                        ? isPast
                          ? (portrait ? 0.14 : 0.22)
                          : (portrait ? 0.24 : 0.3)
                        : portrait
                          ? 0.08
                          : 0.18;

              return (
                <LyricRow
                  key={`${lyrics.trackId}-${idx}`}
                  idx={idx}
                  line={line}
                  timed={timeline[idx]}
                  isActive={isActive}
                  isPast={isPast}
                  opacity={opacity}
                  theme={theme}
                  style={style}
                  font={font}
                  textStyle={textStyle}
                  morphAxes={morphAxes}
                  activeScale={isActive ? activeScale : 1}
                  activeShift={isActive ? motion.activeShift : 0}
                  isMostlyCjk={isMostlyCjk}
                  isBlockWorld={isBlockWorld}
                  showTranslations={showTranslations}
                  showRomanization={showRomanization}
                  showInterlude={isActive && inInterlude}
                  showIntro={idx === 0 && activeLineIdx < 0 && inInterlude}
                  portrait={portrait}
                  onSeekLine={handleLineClick}
                />
              );
            })}
            {lyrics.attribution && (
              <LyricsAttributionFooter
                attribution={lyrics.attribution}
                color={style.stripMuted}
                accentColor={style.activeAccent}
              />
            )}
          </div>
        </div>
      ) : (
        /* Clean Plain-Text Lyric Sheet Fallback */
        <div
          className="synapse-lyrics-scroll"
          data-lyr-viewport="plain"
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: portrait
              ? `24px 36px ${Math.max(120, paddingBottom + 64)}px 36px`
              : centered
                ? `22vh 56px ${Math.max(240, paddingBottom + 160)}px 56px`
                : `22vh 48px ${Math.max(240, paddingBottom + 160)}px 40px`,
            scrollbarWidth: 'none',
            msOverflowStyle: 'none',
          }}
        >
          <div
            data-lyr-col=""
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              maxWidth: portrait ? 680 : 740,
              margin: centered || portrait ? '0 auto' : undefined,
              paddingLeft: portrait ? 0 : 16,
              borderLeft: portrait ? 'none' : `2px solid ${style.activeAccent}`,
              textAlign: portrait ? 'center' : undefined,
            }}
          >
            {plainParagraphs.map((line, idx) => {
              const trimmed = line.trim();
              if (!trimmed) {
                return <div key={idx} style={{ height: 14 }} />;
              }
              const isSectionHeader = /^\[.*\]$/.test(trimmed);
              if (isSectionHeader) {
                return (
                  <p
                    key={idx}
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 11,
                      letterSpacing: '0.14em',
                      textTransform: 'uppercase',
                      lineHeight: 1.8,
                      color: style.activeAccent,
                      marginTop: 14,
                      textShadow: '0 2px 16px rgba(6, 5, 14, 0.6)',
                      userSelect: 'text',
                      WebkitUserSelect: 'text',
                    }}
                  >
                    {trimmed}
                  </p>
                );
              }
              return (
                <p
                  key={idx}
                  className="lyr-plain"
                  style={{
                    fontFamily: isMostlyCjk ? 'var(--font-body)' : font.family,
                    fontWeight: isMostlyCjk ? 500 : font.weight,
                    fontSize: isMostlyCjk ? 22 : Math.round(28 * font.sizeScale),
                    letterSpacing: isMostlyCjk ? '0em' : font.tracking,
                    lineHeight: textStyle === 'plate' ? 1.62 : 1.42,
                    color: style.activeText,
                    userSelect: 'text',
                    WebkitUserSelect: 'text',
                  }}
                >
                  <span>{trimmed}</span>
                </p>
              );
            })}
            {lyrics.attribution && (
              <LyricsAttributionFooter
                attribution={lyrics.attribution}
                color={style.stripMuted}
                accentColor={style.activeAccent}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
});
