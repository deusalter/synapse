import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LyricLine, LyricsDocument, ThemeId } from '../../types/synapse';
import { useThemeStore } from '../../stores/themeStore';
import { usePlayerStore } from '../../stores/playerStore';
import { buildTimeline, type TimedLine } from './lyricTimeline';

export interface LyricsOverlayProps {
  lyrics: LyricsDocument;
  showTranslations: boolean;
  showRomanization: boolean;
  onToggleTranslations?: () => void;
  onToggleRomanization?: () => void;
  onSeek: (ms: number) => void;
  paddingBottom?: number;
  centered?: boolean;
  fontOverride?: 'auto' | 'serif' | 'grotesk';
  hideControls?: boolean;
  /** Room kept free to the right of the sync/translation strip (window buttons share its row). */
  controlsRight?: number;
}

const LYRIC_OFFSET_PREFIX = 'synapse_lyric_offset:';

function readTrackLyricOffset(trackId: string): number {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(`${LYRIC_OFFSET_PREFIX}${trackId}`)
        : null;
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n)) return Math.max(-10000, Math.min(10000, Math.round(n)));
    }
  } catch {
    // ignore
  }
  return 0;
}

function writeTrackLyricOffset(trackId: string, ms: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (ms === 0) {
        localStorage.removeItem(`${LYRIC_OFFSET_PREFIX}${trackId}`);
      } else {
        localStorage.setItem(`${LYRIC_OFFSET_PREFIX}${trackId}`, String(ms));
      }
    }
  } catch {
    // ignore
  }
}

const CJK_REGEX = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function findActiveLineIndex(lines: LyricLine[], ms: number): number {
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
  return result;
}

function formatSourceCaption(lyrics: LyricsDocument): string {
  const srcMap: Record<string, string> = {
    netease: 'NetEase',
    lrclib: 'LRCLIB',
    local: 'Local',
    none: 'Archive',
  };
  const src = srcMap[lyrics.source] ?? (lyrics.source ? lyrics.source : 'Archive');
  if (lyrics.hasWordSync) return `Word-Sync · ${src}`;
  if (lyrics.hasLineSync) return `Synced · ${src}`;
  return src;
}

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

export type LyricsVeilLayout = 'side' | 'stacked' | 'centered';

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
      // Lyrics column on the right: clear over the art/identity, easing in across a wide band
      return `linear-gradient(90deg, ${c(0)} 0%, ${c(0)} 20%, ${c(0.28)} 32%, ${c(0.62)} 46%, ${c(0.85)} 64%, ${c(0.92)} 100%)`;
    case 'stacked':
      // Narrow / vertical windows: identity banner on top, lyrics below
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
  latinFont: string;
  latinWeight: number;
  isMostlyCjk: boolean;
  isBlockWorld: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  showInterlude: boolean;
  showIntro: boolean;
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
  latinFont,
  latinWeight,
  isMostlyCjk,
  isBlockWorld,
  showTranslations,
  showRomanization,
  showInterlude,
  showIntro,
  onSeekLine,
}: LyricRowProps) {
  const lineHasCjk = isMostlyCjk || CJK_REGEX.test(line.text);

  // Single stable font size per line: zero glyph re-rasterization, zero reflow on activation
  const fontSize = line.isBackground
    ? 20
    : lineHasCjk
      ? 30
      : theme === 'tdr_y2k' || theme === 'acid_riso' || theme === 'prismatic'
        ? 32
        : 36;

  const baseColor = isActive ? style.pastText : isPast ? style.pastText : style.upcomingText;
  const accentLeft = style.borderAccentLeft;

  return (
    <div className="lyr-row" data-line-idx={idx}>
      {showIntro && (
        <div
          className="lyr-breath lyr-breath--intro"
          style={{
            paddingLeft: accentLeft ? 18 : 0,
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
        title={`Seek to ${formatStampMs(line.startMs)}`}
        style={
          {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 5,
            textAlign: 'left',
            width: '100%',
            maxWidth: '92%',
            padding: accentLeft ? '6px 0 6px 18px' : '6px 0',
            borderLeft: accentLeft
              ? `3px solid ${isActive ? style.activeAccent : 'transparent'}`
              : 'none',
            opacity,
            transform: isActive ? 'translate3d(6px, 0, 0) scale(1.04)' : 'translate3d(0, 0, 0) scale(1)',
            transformOrigin: 'left center',
            cursor: 'pointer',
            position: 'relative',
            '--syl-lit': style.activeText,
            '--syl-accent': style.activeAccent,
            '--syl-glow': style.activeGlow,
            '--syl-under': style.activeUnderline ?? 'transparent',
            '--syl-block-bg': style.blockHighlightBg ?? 'transparent',
            '--syl-block-ink': style.blockHighlightInk ?? style.activeText,
          } as React.CSSProperties
        }
      >
        {/* TE Deck / TDR active timestamp micro-annotation (out-of-flow so zero vertical shift) */}
        {isActive && (theme === 'te_deck' || theme === 'tdr_y2k') && (
          <span
            style={{
              position: 'absolute',
              top: -10,
              left: accentLeft ? 18 : 0,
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
              textShadow: '0 1px 6px rgba(0, 0, 0, 0.9)',
              userSelect: 'text',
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
          style={{
            display: 'block',
            fontFamily: lineHasCjk ? 'var(--font-body)' : latinFont,
            fontWeight: lineHasCjk ? 600 : latinWeight,
            fontStyle: line.isBackground ? 'italic' : 'normal',
            fontSize,
            lineHeight: lineHasCjk ? 1.36 : 1.18,
            letterSpacing: lineHasCjk ? '0.01em' : '-0.015em',
            paddingBottom: 2,
            color: baseColor,
            wordBreak: 'break-word',
            userSelect: 'text',
          }}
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
              textShadow: '0 2px 10px rgba(6, 5, 14, 0.92)',
              userSelect: 'text',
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
            style={{ left: accentLeft ? 18 : 0, color: style.activeAccent }}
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
const WORD_LIFT_PX = 2.4;
const CLIP_HIDDEN = 'inset(0 100% 0 0)';
const CLIP_FULL = 'inset(-0.5em -0.5em -0.5em -0.5em)';
const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';

type ScrollMode = 'instant' | 'follow' | 'jump' | 'manual';

interface ActiveWord {
  w: HTMLElement;
  lit: HTMLElement;
  startMs: number;
  durMs: number;
  long: boolean;
  p: number;
  state: string;
}

export const LyricsOverlay = React.memo(function LyricsOverlay({
  lyrics,
  showTranslations,
  showRomanization,
  onToggleTranslations,
  onToggleRomanization,
  onSeek,
  paddingBottom = 120,
  centered = false,
  fontOverride = 'auto',
  hideControls = false,
  controlsRight = 20,
}: LyricsOverlayProps) {
  const theme = useThemeStore((s) => s.theme);
  const style = useMemo(() => getWorldLyricsTheme(theme), [theme]);
  const resolvedLatinFont =
    fontOverride === 'serif'
      ? 'var(--font-editorial)'
      : fontOverride === 'grotesk'
        ? 'var(--font-display)'
        : style.lyricFontLatin;
  const resolvedWeight =
    fontOverride === 'serif' ? 400 : fontOverride === 'grotesk' ? 700 : style.lyricWeightActive;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Position clock: anchored to the player store and interpolated per display frame.
  // Subscribing directly (instead of via props) keeps the 10Hz playback ticks from
  // re-rendering the whole lyric sheet.
  const initialPlayer = usePlayerStore.getState();
  const anchorPosMsRef = useRef<number>(initialPlayer.positionMs);
  const anchorPerfMsRef = useRef<number>(performance.now());
  const isPlayingRef = useRef<boolean>(initialPlayer.isPlaying);

  const userScrollingUntilRef = useRef<number>(0);
  const scrollStateRef = useRef<{
    offset: number;
    manualOffset: number | null;
    lastIdx: number;
    lastFollowAt: number;
  }>({ offset: 0, manualOffset: null, lastIdx: -2, lastFollowAt: 0 });
  const activeWordsRef = useRef<ActiveWord[]>([]);

  const isSynced = (lyrics.hasLineSync || lyrics.hasWordSync) && lyrics.lines.length > 0;
  const hasAnyContent =
    !lyrics.isInstrumental && (lyrics.lines.length > 0 || Boolean(lyrics.plainText?.trim()));

  const timeline = useMemo(
    () => (isSynced ? buildTimeline(lyrics.lines) : []),
    [isSynced, lyrics.lines]
  );

  // Per-track manual sync offset (ms): positive advances lyrics earlier, negative delays them
  const [syncOffsetMs, setSyncOffsetMs] = useState<number>(() => readTrackLyricOffset(lyrics.trackId));
  const syncOffsetRef = useRef<number>(syncOffsetMs);
  syncOffsetRef.current = syncOffsetMs;

  const nudgeSyncOffset = useCallback(
    (deltaMs: number) => {
      setSyncOffsetMs((prev) => {
        const next = Math.max(-10000, Math.min(10000, prev + deltaMs));
        writeTrackLyricOffset(lyrics.trackId, next);
        return next;
      });
    },
    [lyrics.trackId]
  );

  const resetSyncOffset = useCallback(() => {
    setSyncOffsetMs(0);
    writeTrackLyricOffset(lyrics.trackId, 0);
  }, [lyrics.trackId]);

  const currentTimeMs = useCallback((nowPerf: number) => {
    const elapsed = isPlayingRef.current ? Math.max(0, nowPerf - anchorPerfMsRef.current) : 0;
    return Math.max(0, anchorPosMsRef.current + elapsed + syncOffsetRef.current);
  }, []);

  const [activeLineIdx, setActiveLineIdx] = useState<number>(() =>
    isSynced ? findActiveLineIndex(lyrics.lines, currentTimeMs(performance.now())) : -1
  );
  const activeLineIdxRef = useRef<number>(activeLineIdx);
  const [inInterlude, setInInterlude] = useState<boolean>(false);
  const inInterludeRef = useRef<boolean>(false);

  // Drift-resistant monotonic anchor sync: ignore tiny backward jitters (<350ms while playing)
  // so position corrections never bounce the sweep backward, while snapping on genuine seeks.
  useEffect(() => {
    const applyPlayback = (positionMs: number, isPlaying: boolean) => {
      const nowPerf = performance.now();
      const prevPlaying = isPlayingRef.current;
      const predictedMs = prevPlaying
        ? anchorPosMsRef.current + Math.max(0, nowPerf - anchorPerfMsRef.current)
        : anchorPosMsRef.current;
      const signedDrift = positionMs - predictedMs;

      if (!isPlaying || !prevPlaying || Math.abs(signedDrift) > 350) {
        anchorPosMsRef.current = positionMs;
        anchorPerfMsRef.current = nowPerf;
      } else if (signedDrift > 20) {
        // Gentle forward phase lock (25% pull) to stay dead-on without backward jitter
        anchorPosMsRef.current = predictedMs + signedDrift * 0.25;
        anchorPerfMsRef.current = nowPerf;
      }
      isPlayingRef.current = isPlaying;
    };

    return usePlayerStore.subscribe((state, prev) => {
      if (state.positionMs !== prev.positionMs || state.isPlaying !== prev.isPlaying) {
        applyPlayback(state.positionMs, state.isPlaying);
      }
    });
  }, []);

  /* ---------------------------- Scroll engine ---------------------------- */

  const rowElements = useCallback((): HTMLElement[] => {
    const list = listRef.current;
    return list ? (Array.from(list.children) as HTMLElement[]) : [];
  }, []);

  const followOffsetFor = useCallback(
    (idx: number): number => {
      const viewport = viewportRef.current;
      const rows = rowElements();
      const row = rows[Math.max(0, Math.min(rows.length - 1, idx))];
      if (!viewport || !row) return 0;
      return row.offsetTop + row.offsetHeight / 2 - viewport.clientHeight * FOCAL_RATIO;
    },
    [rowElements]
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
      const step = rapid ? 14 : 38;
      const duration = rapid ? 520 : 780;

      for (let i = 0; i < rows.length; i++) {
        const el = rows[i];
        let transition: string;
        if (mode === 'instant') {
          transition = 'none';
        } else if (mode === 'manual') {
          transition = `transform 200ms ${EASE_OUT_EXPO}`;
        } else if (mode === 'jump') {
          transition = `transform 520ms ${EASE_OUT_EXPO}`;
        } else {
          // Staggered wave: lines below the new active line trail slightly behind
          const d = i - (anchorIdx - 1);
          const delay = d > 0 ? Math.min(d, 9) * step : 0;
          transition = `transform ${duration}ms ${EASE_OUT_EXPO} ${delay}ms`;
        }
        if (el.style.transition !== transition) el.style.transition = transition;
        el.style.transform = transform;
      }
    },
    [rowElements]
  );

  const setBrowsing = useCallback((on: boolean) => {
    const list = listRef.current;
    if (!list) return;
    if (on) list.dataset.browsing = '1';
    else delete list.dataset.browsing;
  }, []);

  // Follow the active line (and re-measure whenever layout-affecting options change)
  useLayoutEffect(() => {
    if (!isSynced) return;
    const st = scrollStateRef.current;
    const delta = activeLineIdx - st.lastIdx;
    const mode: ScrollMode =
      st.lastIdx === -2 ? 'instant' : delta >= 1 && delta <= 2 ? 'follow' : 'jump';
    st.lastIdx = activeLineIdx;
    if (st.manualOffset !== null) return;
    const offset = followOffsetFor(activeLineIdx);
    st.offset = offset;
    applyOffset(offset, mode, activeLineIdx);
  }, [
    activeLineIdx,
    applyOffset,
    followOffsetFor,
    isSynced,
    showRomanization,
    showTranslations,
    resolvedLatinFont,
    theme,
    timeline,
  ]);

  // Keep the focal line pinned through window resizes and late font loads
  useEffect(() => {
    if (!isSynced) return;
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (!viewport || !list || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const realign = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const st = scrollStateRef.current;
        if (st.manualOffset !== null) return;
        st.offset = followOffsetFor(activeLineIdxRef.current);
        applyOffset(st.offset, 'instant', activeLineIdxRef.current);
      });
    };
    const ro = new ResizeObserver(realign);
    ro.observe(viewport);
    ro.observe(list);
    void document.fonts?.ready.then(realign);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [applyOffset, followOffsetFor, isSynced]);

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
      anchorPosMsRef.current = Math.max(0, startMs - syncOffsetRef.current);
      anchorPerfMsRef.current = performance.now();
      onSeek(Math.max(0, startMs - syncOffsetRef.current));
    },
    [onSeek, setBrowsing]
  );

  /* ------------------------ Active-line word cache ----------------------- */

  useLayoutEffect(() => {
    // Release the previous line's words: they glide back to baseline via CSS
    for (const word of activeWordsRef.current) {
      word.w.style.transform = '';
    }
    activeWordsRef.current = [];

    if (!isSynced || activeLineIdx < 0) return;
    const row = rowElements()[activeLineIdx];
    const timed = timeline[activeLineIdx];
    if (!row || !timed) return;

    const wordEls = row.querySelectorAll<HTMLElement>('.lyr-w');
    const syllables = timed.groups.flatMap((g) => g.syllables);
    const words: ActiveWord[] = [];
    for (let i = 0; i < wordEls.length && i < syllables.length; i++) {
      const lit = wordEls[i].querySelector<HTMLElement>('.lyr-lit');
      if (!lit) continue;
      const syl = syllables[i];
      words.push({
        w: wordEls[i],
        lit,
        startMs: syl.startMs,
        durMs: Math.max(1, syl.endMs - syl.startMs),
        long: syl.long,
        p: -1,
        state: '',
      });
    }
    activeWordsRef.current = words;
  }, [activeLineIdx, isSynced, rowElements, timeline]);

  /* ------------------------------ Frame loop ----------------------------- */

  useEffect(() => {
    if (!isSynced || !hasAnyContent) return;
    let rafId = 0;
    const lines = lyrics.lines;

    const tick = (nowPerf: number) => {
      rafId = requestAnimationFrame(tick);
      const t = currentTimeMs(nowPerf);

      // 1. Active line transitions at display refresh rate
      const nextIdx = findActiveLineIndex(lines, t);
      if (nextIdx !== activeLineIdxRef.current) {
        activeLineIdxRef.current = nextIdx;
        setActiveLineIdx(nextIdx);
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

      // 4. Continuous per-word sweep: clip the lit layer to the sung fraction of each word
      const words = activeWordsRef.current;
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        const p = clamp01((t - word.startMs) / word.durMs);
        if (p === word.p || (Math.abs(p - word.p) < 0.002 && p > 0 && p < 1)) continue;
        word.p = p;

        word.lit.style.clipPath =
          p <= 0
            ? CLIP_HIDDEN
            : p >= 1
              ? CLIP_FULL
              : `inset(-0.5em ${((1 - p) * 100).toFixed(2)}% -0.5em -0.5em)`;

        const eased = 1 - (1 - p) * (1 - p) * (1 - p);
        const lift = -WORD_LIFT_PX * eased;
        const swell = word.long ? 1 + 0.05 * Math.sin(Math.PI * p) : 1;
        word.w.style.transform =
          swell !== 1
            ? `translate3d(0, ${lift.toFixed(2)}px, 0) scale(${swell.toFixed(4)})`
            : `translate3d(0, ${lift.toFixed(2)}px, 0)`;

        const state = p <= 0 ? 'idle' : p >= 1 ? 'sung' : 'singing';
        if (state !== word.state) {
          word.state = state;
          word.w.dataset.state = state;
        }
      }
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

  const sourceCaption = useMemo(() => formatSourceCaption(lyrics), [lyrics]);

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

  // Zero empty lyrics message when instrumental or absent
  if (!hasAnyContent) return null;

  const isBlockWorld = Boolean(style.blockHighlightBg);

  return (
    <div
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
      }}
    >
      {/* Compact Top-Right Lyrics Option Strip (Hidden when HUD is hidden — lyrics stay visible!) */}
      {/* Kept mounted so it fades with the rest of the HUD */}
      {(
        <div
          aria-hidden={hideControls || undefined}
          style={{
            position: 'absolute',
            top: 14,
            right: controlsRight,
            zIndex: 10,
            display: 'inline-flex',
            alignItems: 'stretch',
            background: style.stripBg,
            border: style.stripBorder,
            boxShadow: style.stripShadow,
            borderRadius: style.stripRadius,
            pointerEvents: hideControls ? 'none' : 'auto',
            opacity: hideControls ? 0 : 1,
            transform: hideControls ? 'translate3d(0, -6px, 0)' : 'none',
            transition: 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
            clipPath:
              theme === 'tdr_y2k'
                ? 'polygon(0 0, 100% 0, 100% calc(100% - 6px), calc(100% - 6px) 100%, 0 100%)'
                : undefined,
          }}
        >
          {onToggleTranslations && hasAnyTranslation && (
            <button
              type="button"
              onClick={onToggleTranslations}
              title="Toggle Translations (T)"
              aria-pressed={showTranslations}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontFamily: style.stripFont,
                fontSize: theme === 'nous_os' || theme === 'tdr_y2k' ? 9.5 : 10.5,
                fontWeight: showTranslations ? 700 : 500,
                letterSpacing: '0.03em',
                padding: '4px 9px',
                border: 'none',
                borderRight: '1px solid rgba(255, 255, 255, 0.14)',
                background: showTranslations ? style.stripActiveBg : 'transparent',
                color: showTranslations ? style.stripActiveInk : style.stripText,
                borderRadius: style.stripRadius,
                cursor: 'pointer',
                transition: 'background 110ms ease, color 110ms ease',
              }}
            >
              <span>Translations</span>
              <span style={{ opacity: 0.72 }}>[T]</span>
            </button>
          )}
          {onToggleRomanization && hasAnyRomanization && (
            <button
              type="button"
              onClick={onToggleRomanization}
              title="Toggle Romanization (R)"
              aria-pressed={showRomanization}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontFamily: style.stripFont,
                fontSize: theme === 'nous_os' || theme === 'tdr_y2k' ? 9.5 : 10.5,
                fontWeight: showRomanization ? 700 : 500,
                letterSpacing: '0.03em',
                padding: '4px 9px',
                border: 'none',
                borderRight: '1px solid rgba(255, 255, 255, 0.14)',
                background: showRomanization ? style.stripActiveBg : 'transparent',
                color: showRomanization ? style.stripActiveInk : style.stripText,
                borderRadius: style.stripRadius,
                cursor: 'pointer',
                transition: 'background 110ms ease, color 110ms ease',
              }}
            >
              <span>Romanization</span>
              <span style={{ opacity: 0.72 }}>[R]</span>
            </button>
          )}
          {isSynced && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                borderRight: '1px solid rgba(255, 255, 255, 0.14)',
              }}
            >
              <button
                type="button"
                onClick={() => nudgeSyncOffset(-200)}
                title="Delay lyrics by 0.2s"
                aria-label="Delay lyrics by 0.2 seconds"
                style={{
                  padding: '4px 7px',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10.5,
                  fontWeight: 700,
                  color: style.stripText,
                  cursor: 'pointer',
                }}
              >
                −
              </button>
              <button
                type="button"
                onClick={resetSyncOffset}
                title="Lyrics sync offset (click to reset to 0.0s)"
                style={{
                  padding: '4px 4px',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 9.5,
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                  color: syncOffsetMs !== 0 ? style.activeAccent : style.stripMuted,
                  cursor: 'pointer',
                  minWidth: 42,
                  textAlign: 'center',
                }}
              >
                {syncOffsetMs === 0
                  ? 'Sync'
                  : `${syncOffsetMs > 0 ? '+' : ''}${(syncOffsetMs / 1000).toFixed(1)}s`}
              </button>
              <button
                type="button"
                onClick={() => nudgeSyncOffset(200)}
                title="Advance lyrics by 0.2s"
                aria-label="Advance lyrics by 0.2 seconds"
                style={{
                  padding: '4px 7px',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10.5,
                  fontWeight: 700,
                  color: style.stripText,
                  cursor: 'pointer',
                }}
              >
                +
              </button>
            </div>
          )}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              fontWeight: 500,
              color: style.stripMuted,
              padding: '4px 10px',
              whiteSpace: 'nowrap',
            }}
          >
            {sourceCaption}
          </span>
        </div>
      )}

      {isSynced ? (
        /* Kinetic lyric stage: lines glide on compositor transforms (no native scroll) */
        <div
          ref={viewportRef}
          onWheel={handleWheel}
          style={{
            flex: 1,
            position: 'relative',
            overflow: 'hidden',
            padding: centered ? '0 56px' : '0 48px 0 40px',
          }}
        >
          <div
            ref={listRef}
            className="lyr-list"
            style={{
              position: 'relative',
              display: 'flex',
              flexDirection: 'column',
              gap: 26,
              maxWidth: centered ? 860 : 820,
              margin: centered ? '0 auto' : undefined,
              paddingBottom: Math.max(120, paddingBottom),
            }}
          >
            {lyrics.lines.map((line, idx) => {
              const isActive = idx === activeLineIdx;
              const isPast = activeLineIdx >= 0 && idx < activeLineIdx;
              const dist = activeLineIdx >= 0 ? Math.abs(idx - activeLineIdx) : idx;

              // Distance-based focal falloff
              const opacity = isActive
                ? 1
                : activeLineIdx < 0
                  ? idx === 0
                    ? 0.72
                    : idx === 1
                      ? 0.54
                      : idx === 2
                        ? 0.36
                        : 0.2
                  : dist === 1
                    ? isPast
                      ? 0.44
                      : 0.68
                    : dist === 2
                      ? isPast
                        ? 0.32
                        : 0.48
                      : dist === 3
                        ? isPast
                          ? 0.22
                          : 0.3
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
                  latinFont={resolvedLatinFont}
                  latinWeight={resolvedWeight}
                  isMostlyCjk={isMostlyCjk}
                  isBlockWorld={isBlockWorld}
                  showTranslations={showTranslations}
                  showRomanization={showRomanization}
                  showInterlude={isActive && inInterlude}
                  showIntro={idx === 0 && activeLineIdx < 0 && inInterlude}
                  onSeekLine={handleLineClick}
                />
              );
            })}
          </div>
        </div>
      ) : (
        /* Clean Plain-Text Lyric Sheet Fallback */
        <div
          className="synapse-lyrics-scroll"
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: centered
              ? `22vh 56px ${Math.max(240, paddingBottom + 160)}px 56px`
              : `22vh 48px ${Math.max(240, paddingBottom + 160)}px 40px`,
            scrollbarWidth: 'none',
            msOverflowStyle: 'none',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              maxWidth: 740,
              margin: centered ? '0 auto' : undefined,
              paddingLeft: 16,
              borderLeft: `2px solid ${style.activeAccent}`,
            }}
          >
            {plainParagraphs.map((line, idx) => {
              const trimmed = line.trim();
              if (!trimmed) {
                return <div key={idx} style={{ height: 14 }} />;
              }
              const isSectionHeader = /^\[.*\]$/.test(trimmed);
              return (
                <p
                  key={idx}
                  style={{
                    fontFamily: isSectionHeader
                      ? 'var(--font-mono)'
                      : isMostlyCjk
                        ? 'var(--font-body)'
                        : resolvedLatinFont,
                    fontSize: isSectionHeader ? 11 : isMostlyCjk ? 22 : 28,
                    letterSpacing: isSectionHeader ? '0.14em' : '0em',
                    textTransform: isSectionHeader ? 'uppercase' : 'none',
                    lineHeight: isSectionHeader ? 1.8 : 1.42,
                    color: isSectionHeader ? style.activeAccent : style.activeText,
                    marginTop: isSectionHeader ? 14 : 0,
                    textShadow: '0 2px 10px rgba(6, 5, 14, 0.92)',
                    userSelect: 'text',
                  }}
                >
                  {trimmed}
                </p>
              );
            })}
          </div>
        </div>
      )}

      {/* Per-word sweep styles. The lit layer is clipped per frame (paint-only clip-path, no
          masks or background-clip, which glitch on the ANGLE D3D11 compositor). */}
      <style>{`
        .synapse-lyrics-scroll::-webkit-scrollbar { display: none; }

        .lyr-row { position: relative; will-change: transform; }
        .lyr-inner {
          transition:
            opacity 520ms ease,
            transform 640ms ${EASE_OUT_EXPO},
            border-color 360ms ease;
        }
        .lyr-list[data-browsing='1'] .lyr-inner { opacity: 0.86 !important; }

        .lyr-text {
          text-shadow: 0 2px 10px rgba(6, 5, 14, 0.9), 0 1px 2px rgba(0, 0, 0, 0.9);
          transition: color 420ms ease;
        }
        .lyr-g { display: inline-block; white-space: nowrap; }
        .lyr-w {
          position: relative;
          display: inline-block;
          transform-origin: 50% 85%;
        }
        .lyr-inner:not([data-active='1']) .lyr-w {
          transition: transform 560ms ${EASE_OUT_EXPO};
        }
        .lyr-lit {
          position: absolute;
          inset: 0;
          padding: inherit;
          color: var(--syl-lit);
          clip-path: ${CLIP_HIDDEN};
          opacity: 0;
          pointer-events: none;
          user-select: none;
          text-shadow: 0 2px 10px rgba(6, 5, 14, 0.94), 0 1px 2px rgba(0, 0, 0, 0.96);
          transition: opacity 560ms ease, background-color 180ms ease, color 300ms ease,
            text-shadow 300ms ease, box-shadow 180ms ease;
        }
        .lyr-inner[data-active='1'] .lyr-lit {
          opacity: 1;
          transition: opacity 180ms ease, background-color 180ms ease, color 300ms ease,
            text-shadow 300ms ease, box-shadow 180ms ease;
        }
        .lyr-w[data-state='singing'] .lyr-lit {
          color: var(--syl-accent);
          text-shadow: 0 0 16px var(--syl-glow), 0 2px 10px rgba(6, 5, 14, 0.94);
        }
        .lyr-w[data-long='1'][data-state='singing'] .lyr-lit {
          text-shadow: 0 0 22px var(--syl-glow), 0 0 8px var(--syl-glow), 0 2px 10px rgba(6, 5, 14, 0.94);
        }
        .lyr-text--nous_os .lyr-w[data-state='singing'] .lyr-lit,
        .lyr-text--te_deck .lyr-w[data-state='singing'] .lyr-lit {
          box-shadow: inset 0 -2px 0 var(--syl-under);
        }
        .lyr-text--rgb .lyr-lit,
        .lyr-text--rgb .lyr-w[data-state='singing'] .lyr-lit {
          text-shadow: -1.5px 0 0 rgba(0, 240, 255, 0.88), 1.5px 0 0 rgba(255, 46, 136, 0.88), 0 2px 12px rgba(6, 3, 16, 0.96);
        }

        /* Block worlds: the highlight block itself sweeps across the word being sung */
        .lyr-text--block .lyr-w { padding: 0 0.12em; }
        .lyr-text--block .lyr-w[data-state='singing'] .lyr-lit {
          background-color: var(--syl-block-bg);
          color: var(--syl-block-ink);
          text-shadow: none;
        }
        .lyr-text--acid_riso .lyr-w[data-state='singing'] .lyr-lit {
          box-shadow: 0 2px 0 #FF2A85;
        }

        .lyr-breath {
          display: inline-flex;
          align-items: center;
          gap: 10px;
          letter-spacing: 0.06em;
          pointer-events: none;
          animation: lyr-breath-in 600ms ${EASE_OUT_EXPO} both;
        }
        .lyr-breath--intro { position: absolute; left: 0; bottom: calc(100% + 10px); }
        .lyr-breath--gap { position: absolute; top: calc(100% + 4px); }
        .lyr-dots { display: inline-flex; gap: 6px; }
        .lyr-dots i {
          width: 6px;
          height: 6px;
          display: inline-block;
          animation: lyr-dot 1.6s ease-in-out infinite;
        }
        .lyr-dots i:nth-child(2) { animation-delay: 0.2s; }
        .lyr-dots i:nth-child(3) { animation-delay: 0.4s; }
        @keyframes lyr-dot {
          0%, 100% { opacity: 0.25; transform: scale(0.8); }
          50% { opacity: 1; transform: scale(1.15); }
        }
        @keyframes lyr-breath-in {
          from { opacity: 0; transform: translate3d(0, 4px, 0); }
          to { opacity: 1; transform: translate3d(0, 0, 0); }
        }

        @media (prefers-reduced-motion: reduce) {
          .lyr-row, .lyr-inner, .lyr-w, .lyr-lit { transition: none !important; }
          .lyr-w { transform: none !important; }
          .lyr-dots i, .lyr-breath { animation: none !important; }
        }
      `}</style>
    </div>
  );
});
