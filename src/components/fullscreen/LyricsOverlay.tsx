import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LyricLine, LyricsDocument, ThemeId } from '../../types/synapse';
import { useThemeStore } from '../../stores/themeStore';

export interface LyricsOverlayProps {
  lyrics: LyricsDocument;
  positionMs: number;
  isPlaying: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  onToggleTranslations?: () => void;
  onToggleRomanization?: () => void;
  onSeek: (ms: number) => void;
  paddingBottom?: number;
  centered?: boolean;
  fontOverride?: 'auto' | 'serif' | 'grotesk';
  hideControls?: boolean;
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

export const LyricsOverlay: React.FC<LyricsOverlayProps> = ({
  lyrics,
  positionMs,
  isPlaying,
  showTranslations,
  showRomanization,
  onToggleTranslations,
  onToggleRomanization,
  onSeek,
  paddingBottom = 120,
  centered = false,
  fontOverride = 'auto',
  hideControls = false,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const style = useMemo(() => getWorldLyricsTheme(theme), [theme]);
  const resolvedLatinFont =
    fontOverride === 'serif'
      ? 'var(--font-editorial)'
      : fontOverride === 'grotesk'
        ? 'var(--font-display)'
        : style.lyricFontLatin;
  const resolvedWeight =
    fontOverride === 'serif'
      ? 400
      : fontOverride === 'grotesk'
        ? 700
        : style.lyricWeightActive;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lineMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeSyllableMapRef = useRef<Map<string, HTMLSpanElement>>(new Map());

  // Anchor refs for zero-re-render 60-144fps position interpolation
  const anchorPosMsRef = useRef<number>(positionMs);
  const anchorPerfMsRef = useRef<number>(performance.now());
  const isPlayingRef = useRef<boolean>(isPlaying);

  // Manual scroll override so user can freely read ahead without fighting auto-scroll
  const userScrollingUntilRef = useRef<number>(0);

  const isSynced = (lyrics.hasLineSync || lyrics.hasWordSync) && lyrics.lines.length > 0;
  const hasAnyContent =
    !lyrics.isInstrumental && (lyrics.lines.length > 0 || Boolean(lyrics.plainText?.trim()));

  // Per-track manual sync offset (ms): positive advances lyrics earlier, negative delays them
  const [syncOffsetMs, setSyncOffsetMs] = useState<number>(() =>
    readTrackLyricOffset(lyrics.trackId)
  );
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

  const [activeLineIdx, setActiveLineIdx] = useState<number>(() =>
    isSynced ? findActiveLineIndex(lyrics.lines, Math.max(0, positionMs + syncOffsetMs)) : -1
  );
  const [inInterlude, setInInterlude] = useState<boolean>(false);
  const inInterludeRef = useRef<boolean>(false);

  const activeLineIdxRef = useRef<number>(activeLineIdx);
  activeLineIdxRef.current = activeLineIdx;

  // Drift-resistant monotonic anchor sync: ignore tiny backward jitters (<350ms while playing)
  // so Spotify PositionCorrection never bounces activeLineIdx backward, while immediately snapping
  // on genuine seeks (>350ms drift/jump) or play/pause changes.
  useEffect(() => {
    const nowPerf = performance.now();
    const prevPlaying = isPlayingRef.current;
    const predictedMs = prevPlaying
      ? anchorPosMsRef.current + Math.max(0, nowPerf - anchorPerfMsRef.current)
      : anchorPosMsRef.current;
    const signedDrift = positionMs - predictedMs;
    const absDrift = Math.abs(signedDrift);

    if (!isPlaying || !prevPlaying || absDrift > 350) {
      anchorPosMsRef.current = positionMs;
      anchorPerfMsRef.current = nowPerf;
    } else if (signedDrift > 20) {
      // Gentle forward phase lock (25% pull) to stay dead-on without backward jitter
      anchorPosMsRef.current = predictedMs + signedDrift * 0.25;
      anchorPerfMsRef.current = nowPerf;
    }
    // Minor backward jitter (-350ms <= signedDrift < 0) while playing is intentionally ignored
    isPlayingRef.current = isPlaying;

    if (isSynced) {
      const currentElapsed = isPlaying ? Math.max(0, nowPerf - anchorPerfMsRef.current) : 0;
      const effectiveMs = Math.max(0, anchorPosMsRef.current + currentElapsed + syncOffsetRef.current);
      const idx = findActiveLineIndex(lyrics.lines, effectiveMs);
      if (idx !== activeLineIdxRef.current) {
        activeLineIdxRef.current = idx;
        setActiveLineIdx(idx);
      }
    }
  }, [positionMs, isPlaying, isSynced, lyrics.lines, syncOffsetMs]);

  // Reset scroll, offset & active line when lyrics document changes (new track)
  // NOTE: Never clear lineMapRef / activeSyllableMapRef inside useEffect — ref cleanups own map entries.
  useEffect(() => {
    const savedOffset = readTrackLyricOffset(lyrics.trackId);
    setSyncOffsetMs(savedOffset);
    syncOffsetRef.current = savedOffset;
    userScrollingUntilRef.current = 0;
    anchorPosMsRef.current = positionMs;
    anchorPerfMsRef.current = performance.now();
    const idx = isSynced
      ? findActiveLineIndex(lyrics.lines, Math.max(0, positionMs + savedOffset))
      : -1;
    activeLineIdxRef.current = idx;
    setActiveLineIdx(idx);
    inInterludeRef.current = false;
    setInInterlude(false);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [lyrics.trackId, isSynced]);

  // Dedicated 60-144fps rAF loop for sub-millisecond word state & active-line advance
  useEffect(() => {
    if (!isSynced || !hasAnyContent) return;
    let rafId = 0;

    const tick = (nowPerf: number) => {
      rafId = requestAnimationFrame(tick);

      const elapsed = isPlayingRef.current ? Math.max(0, nowPerf - anchorPerfMsRef.current) : 0;
      const interpMs = Math.max(0, anchorPosMsRef.current + elapsed + syncOffsetRef.current);

      // 1. Check active line transitions immediately at display refresh rate
      const nextIdx = findActiveLineIndex(lyrics.lines, interpMs);
      if (nextIdx !== activeLineIdxRef.current) {
        activeLineIdxRef.current = nextIdx;
        setActiveLineIdx(nextIdx);
      }

      // 2. Detect long instrumental intro or interlude gap
      const firstLine = lyrics.lines[0];
      let interlude = false;
      if (nextIdx < 0 && firstLine && firstLine.startMs - interpMs > 1800) {
        interlude = true;
      } else if (nextIdx >= 0) {
        const curLine = lyrics.lines[nextIdx];
        const following = lyrics.lines[nextIdx + 1];
        if (
          curLine.endMs > curLine.startMs &&
          following &&
          interpMs > curLine.endMs + 1400 &&
          following.startMs - interpMs > 1600
        ) {
          interlude = true;
        }
      }
      if (interlude !== inInterludeRef.current) {
        inInterludeRef.current = interlude;
        setInInterlude(interlude);
      }

      // 3. Drive rock-solid 60-144fps per-word state + subtle lift directly via DOM
      const curIdx = activeLineIdxRef.current;
      if (curIdx >= 0 && lyrics.hasWordSync) {
        const line = lyrics.lines[curIdx];
        const syllables = line?.syllables;
        if (syllables && syllables.length > 0) {
          const map = activeSyllableMapRef.current;
          const prefix = `${lyrics.trackId}:${curIdx}:`;
          for (let i = 0; i < syllables.length; i++) {
            const el = map.get(`${prefix}${i}`);
            if (!el) continue;
            const syl = syllables[i];
            const dur = Math.max(1, syl.endMs - syl.startMs);
            const progress = clamp01((interpMs - syl.startMs) / dur);
            const isSinging = progress > 0 && progress < 1;
            const nextState = isSinging ? 'singing' : progress >= 1 ? 'sung' : 'idle';
            const nextLift = isSinging
              ? `${(-2.2 * Math.sin(progress * Math.PI)).toFixed(2)}px`
              : '0px';

            if (el.dataset.state !== nextState) {
              el.dataset.state = nextState;
            }
            if (el.dataset.lift !== nextLift) {
              el.style.setProperty('--syl-lift', nextLift);
              el.dataset.lift = nextLift;
            }
          }
        }
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isSynced, hasAnyContent, lyrics]);

  // Smoothly center active line into the focal band (~36% from top) after layout settles
  useEffect(() => {
    if (!isSynced || activeLineIdx < 0) return;
    if (performance.now() < userScrollingUntilRef.current) return;

    const rafId = requestAnimationFrame(() => {
      if (performance.now() < userScrollingUntilRef.current) return;
      const container = scrollContainerRef.current;
      const activeEl = lineMapRef.current.get(`${lyrics.trackId}:${activeLineIdx}`);
      if (!container || !activeEl) return;

      const targetTop =
        activeEl.offsetTop - container.clientHeight * 0.36 + activeEl.clientHeight * 0.5;
      container.scrollTo({
        top: Math.max(0, targetTop),
        behavior: 'smooth',
      });
    });

    return () => cancelAnimationFrame(rafId);
  }, [activeLineIdx, isSynced, lyrics.trackId, showTranslations, showRomanization]);

  const handleUserScroll = useCallback(() => {
    userScrollingUntilRef.current = performance.now() + 4200;
  }, []);

  const handleLineClick = useCallback(
    (startMs: number) => {
      userScrollingUntilRef.current = 0;
      anchorPosMsRef.current = startMs;
      anchorPerfMsRef.current = performance.now();
      onSeek(startMs);
    },
    [onSeek]
  );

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
        transform: 'translateZ(0)',
        background: style.veilBg,
        fontKerning: 'normal',
        textRendering: 'optimizeLegibility',
        WebkitFontSmoothing: 'antialiased',
      }}
    >
      {/* Compact Top-Right Lyrics Option Strip (Hidden when HUD is hidden — lyrics stay visible!) */}
      {!hideControls && (
      <div
        style={{
          position: 'absolute',
          top: 14,
          right: 20,
          zIndex: 10,
          display: 'inline-flex',
          alignItems: 'stretch',
          background: style.stripBg,
          border: style.stripBorder,
          boxShadow: style.stripShadow,
          borderRadius: style.stripRadius,
          pointerEvents: 'auto',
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

      {/* Scrollable Kinetic Typography Stage (unmasked for zero D3D11 compositor glitches) */}
      <div
        ref={scrollContainerRef}
        onWheel={handleUserScroll}
        onTouchMove={handleUserScroll}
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
        {isSynced ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 26,
              maxWidth: centered ? 860 : 820,
              margin: centered ? '0 auto' : undefined,
            }}
          >
            {/* Subtle Instrumental Intro Pulse */}
            {inInterlude && activeLineIdx < 0 && (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 10,
                  paddingLeft: style.borderAccentLeft ? 16 : 0,
                  fontFamily:
                    theme === 'tdr_y2k' || theme === 'nous_os'
                      ? 'var(--font-pixel-micro)'
                      : 'var(--font-editorial)',
                  fontStyle: theme === 'art_flood' ? 'italic' : 'normal',
                  fontSize: theme === 'tdr_y2k' || theme === 'nous_os' ? 11 : 17,
                  letterSpacing: '0.06em',
                  color: style.activeAccent,
                }}
              >
                <span
                  className="led-live"
                  style={{
                    width: 6,
                    height: 6,
                    background: style.activeAccent,
                    display: 'inline-block',
                  }}
                />
                <span>{theme === 'tdr_y2k' ? 'PRELUDE // SYNC' : '···'}</span>
              </div>
            )}

            {lyrics.lines.map((line, idx) => {
              const isActive = idx === activeLineIdx;
              const isPast = activeLineIdx >= 0 && idx < activeLineIdx;
              const dist = activeLineIdx >= 0 ? Math.abs(idx - activeLineIdx) : idx;
              const lineHasCjk = isMostlyCjk || CJK_REGEX.test(line.text);
              const lineHasSyllables =
                lyrics.hasWordSync &&
                Array.isArray(line.syllables) &&
                line.syllables.length > 0;
              const useWordSyllables = isActive && lineHasSyllables;

              // Distance-based smooth focal falloff (Apple Music / Folia Major style — zero CSS mask glitches)
              const opacity = isActive
                ? 1
                : activeLineIdx < 0
                  ? idx === 0
                    ? 0.72
                    : idx === 1
                      ? 0.54
                      : idx === 2
                        ? 0.36
                        : 0.20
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
                          : 0.30
                        : 0.18;

              // Single stable font size per line: zero glyph re-rasterization, zero line re-wrap, zero reflow!
              const fontSize = line.isBackground
                ? 20
                : lineHasCjk
                  ? 30
                  : theme === 'tdr_y2k' || theme === 'acid_riso' || theme === 'prismatic'
                    ? 32
                    : 36;

              const activeLineTextShadow = style.rgbSplit
                ? '-1.5px 0 0 rgba(0, 240, 255, 0.88), 1.5px 0 0 rgba(255, 46, 136, 0.88), 0 2px 12px rgba(6, 3, 16, 0.96)'
                : isBlockWorld && isActive && !useWordSyllables
                  ? 'none'
                  : '0 2px 10px rgba(6, 5, 14, 0.94), 0 1px 2px rgba(0, 0, 0, 0.96)';

              const lineMapKey = `${lyrics.trackId}:${idx}`;

              return (
                <React.Fragment key={`${lyrics.trackId}-${line.startMs}-${idx}`}>
                  <button
                    ref={(el) => {
                      if (el) {
                        lineMapRef.current.set(lineMapKey, el);
                      } else {
                        lineMapRef.current.delete(lineMapKey);
                      }
                    }}
                    type="button"
                    onClick={() => handleLineClick(line.startMs)}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 5,
                      textAlign: 'left',
                      width: '100%',
                      maxWidth: '92%',
                      padding: style.borderAccentLeft ? '6px 0 6px 18px' : '6px 0',
                      borderLeft: style.borderAccentLeft
                        ? isActive
                          ? `3px solid ${style.activeAccent}`
                          : '3px solid transparent'
                        : 'none',
                      opacity,
                      transform: isActive
                        ? 'translate3d(6px, 0, 0) scale(1.06)'
                        : 'translate3d(0, 0, 0) scale(1)',
                      transformOrigin: 'left center',
                      transition:
                        'opacity 220ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1), border-color 200ms ease',
                      cursor: 'pointer',
                      position: 'relative',
                    }}
                    title={`Seek to ${formatStampMs(line.startMs)}`}
                  >
                    {/* TE Deck / TDR active timestamp micro-annotation (out-of-flow so zero vertical shift) */}
                    {isActive && (theme === 'te_deck' || theme === 'tdr_y2k') && (
                      <span
                        style={{
                          position: 'absolute',
                          top: -10,
                          left: style.borderAccentLeft ? 18 : 0,
                          fontFamily:
                            theme === 'tdr_y2k' ? 'var(--font-pixel-micro)' : 'var(--font-mono)',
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

                    {/* Romanization Rail */}
                    {showRomanization && line.romanization && (
                      <span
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
                        }}
                      >
                        {line.romanization}
                      </span>
                    )}

                    {/* Primary Kinetic Lyric Line */}
                    <span
                      style={
                        {
                          display: isBlockWorld && !lineHasSyllables ? 'inline-block' : 'block',
                          fontFamily: lineHasCjk ? 'var(--font-body)' : resolvedLatinFont,
                          fontWeight: lineHasCjk ? 600 : resolvedWeight,
                          fontStyle: line.isBackground ? 'italic' : 'normal',
                          fontSize,
                          lineHeight: lineHasCjk ? 1.36 : 1.18,
                          letterSpacing: lineHasCjk ? '0.01em' : '-0.015em',
                          padding: isBlockWorld && !lineHasSyllables ? '2px 8px' : '0 0 2px 0',
                          background:
                            isBlockWorld && isActive && !useWordSyllables
                              ? (style.blockHighlightBg ?? undefined)
                              : undefined,
                          color:
                            isBlockWorld && isActive && !useWordSyllables
                              ? (style.blockHighlightInk ?? style.activeText)
                              : isActive
                                ? style.activeText
                                : isPast
                                  ? style.pastText
                                  : style.upcomingText,
                          boxShadow:
                            isActive && !useWordSyllables && style.activeUnderline
                              ? `inset 0 -2px 0 ${style.activeUnderline}`
                              : undefined,
                          textShadow: useWordSyllables ? 'none' : activeLineTextShadow,
                          wordBreak: 'break-word',
                          userSelect: 'text',
                          '--syl-lit': style.activeText,
                          '--syl-accent': style.activeAccent,
                          '--syl-glow': style.activeGlow,
                          '--syl-under': style.activeUnderline ?? 'transparent',
                        } as React.CSSProperties
                      }
                    >
                      {useWordSyllables && line.syllables ? (
                        line.syllables.map((syl, sIdx) => {
                          const sylMapKey = `${lyrics.trackId}:${idx}:${sIdx}`;
                          if (isBlockWorld) {
                            // High-impact acid-lime (tdr_y2k) or acid-yellow (acid_riso) active word block
                            return (
                              <span
                                key={`${lyrics.trackId}-${idx}-${syl.startMs}-${sIdx}`}
                                ref={(el) => {
                                  if (el) {
                                    activeSyllableMapRef.current.set(sylMapKey, el);
                                  } else {
                                    activeSyllableMapRef.current.delete(sylMapKey);
                                  }
                                }}
                                data-state="idle"
                                className={`synapse-word-block synapse-word-block--${theme}`}
                                style={{
                                  display: 'inline-block',
                                  whiteSpace: 'pre-wrap',
                                  transform: 'translate3d(0, var(--syl-lift, 0px), 0)',
                                }}
                              >
                                {syl.text}
                              </span>
                            );
                          }

                          return (
                            <span
                              key={`${lyrics.trackId}-${idx}-${syl.startMs}-${sIdx}`}
                              ref={(el) => {
                                if (el) {
                                  activeSyllableMapRef.current.set(sylMapKey, el);
                                } else {
                                  activeSyllableMapRef.current.delete(sylMapKey);
                                }
                              }}
                              data-state="idle"
                              className={`synapse-word-sweep synapse-word-sweep--${theme}`}
                              style={{
                                display: 'inline-block',
                                whiteSpace: 'pre-wrap',
                                paddingBottom: 2,
                                transform: 'translate3d(0, var(--syl-lift, 0px), 0)',
                              }}
                            >
                              {syl.text}
                            </span>
                          );
                        })
                      ) : (
                        line.text
                      )}
                    </span>

                    {/* Translation Line */}
                    {showTranslations && line.translation && (
                      <span
                        style={{
                          display: 'block',
                          fontFamily:
                            theme === 'tdr_y2k' || theme === 'te_deck'
                              ? 'var(--font-body)'
                              : 'var(--font-editorial)',
                          fontStyle:
                            theme === 'tdr_y2k' || theme === 'te_deck' ? 'normal' : 'italic',
                          fontSize: 17,
                          lineHeight: 1.38,
                          color: isActive ? style.translationActive : style.translationIdle,
                          marginTop: 2,
                          textShadow: '0 2px 10px rgba(6, 5, 14, 0.92)',
                          userSelect: 'text',
                        }}
                      >
                        {line.translation}
                      </span>
                    )}
                  </button>

                  {/* Interlude breath indicator between distant synced lines */}
                  {isActive && inInterlude && (
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        paddingLeft: style.borderAccentLeft ? 18 : 0,
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11,
                        letterSpacing: '0.1em',
                        color: style.activeAccent,
                      }}
                    >
                      <span
                        className="led-live"
                        style={{
                          width: 5,
                          height: 5,
                          background: style.activeAccent,
                          display: 'inline-block',
                        }}
                      />
                      <span>···</span>
                    </div>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        ) : (
          /* Clean Plain-Text Lyric Sheet Fallback */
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
        )}
      </div>

      {/* Per-world syllable DOM state styles (zero React re-renders per frame, zero D3D11 drop-shadow/background-clip bugs!) */}
      <style>{`
        .synapse-lyrics-scroll::-webkit-scrollbar {
          display: none;
        }
        .synapse-word-sweep {
          color: rgba(244, 241, 234, 0.38);
          text-shadow: 0 2px 8px rgba(6, 5, 14, 0.72);
          transition: color 90ms ease-out, text-shadow 110ms ease-out;
        }
        .synapse-word-sweep[data-state='singing'] {
          color: var(--syl-accent);
          text-shadow: 0 0 14px var(--syl-glow), 0 2px 10px rgba(6, 5, 14, 0.94);
        }
        .synapse-word-sweep[data-state='sung'] {
          color: var(--syl-lit);
          text-shadow: 0 2px 10px rgba(6, 5, 14, 0.94), 0 1px 2px rgba(0, 0, 0, 0.96);
        }
        .synapse-word-sweep--nous_os[data-state='singing'] {
          box-shadow: inset 0 -2px 0 #415FD6;
        }
        .synapse-word-sweep--te_deck[data-state='singing'] {
          box-shadow: inset 0 -2px 0 #00C4A7;
        }
        .synapse-word-sweep--prismatic[data-state='singing'],
        .synapse-word-sweep--prismatic[data-state='sung'] {
          text-shadow: -1.5px 0 0 rgba(0, 240, 255, 0.88), 1.5px 0 0 rgba(255, 46, 136, 0.88), 0 2px 12px rgba(6, 3, 16, 0.96);
        }
        .synapse-word-block {
          padding: 0 3px;
          margin: 0 1px;
          color: rgba(244, 241, 234, 0.40);
          text-shadow: 0 2px 8px rgba(6, 5, 14, 0.76);
          transition: background-color 70ms linear, color 70ms linear;
        }
        .synapse-word-block[data-state='sung'] {
          color: var(--syl-lit);
          text-shadow: 0 2px 10px rgba(6, 5, 14, 0.94), 0 1px 2px rgba(0, 0, 0, 0.96);
        }
        .synapse-word-block--tdr_y2k[data-state='singing'] {
          background-color: #CCFF00;
          color: #08090E;
          text-shadow: none;
        }
        .synapse-word-block--acid_riso[data-state='singing'] {
          background-color: #F5E628;
          color: #111014;
          text-shadow: none;
          box-shadow: 0 2px 0 #FF2A85;
        }
      `}</style>
    </div>
  );
};
