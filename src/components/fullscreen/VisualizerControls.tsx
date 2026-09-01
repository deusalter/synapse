import { usePresence } from '../../hooks/usePresence';
import React, { useMemo } from 'react';
import { RotateCcw, X, Radio, Type, Eye, EyeOff, Languages, AlignLeft, Maximize2, Minimize2 } from 'lucide-react';
import type { AlbumBackdropMode, AudioCaptureMode, DitherMode, ThemeId, VisualizerFamily } from '../../types/synapse';
import { VISUALIZER_PALETTE_LIST } from '../../visualizer/palettes';
import { useVisualizerStore } from '../../stores/visualizerStore';
import { useThemeStore } from '../../stores/themeStore';
import { usePlayerStore } from '../../stores/playerStore';
import { ditherField } from '../../services/ditherField';


const STUDIO_EXIT_MS = 150;
export type StageLayoutMode = 'world' | 'plaque';
export type LyricsFontMode = 'auto' | 'serif' | 'grotesk';

export interface VisualizerControlsProps {
  open: boolean;
  onClose: () => void;
  hasDisplayableLyrics: boolean;
  lyricsVisible: boolean;
  onToggleLyrics: () => void;
  stageLayoutMode?: StageLayoutMode;
  onSetStageLayoutMode?: (mode: StageLayoutMode) => void;
  lyricsFontMode?: LyricsFontMode;
  onSetLyricsFontMode?: (mode: LyricsFontMode) => void;
  isOsFullscreen?: boolean;
  onToggleOsFullscreen?: () => void;
}

export interface FamilyMeta {
  id: VisualizerFamily;
  index: string;
  hotkey: string;
  name: string;
  shortName: string;
  subtitle: string;
}

export const VISUALIZER_FAMILY_META: FamilyMeta[] = [
  {
    id: 'morphogenesis',
    index: '01',
    hotkey: '1',
    name: 'Morphogenesis',
    shortName: 'Morpho',
    subtitle: 'Gray-Scott reaction-diffusion',
  },
  {
    id: 'topography',
    index: '02',
    hotkey: '2',
    name: 'Topography',
    shortName: 'Topo',
    subtitle: 'Iso-elevation contours',
  },
  {
    id: 'synaptic_fluid',
    index: '03',
    hotkey: '3',
    name: 'Synaptic Fluid',
    shortName: 'Fluid',
    subtitle: 'Curl advection field',
  },
  {
    id: 'hyperbolic_lattice',
    index: '04',
    hotkey: '4',
    name: 'Hyperbolic Lattice',
    shortName: 'Lattice',
    subtitle: 'Raymarched space fold',
  },
  {
    id: 'cellular_strata',
    index: '05',
    hotkey: '5',
    name: 'Cellular Strata',
    shortName: 'Strata',
    subtitle: 'Feedback automaton',
  },
];

const DITHER_OPTIONS: Array<{ id: DitherMode; label: string }> = [
  { id: 'bayer8', label: 'Bayer 8×8' },
  { id: 'bluenoise', label: 'Blue Noise' },
  { id: 'atkinson', label: 'Atkinson' },
  { id: 'none', label: 'Smooth' },
];

const AUDIO_SOURCE_OPTIONS: Array<{ id: AudioCaptureMode; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'direct_pcm', label: 'Direct PCM' },
  { id: 'wasapi_process', label: 'App Audio' },
  { id: 'wasapi_system', label: 'System' },
];

function rgb01ToHex(rgb: [number, number, number]): string {
  const r = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
  const g = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
  const b = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function formatSignalLabel(raw: string | null | undefined): string {
  if (!raw) return 'Standby';
  const lower = raw.toLowerCase();
  if (lower.includes('preview') || lower.includes('simulation') || lower.includes('synth')) {
    return 'Preview DSP';
  }
  if (lower.includes('direct')) return 'Direct PCM';
  if (lower.includes('process')) return 'WASAPI App';
  if (lower.includes('system')) return 'WASAPI Sys';
  if (lower.includes('idle')) return 'Standby';
  return raw;
}

interface StudioPalette {
  title: string;
  bg: string;
  headerBg: string;
  cardBg: string;
  cardHoverBg: string;
  text: string;
  muted: string;
  accent: string;
  accentInk: string;
  secondary: string;
  border: string;
  borderStrong: string;
  trackBg: string;
  thumbBg: string;
  thumbBorder: string;
  shadow: string;
  radius: number;
  bottomOffset: number;
  rightOffset: number;
  maxHeight: string;
  isLight: boolean;
  pinstripeHeader: boolean;
  screwPips: boolean;
  chamfered: boolean;
  prismaticBorder: boolean;
  headerFont: string;
  osBevel: boolean;
}

function getStudioPalette(theme: ThemeId): StudioPalette {
  switch (theme) {
    case 'te_deck':
      return {
        title: 'SETTINGS',
        bg: '#E6E3DA',
        headerBg: '#DCD8CC',
        cardBg: '#EFECE4',
        cardHoverBg: '#DFDBD0',
        text: '#1C1B18',
        muted: '#5E5B52',
        accent: '#FF4F17',
        accentInk: '#121210',
        secondary: '#008F7A',
        border: 'rgba(28, 27, 24, 0.20)',
        borderStrong: '#8E8A7E',
        trackBg: 'rgba(28, 27, 24, 0.16)',
        thumbBg: '#1C1B18',
        thumbBorder: '#FF4F17',
        shadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.65), 0 8px 0 rgba(10, 10, 9, 0.50)',
        radius: 2,
        bottomOffset: 112,
        rightOffset: 20,
        maxHeight: 'calc(100vh - 160px)',
        isLight: true,
        pinstripeHeader: false,
        screwPips: true,
        chamfered: false,
        prismaticBorder: false,
        headerFont: 'var(--font-mono)',
        osBevel: false,
      };

    case 'art_flood':
      return {
        title: 'Settings',
        bg: '#141210',
        headerBg: '#1A1714',
        cardBg: '#1D1916',
        cardHoverBg: '#27221E',
        text: '#FAF5EC',
        muted: 'rgba(250, 245, 236, 0.56)',
        accent: '#D64C34',
        accentInk: '#FAF5EC',
        secondary: '#E8A23C',
        border: 'rgba(250, 245, 236, 0.14)',
        borderStrong: 'rgba(250, 245, 236, 0.24)',
        trackBg: 'rgba(250, 245, 236, 0.15)',
        thumbBg: '#FAF5EC',
        thumbBorder: '#D64C34',
        shadow: '0 8px 24px rgba(0, 0, 0, 0.55)',
        radius: 0,
        bottomOffset: 88,
        rightOffset: 20,
        maxHeight: 'calc(100vh - 138px)',
        isLight: false,
        pinstripeHeader: false,
        screwPips: false,
        chamfered: false,
        prismaticBorder: false,
        headerFont: 'var(--font-editorial)',
        osBevel: false,
      };

    case 'tdr_y2k':
      return {
        title: 'SETTINGS',
        bg: '#08090E',
        headerBg: '#0E111B',
        cardBg: '#101420',
        cardHoverBg: '#181E30',
        text: '#EDF7FF',
        muted: 'rgba(164, 206, 226, 0.68)',
        accent: '#CCFF00',
        accentInk: '#08090E',
        secondary: '#00E5FF',
        border: 'rgba(0, 229, 255, 0.28)',
        borderStrong: '#00E5FF',
        trackBg: 'rgba(0, 229, 255, 0.18)',
        thumbBg: '#CCFF00',
        thumbBorder: '#08090E',
        shadow: 'none',
        radius: 0,
        bottomOffset: 20,
        rightOffset: 20,
        maxHeight: 'calc(100vh - 70px)',
        isLight: false,
        pinstripeHeader: false,
        screwPips: false,
        chamfered: true,
        prismaticBorder: false,
        headerFont: 'var(--font-pixel-micro)',
        osBevel: false,
      };

    case 'acid_riso':
      return {
        title: 'SETTINGS',
        bg: '#111014',
        headerBg: '#18161E',
        cardBg: '#1B1921',
        cardHoverBg: '#25222D',
        text: '#F7F4EC',
        muted: 'rgba(247, 244, 236, 0.62)',
        accent: '#FF2A85',
        accentInk: '#111014',
        secondary: '#F5E628',
        border: 'rgba(245, 230, 40, 0.30)',
        borderStrong: '#F5E628',
        trackBg: 'rgba(247, 244, 236, 0.16)',
        thumbBg: '#F5E628',
        thumbBorder: '#111014',
        shadow: '4px 4px 0 #FF2A85',
        radius: 0,
        bottomOffset: 94,
        rightOffset: 18,
        maxHeight: 'calc(100vh - 144px)',
        isLight: false,
        pinstripeHeader: false,
        screwPips: false,
        chamfered: false,
        prismaticBorder: false,
        headerFont: 'var(--font-display)',
        osBevel: false,
      };

    case 'prismatic':
      return {
        title: 'SETTINGS',
        bg: 'rgba(10, 6, 22, 0.94)',
        headerBg: 'rgba(18, 11, 38, 0.96)',
        cardBg: 'rgba(22, 14, 44, 0.92)',
        cardHoverBg: 'rgba(34, 22, 64, 0.95)',
        text: '#FAF7FF',
        muted: 'rgba(216, 206, 244, 0.68)',
        accent: '#FF2E88',
        accentInk: '#FAF7FF',
        secondary: '#00F0FF',
        border: 'rgba(0, 240, 255, 0.28)',
        borderStrong: '#00F0FF',
        trackBg: 'rgba(255, 255, 255, 0.14)',
        thumbBg: '#00F0FF',
        thumbBorder: '#FF2E88',
        shadow: '3px 3px 0 rgba(255, 46, 136, 0.65)',
        radius: 0,
        bottomOffset: 94,
        rightOffset: 18,
        maxHeight: 'calc(100vh - 144px)',
        isLight: false,
        pinstripeHeader: false,
        screwPips: false,
        chamfered: false,
        prismaticBorder: true,
        headerFont: 'var(--font-mono)',
        osBevel: false,
      };

    case 'nous_os':
    default:
      return {
        title: 'SETTINGS',
        bg: '#151428',
        headerBg: '#1E1C3A',
        cardBg: '#1A1832',
        cardHoverBg: '#252246',
        text: '#F4F1EA',
        muted: 'rgba(244, 241, 234, 0.62)',
        accent: '#F2B84B',
        accentInk: '#121122',
        secondary: '#415FD6',
        border: 'rgba(244, 241, 234, 0.20)',
        borderStrong: 'rgba(244, 241, 234, 0.34)',
        trackBg: '#282548',
        thumbBg: '#F4F1EA',
        thumbBorder: '#F2B84B',
        shadow:
          'inset 1px 1px 0 rgba(244, 241, 234, 0.12), inset -1px -1px 0 rgba(0, 0, 0, 0.65), 4px 4px 0 rgba(5, 4, 12, 0.78)',
        radius: 0,
        bottomOffset: 20,
        rightOffset: 20,
        maxHeight: 'calc(100vh - 68px)',
        isLight: false,
        pinstripeHeader: true,
        screwPips: false,
        chamfered: false,
        prismaticBorder: false,
        headerFont: 'var(--font-pixel-micro)',
        osBevel: true,
      };
  }
}

export const VisualizerControls: React.FC<VisualizerControlsProps> = ({
  isOsFullscreen,
  onToggleOsFullscreen,
  open,
  onClose,
  hasDisplayableLyrics,
  lyricsVisible,
  onToggleLyrics,
  stageLayoutMode = 'world',
  onSetStageLayoutMode,
  lyricsFontMode = 'auto',
  onSetLyricsFontMode,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const reduceMotion = sensoryLevel === 'hyperfocus' || ditherField.isReducedMotion();
  const presence = usePresence(open, STUDIO_EXIT_MS);
  const albumBackdrop = usePlayerStore((s) => s.settings?.albumBackdrop ?? 'subtle');
  const st = useMemo(() => getStudioPalette(theme), [theme]);

  const family = useVisualizerStore((s) => s.family);
  const palette = useVisualizerStore((s) => s.palette);
  const pixelScale = useVisualizerStore((s) => s.pixelScale);
  const ditherMode = useVisualizerStore((s) => s.ditherMode);
  const motionIntensity = useVisualizerStore((s) => s.motionIntensity);
  const visualDensity = useVisualizerStore((s) => s.visualDensity);
  const chromaticOffset = useVisualizerStore((s) => s.chromaticOffset);
  const audioCaptureMode = useVisualizerStore((s) => s.audioCaptureMode);
  const showTranslations = useVisualizerStore((s) => s.showTranslations);
  const showRomanization = useVisualizerStore((s) => s.showRomanization);
  const hudVisible = useVisualizerStore((s) => s.hudVisible);

  const setFamily = useVisualizerStore((s) => s.setFamily);
  const setPalette = useVisualizerStore((s) => s.setPalette);
  const setPixelScale = useVisualizerStore((s) => s.setPixelScale);
  const setDitherMode = useVisualizerStore((s) => s.setDitherMode);
  const setMotionIntensity = useVisualizerStore((s) => s.setMotionIntensity);
  const setVisualDensity = useVisualizerStore((s) => s.setVisualDensity);
  const setChromaticOffset = useVisualizerStore((s) => s.setChromaticOffset);
  const setAudioCaptureMode = useVisualizerStore((s) => s.setAudioCaptureMode);
  const setShowTranslations = useVisualizerStore((s) => s.setShowTranslations);
  const setShowRomanization = useVisualizerStore((s) => s.setShowRomanization);
  const toggleHud = useVisualizerStore((s) => s.toggleHud);
  const resetDefaults = useVisualizerStore((s) => s.resetDefaults);

  const activeAlbumPalette5 = useThemeStore((s) => s.activeAlbumPalette5);
  const audioCaptureActive = usePlayerStore((s) => s.audioCaptureActive);
  const autoOpenVisualizer = usePlayerStore((s) => s.settings?.autoOpenVisualizer ?? true);
  const updateSettings = usePlayerStore((s) => s.updateSettings);

  const liveAlbumHexStops: [string, string, string, string, string] | null =
    activeAlbumPalette5.length >= 5
      ? [
          rgb01ToHex(activeAlbumPalette5[0]),
          rgb01ToHex(activeAlbumPalette5[1]),
          rgb01ToHex(activeAlbumPalette5[2]),
          rgb01ToHex(activeAlbumPalette5[3]),
          rgb01ToHex(activeAlbumPalette5[4]),
        ]
      : null;

  if (!presence.mounted) return null;
  const closing = presence.closing;

  const sectionHeaderStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    fontFamily:
      theme === 'nous_os' || theme === 'tdr_y2k'
        ? 'var(--font-pixel-micro)'
        : theme === 'te_deck'
          ? 'var(--font-mono)'
          : 'var(--font-display)',
    fontSize: theme === 'nous_os' || theme === 'tdr_y2k' ? 9.5 : 10.5,
    fontWeight: 700,
    letterSpacing: '0.07em',
    textTransform: 'uppercase',
    color: st.muted,
  };

  const keyHintStyle: React.CSSProperties = {
    fontFamily: 'var(--font-mono)',
    fontSize: 9.5,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: st.muted,
    padding: '1px 5px',
    border: `1px solid ${st.border}`,
    background: st.cardBg,
    borderRadius: st.radius,
  };

  const containerBorderStyles: React.CSSProperties = st.osBevel
    ? {
        borderTop: '1px solid rgba(244, 241, 234, 0.34)',
        borderLeft: '1px solid rgba(244, 241, 234, 0.34)',
        borderRight: '1px solid #07060F',
        borderBottom: '1px solid #07060F',
      }
    : st.prismaticBorder
      ? {
          border: '2px solid transparent',
          borderImage: 'linear-gradient(135deg, #00F0FF 0%, #9B5CFF 50%, #FF2E88 100%) 1',
        }
      : {
          border: theme === 'acid_riso' ? `2px solid ${st.borderStrong}` : `1px solid ${st.borderStrong}`,
        };

  return (
    <aside
      aria-label={st.title}
      className="synapse-studio-drawer"
      style={{
        position: 'fixed',
        right: st.rightOffset,
        bottom: st.bottomOffset,
        width: 320,
        maxHeight: st.maxHeight,
        zIndex: 240,
        background: st.bg,
        color: st.text,
        borderRadius: st.radius,
        boxShadow: st.shadow,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        pointerEvents: closing ? 'none' : undefined,
        animation: reduceMotion
          ? undefined
          : closing
            ? `synapse-studio-drawer-out ${STUDIO_EXIT_MS}ms cubic-bezier(0.4, 0, 1, 1) both`
            : 'synapse-studio-drawer-in 180ms cubic-bezier(0.22, 1, 0.36, 1) both',
        clipPath: st.chamfered
          ? 'polygon(12px 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%, 0 12px)'
          : undefined,
        ...containerBorderStyles,
      }}
    >
      {/* Window Titlebar / Header */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: st.pinstripeHeader ? '4px 8px' : '9px 12px',
          minHeight: st.pinstripeHeader ? 26 : 36,
          backgroundColor: st.headerBg,
          backgroundImage: st.pinstripeHeader
            ? 'repeating-linear-gradient(0deg, rgba(244, 241, 234, 0.13) 0 1px, transparent 1px 3px)'
            : undefined,
          borderBottom: `1px solid ${st.borderStrong}`,
          flexShrink: 0,
        }}
      >
        {/* Corner screw pips for TE Deck PATCH module */}
        {st.screwPips && (
          <>
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: 4,
                left: 4,
                width: 4,
                height: 4,
                border: '1px solid #8E8A7E',
                background: '#C8C3B6',
              }}
            />
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: 4,
                right: 4,
                width: 4,
                height: 4,
                border: '1px solid #8E8A7E',
                background: '#C8C3B6',
              }}
            />
          </>
        )}

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: st.pinstripeHeader ? '1px 6px' : st.screwPips ? '0 8px' : 0,
            background: st.pinstripeHeader ? st.headerBg : 'transparent',
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              background: st.accent,
              display: 'inline-block',
              flexShrink: 0,
            }}
          />
          <h2
            style={{
              fontFamily: st.headerFont,
              fontSize:
                theme === 'art_flood'
                  ? 17
                  : theme === 'nous_os' || theme === 'tdr_y2k'
                    ? 10.5
                    : 12,
              fontWeight: theme === 'art_flood' ? 400 : 700,
              fontStyle: theme === 'art_flood' ? 'italic' : 'normal',
              letterSpacing: theme === 'art_flood' ? '0.01em' : '0.08em',
              color: st.text,
              lineHeight: 1,
            }}
          >
            {st.title}
          </h2>
          <span style={{ ...keyHintStyle, fontSize: 9 }}>C</span>
        </div>

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            paddingLeft: st.pinstripeHeader ? 4 : 0,
            background: st.pinstripeHeader ? st.headerBg : 'transparent',
          }}
        >
          <button
            type="button"
            onClick={resetDefaults}
            title="Reset shader parameters"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 20,
              padding: '0 7px',
              border: `1px solid ${st.border}`,
              background: st.cardBg,
              color: st.text,
              fontFamily: 'var(--font-mono)',
              fontSize: 9.5,
              fontWeight: 600,
              borderRadius: st.radius,
              cursor: 'pointer',
            }}
          >
            <RotateCcw size={10} />
            <span>RST</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            style={{
              width: 20,
              height: 20,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: `1px solid ${st.border}`,
              background: st.cardBg,
              color: st.text,
              borderRadius: st.radius,
              cursor: 'pointer',
            }}
          >
            <X size={11} />
          </button>
        </div>
      </div>

      {/* Scrollable Inspector Body */}
      <div
        className="synapse-studio-scroll"
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: '12px 12px 16px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {/* SHADER FAMILIES (1-5) */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={sectionHeaderStyle}>
            <span>Shader</span>
            <span style={keyHintStyle}>1–5</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4 }}>
            {VISUALIZER_FAMILY_META.map((item) => {
              const active = family === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFamily(item.id)}
                  title={`[${item.hotkey}] ${item.name} — ${item.subtitle}`}
                  style={{
                    padding: '6px 2px',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 2,
                    border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                    background: active ? st.accent : st.cardBg,
                    color: active ? st.accentInk : st.text,
                    borderRadius: st.radius,
                    cursor: 'pointer',
                    transition: 'background 100ms ease, color 100ms ease',
                  }}
                >
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 9.5,
                      fontWeight: 700,
                      opacity: active ? 1 : 0.62,
                    }}
                  >
                    {item.hotkey}
                  </span>
                  <span
                    style={{
                      fontFamily:
                        theme === 'nous_os' || theme === 'tdr_y2k'
                          ? 'var(--font-pixel-micro)'
                          : 'var(--font-mono)',
                      fontSize: 8.5,
                      fontWeight: active ? 700 : 500,
                      letterSpacing: '-0.02em',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.shortName}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* PALETTE SWATCHES */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={sectionHeaderStyle}>
            <span>Palette</span>
            <span style={keyHintStyle}>P</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {VISUALIZER_PALETTE_LIST.map((pal) => {
              const active = palette === pal.id;
              const stops =
                pal.id === 'album_auto' && liveAlbumHexStops ? liveAlbumHexStops : pal.hexStops;
              const displayName = pal.id === 'album_auto' ? 'Album Auto' : pal.name;
              return (
                <button
                  key={pal.id}
                  type="button"
                  onClick={() => setPalette(pal.id)}
                  title={pal.description}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '5px 8px',
                    border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                    background: active ? st.accent : st.cardBg,
                    color: active ? st.accentInk : st.text,
                    borderRadius: st.radius,
                    cursor: 'pointer',
                    transition: 'background 100ms ease, color 100ms ease',
                  }}
                >
                  <span
                    style={{
                      fontFamily: 'var(--font-body)',
                      fontSize: 11.5,
                      fontWeight: active ? 700 : 500,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {displayName}
                  </span>
                  <div
                    style={{
                      display: 'flex',
                      border: active
                        ? `1px solid ${st.accentInk}`
                        : `1px solid ${st.borderStrong}`,
                      flexShrink: 0,
                    }}
                  >
                    {stops.map((hex, i) => (
                      <span
                        key={i}
                        style={{
                          width: 13,
                          height: 11,
                          background: hex,
                          display: 'block',
                        }}
                      />
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* DITHER MODE */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={sectionHeaderStyle}>
            <span>Dither Mode</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            {DITHER_OPTIONS.map((opt) => {
              const active = ditherMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDitherMode(opt.id)}
                  style={{
                    padding: '6px 7px',
                    border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                    background: active ? st.accent : st.cardBg,
                    color: active ? st.accentInk : st.text,
                    fontFamily: 'var(--font-mono)',
                    fontSize: 10.5,
                    fontWeight: active ? 700 : 500,
                    borderRadius: st.radius,
                    cursor: 'pointer',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* SHADER PARAMETERS */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={sectionHeaderStyle}>
            <span>Parameters</span>
          </div>

          <LabFader
            label="Pixel Size"
            readout={`${pixelScale}×`}
            min={1}
            max={6}
            step={1}
            value={pixelScale}
            onChange={setPixelScale}
            st={st}
          />
          <LabFader
            label="Motion"
            readout={`${motionIntensity.toFixed(2)}×`}
            min={0.2}
            max={2.0}
            step={0.05}
            value={motionIntensity}
            onChange={setMotionIntensity}
            st={st}
          />
          <LabFader
            label="Density"
            readout={`${visualDensity.toFixed(2)}×`}
            min={0.3}
            max={1.8}
            step={0.05}
            value={visualDensity}
            onChange={setVisualDensity}
            st={st}
          />
          <LabFader
            label="Chromatic Offset"
            readout={chromaticOffset.toFixed(2)}
            min={0.0}
            max={2.0}
            step={0.05}
            value={chromaticOffset}
            onChange={setChromaticOffset}
            st={st}
          />
        </section>

        {/* AUDIO SOURCE */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={sectionHeaderStyle}>
            <span>Audio Source</span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontFamily: 'var(--font-mono)',
                fontSize: 9.5,
                color: st.secondary,
                fontWeight: 600,
              }}
            >
              <Radio size={10} />
              {formatSignalLabel(audioCaptureActive)}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            {AUDIO_SOURCE_OPTIONS.map((opt) => {
              const active = audioCaptureMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => void setAudioCaptureMode(opt.id)}
                  style={{
                    padding: '6px 7px',
                    border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                    background: active ? st.accent : st.cardBg,
                    color: active ? st.accentInk : st.text,
                    fontFamily: 'var(--font-mono)',
                    fontSize: 10,
                    fontWeight: active ? 700 : 500,
                    borderRadius: st.radius,
                    cursor: 'pointer',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* STAGE TOGGLES */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ ...sectionHeaderStyle, marginBottom: 2 }}>
            <span>Stage</span>
          </div>

          {onSetStageLayoutMode && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontFamily: 'var(--font-body)', fontSize: 11, color: st.muted }}>
                Player Deck
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                {(
                  [
                    { id: 'world', label: 'World Native' },
                    { id: 'plaque', label: 'Matte Plaque' },
                  ] as Array<{ id: StageLayoutMode; label: string }>
                ).map((opt) => {
                  const active = stageLayoutMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onSetStageLayoutMode(opt.id)}
                      style={{
                        padding: '6px 7px',
                        border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                        background: active ? st.accent : st.cardBg,
                        color: active ? st.accentInk : st.text,
                        fontFamily: 'var(--font-mono)',
                        fontSize: 10,
                        fontWeight: active ? 700 : 500,
                        borderRadius: st.radius,
                        cursor: 'pointer',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ fontFamily: 'var(--font-body)', fontSize: 11, color: st.muted }}>
              Album Backdrop
            </span>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4 }}>
              {(
                [
                  { id: 'off', label: 'Off' },
                  { id: 'subtle', label: 'Subtle' },
                  { id: 'full', label: 'Full' },
                ] as Array<{ id: AlbumBackdropMode; label: string }>
              ).map((opt) => {
                const active = albumBackdrop === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-stage-backdrop={opt.id}
                    onClick={() => void updateSettings({ albumBackdrop: opt.id })}
                    style={{
                      padding: '5px 6px',
                      border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                      background: active ? st.accent : st.cardBg,
                      color: active ? st.accentInk : st.text,
                      fontFamily: 'var(--font-mono)',
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      borderRadius: st.radius,
                      cursor: 'pointer',
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {onSetLyricsFontMode && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontFamily: 'var(--font-body)', fontSize: 11, color: st.muted }}>
                Lyrics Type
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4 }}>
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'serif', label: 'Serif' },
                    { id: 'grotesk', label: 'Grotesk' },
                  ] as Array<{ id: LyricsFontMode; label: string }>
                ).map((opt) => {
                  const active = lyricsFontMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onSetLyricsFontMode(opt.id)}
                      style={{
                        padding: '5px 6px',
                        border: active ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
                        background: active ? st.accent : st.cardBg,
                        color: active ? st.accentInk : st.text,
                        fontFamily:
                          opt.id === 'serif'
                            ? 'var(--font-editorial)'
                            : opt.id === 'grotesk'
                              ? 'var(--font-display)'
                              : 'var(--font-mono)',
                        fontSize: opt.id === 'serif' ? 13 : 10,
                        fontWeight: active ? 700 : 500,
                        borderRadius: st.radius,
                        cursor: 'pointer',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <StudioToggleRow
            icon={<AlignLeft size={12} />}
            label="Lyrics"
            shortcut={hasDisplayableLyrics ? 'L' : undefined}
            active={hasDisplayableLyrics && lyricsVisible}
            disabled={!hasDisplayableLyrics}
            onClick={onToggleLyrics}
            st={st}
          />
          <StudioToggleRow
            icon={<Languages size={12} />}
            label="Translations"
            shortcut="T"
            active={showTranslations}
            onClick={() => setShowTranslations(!showTranslations)}
            st={st}
          />
          <StudioToggleRow
            icon={<Type size={12} />}
            label="Romanization"
            shortcut="R"
            active={showRomanization}
            onClick={() => setShowRomanization(!showRomanization)}
            st={st}
          />
          <StudioToggleRow
            icon={hudVisible ? <Eye size={12} /> : <EyeOff size={12} />}
            label="HUD Controls"
            shortcut="H"
            active={hudVisible}
            onClick={toggleHud}
            st={st}
          />
          {onToggleOsFullscreen && (
            <StudioToggleRow
              icon={isOsFullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              label="Fullscreen"
              shortcut="F11"
              active={Boolean(isOsFullscreen)}
              onClick={onToggleOsFullscreen}
              st={st}
            />
          )}
          <StudioToggleRow
            icon={<Radio size={12} />}
            label="Auto-open on play"
            active={autoOpenVisualizer}
            onClick={() => void updateSettings({ autoOpenVisualizer: !autoOpenVisualizer })}
            st={st}
          />
        </section>
      </div>

      {/* World-adapted range fader styles */}
      <style>{`
        @keyframes synapse-studio-drawer-out {
          from {
            opacity: 1;
            transform: translate3d(0, 0, 0);
          }
          to {
            opacity: 0;
            transform: translate3d(10px, 6px, 0);
          }
        }
        @keyframes synapse-studio-drawer-in {
          from {
            opacity: 0;
            transform: translate3d(10px, 6px, 0);
          }
          to {
            opacity: 1;
            transform: translate3d(0, 0, 0);
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .synapse-studio-drawer {
            animation: none !important;
          }
        }
        .synapse-studio-scroll::-webkit-scrollbar {
          width: 6px;
        }
        .synapse-studio-scroll::-webkit-scrollbar-thumb {
          background: ${st.borderStrong};
        }
        input[type='range'].synapse-lab-fader::-webkit-slider-runnable-track {
          height: 5px;
          background: linear-gradient(
            90deg,
            ${st.accent} 0%,
            ${st.accent} var(--fader-pct, 0%),
            ${st.trackBg} var(--fader-pct, 0%),
            ${st.trackBg} 100%
          );
          border: none;
        }
        input[type='range'].synapse-lab-fader::-webkit-slider-thumb {
          -webkit-appearance: none;
          width: 10px;
          height: 14px;
          margin-top: -4.5px;
          background: ${st.thumbBg};
          border: 1.5px solid ${st.thumbBorder};
          border-radius: ${st.radius}px;
        }
      `}</style>
    </aside>
  );
};

interface LabFaderProps {
  label: string;
  readout: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
  st: StudioPalette;
}

const LabFader: React.FC<LabFaderProps> = ({
  label,
  readout,
  min,
  max,
  step,
  value,
  onChange,
  st,
}) => {
  const pct = max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0;

  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 11.5,
        }}
      >
        <span style={{ fontFamily: 'var(--font-body)', color: st.text }}>{label}</span>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 10.5,
            color: st.isLight ? st.accent : st.secondary,
            fontWeight: 700,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {readout}
        </span>
      </div>
      <div
        style={{
          position: 'relative',
          height: 18,
          display: 'flex',
          alignItems: 'center',
        }}
      >
        {[25, 50, 75].map((tick) => (
          <span
            key={tick}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: `${tick}%`,
              top: 3,
              width: 1,
              height: 11,
              background: st.border,
              pointerEvents: 'none',
            }}
          />
        ))}
        <input
          type="range"
          className="synapse-fader synapse-lab-fader"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          style={
            {
              position: 'relative',
              zIndex: 1,
              width: '100%',
              background: 'transparent',
              cursor: 'pointer',
              '--fader-pct': `${pct}%`,
            } as React.CSSProperties
          }
        />
      </div>
    </label>
  );
};

interface StudioToggleRowProps {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  st: StudioPalette;
}

const StudioToggleRow: React.FC<StudioToggleRowProps> = ({
  icon,
  label,
  shortcut,
  active,
  disabled = false,
  onClick,
  st,
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '6px 9px',
      border: active && !disabled ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
      background: st.cardBg,
      color: disabled ? st.muted : st.text,
      borderRadius: st.radius,
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
    }}
  >
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 7,
        fontFamily: 'var(--font-body)',
        fontSize: 11.5,
        fontWeight: 500,
      }}
    >
      <span style={{ display: 'inline-flex', opacity: active && !disabled ? 1 : 0.7 }}>{icon}</span>
      <span>{label}</span>
      {shortcut && (
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 9,
            color: st.muted,
          }}
        >
          [{shortcut}]
        </span>
      )}
    </span>
    <span
      style={{
        fontFamily: 'var(--font-mono)',
        fontSize: 9.5,
        fontWeight: 700,
        letterSpacing: '0.06em',
        textTransform: 'uppercase',
        padding: '1px 6px',
        border: active && !disabled ? `1px solid ${st.accent}` : `1px solid ${st.border}`,
        background: active && !disabled ? st.accent : 'transparent',
        color: active && !disabled ? st.accentInk : st.muted,
        borderRadius: st.radius,
      }}
    >
      {active && !disabled ? 'ON' : 'OFF'}
    </span>
  </button>
);
