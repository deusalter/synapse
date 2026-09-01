import { usePresence } from '../../hooks/usePresence';
import { beginWindowDrag, isWindowDragTarget } from '../../services/windowDrag';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  Repeat1,
  Heart,
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  X,
  EyeOff,
  AlignLeft,
  ListMusic,
} from 'lucide-react';
import type { RepeatMode, ThemeId, VisualizerFamily, VisualizerPalette } from '../../types/synapse';
import { SynapseVisualizerEngine } from '../../visualizer/Engine';
import { VISUALIZER_PALETTES, type FiveStopPalette } from '../../visualizer/palettes';
import { bridge } from '../../services/bridge';
import { audioStreamBridge } from '../../services/audioStream';
import { ditherField } from '../../services/ditherField';
import { useVisualizerStore, VISUALIZER_FAMILIES } from '../../stores/visualizerStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { AddToPlaylistButton } from '../views/_shared';
import { LyricsOverlay, getLyricsVeilBackground, type LyricsVeilLayout } from './LyricsOverlay';
import { formatSeekTime, hideSeekHover, showSeekHover, wheelSeek } from '../chrome/SeekAssist';
import {
  VisualizerControls,
  VISUALIZER_FAMILY_META,
  type LyricsFontMode,
  type StageLayoutMode,
} from './VisualizerControls';

// Top band of the stage that moves the window (drag) or leaves OS fullscreen (double-click).
const STAGE_DRAG_BAND_PX = 56;
const HUD_IDLE_MS = 4500;
const CURSOR_IDLE_MS = 2200;
const STUDIO_INSPECTOR_CLEARANCE = 348;
const VOLUME_STEPS = 8;
const STAGE_LYRICS_PREF_KEY = 'synapse_stage_lyrics_pref';
const STAGE_LAYOUT_PREF_KEY = 'synapse_stage_layout_mode';
const STAGE_FONT_PREF_KEY = 'synapse_stage_lyrics_font';
let persistedLyricsPref: boolean | null = null;

function readStageLayoutPref(): StageLayoutMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STAGE_LAYOUT_PREF_KEY) : null;
    if (raw === 'plaque' || raw === 'world') return raw;
  } catch {
    // ignore
  }
  return 'plaque';
}

function readLyricsFontPref(): LyricsFontMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STAGE_FONT_PREF_KEY) : null;
    if (raw === 'serif' || raw === 'grotesk' || raw === 'auto') return raw;
  } catch {
    // ignore
  }
  return 'auto';
}

function readPersistedLyricsPref(): boolean {
  if (persistedLyricsPref !== null) return persistedLyricsPref;
  try {
    const raw =
      typeof sessionStorage !== 'undefined'
        ? sessionStorage.getItem(STAGE_LYRICS_PREF_KEY)
        : null;
    if (raw === '0') {
      persistedLyricsPref = false;
      return false;
    }
    if (raw === '1') {
      persistedLyricsPref = true;
      return true;
    }
  } catch {
    // ignore storage access issues
  }
  persistedLyricsPref = true;
  return true;
}

function writePersistedLyricsPref(value: boolean): void {
  persistedLyricsPref = value;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(STAGE_LYRICS_PREF_KEY, value ? '1' : '0');
    }
  } catch {
    // ignore storage access issues
  }
}

interface TelemetryHudData {
  fps: number;
  bpm: number;
  energy: number;
  captureMode: string;
  isReceivingFrames: boolean;
}

function formatTimeMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatCaptureBadge(raw: string | null | undefined): string {
  if (!raw) return 'Standby';
  const lower = raw.toLowerCase();
  if (lower.includes('direct')) return 'Direct PCM';
  if (lower.includes('process') || lower.includes('system') || lower.includes('wasapi')) {
    return 'WASAPI';
  }
  if (lower.includes('webaudio') || lower.includes('analyser')) return 'WebAudio';
  if (lower.includes('preview') || lower.includes('simulation') || lower.includes('synth')) {
    return 'Direct PCM';
  }
  if (lower.includes('idle')) return 'Standby';
  return raw;
}

function isEditableTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  if (target.tagName === 'INPUT') {
    const type = (target as HTMLInputElement).type.toLowerCase();
    return (
      type === 'text' ||
      type === 'search' ||
      type === 'email' ||
      type === 'password' ||
      type === 'url' ||
      type === 'tel' ||
      type === 'number'
    );
  }
  return false;
}

const STAGE_EXIT_MS = 340;
const LYRICS_EXIT_MS = 260;
const LYRICS_DIP_MS = 150;

export const FullscreenStage: React.FC = () => {
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  // Stay mounted briefly after close so the stage can fade out instead of vanishing
  const [lingering, setLingering] = useState<boolean>(false);
  const wasOpenRef = useRef<boolean>(fullscreenOpen);

  useEffect(() => {
    if (fullscreenOpen) {
      wasOpenRef.current = true;
      setLingering(false);
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const instant =
      useThemeStore.getState().sensoryLevel === 'hyperfocus' || ditherField.isReducedMotion();
    if (instant) return;
    setLingering(true);
    const timer = setTimeout(() => setLingering(false), STAGE_EXIT_MS);
    return () => clearTimeout(timer);
  }, [fullscreenOpen]);

  if (!fullscreenOpen && !lingering) return null;
  return <FullscreenStageActive closing={!fullscreenOpen} />;
};

const FullscreenStageActive: React.FC<{ closing: boolean }> = ({ closing }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<SynapseVisualizerEngine | null>(null);
  const latestFrameRef = useRef<Float32Array | null>(null);
  const [visualReady, setVisualReady] = useState<boolean>(false);
  const closingRef = useRef<boolean>(closing);
  closingRef.current = closing;

  // Store selectors
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const activeAlbumPalette5 = useThemeStore((s) => s.activeAlbumPalette5);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const reduceMotion = sensoryLevel === 'hyperfocus' || ditherField.isReducedMotion();

  const setFullscreen = useNavigationStore((s) => s.setFullscreen);

  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const favoriteTrackIds = usePlayerStore((s) => s.favoriteTrackIds);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const audioCaptureActive = usePlayerStore((s) => s.audioCaptureActive);

  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const next = usePlayerStore((s) => s.next);
  const prev = usePlayerStore((s) => s.prev);
  const seek = usePlayerStore((s) => s.seek);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);
  const toggleFavoriteTrack = usePlayerStore((s) => s.toggleFavoriteTrack);

  const family = useVisualizerStore((s) => s.family);
  const palette = useVisualizerStore((s) => s.palette);
  const pixelScale = useVisualizerStore((s) => s.pixelScale);
  const ditherMode = useVisualizerStore((s) => s.ditherMode);
  const motionIntensity = useVisualizerStore((s) => s.motionIntensity);
  const visualDensity = useVisualizerStore((s) => s.visualDensity);
  const chromaticOffset = useVisualizerStore((s) => s.chromaticOffset);
  const showTranslations = useVisualizerStore((s) => s.showTranslations);
  const showRomanization = useVisualizerStore((s) => s.showRomanization);
  const controlsOpen = useVisualizerStore((s) => s.controlsOpen);
  const hudVisible = useVisualizerStore((s) => s.hudVisible);

  const setFamily = useVisualizerStore((s) => s.setFamily);
  const cycleFamily = useVisualizerStore((s) => s.cycleFamily);
  const cyclePalette = useVisualizerStore((s) => s.cyclePalette);
  const setShowTranslations = useVisualizerStore((s) => s.setShowTranslations);
  const setShowRomanization = useVisualizerStore((s) => s.setShowRomanization);
  const toggleControls = useVisualizerStore((s) => s.toggleControls);
  const setControlsOpen = useVisualizerStore((s) => s.setControlsOpen);
  const setHudVisible = useVisualizerStore((s) => s.setHudVisible);

  // Real OS borderless fullscreen state
  const [isOsFullscreen, setIsOsFullscreen] = useState<boolean>(false);

  useEffect(() => {
    let mounted = true;
    const syncFs = () => {
      void bridge.windowIsFullscreen().then((val) => {
        if (mounted) setIsOsFullscreen(val);
      });
    };
    syncFs();
    window.addEventListener('resize', syncFs);
    return () => {
      mounted = false;
      window.removeEventListener('resize', syncFs);
    };
  }, []);

  const handleToggleOsFullscreen = useCallback(() => {
    void bridge.windowToggleFullscreen().then((nextVal) => {
      setIsOsFullscreen(nextVal);
    });
  }, []);

  // Strict track-ID guard: NEVER render stale lyrics from a previous song!
  const matchedLyrics =
    lyrics && currentTrack && lyrics.trackId === currentTrack.id ? lyrics : null;

  // Adaptive lyrics state: instrumental / lyrics-less tracks show ZERO empty lyrics UI
  const hasDisplayableLyrics = Boolean(
    matchedLyrics &&
      !matchedLyrics.isInstrumental &&
      (matchedLyrics.lines.length > 0 || Boolean(matchedLyrics.plainText?.trim()))
  );

  const [lyricsVisible, setLyricsVisible] = useState<boolean>(() => readPersistedLyricsPref());
  const [stageLayoutMode, setStageLayoutModeState] = useState<StageLayoutMode>(() =>
    readStageLayoutPref()
  );
  const [lyricsFontMode, setLyricsFontModeState] = useState<LyricsFontMode>(() =>
    readLyricsFontPref()
  );
  const isLyricsMode = hasDisplayableLyrics && lyricsVisible;

  const setStageLayoutMode = useCallback((mode: StageLayoutMode) => {
    setStageLayoutModeState(mode);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STAGE_LAYOUT_PREF_KEY, mode);
      }
    } catch {
      // ignore
    }
  }, []);

  const setLyricsFontMode = useCallback((mode: LyricsFontMode) => {
    setLyricsFontModeState(mode);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STAGE_FONT_PREF_KEY, mode);
      }
    } catch {
      // ignore
    }
  }, []);

  // Smooth zero-stutter scrubber state (commits seek only on release)
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubPreviewMs, setScrubPreviewMs] = useState<number>(0);

  useEffect(() => {
    setIsScrubbing(false);
  }, [currentTrack?.id]);

  // Auto-hide chrome in pure Gallery/Instrumental mode + auto-hide cursor across ALL fullscreen modes after mouse idle
  const [hudAwake, setHudAwake] = useState<boolean>(true);
  const [cursorIdle, setCursorIdle] = useState<boolean>(false);
  const [hudHovered, setHudHovered] = useState<boolean>(false);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wakeHud = useCallback(() => {
    setHudAwake(true);
    setCursorIdle(false);
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (cursorTimerRef.current) {
      clearTimeout(cursorTimerRef.current);
      cursorTimerRef.current = null;
    }
    idleTimerRef.current = setTimeout(() => {
      setHudAwake(false);
    }, HUD_IDLE_MS);
    cursorTimerRef.current = setTimeout(() => {
      setCursorIdle(true);
    }, CURSOR_IDLE_MS);
  }, []);

  // Always start with HUD visible whenever entering FullscreenStage
  useEffect(() => {
    useVisualizerStore.getState().setHudVisible(true);
  }, []);

  // Quantized Bayer sweep on stage enter & ripple back into desktop backdrop on exit
  useEffect(() => {
    if (useThemeStore.getState().sensoryLevel !== 'hyperfocus') {
      ditherField.triggerSweep(1);
    }
    return () => {
      if (useThemeStore.getState().sensoryLevel !== 'hyperfocus') {
        ditherField.triggerSweep(-1);
        ditherField.pulseUv(0.5, 0.5, 0.65);
      }
    };
  }, []);

  useEffect(() => {
    if (!hudVisible) {
      setHudHovered(false);
    }
  }, [hudVisible]);

  useEffect(() => {
    wakeHud();
    return () => {
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
      }
      if (cursorTimerRef.current) {
        clearTimeout(cursorTimerRef.current);
      }
    };
  }, [wakeHud]);

  // Low-frequency 4Hz telemetry for HUD badges
  const [telemetry, setTelemetry] = useState<TelemetryHudData>({
    fps: 60,
    bpm: 120,
    energy: 0,
    captureMode: 'Direct PCM',
    isReceivingFrames: false,
  });

  // 1. Mount & run WebGL2 SynapseVisualizerEngine + zero-React-rerender 60Hz audio rAF bridge
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const initial = useVisualizerStore.getState();
    const engine = new SynapseVisualizerEngine(canvas, {
      family: initial.family,
      palette: initial.palette,
      pixelScale: initial.pixelScale,
      ditherMode: initial.ditherMode,
      motionIntensity: initial.motionIntensity,
      visualDensity: initial.visualDensity,
      chromaticOffset: initial.chromaticOffset,
    });
    engineRef.current = engine;

    const pal5 = useThemeStore.getState().activeAlbumPalette5;
    if (pal5.length >= 5) {
      engine.setAlbumPalette([pal5[0], pal5[1], pal5[2], pal5[3], pal5[4]] as FiveStopPalette);
    }

    engine.start();

    // Reveal the canvas only after the first real frame (shaders compile off the main thread).
    // Fallback timer guarantees the stage never stays dark if WebGL is unavailable.
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      requestAnimationFrame(() => setVisualReady(true));
    };
    const unsubscribeReady = engine.onReady(reveal);
    const revealFallback = setTimeout(reveal, 2500);

    let rafId = 0;
    let lastPerf = performance.now();

    const feedAudioLoop = (nowPerf: number) => {
      rafId = requestAnimationFrame(feedAudioLoop);
      const dtSec = Math.min(0.1, Math.max(0.001, (nowPerf - lastPerf) * 0.001));
      lastPerf = nowPerf;
      const frame = audioStreamBridge.sampleFrame(dtSec);
      latestFrameRef.current = frame;
      engine.pushAudioFrame(frame);
    };

    rafId = requestAnimationFrame(feedAudioLoop);

    const telemetryTimer = setInterval(() => {
      const stats = engine.getStats();
      const snap = audioStreamBridge.getLatestSnapshot();
      setTelemetry({
        fps: stats.fps,
        bpm: snap.bpm,
        energy: snap.energy,
        captureMode: snap.captureMode,
        isReceivingFrames: snap.isReceivingFrames,
      });
    }, 250);

    return () => {
      unsubscribeReady();
      clearTimeout(revealFallback);
      cancelAnimationFrame(rafId);
      clearInterval(telemetryTimer);
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // 2. Sync visualizerStore config changes to WebGL2 Engine
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setConfig({
      family,
      palette,
      pixelScale,
      ditherMode,
      motionIntensity,
      visualDensity,
      chromaticOffset,
    });
  }, [family, palette, pixelScale, ditherMode, motionIntensity, visualDensity, chromaticOffset]);

  // 3. Sync extracted OKLab 5-stop album palette to WebGL2 Engine
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || activeAlbumPalette5.length < 5) return;
    engine.setAlbumPalette([
      activeAlbumPalette5[0],
      activeAlbumPalette5[1],
      activeAlbumPalette5[2],
      activeAlbumPalette5[3],
      activeAlbumPalette5[4],
    ] as FiveStopPalette);
  }, [activeAlbumPalette5]);

  const handleToggleLyrics = useCallback(() => {
    if (!hasDisplayableLyrics) return;
    setLyricsVisible((prevState) => {
      const nextState = !prevState;
      writePersistedLyricsPref(nextState);
      return nextState;
    });
  }, [hasDisplayableLyrics]);

  const handleToggleTranslations = useCallback(() => {
    setShowTranslations(!showTranslations);
  }, [setShowTranslations, showTranslations]);

  const handleToggleRomanization = useCallback(() => {
    setShowRomanization(!showRomanization);
  }, [setShowRomanization, showRomanization]);

  // Exit only closes the visualizer; the window keeps whatever fullscreen state it has.
  const handleExit = useCallback(() => {
    setControlsOpen(false);
    setHudVisible(true);
    setFullscreen(false);
  }, [setControlsOpen, setFullscreen, setHudVisible]);

  // 5. Dedicated Fullscreen Keyboard Shortcuts (capture phase, zero Space focus trap)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (closingRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const nav = useNavigationStore.getState();
        if (nav.queueDrawerOpen) {
          nav.setQueueDrawer(false);
          return;
        }
        const { controlsOpen: studioOpen, hudVisible: isHudShown } = useVisualizerStore.getState();
        if (studioOpen && isHudShown) {
          setControlsOpen(false);
          setHudVisible(true);
          wakeHud();
          return;
        }
        // Step down one level at a time: OS fullscreen first, then the visualizer.
        void bridge.windowIsFullscreen().then((fs) => {
          if (closingRef.current) return;
          if (fs) {
            void bridge.windowSetFullscreen(false).then(() => setIsOsFullscreen(false));
            wakeHud();
          } else {
            handleExit();
          }
        });
        return;
      }

      if (isEditableTextInput(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();

      if (e.key >= '1' && e.key <= '5') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const idx = parseInt(e.key, 10) - 1;
        const targetFamily = VISUALIZER_FAMILIES[idx];
        if (targetFamily) {
          setFamily(targetFamily);
          wakeHud();
        }
        return;
      }

      if (lower === 'q') {
        e.preventDefault();
        e.stopImmediatePropagation();
        useNavigationStore.getState().toggleQueueDrawer();
        wakeHud();
        return;
      }

      if (lower === 'p') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cyclePalette();
        wakeHud();
        return;
      }

      if (lower === 'c') {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleControls();
        wakeHud();
        return;
      }

      if (lower === 'l') {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleToggleLyrics();
        wakeHud();
        return;
      }

      if (lower === 't' && isLyricsMode) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleToggleTranslations();
        wakeHud();
        return;
      }

      if (lower === 'r' && isLyricsMode) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleToggleRomanization();
        wakeHud();
        return;
      }

      if (lower === 'm') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void toggleMute();
        wakeHud();
        return;
      }

      if (lower === 'h') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!useVisualizerStore.getState().hudVisible) {
          setHudVisible(true);
          wakeHud();
        } else {
          setHudVisible(false);
        }
        return;
      }

      if (lower === 'f') {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleExit();
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void togglePlayPause();
        wakeHud();
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    cyclePalette,
    handleExit,
    handleToggleLyrics,
    handleToggleRomanization,
    handleToggleTranslations,
    isLyricsMode,
    setControlsOpen,
    setFamily,
    setHudVisible,
    toggleControls,
    toggleMute,
    togglePlayPause,
    wakeHud,
  ]);

  const effectiveDurationMs = durationMs > 0 ? durationMs : (currentTrack?.durationMs ?? 0);
  const displayPositionMs = isScrubbing ? scrubPreviewMs : positionMs;
  const progressPct =
    effectiveDurationMs > 0
      ? Math.min(100, Math.max(0, (displayPositionMs / effectiveDurationMs) * 100))
      : 0;

  const isFavorite = currentTrack
    ? favoriteTrackIds.has(currentTrack.id) || Boolean(currentTrack.isFavorite)
    : false;
  const isEffectivelyMuted = muted || volume <= 0.001;
  const captureBadge = formatCaptureBadge(audioCaptureActive || telemetry.captureMode);

  const showChrome =
    hudVisible && (isLyricsMode || hudAwake || hudHovered || controlsOpen || isScrubbing);
  // Hiding HUD MUST keep lyrics AND Monet song identity visible — only interactive controls hide!
  const showLyricsStage = isLyricsMode && Boolean(matchedLyrics);

  const handleScrubPreview = useCallback((ms: number | null) => {
    if (ms === null) {
      setIsScrubbing(false);
    } else {
      setScrubPreviewMs(ms);
      setIsScrubbing(true);
    }
  }, []);

  const handleLyricSeek = useCallback(
    (ms: number) => {
      void seek(ms);
    },
    [seek]
  );

  const handleScrubCommit = useCallback(
    (ms: number) => {
      setIsScrubbing(false);
      void seek(ms);
    },
    [seek]
  );

  const isSideDeckWorld =
    stageLayoutMode === 'plaque' || theme === 'nous_os' || theme === 'tdr_y2k';
  const topBarHeight =
    stageLayoutMode === 'plaque' ? 0 : theme === 'nous_os' ? 32 : theme === 'art_flood' ? 36 : 34;
  const resolvedLyricsFont: LyricsFontMode =
    lyricsFontMode === 'auto' && stageLayoutMode === 'plaque' ? 'serif' : lyricsFontMode;

  // Responsive viewport detection so narrow non-fullscreen windows & vertical monitors NEVER overlap Monet identity & lyrics
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1440,
    h: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));
  useEffect(() => {
    const onResize = () => {
      setViewportSize({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isCompactOrPortrait = viewportSize.w < 1040 || viewportSize.h > viewportSize.w;

  // Where the lyrics actually sit drives both the DOM veil and the shader's focal safe-zone,
  // so neither paints a dark band over art that has no lyrics on it.
  const lyricsVeilLayout: LyricsVeilLayout = isCompactOrPortrait
    ? 'stacked'
    : isSideDeckWorld || !hudVisible
      ? 'side'
      : 'centered';

  // 4. Sync adaptive focal safe-zone to the lyrics layout (stays active when HUD is hidden)
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (isLyricsMode && lyricsVeilLayout === 'side') {
      engine.setSafeZone({
        focalOffsetX: -0.22,
        focalOffsetY: 0.0,
        railWidth: 0.6,
        veilStrength: 0.6,
      });
    } else {
      engine.setSafeZone({
        focalOffsetX: 0.0,
        focalOffsetY: 0.0,
        railWidth: 0.0,
        veilStrength: 0.0,
      });
    }
  }, [isLyricsMode, lyricsVeilLayout]);

  // Compute safe Lyrics Stage bounds per world & viewport orientation
  // When the HUD hides or shows, the lyrics column moves to a different box. Fade it
  // out, move it while invisible, then fade it back in, instead of teleporting.
  const [lyricsLayoutHud, setLyricsLayoutHud] = useState<boolean>(hudVisible);
  const [lyricsDipping, setLyricsDipping] = useState<boolean>(false);
  useEffect(() => {
    if (hudVisible === lyricsLayoutHud) {
      setLyricsDipping(false);
      return;
    }
    // Side-deck worlds with no top bar keep the same box either way: nothing to hide.
    const boxMoves = isCompactOrPortrait || !isSideDeckWorld || topBarHeight !== 0;
    if (reduceMotion || !showLyricsStage || !boxMoves) {
      setLyricsLayoutHud(hudVisible);
      return;
    }
    setLyricsDipping(true);
    const timer = setTimeout(() => {
      setLyricsLayoutHud(hudVisible);
      setLyricsDipping(false);
    }, LYRICS_DIP_MS);
    return () => clearTimeout(timer);
  }, [hudVisible, isCompactOrPortrait, isSideDeckWorld, lyricsLayoutHud, reduceMotion, showLyricsStage, topBarHeight]);

  const lyricsPresence = usePresence(showLyricsStage, LYRICS_EXIT_MS);

  // HUD-hidden extras (restore bar, song identity, bottom seek strip) ease in and out with the HUD.
  const restoreBarShown = !hudVisible && (hudAwake || hudHovered);
  const monetPresence = usePresence(!hudVisible && Boolean(currentTrack), 200);
  const lastMonetTrackRef = useRef(currentTrack);
  if (currentTrack) lastMonetTrackRef.current = currentTrack;
  const monetTrack = currentTrack ?? lastMonetTrackRef.current;
  const seekStripPresence = usePresence(!closing && (!hudVisible || stageLayoutMode === 'plaque'), 160);
  const lastLyricsRef = useRef(matchedLyrics);
  if (matchedLyrics) lastLyricsRef.current = matchedLyrics;
  const renderedLyrics = matchedLyrics ?? lastLyricsRef.current;

  const lyricsStageStyle: React.CSSProperties = useMemo(() => {
    const layoutHud = lyricsLayoutHud;
    const rightPad = controlsOpen && layoutHud ? STUDIO_INSPECTOR_CLEARANCE : 0;

    // On narrow windows or vertical monitors, stack cleanly vertically so identity/plaque & lyrics NEVER collide!
    if (isCompactOrPortrait) {
      const topReserve = !layoutHud ? 128 : topBarHeight;
      const bottomReserve = !layoutHud
        ? 16
        : stageLayoutMode === 'plaque'
          ? 216
          : theme === 'te_deck'
            ? 124
            : 112;
      return {
        position: 'absolute',
        top: topReserve,
        left: 0,
        right: rightPad,
        bottom: bottomReserve,
        zIndex: 210,
        pointerEvents: 'auto',
        overflow: 'hidden',
        opacity: lyricsDipping ? 0 : 1,
        transition: reduceMotion
          ? 'none'
          : `right 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${lyricsDipping ? LYRICS_DIP_MS : 260}ms ease`,
      };
    }

    // Wide landscape: whenever HUD is hidden OR in side-deck worlds, guarantee a strict non-overlapping left column
    if (isSideDeckWorld || !layoutHud) {
      return {
        position: 'absolute',
        top: layoutHud ? topBarHeight : 0,
        left: 'clamp(400px, 34vw, 464px)',
        right: rightPad,
        bottom: 0,
        zIndex: 210,
        pointerEvents: 'auto',
        overflow: 'hidden',
        opacity: lyricsDipping ? 0 : 1,
        transition: reduceMotion
          ? 'none'
          : `right 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${lyricsDipping ? LYRICS_DIP_MS : 260}ms ease`,
      };
    }
    const bottomReserve =
      theme === 'te_deck' ? 112 : theme === 'art_flood' ? 80 : 88;
    return {
      position: 'absolute',
      top: topBarHeight,
      left: 0,
      right: rightPad,
      bottom: bottomReserve,
      zIndex: 210,
      pointerEvents: 'auto',
      overflow: 'hidden',
      opacity: lyricsDipping ? 0 : 1,
        transition: reduceMotion
          ? 'none'
          : `right 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${lyricsDipping ? LYRICS_DIP_MS : 260}ms ease`,
    };
  }, [controlsOpen, lyricsLayoutHud, lyricsDipping, isCompactOrPortrait, isSideDeckWorld, reduceMotion, stageLayoutMode, theme, topBarHeight]);

  const commonControls = {
    theme,
    reduceMotion,
    currentTrack,
    artworkMode,
    isPlaying,
    shuffle,
    repeatMode,
    isFavorite,
    volume,
    muted: isEffectivelyMuted,
    displayPositionMs,
    effectiveDurationMs,
    progressPct,
    telemetry,
    latestFrameRef,
    controlsOpen,
    onPrev: () => void prev(),
    onTogglePlayPause: () => void togglePlayPause(),
    onNext: () => void next(),
    onToggleShuffle: () => void toggleShuffle(),
    onCycleRepeat: () => void cycleRepeat(),
    onToggleFavorite: () => {
      if (currentTrack) void toggleFavoriteTrack(currentTrack);
    },
    onToggleMute: () => void toggleMute(),
    onSetVolume: (v: number) => void setVolume(v),
    onScrubPreview: handleScrubPreview,
    onScrubCommit: handleScrubCommit,
    onHoverChange: setHudHovered,
  };

  const hideCursor = cursorIdle && !controlsOpen && !isScrubbing;

  return (
    <div
      className={`synapse-fullscreen-stage${hideCursor ? ' synapse-stage--cursor-hidden' : ''}`}
      onMouseMove={wakeHud}
      onMouseDown={(e) => {
        wakeHud();
        if (e.clientY <= STAGE_DRAG_BAND_PX && isWindowDragTarget(e.target)) beginWindowDrag(e);
      }}
      onDoubleClick={(e) => {
        if (e.clientY <= STAGE_DRAG_BAND_PX && isWindowDragTarget(e.target)) handleToggleOsFullscreen();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        background: '#0A0914',
        color: '#F4F1EA',
        overflow: 'hidden',
        userSelect: 'none',
        cursor: hideCursor ? 'none' : 'default',
        pointerEvents: closing ? 'none' : undefined,
        animation: reduceMotion
          ? undefined
          : closing
            ? `synapse-stage-exit ${STAGE_EXIT_MS}ms cubic-bezier(0.33, 0, 0.2, 1) both`
            : 'synapse-stage-enter 320ms cubic-bezier(0.16, 1, 0.3, 1) both',
      }}
    >
      <style>{`
        .synapse-stage--cursor-hidden,
        .synapse-stage--cursor-hidden * {
          cursor: none !important;
        }
        @keyframes synapse-stage-enter {
          from { opacity: 0; transform: scale(1.012); }
          to { opacity: 1; transform: scale(1); }
        }
        @keyframes synapse-veil-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes synapse-veil-out {
          from { opacity: 1; }
          to { opacity: 0; }
        }
        @keyframes synapse-lyrics-in {
          from { opacity: 0; transform: translate3d(0, 10px, 0); }
          to { opacity: 1; transform: none; }
        }
        @keyframes synapse-stage-exit {
          from { opacity: 1; transform: scale(1); }
          to { opacity: 0; transform: scale(1.018); }
        }
        @keyframes synapse-monet-settle {
          from {
            opacity: 0;
            transform: translate3d(0, 4px, 0);
          }
          to {
            opacity: 1;
            transform: translate3d(0, 0, 0);
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .synapse-fullscreen-stage,
          .synapse-monet-plate {
            animation: none !important;
          }
        }
      `}</style>
      {/* FULL-BLEED LIVE WEBGL2 GENERATIVE ART CANVAS */}
      <canvas
        ref={canvasRef}
        onClick={() => {
          if (!hudVisible) {
            setHudVisible(true);
            wakeHud();
          }
        }}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          display: 'block',
          opacity: visualReady ? 1 : 0,
          transform: visualReady || reduceMotion ? 'scale(1)' : 'scale(1.035)',
          transition: reduceMotion
            ? 'opacity 200ms linear'
            : 'opacity 900ms cubic-bezier(0.22, 1, 0.36, 1), transform 1400ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      />

      {/* FLOATING RESTORE BAR WHEN HUD IS HIDDEN (Mouse Move Reveals Immediately — Zero Cursor Lock) */}
      {/* Kept mounted so it fades in when the HUD hides and out when it returns */}
      {!closing && (
        <div
          aria-hidden={hudVisible || undefined}
          onMouseEnter={() => {
            if (!hudVisible) setHudHovered(true);
          }}
          onMouseLeave={() => setHudHovered(false)}
          style={{
            position: 'absolute',
            top: 14,
            right: 14,
            zIndex: 260,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: 5,
            background: 'rgba(12, 11, 22, 0.88)',
            backdropFilter: 'blur(14px)',
            border: '1px solid rgba(244, 241, 234, 0.24)',
            boxShadow: '0 8px 28px rgba(0, 0, 0, 0.55)',
            opacity: restoreBarShown ? 1 : 0,
            transform:
              restoreBarShown || reduceMotion
                ? 'translate3d(0, 0, 0)'
                : 'translate3d(0, -6px, 0)',
            pointerEvents: restoreBarShown ? 'auto' : 'none',
            // Fully hidden (not focusable) while the HUD itself is up, after the fade ends.
            visibility: hudVisible ? 'hidden' : 'visible',
            transition: reduceMotion
              ? 'none'
              : `opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear ${hudVisible ? 180 : 0}ms`,
          }}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              e.currentTarget.blur();
              setHudVisible(true);
              wakeHud();
            }}
            title="Show Fullscreen Controls (H)"
            style={{
              height: 28,
              padding: '0 11px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: '0.03em',
              background: '#F2B84B',
              color: '#121122',
              border: '1px solid rgba(255, 255, 255, 0.35)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            Show Controls [H]
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              e.currentTarget.blur();
              useNavigationStore.getState().toggleQueueDrawer();
            }}
            title="Up Next queue (Q)"
            style={{
              height: 28,
              padding: '0 11px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: '0.03em',
              background: 'rgba(255, 255, 255, 0.08)',
              color: '#F4F1EA',
              border: '1px solid rgba(244, 241, 234, 0.24)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <ListMusic size={12} />
            Queue [Q]
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              e.currentTarget.blur();
              handleExit();
            }}
            title="Exit Visualizer (Esc)"
            style={{
              height: 28,
              padding: '0 11px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: '0.03em',
              background: 'rgba(255, 255, 255, 0.08)',
              color: '#F4F1EA',
              border: '1px solid rgba(244, 241, 234, 0.24)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            Exit [Esc]
          </button>
        </div>
      )}

      {/* TOP BAR OR FLOATING PLAQUE TELEMETRY PILL (kept mounted so HUD hide transitions smoothly) */}
      {stageLayoutMode === 'plaque' ? (
        <PlaqueTelemetryPill
          visible={showChrome}
          reduceMotion={reduceMotion}
          family={family}
          palette={palette}
          telemetry={telemetry}
          onCycleFamily={cycleFamily}
          onCyclePalette={cyclePalette}
          onHoverChange={setHudHovered}
        />
      ) : (
        <StageTopBar
          theme={theme}
          visible={showChrome}
          reduceMotion={reduceMotion}
          family={family}
          setFamily={setFamily}
          hasDisplayableLyrics={hasDisplayableLyrics}
          lyricsVisible={isLyricsMode}
          controlsOpen={controlsOpen}
          isOsFullscreen={isOsFullscreen}
          captureBadge={captureBadge}
          telemetry={telemetry}
          onExit={handleExit}
          onToggleLyrics={handleToggleLyrics}
          onToggleControls={() => toggleControls()}
          onToggleHud={() => setHudVisible(false)}
          onToggleOsFullscreen={handleToggleOsFullscreen}
          onHoverChange={setHudHovered}
        />
      )}

      {/* KINETIC LYRICS STAGE (Keyed by trackId so stale lyrics NEVER glitch or overlay!) */}
      {lyricsPresence.mounted && renderedLyrics && (
        <div
          aria-hidden="true"
          className="synapse-lyrics-veil"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 205,
            pointerEvents: 'none',
            background: getLyricsVeilBackground(theme, lyricsVeilLayout),
            animation: reduceMotion
              ? undefined
              : lyricsPresence.closing
                ? `synapse-veil-out ${LYRICS_EXIT_MS}ms ease both`
                : 'synapse-veil-in 600ms ease both',
          }}
        />
      )}

      {lyricsPresence.mounted && renderedLyrics && (
        <div style={lyricsStageStyle}>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: lyricsPresence.closing ? 'none' : undefined,
              animation: reduceMotion
                ? undefined
                : lyricsPresence.closing
                  ? `synapse-veil-out ${LYRICS_EXIT_MS}ms ease both`
                  : 'synapse-lyrics-in 420ms cubic-bezier(0.16, 1, 0.3, 1) both',
            }}
          >
          <LyricsOverlay
            key={renderedLyrics.trackId}
            lyrics={renderedLyrics}
            showTranslations={showTranslations}
            showRomanization={showRomanization}
            onToggleTranslations={handleToggleTranslations}
            onToggleRomanization={handleToggleRomanization}
            onSeek={handleLyricSeek}
            paddingBottom={isCompactOrPortrait ? 24 : isSideDeckWorld ? 64 : 32}
            centered={isCompactOrPortrait || !isSideDeckWorld}
            fontOverride={resolvedLyricsFont}
            hideControls={!hudVisible}
          />
          </div>
        </div>
      )}

      {/* FOLIA MONET-INSPIRED ALWAYS-VISIBLE SONG IDENTITY (Shown whenever HUD controls are hidden so you ALWAYS know what song is playing!) */}
      {monetPresence.mounted && monetTrack && (
        <div
          className={monetPresence.closing ? 'synapse-fade-out' : undefined}
          style={{ position: 'absolute', inset: 0, zIndex: 215, pointerEvents: 'none' }}
        >
        <MonetIdentityOverlay
          currentTrack={monetTrack}
          artworkMode={artworkMode}
          progressPct={progressPct}
          hasLyrics={showLyricsStage}
          compact={isCompactOrPortrait}
          reduceMotion={reduceMotion}
        />
        </div>
      )}

      {/* WORLD-NATIVE BOTTOM PLAYER DECK / MINI-WINDOW OR MATTE EDITORIAL PLAQUE (kept mounted so HUD hide transitions smoothly) */}
      {stageLayoutMode === 'plaque' ? (
        <EditorialMattePlaque
          {...commonControls}
          visible={showChrome}
          family={family}
          setFamily={setFamily}
          isOsFullscreen={isOsFullscreen}
          hasDisplayableLyrics={hasDisplayableLyrics}
          lyricsVisible={isLyricsMode}
          onToggleOsFullscreen={handleToggleOsFullscreen}
          onToggleControls={() => toggleControls()}
          onToggleHud={() => setHudVisible(false)}
          onToggleLyrics={handleToggleLyrics}
          onExit={handleExit}
        />
      ) : (
        <>
          {theme === 'nous_os' && <NousOsMiniWindow {...commonControls} visible={showChrome} />}
          {theme === 'art_flood' && <ArtFloodDeck {...commonControls} visible={showChrome} />}
          {theme === 'tdr_y2k' && <TdrY2kDeck {...commonControls} visible={showChrome} />}
          {theme === 'te_deck' && <TeHardwareDeck {...commonControls} visible={showChrome} />}
          {theme === 'acid_riso' && <AcidRisoDeck {...commonControls} visible={showChrome} />}
          {theme === 'prismatic' && <PrismaticDeck {...commonControls} visible={showChrome} />}
        </>
      )}

      {/* FULL-WIDTH BOTTOM-EDGE SEEK STRIP: always reachable, even with the HUD hidden */}
      {seekStripPresence.mounted && (
        <div
          className={seekStripPresence.closing ? 'synapse-fade-out' : 'synapse-fade-in'}
          style={{ position: 'absolute', inset: 0, zIndex: 232, pointerEvents: 'none' }}
        >
        <StageSeekStrip
          accent={stageLayoutMode === 'plaque' ? '#FF4D2A' : STAGE_SEEK_ACCENT[theme]}
          awake={hudAwake || hudHovered || isScrubbing}
          displayPositionMs={displayPositionMs}
          effectiveDurationMs={effectiveDurationMs}
          progressPct={progressPct}
          onPreview={handleScrubPreview}
          onCommit={handleScrubCommit}
          onActivity={wakeHud}
        />
        </div>
      )}

      {/* WORLD-NATIVE FLOATING SHADER LAB / PATCH STUDIO WINDOW ([C]) */}
      <VisualizerControls
        open={controlsOpen && hudVisible}
        onClose={() => setControlsOpen(false)}
        hasDisplayableLyrics={hasDisplayableLyrics}
        lyricsVisible={isLyricsMode}
        onToggleLyrics={handleToggleLyrics}
        stageLayoutMode={stageLayoutMode}
        onSetStageLayoutMode={setStageLayoutMode}
        lyricsFontMode={lyricsFontMode}
        onSetLyricsFontMode={setLyricsFontMode}
      />
    </div>
  );
};

/* ============================================================================
   TOP STAGE BAR — ALL 6 VISUAL WORLDS
   ============================================================================ */

interface StageQueueButtonProps {
  height: number;
  font: string;
  fontSize: number;
  radius: number;
  text: string;
  activeBg: string;
  activeInk: string;
  borderless: boolean;
}

/** Up Next toggle with live count of upcoming tracks */
const StageQueueButton: React.FC<StageQueueButtonProps> = ({
  height,
  font,
  fontSize,
  radius,
  text,
  activeBg,
  activeInk,
  borderless,
}) => {
  const open = useNavigationStore((s) => s.queueDrawerOpen);
  const upNext = usePlayerStore((s) => Math.max(0, s.queue.length - (s.queueIndex + 1)));
  return (
    <button
      type="button"
      onClick={(e) => {
        e.currentTarget.blur();
        useNavigationStore.getState().toggleQueueDrawer();
      }}
      title="Up Next queue (Q)"
      style={{
        height,
        padding: '0 8px',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontFamily: font,
        fontSize,
        fontWeight: open ? 700 : 500,
        background: open && !borderless ? activeBg : 'transparent',
        color: open ? (borderless ? activeBg : activeInk) : text,
        border: borderless
          ? 'none'
          : open
            ? `1px solid ${activeBg}`
            : '1px solid rgba(255, 255, 255, 0.16)',
        borderRadius: radius,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      <ListMusic size={11} />
      <span>Queue{upNext > 0 ? ` ${upNext}` : ''} [Q]</span>
    </button>
  );
};

interface StageTopBarProps {
  theme: ThemeId;
  visible: boolean;
  reduceMotion: boolean;
  family: (typeof VISUALIZER_FAMILIES)[number];
  setFamily: (f: (typeof VISUALIZER_FAMILIES)[number]) => void;
  hasDisplayableLyrics: boolean;
  lyricsVisible: boolean;
  controlsOpen: boolean;
  isOsFullscreen: boolean;
  captureBadge: string;
  telemetry: TelemetryHudData;
  onExit: () => void;
  onToggleLyrics: () => void;
  onToggleControls: () => void;
  onToggleHud: () => void;
  onToggleOsFullscreen: () => void;
  onHoverChange: (hovered: boolean) => void;
}

const StageTopBar: React.FC<StageTopBarProps> = ({
  theme,
  visible,
  reduceMotion,
  family,
  setFamily,
  hasDisplayableLyrics,
  lyricsVisible,
  controlsOpen,
  isOsFullscreen,
  captureBadge,
  telemetry,
  onExit,
  onToggleLyrics,
  onToggleControls,
  onToggleHud,
  onToggleOsFullscreen,
  onHoverChange,
}) => {
  const barConfig = useMemo(() => {
    switch (theme) {
      case 'art_flood':
        return {
          height: 36,
          bg: 'linear-gradient(180deg, rgba(12, 10, 9, 0.72) 0%, rgba(12, 10, 9, 0.0) 100%)',
          borderBottom: 'none',
          shadow: 'none',
          text: '#FAF5EC',
          muted: 'rgba(250, 245, 236, 0.58)',
          activeBg: 'transparent',
          activeInk: '#FAF5EC',
          activeUnderline: '#D64C34',
          accent: '#D64C34',
          font: 'var(--font-body)',
          fontSize: 11.5,
          radius: 0,
          exitLabel: '← Back [Esc]',
          studioLabel: 'Studio [C]',
          clipPath: undefined,
          borderImage: undefined,
        };
      case 'tdr_y2k':
        return {
          height: 34,
          bg: '#08090E',
          borderBottom: '1px solid rgba(0, 229, 255, 0.42)',
          shadow: 'none',
          text: '#E8F7FF',
          muted: 'rgba(0, 229, 255, 0.72)',
          activeBg: '#CCFF00',
          activeInk: '#08090E',
          activeUnderline: undefined,
          accent: '#CCFF00',
          font: 'var(--font-pixel-micro)',
          fontSize: 9.5,
          radius: 0,
          exitLabel: '← EXIT [ESC]',
          studioLabel: 'RACK [C]',
          clipPath: 'polygon(0 0, 100% 0, 100% calc(100% - 8px), calc(100% - 12px) 100%, 0 100%)',
          borderImage: undefined,
        };
      case 'te_deck':
        return {
          height: 34,
          bg: '#1D1D1B',
          borderBottom: '1px solid #383732',
          shadow: 'inset 0 -1px 0 rgba(0, 0, 0, 0.45)',
          text: '#F5F2EA',
          muted: '#A6A398',
          activeBg: '#FF4F17',
          activeInk: '#121210',
          activeUnderline: undefined,
          accent: '#FF4F17',
          font: 'var(--font-mono)',
          fontSize: 10.5,
          radius: 2,
          exitLabel: '← DESK [ESC]',
          studioLabel: 'PATCH [C]',
          clipPath: undefined,
          borderImage: undefined,
        };
      case 'acid_riso':
        return {
          height: 34,
          bg: '#111014',
          borderBottom: '2px solid #FF2A85',
          shadow: 'none',
          text: '#F7F4EC',
          muted: 'rgba(247, 244, 236, 0.64)',
          activeBg: '#FF2A85',
          activeInk: '#111014',
          activeUnderline: undefined,
          accent: '#F5E628',
          font: 'var(--font-mono)',
          fontSize: 10.5,
          radius: 0,
          exitLabel: '← EXIT [ESC]',
          studioLabel: 'LAB [C]',
          clipPath: undefined,
          borderImage: undefined,
        };
      case 'prismatic':
        return {
          height: 34,
          bg: 'rgba(10, 6, 22, 0.84)',
          borderBottom: '2px solid transparent',
          shadow: 'none',
          text: '#FAF7FF',
          muted: 'rgba(218, 210, 242, 0.72)',
          activeBg: '#00F0FF',
          activeInk: '#0A0616',
          activeUnderline: undefined,
          accent: '#00F0FF',
          font: 'var(--font-mono)',
          fontSize: 10.5,
          radius: 0,
          exitLabel: '← STAGE [ESC]',
          studioLabel: 'STUDIO [C]',
          clipPath: undefined,
          borderImage: 'linear-gradient(90deg, #00F0FF 0%, #9B5CFF 50%, #FF2E88 100%) 1',
        };
      case 'nous_os':
      default:
        return {
          height: 32,
          bg: '#121122',
          borderBottom: '1px solid #080714',
          shadow:
            'inset 0 1px 0 rgba(244, 241, 234, 0.14), inset 0 -1px 0 rgba(65, 95, 214, 0.42)',
          text: '#F4F1EA',
          muted: 'rgba(244, 241, 234, 0.66)',
          activeBg: '#F2B84B',
          activeInk: '#121122',
          activeUnderline: undefined,
          accent: '#F2B84B',
          font: 'var(--font-pixel-micro)',
          fontSize: 9.5,
          radius: 0,
          exitLabel: '← Desktop [Esc]',
          studioLabel: 'Studio [C]',
          clipPath: undefined,
          borderImage: undefined,
        };
    }
  }, [theme]);

  const isNousOs = theme === 'nous_os';
  const isArtFlood = theme === 'art_flood';

  return (
    <header
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: barConfig.height,
        zIndex: 225,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '0 10px',
        background: barConfig.bg,
        borderBottom: barConfig.borderBottom,
        borderImage: barConfig.borderImage,
        boxShadow: barConfig.shadow,
        clipPath: barConfig.clipPath,
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, -6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* LEFT: Back / Exit + 1–5 Visualizer Selector */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
        <button
          type="button"
          onClick={(e) => {
            e.currentTarget.blur();
            onExit();
          }}
          title="Return to Desktop (Esc)"
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 9px',
            display: 'inline-flex',
            alignItems: 'center',
            fontFamily: barConfig.font,
            fontSize: barConfig.fontSize,
            fontWeight: 700,
            letterSpacing: isArtFlood ? '0.01em' : '0.03em',
            color: barConfig.text,
            background: isArtFlood ? 'transparent' : 'rgba(255, 255, 255, 0.05)',
            border: isArtFlood
              ? 'none'
              : isNousOs
                ? '1px solid rgba(244, 241, 234, 0.24)'
                : '1px solid rgba(255, 255, 255, 0.16)',
            boxShadow: isNousOs
              ? 'inset 1px 1px 0 rgba(244, 241, 234, 0.14), inset -1px -1px 0 rgba(0, 0, 0, 0.65)'
              : 'none',
            borderRadius: barConfig.radius,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          {barConfig.exitLabel}
        </button>

        <span
          aria-hidden="true"
          style={{
            width: 1,
            height: 16,
            background: isArtFlood ? 'rgba(250, 245, 236, 0.18)' : 'rgba(255, 255, 255, 0.16)',
            flexShrink: 0,
          }}
        />

        {/* Visualizer Family Selector [1] Morpho .. [5] Strata */}
        <nav
          aria-label="Visualizers"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: isArtFlood ? 10 : 3,
            overflow: 'hidden',
          }}
        >
          {VISUALIZER_FAMILY_META.map((item) => {
            const active = family === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={(e) => {
                  e.currentTarget.blur();
                  setFamily(item.id);
                }}
                title={`[${item.hotkey}] ${item.name}`}
                style={{
                  height: isNousOs ? 22 : 24,
                  padding: isArtFlood ? '0 3px' : '0 8px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontFamily: barConfig.font,
                  fontSize: barConfig.fontSize,
                  fontWeight: active ? 700 : 500,
                  letterSpacing: isArtFlood ? '0.01em' : '0.02em',
                  background: active ? barConfig.activeBg : 'transparent',
                  color: active ? barConfig.activeInk : barConfig.muted,
                  border: isArtFlood
                    ? 'none'
                    : active
                      ? `1px solid ${barConfig.activeBg}`
                      : '1px solid transparent',
                  borderBottom:
                    isArtFlood && active
                      ? `2px solid ${barConfig.activeUnderline}`
                      : isArtFlood
                        ? '2px solid transparent'
                        : undefined,
                  boxShadow:
                    isNousOs && active
                      ? 'inset 1px 1px 0 rgba(255, 255, 255, 0.35), inset -1px -1px 0 rgba(0, 0, 0, 0.35)'
                      : 'none',
                  borderRadius: barConfig.radius,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'background 100ms ease, color 100ms ease',
                }}
              >
                <span style={{ opacity: active ? 1 : 0.65 }}>
                  {isArtFlood ? item.index : `[${item.hotkey}]`}
                </span>
                <span>{item.shortName}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* RIGHT: Telemetry (tdr_y2k) + Lyrics [L] + Studio [C] + Hide [H] + Audio Capture Badge */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
        {theme === 'tdr_y2k' && (
          <span
            style={{
              fontFamily: 'var(--font-pixel-micro)',
              fontSize: 9,
              color: '#00E5FF',
              letterSpacing: '0.06em',
              paddingRight: 4,
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
            }}
          >
            {telemetry.fps}FPS · {telemetry.bpm > 0 ? `${Math.round(telemetry.bpm)}BPM` : '--BPM'}
          </span>
        )}

        <button
          type="button"
          disabled={!hasDisplayableLyrics}
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleLyrics();
          }}
          title={hasDisplayableLyrics ? 'Toggle Lyrics (L)' : 'No lyrics for this track'}
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 8px',
            display: 'inline-flex',
            alignItems: 'center',
            fontFamily: barConfig.font,
            fontSize: barConfig.fontSize,
            fontWeight: lyricsVisible ? 700 : 500,
            background:
              lyricsVisible && !isArtFlood
                ? theme === 'nous_os'
                  ? '#415FD6'
                  : barConfig.activeBg
                : 'transparent',
            color: !hasDisplayableLyrics
              ? 'rgba(255, 255, 255, 0.28)'
              : lyricsVisible
                ? theme === 'nous_os'
                  ? '#F4F1EA'
                  : isArtFlood
                    ? '#E8A23C'
                    : barConfig.activeInk
                : barConfig.text,
            border: isArtFlood
              ? 'none'
              : lyricsVisible
                ? `1px solid ${theme === 'nous_os' ? '#6D88F0' : barConfig.activeBg}`
                : '1px solid rgba(255, 255, 255, 0.16)',
            borderBottom:
              isArtFlood && lyricsVisible
                ? '2px solid #E8A23C'
                : isArtFlood
                  ? '2px solid transparent'
                  : undefined,
            borderRadius: barConfig.radius,
            cursor: hasDisplayableLyrics ? 'pointer' : 'not-allowed',
            whiteSpace: 'nowrap',
          }}
        >
          Lyrics [L]
        </button>

        <StageQueueButton
          height={isNousOs ? 22 : 24}
          font={barConfig.font}
          fontSize={barConfig.fontSize}
          radius={barConfig.radius}
          text={barConfig.text}
          activeBg={barConfig.activeBg}
          activeInk={barConfig.activeInk}
          borderless={isArtFlood}
        />

        <button
          type="button"
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleControls();
          }}
          title="Shader Lab (C)"
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 8px',
            display: 'inline-flex',
            alignItems: 'center',
            fontFamily: barConfig.font,
            fontSize: barConfig.fontSize,
            fontWeight: controlsOpen ? 700 : 500,
            background: controlsOpen && !isArtFlood ? barConfig.activeBg : 'transparent',
            color: controlsOpen
              ? isArtFlood
                ? '#D64C34'
                : barConfig.activeInk
              : barConfig.text,
            border: isArtFlood
              ? 'none'
              : controlsOpen
                ? `1px solid ${barConfig.activeBg}`
                : '1px solid rgba(255, 255, 255, 0.16)',
            borderBottom:
              isArtFlood && controlsOpen
                ? '2px solid #D64C34'
                : isArtFlood
                  ? '2px solid transparent'
                  : undefined,
            borderRadius: barConfig.radius,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {barConfig.studioLabel}
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleOsFullscreen();
          }}
          title={isOsFullscreen ? 'Exit Monitor Fullscreen (F11)' : 'Monitor Fullscreen (F11)'}
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 8px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontFamily: barConfig.font,
            fontSize: barConfig.fontSize,
            fontWeight: isOsFullscreen ? 700 : 500,
            background: isOsFullscreen && !isArtFlood ? barConfig.activeBg : 'transparent',
            color: isOsFullscreen ? barConfig.activeInk : barConfig.text,
            border: isArtFlood ? 'none' : '1px solid rgba(255, 255, 255, 0.16)',
            borderRadius: barConfig.radius,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {isOsFullscreen ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
          <span>F11</span>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleHud();
          }}
          title="Hide HUD — Lyrics stay visible (H)"
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 8px',
            display: 'inline-flex',
            alignItems: 'center',
            fontFamily: barConfig.font,
            fontSize: barConfig.fontSize,
            fontWeight: 500,
            background: 'transparent',
            color: barConfig.muted,
            border: isArtFlood ? 'none' : '1px solid rgba(255, 255, 255, 0.14)',
            borderRadius: barConfig.radius,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          Hide [H]
        </button>

        {/* Live Audio Capture Signal Badge */}
        <div
          style={{
            height: isNousOs ? 22 : 24,
            padding: '0 8px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            background:
              theme === 'acid_riso'
                ? '#F5E628'
                : isArtFlood
                  ? 'transparent'
                  : 'rgba(0, 0, 0, 0.35)',
            border:
              theme === 'acid_riso'
                ? '1px solid #F5E628'
                : isArtFlood
                  ? 'none'
                  : '1px solid rgba(255, 255, 255, 0.14)',
            color: theme === 'acid_riso' ? '#111014' : barConfig.text,
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            fontWeight: 600,
            borderRadius: barConfig.radius,
            whiteSpace: 'nowrap',
          }}
        >
          <span
            className={telemetry.isReceivingFrames ? 'led-live' : undefined}
            style={{
              width: 5,
              height: 5,
              background:
                theme === 'acid_riso'
                  ? '#111014'
                  : telemetry.isReceivingFrames
                    ? barConfig.accent
                    : 'rgba(255, 255, 255, 0.3)',
              display: 'inline-block',
              flexShrink: 0,
            }}
          />
          <span>{captureBadge}</span>
        </div>
      </div>
    </header>
  );
};

/* ============================================================================
   SHARED DECK PROPS & PRIMITIVES (16-BAND SPECTRUM, SCRUBBER, VOLUME, KEYS)
   ============================================================================ */

interface WorldDeckProps {
  theme: ThemeId;
  visible: boolean;
  reduceMotion: boolean;
  currentTrack: ReturnType<typeof usePlayerStore.getState>['currentTrack'];
  artworkMode: ReturnType<typeof useThemeStore.getState>['artworkMode'];
  isPlaying: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  isFavorite: boolean;
  volume: number;
  muted: boolean;
  displayPositionMs: number;
  effectiveDurationMs: number;
  progressPct: number;
  telemetry: TelemetryHudData;
  latestFrameRef: React.MutableRefObject<Float32Array | null>;
  controlsOpen: boolean;
  onPrev: () => void;
  onTogglePlayPause: () => void;
  onNext: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleFavorite: () => void;
  onToggleMute: () => void;
  onSetVolume: (v: number) => void;
  onScrubPreview: (ms: number | null) => void;
  onScrubCommit: (ms: number) => void;
  onHoverChange: (hovered: boolean) => void;
}

/**
 * Live 16-Band Pixel Spectrum <canvas> reading audioStreamBridge at 60Hz
 * with ZERO React re-renders per frame!
 */
interface PixelSpectrumProps {
  theme: ThemeId;
  frameRef: React.MutableRefObject<Float32Array | null>;
  width: number;
  height: number;
  isPlaying: boolean;
  active?: boolean;
}

const PRISM_BAR_COLORS = [
  '#00F0FF',
  '#00D8FF',
  '#38BDF8',
  '#6366F1',
  '#8B5CF6',
  '#A855F7',
  '#D946EF',
  '#FF2E88',
  '#FB7185',
  '#F97316',
  '#F59E0B',
  '#FACC15',
  '#A3E635',
  '#4ADE80',
  '#2DD4BF',
  '#00F0FF',
];

const PixelSpectrumCanvas: React.FC<PixelSpectrumProps> = ({
  theme,
  frameRef,
  width,
  height,
  isPlaying,
  active = true,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bands = 16;
    const smoothed = new Float32Array(bands);
    const peaks = new Float32Array(bands);
    let rafId = 0;

    const bgColor =
      theme === 'te_deck'
        ? '#0A0D0A'
        : theme === 'tdr_y2k'
          ? '#05060A'
          : theme === 'acid_riso'
            ? '#0B0A0E'
            : theme === 'prismatic'
              ? '#090514'
              : '#0D0C1C';

    const draw = () => {
      rafId = requestAnimationFrame(draw);

      const snap = audioStreamBridge.getLatestSnapshot();
      const frame = frameRef.current;

      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, width, height);

      const gap = 2;
      const barW = Math.max(2, Math.floor((width - gap * (bands - 1)) / bands));
      const totalW = barW * bands + gap * (bands - 1);
      const startX = Math.floor((width - totalW) * 0.5);
      const segH = 2;
      const segGap = 1;
      const stepY = segH + segGap;
      const maxSegs = Math.max(2, Math.floor((height - 2) / stepY));

      for (let i = 0; i < bands; i++) {
        let target = 0;
        if (frame && frame.length >= 64) {
          const b0 = frame[32 + i * 2] || 0;
          const b1 = frame[32 + i * 2 + 1] || 0;
          target = (b0 + b1) * 0.5;
        }
        // Blend with audioStreamBridge.getLatestSnapshot() macro bands for resilient drive
        const tFrac = i / (bands - 1);
        const macroEnv =
          tFrac < 0.33
            ? snap.bass
            : tFrac < 0.66
              ? snap.mid
              : snap.high;
        target = Math.min(1, Math.max(target, macroEnv * 0.72 + snap.energy * 0.18));

        if (!isPlayingRef.current && !snap.isReceivingFrames) {
          target *= 0.25;
        }

        const rise = target > smoothed[i] ? 0.42 : 0.16;
        smoothed[i] = smoothed[i] + (target - smoothed[i]) * rise;

        if (smoothed[i] > peaks[i]) {
          peaks[i] = smoothed[i];
        } else {
          peaks[i] = Math.max(0, peaks[i] - 0.015);
        }

        const litSegs = Math.min(maxSegs, Math.max(1, Math.round(smoothed[i] * maxSegs)));
        const peakSeg = Math.min(maxSegs - 1, Math.floor(peaks[i] * maxSegs));
        const x = startX + i * (barW + gap);

        // Draw subtle unlit pixel slots
        ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
        for (let s = 0; s < maxSegs; s++) {
          const y = height - 2 - (s + 1) * stepY + segGap;
          ctx.fillRect(x, y, barW, segH);
        }

        // Draw lit pixelated bar segments
        for (let s = 0; s < litSegs; s++) {
          const y = height - 2 - (s + 1) * stepY + segGap;
          const ratio = s / maxSegs;
          if (theme === 'nous_os') {
            ctx.fillStyle = ratio < 0.38 ? '#415FD6' : '#F2B84B';
          } else if (theme === 'tdr_y2k') {
            ctx.fillStyle = ratio > 0.72 ? '#CCFF00' : '#00E5FF';
          } else if (theme === 'te_deck') {
            ctx.fillStyle = ratio > 0.75 ? '#FF4F17' : '#00C4A7';
          } else if (theme === 'acid_riso') {
            ctx.fillStyle = ratio > 0.65 ? '#F5E628' : '#FF2A85';
          } else if (theme === 'prismatic') {
            ctx.fillStyle = PRISM_BAR_COLORS[i];
          } else {
            ctx.fillStyle = ratio > 0.7 ? '#E8A23C' : '#D64C34';
          }
          ctx.fillRect(x, y, barW, segH);
        }

        // Crisp peak cap
        if (peaks[i] > 0.08) {
          const py = height - 2 - (peakSeg + 1) * stepY + segGap;
          ctx.fillStyle =
            theme === 'nous_os'
              ? '#F4F1EA'
              : theme === 'tdr_y2k'
                ? '#CCFF00'
                : theme === 'te_deck'
                  ? '#FF4F17'
                  : theme === 'acid_riso'
                    ? '#F5E628'
                    : '#FFFFFF';
          ctx.fillRect(x, py, barW, segH);
        }
      }
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [active, theme, frameRef, width, height]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      aria-hidden="true"
      style={{
        width: '100%',
        height,
        display: 'block',
        imageRendering: 'pixelated',
      }}
    />
  );
};

/* ============================================================================
   BOTTOM-EDGE SEEK STRIP
   A tall invisible grab zone along the bottom edge with a hairline that grows
   into a full scrubber on hover: click anywhere to jump, drag to scrub, wheel
   to nudge, with a hover bubble showing the time and lyric at that point.
   ============================================================================ */

const STAGE_SEEK_ACCENT: Record<ThemeId, string> = {
  nous_os: '#F2B84B',
  art_flood: '#E8A23C',
  tdr_y2k: '#CCFF00',
  te_deck: '#FF4F17',
  acid_riso: '#F5E628',
  prismatic: '#00F0FF',
};

interface StageSeekStripProps {
  accent: string;
  awake: boolean;
  displayPositionMs: number;
  effectiveDurationMs: number;
  progressPct: number;
  onPreview: (ms: number | null) => void;
  onCommit: (ms: number) => void;
  onActivity: () => void;
}

const StageSeekStrip: React.FC<StageSeekStripProps> = ({
  accent,
  awake,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  onPreview,
  onCommit,
  onActivity,
}) => {
  const draggingRef = useRef(false);
  const lastMsRef = useRef(0);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const canSeek = effectiveDurationMs > 0;
  const active = hovered || dragging;

  const msFromClientX = (el: HTMLElement, clientX: number): number => {
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * effectiveDurationMs);
  };

  const endDrag = (el: HTMLElement, pointerId: number, ms: number) => {
    draggingRef.current = false;
    setDragging(false);
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
    onCommit(ms);
  };

  return (
    <div
      role="slider"
      tabIndex={-1}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDurationMs)}
      aria-valuenow={Math.round(displayPositionMs)}
      onPointerEnter={() => {
        setHovered(true);
        onActivity();
      }}
      onPointerLeave={() => {
        setHovered(false);
        if (!draggingRef.current) hideSeekHover();
      }}
      onPointerDown={(e) => {
        if (!canSeek || e.button !== 0) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        setDragging(true);
        const ms = msFromClientX(e.currentTarget, e.clientX);
        lastMsRef.current = ms;
        onPreview(ms);
        showSeekHover(e, ms, true);
      }}
      onPointerMove={(e) => {
        if (!canSeek) return;
        const ms = msFromClientX(e.currentTarget, e.clientX);
        showSeekHover(e, ms, draggingRef.current);
        if (!draggingRef.current) return;
        lastMsRef.current = ms;
        onPreview(ms);
      }}
      onPointerUp={(e) => {
        if (!draggingRef.current) return;
        endDrag(e.currentTarget, e.pointerId, msFromClientX(e.currentTarget, e.clientX));
      }}
      onPointerCancel={(e) => {
        if (!draggingRef.current) return;
        hideSeekHover();
        endDrag(e.currentTarget, e.pointerId, lastMsRef.current);
      }}
      onWheel={(e) => {
        onActivity();
        wheelSeek(e);
      }}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        height: 22,
        zIndex: 232,
        cursor: canSeek ? 'pointer' : 'default',
        touchAction: 'none',
      }}
    >
      {/* Time readouts appear while hovering / scrubbing */}
      <div
        style={{
          position: 'absolute',
          left: 12,
          right: 12,
          bottom: 12,
          display: 'flex',
          justifyContent: 'space-between',
          fontFamily: 'var(--font-mono)',
          fontSize: 10.5,
          fontWeight: 600,
          fontVariantNumeric: 'tabular-nums',
          color: '#F4F1EA',
          textShadow: '0 1px 6px rgba(0, 0, 0, 0.95)',
          opacity: active ? 1 : 0,
          transform: active ? 'translate3d(0, 0, 0)' : 'translate3d(0, 3px, 0)',
          transition: 'opacity 160ms ease, transform 200ms cubic-bezier(0.16, 1, 0.3, 1)',
          pointerEvents: 'none',
        }}
      >
        <span>{formatSeekTime(displayPositionMs)}</span>
        <span>-{formatSeekTime(Math.max(0, effectiveDurationMs - displayPositionMs))}</span>
      </div>

      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          height: active ? 6 : 2,
          background: 'rgba(244, 241, 234, 0.16)',
          opacity: active ? 1 : awake ? 0.7 : 0.35,
          transition: 'height 180ms cubic-bezier(0.16, 1, 0.3, 1), opacity 260ms ease',
          pointerEvents: 'none',
        }}
      >
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: `${progressPct}%`,
            background: accent,
            boxShadow: active ? `0 0 10px ${accent}` : 'none',
          }}
        />
      </div>
    </div>
  );
};

/**
 * Interactive Pointer-Captured Scrubber (zero stutter, commits on release)
 */
interface StageScrubberProps {
  theme: ThemeId;
  displayPositionMs: number;
  effectiveDurationMs: number;
  progressPct: number;
  onPreview: (ms: number | null) => void;
  onCommit: (ms: number) => void;
  hairlineFullBleed?: boolean;
}

const StageScrubber: React.FC<StageScrubberProps> = ({
  theme,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  onPreview,
  onCommit,
  hairlineFullBleed = false,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const lastPreviewMsRef = useRef(displayPositionMs);

  const canSeek = effectiveDurationMs > 0;

  const msFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || effectiveDurationMs <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * effectiveDurationMs);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSeek || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    const ms = msFromClientX(e.clientX);
    lastPreviewMsRef.current = ms;
    onPreview(ms);
    showSeekHover(e, ms, true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    const ms = msFromClientX(e.clientX);
    showSeekHover(e, ms, draggingRef.current);
    if (!draggingRef.current) return;
    lastPreviewMsRef.current = ms;
    onPreview(ms);
  };

  const handlePointerLeave = () => {
    if (!draggingRef.current) hideSeekHover();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const ms = msFromClientX(e.clientX);
    lastPreviewMsRef.current = ms;
    onCommit(ms);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    onCommit(lastPreviewMsRef.current);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      onCommit(Math.min(effectiveDurationMs, displayPositionMs + 5000));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      onCommit(Math.max(0, displayPositionMs - 5000));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onCommit(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onCommit(effectiveDurationMs);
    }
  };

  // World-specific scrubber visuals
  if (hairlineFullBleed && theme === 'art_flood') {
    return (
      <div
        ref={trackRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDurationMs)}
        aria-valuenow={Math.round(displayPositionMs)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onWheel={wheelSeek}
        onKeyDown={handleKeyDown}
        style={{
          position: 'relative',
          width: '100%',
          height: 14,
          display: 'flex',
          alignItems: 'flex-end',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
        }}
      >
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: 2,
            background: 'rgba(250, 245, 236, 0.16)',
          }}
        >
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              bottom: 0,
              width: `${progressPct}%`,
              background: '#D64C34',
            }}
          />
          <div
            style={{
              position: 'absolute',
              top: -2,
              left: `${progressPct}%`,
              width: 6,
              height: 6,
              transform: 'translateX(-50%)',
              background: '#E8A23C',
            }}
          />
        </div>
      </div>
    );
  }

  if (theme === 'prismatic') {
    return (
      <div
        ref={trackRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDurationMs)}
        aria-valuenow={Math.round(displayPositionMs)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onWheel={wheelSeek}
        onKeyDown={handleKeyDown}
        style={{
          position: 'relative',
          width: '100%',
          height: 10,
          background: '#0A0616',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
          overflow: 'hidden',
        }}
      >
        {/* Unlit pixel grid */}
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: '2px 0',
            backgroundImage:
              'repeating-linear-gradient(90deg, rgba(255,255,255,0.10) 0 5px, transparent 5px 7px)',
          }}
        />
        {/* Full-width pixelated rainbow fill */}
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 2,
            bottom: 2,
            left: 0,
            width: `${progressPct}%`,
            background:
              'linear-gradient(90deg, #00F0FF 0%, #6366F1 24%, #FF2E88 52%, #FACC15 78%, #34D399 100%)',
            WebkitMaskImage:
              'repeating-linear-gradient(90deg, #000 0 5px, transparent 5px 7px)',
            maskImage: 'repeating-linear-gradient(90deg, #000 0 5px, transparent 5px 7px)',
          }}
        />
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: `${progressPct}%`,
            width: 3,
            transform: 'translateX(-50%)',
            background: '#FFFFFF',
          }}
        />
      </div>
    );
  }

  if (theme === 'acid_riso') {
    return (
      <div
        ref={trackRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDurationMs)}
        aria-valuenow={Math.round(displayPositionMs)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onWheel={wheelSeek}
        onKeyDown={handleKeyDown}
        style={{
          position: 'relative',
          width: '100%',
          height: 8,
          background: '#1E1B24',
          borderBottom: '1px solid #111014',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
        }}
      >
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: `${progressPct}%`,
            background: 'linear-gradient(90deg, #FF2A85 0%, #FF2A85 68%, #F5E628 100%)',
          }}
        />
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: -1,
            bottom: -1,
            left: `${progressPct}%`,
            width: 6,
            transform: 'translateX(-50%)',
            background: '#F5E628',
            border: '1px solid #111014',
          }}
        />
      </div>
    );
  }

  if (theme === 'te_deck') {
    return (
      <div
        ref={trackRef}
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDurationMs)}
        aria-valuenow={Math.round(displayPositionMs)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onWheel={wheelSeek}
        onKeyDown={handleKeyDown}
        style={{
          position: 'relative',
          width: '100%',
          height: 12,
          display: 'flex',
          alignItems: 'center',
          cursor: canSeek ? 'pointer' : 'default',
          touchAction: 'none',
        }}
      >
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: 4,
            background: '#1D221D',
            backgroundImage:
              'repeating-linear-gradient(90deg, rgba(245,242,234,0.12) 0 1px, transparent 1px 16px)',
          }}
        >
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              bottom: 0,
              width: `${progressPct}%`,
              background: '#00C4A7',
            }}
          />
          <div
            style={{
              position: 'absolute',
              top: -3,
              left: `${progressPct}%`,
              width: 6,
              height: 10,
              transform: 'translateX(-50%)',
              background: '#FF4F17',
              borderRadius: 1,
            }}
          />
        </div>
      </div>
    );
  }

  // Segmented Scrubber for `nous_os` (solar amber) & `tdr_y2k` (neon cyan -> acid lime)
  const segments = theme === 'tdr_y2k' ? 32 : 28;
  const litSegments = Math.round((progressPct / 100) * segments);

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="Track progress"
      aria-valuemin={0}
      aria-valuemax={Math.round(effectiveDurationMs)}
      aria-valuenow={Math.round(displayPositionMs)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onKeyDown={handleKeyDown}
      style={{
        position: 'relative',
        width: '100%',
        height: 14,
        display: 'grid',
        gridTemplateColumns: `repeat(${segments}, 1fr)`,
        gap: 2,
        alignItems: 'center',
        padding: '2px 0',
        cursor: canSeek ? 'pointer' : 'default',
        touchAction: 'none',
      }}
    >
      {Array.from({ length: segments }).map((_, i) => {
        const lit = i < litSegments;
        const isHead = i === litSegments - 1 && litSegments > 0;
        let fill = theme === 'tdr_y2k' ? 'rgba(0, 229, 255, 0.14)' : '#262344';
        if (lit) {
          if (theme === 'tdr_y2k') {
            fill = isHead || i >= segments * 0.75 ? '#CCFF00' : '#00E5FF';
          } else {
            fill = isHead ? '#F4F1EA' : '#F2B84B';
          }
        }
        return (
          <span
            key={i}
            aria-hidden="true"
            style={{
              height: isHead ? 10 : 7,
              background: fill,
              display: 'block',
            }}
          />
        );
      })}
    </div>
  );
};

/**
 * Stepped Volume Bar with Mute Toggle
 */
interface SteppedVolumeProps {
  volume: number;
  muted: boolean;
  onToggleMute: () => void;
  onSetVolume: (v: number) => void;
  activeColor: string;
  inactiveColor: string;
  iconColor: string;
  radius?: number;
}

const SteppedVolumeControl: React.FC<SteppedVolumeProps> = ({
  volume,
  muted,
  onToggleMute,
  onSetVolume,
  activeColor,
  inactiveColor,
  iconColor,
  radius = 0,
}) => {
  const barRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const effectiveVol = muted ? 0 : volume;
  const litBars =
    effectiveVol <= 0.001
      ? 0
      : Math.min(VOLUME_STEPS, Math.max(1, Math.round(effectiveVol * VOLUME_STEPS)));

  const applyFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const rel = clientX - rect.left;
    if (rel <= 2) {
      onSetVolume(0);
      return;
    }
    const step = Math.min(
      VOLUME_STEPS,
      Math.max(1, Math.ceil((rel / Math.max(1, rect.width)) * VOLUME_STEPS))
    );
    onSetVolume(step / VOLUME_STEPS);
  };

  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          onToggleMute();
        }}
        aria-label={muted ? 'Unmute (M)' : 'Mute (M)'}
        title={muted ? 'Unmute (M)' : 'Mute (M)'}
        style={{
          width: 22,
          height: 22,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: muted ? activeColor : iconColor,
          borderRadius: radius,
          cursor: 'pointer',
        }}
      >
        {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
      </button>

      <div
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label="Volume"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(effectiveVol * 100)}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          draggingRef.current = true;
          applyFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          applyFromClientX(e.clientX);
        }}
        onPointerUp={(e) => {
          if (!draggingRef.current) return;
          draggingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            onSetVolume(Math.min(1, effectiveVol + 1 / VOLUME_STEPS));
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            onSetVolume(Math.max(0, effectiveVol - 1 / VOLUME_STEPS));
          }
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'flex-end',
          gap: 2,
          height: 16,
          padding: '1px 2px',
          cursor: 'pointer',
          touchAction: 'none',
        }}
      >
        {Array.from({ length: VOLUME_STEPS }).map((_, idx) => {
          const lit = idx < litBars;
          const barHeight = 5 + Math.round((idx / (VOLUME_STEPS - 1)) * 9);
          return (
            <span
              key={idx}
              aria-hidden="true"
              style={{
                width: 4,
                height: barHeight,
                background: lit ? activeColor : inactiveColor,
                borderRadius: radius > 0 ? 1 : 0,
                display: 'block',
              }}
            />
          );
        })}
      </div>
    </div>
  );
};

/* ============================================================================
   WORLD 1 (DEFAULT): NOUS_OS — BEVELED OS NOW PLAYING MINI-WINDOW (420px)
   ============================================================================ */

const NousOsMiniWindow: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  telemetry,
  latestFrameRef,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => {
  const bevelKeyStyle = (primary = false, active = false): React.CSSProperties => ({
    height: 24,
    padding: primary ? '0 10px' : '0 7px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    fontFamily: 'var(--font-pixel-micro)',
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: '0.03em',
    background: primary ? '#F2B84B' : active ? '#415FD6' : '#1E1C38',
    color: primary ? '#121122' : '#F4F1EA',
    borderTop: primary
      ? '1px solid #FFE09E'
      : '1px solid rgba(244, 241, 234, 0.28)',
    borderLeft: primary
      ? '1px solid #FFE09E'
      : '1px solid rgba(244, 241, 234, 0.28)',
    borderRight: '1px solid #07060F',
    borderBottom: '1px solid #07060F',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });

  return (
    <section
      aria-label="Now Playing"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        bottom: 20,
        left: 20,
        width: 420,
        maxWidth: 'calc(100vw - 40px)',
        zIndex: 220,
        background: '#151428',
        color: '#F4F1EA',
        borderTop: '1px solid rgba(244, 241, 234, 0.36)',
        borderLeft: '1px solid rgba(244, 241, 234, 0.36)',
        borderRight: '1px solid #07060F',
        borderBottom: '1px solid #07060F',
        boxShadow:
          'inset 1px 1px 0 rgba(244, 241, 234, 0.10), inset -1px -1px 0 rgba(0, 0, 0, 0.65), 4px 4px 0 rgba(5, 4, 12, 0.80)',
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Pinstriped Silkscreen Classic OS Header */}
      <div
        style={{
          height: 22,
          padding: '0 8px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: '#1E1C3A',
          backgroundImage:
            'repeating-linear-gradient(0deg, rgba(244, 241, 234, 0.14) 0 1px, transparent 1px 3px)',
          borderBottom: '1px solid #090814',
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '0 6px',
            background: '#1E1C3A',
          }}
        >
          <span style={{ width: 6, height: 6, background: '#F2B84B', display: 'inline-block' }} />
          <span
            style={{
              fontFamily: 'var(--font-pixel-micro)',
              fontSize: 9.5,
              letterSpacing: '0.06em',
              color: '#F4F1EA',
            }}
          >
            NOW PLAYING // STAGE
          </span>
        </div>

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '0 5px',
            background: '#1E1C3A',
            fontFamily: 'var(--font-mono)',
            fontSize: 9.5,
            color: 'rgba(244, 241, 234, 0.66)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <span>{telemetry.fps}fps</span>
          <span>·</span>
          <span>{telemetry.bpm > 0 ? `${Math.round(telemetry.bpm)}bpm` : '--'}</span>
        </div>
      </div>

      {/* Window Content */}
      <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Cover (68x68) + Track Title/Artist + Live 16-Band Pixel Spectrum */}
        <div style={{ display: 'flex', gap: 12, alignItems: 'stretch' }}>
          <div
            style={{
              width: 68,
              height: 68,
              flexShrink: 0,
              overflow: 'hidden',
              borderTop: '1px solid #07060F',
              borderLeft: '1px solid #07060F',
              borderRight: '1px solid rgba(244, 241, 234, 0.28)',
              borderBottom: '1px solid rgba(244, 241, 234, 0.28)',
              background: '#0D0C1C',
            }}
          >
            <ArtworkPlate
              url={currentTrack?.artworkUrl}
              alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
              size={68}
              mode={artworkMode}
            />
          </div>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 4,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontFamily: 'var(--font-display)',
                    fontSize: 15,
                    fontWeight: 800,
                    lineHeight: 1.15,
                    color: '#F4F1EA',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {currentTrack?.title || 'No Track Loaded'}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--font-body)',
                    fontSize: 11.5,
                    color: '#B8B4CE',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    marginTop: 1,
                  }}
                >
                  {currentTrack?.artistName || '—'}
                </div>
              </div>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                <button
                  type="button"
                  disabled={!currentTrack}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onToggleFavorite();
                  }}
                  aria-label={isFavorite ? 'Remove favorite' : 'Favorite track'}
                  style={{
                    width: 22,
                    height: 22,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: isFavorite ? '#F2B84B' : 'rgba(244, 241, 234, 0.48)',
                    cursor: currentTrack ? 'pointer' : 'not-allowed',
                    flexShrink: 0,
                  }}
                >
                  <Heart size={12} fill={isFavorite ? 'currentColor' : 'none'} />
                </button>
                {currentTrack && (
                  <AddToPlaylistButton
                    track={currentTrack}
                    compact
                    placement="up"
                    align="left"
                    buttonClassName=""
                    buttonStyle={{
                      width: 22,
                      height: 22,
                      color: 'rgba(244, 241, 234, 0.62)',
                    }}
                  />
                )}
              </div>
            </div>

            {/* Live 16-Band Pixel Spectrum Canvas (Zero React Re-Renders) */}
            <div
              style={{
                borderTop: '1px solid #07060F',
                borderLeft: '1px solid #07060F',
                borderRight: '1px solid rgba(244, 241, 234, 0.22)',
                borderBottom: '1px solid rgba(244, 241, 234, 0.22)',
                padding: 2,
                background: '#0D0C1C',
              }}
            >
              <PixelSpectrumCanvas
                theme="nous_os"
                frameRef={latestFrameRef}
                width={308}
                height={24}
                isPlaying={isPlaying}
                active={visible}
              />
            </div>
          </div>
        </div>

        {/* Amber Segmented Scrubber + Timestamps */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              fontVariantNumeric: 'tabular-nums',
              color: '#F2B84B',
              minWidth: 32,
            }}
          >
            {formatTimeMs(displayPositionMs)}
          </span>
          <div style={{ flex: 1 }}>
            <StageScrubber
              theme="nous_os"
              displayPositionMs={displayPositionMs}
              effectiveDurationMs={effectiveDurationMs}
              progressPct={progressPct}
              onPreview={onScrubPreview}
              onCommit={onScrubCommit}
            />
          </div>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              fontVariantNumeric: 'tabular-nums',
              color: 'rgba(244, 241, 234, 0.62)',
              minWidth: 32,
              textAlign: 'right',
            }}
          >
            {formatTimeMs(effectiveDurationMs)}
          </span>
        </div>

        {/* Transport Keys (SHF | PREV | PAUSE (amber) | NEXT | RPT) + Stepped Volume */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingTop: 2,
          }}
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleShuffle();
              }}
              aria-pressed={shuffle}
              title="Shuffle"
              style={bevelKeyStyle(false, shuffle)}
            >
              SHF
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onPrev();
              }}
              title="Previous"
              style={bevelKeyStyle(false, false)}
            >
              PREV
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onTogglePlayPause();
              }}
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              style={bevelKeyStyle(true, false)}
            >
              {isPlaying ? 'PAUSE' : 'PLAY'}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onNext();
              }}
              title="Next"
              style={bevelKeyStyle(false, false)}
            >
              NEXT
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onCycleRepeat();
              }}
              title={`Repeat: ${repeatMode}`}
              style={bevelKeyStyle(false, repeatMode !== 'off')}
            >
              {repeatMode === 'one' ? 'RPT1' : 'RPT'}
            </button>
          </div>

          <SteppedVolumeControl
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            activeColor="#F2B84B"
            inactiveColor="#2C294A"
            iconColor="#C8C4DC"
          />
        </div>
      </div>
    </section>
  );
};

/* ============================================================================
   WORLD 2: ART_FLOOD — FULL-BLEED 2px HAIRLINE TERRACOTTA + MINIMAL COVER/DECK
   ============================================================================ */

const ArtFloodDeck: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  controlsOpen,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => (
  <div
    aria-hidden={!visible}
    onMouseEnter={() => onHoverChange(true)}
    onMouseLeave={() => onHoverChange(false)}
    style={{
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 220,
      background: 'linear-gradient(180deg, transparent 0%, rgba(12, 10, 9, 0.78) 100%)',
      opacity: visible ? 1 : 0,
      transform:
        visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
      pointerEvents: visible ? 'auto' : 'none',
      transition: reduceMotion
        ? 'none'
        : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
    }}
  >
    {/* Minimal Floating Cover + Editorial Metadata (Left) & Minimal Transport (Right) */}
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'space-between',
        gap: 20,
        padding: `14px ${controlsOpen ? STUDIO_INSPECTOR_CLEARANCE + 24 : 26}px 12px 26px`,
        transition: reduceMotion ? 'none' : 'padding-right 200ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
        <div
          style={{
            width: 54,
            height: 54,
            flexShrink: 0,
            overflow: 'hidden',
            border: '1px solid rgba(250, 245, 236, 0.22)',
          }}
        >
          <ArtworkPlate
            url={currentTrack?.artworkUrl}
            alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
            size={54}
            mode={artworkMode}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontFamily: 'var(--font-editorial)',
              fontSize: 22,
              fontWeight: 400,
              lineHeight: 1.1,
              color: '#FAF5EC',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              textShadow: '0 2px 10px rgba(0, 0, 0, 0.85)',
            }}
          >
            {currentTrack?.title || 'Silent Stage'}
          </div>
          <div
            style={{
              fontFamily: 'var(--font-body)',
              fontSize: 12,
              color: 'rgba(250, 245, 236, 0.72)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              marginTop: 2,
            }}
          >
            {currentTrack?.artistName || '—'}
            {currentTrack?.albumTitle ? ` · ${currentTrack.albumTitle}` : ''}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexShrink: 0 }}>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 10.5,
            color: 'rgba(250, 245, 236, 0.70)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {formatTimeMs(displayPositionMs)} / {formatTimeMs(effectiveDurationMs)}
        </span>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleShuffle();
            }}
            aria-label="Shuffle"
            style={{
              width: 26,
              height: 26,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: shuffle ? '#E8A23C' : 'rgba(250, 245, 236, 0.62)',
              cursor: 'pointer',
            }}
          >
            <Shuffle size={13} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onPrev();
            }}
            aria-label="Previous"
            style={{
              width: 28,
              height: 28,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#FAF5EC',
              cursor: 'pointer',
            }}
          >
            <SkipBack size={14} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onTogglePlayPause();
            }}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            style={{
              width: 32,
              height: 32,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#D64C34',
              color: '#FAF5EC',
              cursor: 'pointer',
            }}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onNext();
            }}
            aria-label="Next"
            style={{
              width: 28,
              height: 28,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#FAF5EC',
              cursor: 'pointer',
            }}
          >
            <SkipForward size={14} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onCycleRepeat();
            }}
            aria-label="Repeat"
            style={{
              width: 26,
              height: 26,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: repeatMode !== 'off' ? '#E8A23C' : 'rgba(250, 245, 236, 0.62)',
              cursor: 'pointer',
            }}
          >
            {repeatMode === 'one' ? <Repeat1 size={13} /> : <Repeat size={13} />}
          </button>
          <button
            type="button"
            disabled={!currentTrack}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleFavorite();
            }}
            aria-label="Favorite"
            style={{
              width: 26,
              height: 26,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: isFavorite ? '#D64C34' : 'rgba(250, 245, 236, 0.56)',
              cursor: currentTrack ? 'pointer' : 'not-allowed',
            }}
          >
            <Heart size={13} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>
          {currentTrack && (
            <AddToPlaylistButton
              track={currentTrack}
              compact
              placement="up"
              align="right"
              buttonClassName=""
              buttonStyle={{
                width: 26,
                height: 26,
                color: 'rgba(250, 245, 236, 0.72)',
              }}
            />
          )}
        </div>

        <SteppedVolumeControl
          volume={volume}
          muted={muted}
          onToggleMute={onToggleMute}
          onSetVolume={onSetVolume}
          activeColor="#D64C34"
          inactiveColor="rgba(250, 245, 236, 0.22)"
          iconColor="rgba(250, 245, 236, 0.72)"
        />
      </div>
    </div>

    {/* Full-Bleed 2px Hairline Terracotta Progress Bar along Bottom Edge */}
    <StageScrubber
      theme="art_flood"
      displayPositionMs={displayPositionMs}
      effectiveDurationMs={effectiveDurationMs}
      progressPct={progressPct}
      onPreview={onScrubPreview}
      onCommit={onScrubCommit}
      hairlineFullBleed
    />
  </div>
);

/* ============================================================================
   WORLD 3: TDR_Y2K — SHARP CHAMFERED WIPEOUT CORNER TELEMETRY MODULE
   ============================================================================ */

const TdrY2kDeck: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  telemetry,
  latestFrameRef,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => {
  const keyStyle = (primary = false, active = false): React.CSSProperties => ({
    height: 24,
    padding: primary ? '0 10px' : '0 7px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontFamily: 'var(--font-pixel-micro)',
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: '0.04em',
    background: primary ? '#CCFF00' : active ? '#00E5FF' : '#111624',
    color: primary || active ? '#08090E' : '#E8F7FF',
    border: primary
      ? '1px solid #CCFF00'
      : active
        ? '1px solid #00E5FF'
        : '1px solid rgba(0, 229, 255, 0.32)',
    cursor: 'pointer',
  });

  return (
    <section
      aria-label="Now Playing"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        bottom: 20,
        left: 20,
        width: 430,
        maxWidth: 'calc(100vw - 40px)',
        zIndex: 220,
        color: '#EDF7FF',
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Chamfered Background Shell (separate so upward popovers are never clipped by clipPath) */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          background: '#08090E',
          border: '1px solid rgba(0, 229, 255, 0.48)',
          clipPath:
            'polygon(12px 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%, 0 12px)',
          pointerEvents: 'none',
          zIndex: 0,
        }}
      />

      {/* Top Micro-Telemetry Strip */}
      <div
        style={{
          position: 'relative',
          zIndex: 1,
          height: 22,
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: '#0E121E',
          borderBottom: '1px solid rgba(0, 229, 255, 0.28)',
          clipPath: 'polygon(12px 0, 100% 0, 100% 100%, 0 100%, 0 12px)',
          fontFamily: 'var(--font-pixel-micro)',
          fontSize: 9,
          letterSpacing: '0.07em',
        }}
      >
        <span style={{ color: '#CCFF00' }}>SYN // DECK-01</span>
        <span style={{ color: '#00E5FF', fontVariantNumeric: 'tabular-nums' }}>
          {telemetry.bpm > 0 ? `${Math.round(telemetry.bpm)} BPM` : 'SYNC'} · {telemetry.fps}HZ
        </span>
      </div>

      <div style={{ position: 'relative', zIndex: 1, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'stretch' }}>
          <div
            style={{
              width: 64,
              height: 64,
              flexShrink: 0,
              overflow: 'hidden',
              border: '1px solid #00E5FF',
            }}
          >
            <ArtworkPlate
              url={currentTrack?.artworkUrl}
              alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
              size={64}
              mode={artworkMode}
            />
          </div>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontFamily: 'var(--font-display)',
                    fontSize: 15,
                    fontWeight: 800,
                    lineHeight: 1.12,
                    color: '#FFFFFF',
                    textTransform: 'uppercase',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {currentTrack?.title || 'NO SIGNAL'}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 10.5,
                    color: '#00E5FF',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {currentTrack?.artistName || '---'}
                </div>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  disabled={!currentTrack}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onToggleFavorite();
                  }}
                  aria-label="Favorite"
                  style={{
                    color: isFavorite ? '#CCFF00' : 'rgba(0, 229, 255, 0.45)',
                    cursor: currentTrack ? 'pointer' : 'not-allowed',
                    display: 'inline-flex',
                  }}
                >
                  <Heart size={12} fill={isFavorite ? 'currentColor' : 'none'} />
                </button>
                {currentTrack && (
                  <AddToPlaylistButton
                    track={currentTrack}
                    compact
                    placement="up"
                    align="left"
                    buttonClassName=""
                    buttonStyle={{
                      width: 22,
                      height: 22,
                      color: 'rgba(0, 229, 255, 0.72)',
                    }}
                  />
                )}
              </div>
            </div>

            <div style={{ border: '1px solid rgba(0, 229, 255, 0.25)', padding: 2, background: '#05060A' }}>
              <PixelSpectrumCanvas
                theme="tdr_y2k"
                frameRef={latestFrameRef}
                width={318}
                height={22}
                isPlaying={isPlaying}
                active={visible}
              />
            </div>
          </div>
        </div>

        {/* Segmented Neon Cyan / Acid-Lime Scrubber */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            style={{
              fontFamily: 'var(--font-pixel-micro)',
              fontSize: 9,
              color: '#CCFF00',
              minWidth: 34,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(displayPositionMs)}
          </span>
          <div style={{ flex: 1 }}>
            <StageScrubber
              theme="tdr_y2k"
              displayPositionMs={displayPositionMs}
              effectiveDurationMs={effectiveDurationMs}
              progressPct={progressPct}
              onPreview={onScrubPreview}
              onCommit={onScrubCommit}
            />
          </div>
          <span
            style={{
              fontFamily: 'var(--font-pixel-micro)',
              fontSize: 9,
              color: '#00E5FF',
              minWidth: 34,
              textAlign: 'right',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(effectiveDurationMs)}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onToggleShuffle(); }} style={keyStyle(false, shuffle)}>
              SHF
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onPrev(); }} style={keyStyle(false, false)}>
              PRV
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onTogglePlayPause(); }} style={keyStyle(true, false)}>
              {isPlaying ? 'PAUSE' : 'PLAY'}
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onNext(); }} style={keyStyle(false, false)}>
              NXT
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onCycleRepeat(); }} style={keyStyle(false, repeatMode !== 'off')}>
              {repeatMode === 'one' ? 'RP1' : 'RPT'}
            </button>
          </div>

          <SteppedVolumeControl
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            activeColor="#CCFF00"
            inactiveColor="rgba(0, 229, 255, 0.18)"
            iconColor="#00E5FF"
          />
        </div>
      </div>
    </section>
  );
};

/* ============================================================================
   WORLD 4: TE_DECK — SCULPTED MATTE ANODIZED GRAPHITE HARDWARE DECK (1280px)
   ============================================================================ */

const TeHardwareDeck: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  telemetry,
  latestFrameRef,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => {
  const hwKeyStyle = (primary = false, active = false): React.CSSProperties => ({
    height: 32,
    minWidth: primary ? 48 : 34,
    padding: primary ? '0 12px' : '0 8px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 2,
    background: primary ? '#FF4F17' : active ? '#00C4A7' : '#32312D',
    color: primary || active ? '#121210' : '#F5F2EA',
    border: primary
      ? '1px solid #FF7345'
      : active
        ? '1px solid #3CE0C7'
        : '1px solid #484640',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 2px 0 #141412',
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    cursor: 'pointer',
  });

  const screwPipStyle = (pos: React.CSSProperties): React.CSSProperties => ({
    position: 'absolute',
    width: 6,
    height: 6,
    border: '1px solid #4F4D46',
    background: '#191917',
    borderRadius: 1,
    ...pos,
  });

  return (
    <section
      aria-label="Hardware Deck"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        bottom: 20,
        left: '50%',
        transform:
          visible || reduceMotion
            ? 'translate3d(-50%, 0, 0)'
            : 'translate3d(-50%, 6px, 0)',
        width: 'min(1280px, calc(100vw - 40px))',
        zIndex: 220,
        background: '#252522',
        color: '#F5F2EA',
        border: '1px solid #42403B',
        borderRadius: 2,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 8px 0 rgba(10, 10, 9, 0.58)',
        padding: '12px 20px',
        display: 'grid',
        gridTemplateColumns: 'minmax(200px, 280px) 1fr auto',
        alignItems: 'center',
        gap: 18,
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* 4 Corner Machined Screw Pips */}
      <span aria-hidden="true" style={screwPipStyle({ top: 5, left: 5 })} />
      <span aria-hidden="true" style={screwPipStyle({ top: 5, right: 5 })} />
      <span aria-hidden="true" style={screwPipStyle({ bottom: 5, left: 5 })} />
      <span aria-hidden="true" style={screwPipStyle({ bottom: 5, right: 5 })} />

      {/* Left: Recessed Cover + Track Readout */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <div
          style={{
            width: 54,
            height: 54,
            flexShrink: 0,
            overflow: 'hidden',
            border: '1px solid #121210',
            borderRadius: 2,
            background: '#141412',
          }}
        >
          <ArtworkPlate
            url={currentTrack?.artworkUrl}
            alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
            size={54}
            mode={artworkMode}
          />
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontFamily: 'var(--font-body)',
              fontSize: 14,
              fontWeight: 700,
              color: '#F5F2EA',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {currentTrack?.title || 'NO TRACK'}
          </div>
          <div
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: '#A8A59B',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              marginTop: 2,
            }}
          >
            {currentTrack?.artistName || '—'}
          </div>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            disabled={!currentTrack}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleFavorite();
            }}
            aria-label="Favorite"
            style={{
              color: isFavorite ? '#FF4F17' : '#7E7B72',
              cursor: currentTrack ? 'pointer' : 'not-allowed',
              display: 'inline-flex',
              flexShrink: 0,
            }}
          >
            <Heart size={13} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>
          {currentTrack && (
            <AddToPlaylistButton
              track={currentTrack}
              compact
              placement="up"
              align="left"
              buttonClassName=""
              buttonStyle={{
                width: 22,
                height: 22,
                color: '#A8A59B',
              }}
            />
          )}
        </div>
      </div>

      {/* Center: Recessed OLED Readout Window (Spectrum + Timeline + Timestamps) */}
      <div
        style={{
          background: '#0B0D0B',
          border: '1px solid #121210',
          boxShadow: 'inset 0 2px 6px rgba(0, 0, 0, 0.75)',
          borderRadius: 2,
          padding: '7px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          minWidth: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              fontWeight: 600,
              color: '#00C4A7',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(displayPositionMs)}
          </span>
          <div style={{ width: 140 }}>
            <PixelSpectrumCanvas
              theme="te_deck"
              frameRef={latestFrameRef}
              width={140}
              height={16}
              isPlaying={isPlaying}
              active={visible}
            />
          </div>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              color: '#7E8F85',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {telemetry.bpm > 0 ? `${Math.round(telemetry.bpm)}BPM · ` : ''}
            {formatTimeMs(effectiveDurationMs)}
          </span>
        </div>

        <StageScrubber
          theme="te_deck"
          displayPositionMs={displayPositionMs}
          effectiveDurationMs={effectiveDurationMs}
          progressPct={progressPct}
          onPreview={onScrubPreview}
          onCommit={onScrubCommit}
        />
      </div>

      {/* Right: Sculpted Hardware Keys (Safety-Orange Play/Pause) + Stepped Volume */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleShuffle();
            }}
            title="Shuffle"
            style={hwKeyStyle(false, shuffle)}
          >
            <Shuffle size={12} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onPrev();
            }}
            title="Previous"
            style={hwKeyStyle(false, false)}
          >
            <SkipBack size={13} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onTogglePlayPause();
            }}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            style={hwKeyStyle(true, false)}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onNext();
            }}
            title="Next"
            style={hwKeyStyle(false, false)}
          >
            <SkipForward size={13} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onCycleRepeat();
            }}
            title={`Repeat: ${repeatMode}`}
            style={hwKeyStyle(false, repeatMode !== 'off')}
          >
            {repeatMode === 'one' ? <Repeat1 size={12} /> : <Repeat size={12} />}
          </button>
        </div>

        <SteppedVolumeControl
          volume={volume}
          muted={muted}
          onToggleMute={onToggleMute}
          onSetVolume={onSetVolume}
          activeColor="#FF4F17"
          inactiveColor="#3D3C37"
          iconColor="#D4D0C5"
          radius={2}
        />
      </div>
    </section>
  );
};

/* ============================================================================
   WORLD 5: ACID_RISO — RAW #111014 CARBON-INK + PINK/YELLOW PROGRESS STRIP
   ============================================================================ */

const AcidRisoDeck: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  latestFrameRef,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => {
  const risoKey = (primary = false, active = false): React.CSSProperties => ({
    height: 28,
    minWidth: primary ? 44 : 30,
    padding: primary ? '0 10px' : '0 6px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: primary ? '#FF2A85' : active ? '#F5E628' : '#1A1820',
    color: primary || active ? '#111014' : '#F7F4EC',
    border: primary
      ? '1px solid #FF2A85'
      : active
        ? '1px solid #F5E628'
        : '1px solid rgba(247, 244, 236, 0.24)',
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    cursor: 'pointer',
  });

  return (
    <section
      aria-label="Now Playing"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 220,
        background: '#111014',
        color: '#F7F4EC',
        borderTop: '2px solid #F5E628',
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Fluorescent Pink + Acid Yellow Full-Width Progress Track */}
      <StageScrubber
        theme="acid_riso"
        displayPositionMs={displayPositionMs}
        effectiveDurationMs={effectiveDurationMs}
        progressPct={progressPct}
        onPreview={onScrubPreview}
        onCommit={onScrubCommit}
      />

      <div
        style={{
          padding: '10px 18px',
          display: 'grid',
          gridTemplateColumns: 'minmax(200px, 1fr) auto minmax(200px, 1fr)',
          alignItems: 'center',
          gap: 16,
        }}
      >
        {/* Left: Cover + Track Info */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div
            style={{
              width: 48,
              height: 48,
              flexShrink: 0,
              overflow: 'hidden',
              border: '1px solid #F7F4EC',
              boxShadow: '2px 2px 0 #FF2A85',
            }}
          >
            <ArtworkPlate
              url={currentTrack?.artworkUrl}
              alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
              size={48}
              mode={artworkMode}
            />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: 15,
                fontWeight: 800,
                color: '#F7F4EC',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.title || 'NO TRACK'}
            </div>
            <div
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 10.5,
                color: '#F5E628',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.artistName || '—'}
            </div>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              disabled={!currentTrack}
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleFavorite();
              }}
              aria-label="Favorite"
              style={{
                color: isFavorite ? '#FF2A85' : 'rgba(247, 244, 236, 0.45)',
                cursor: currentTrack ? 'pointer' : 'not-allowed',
                display: 'inline-flex',
              }}
            >
              <Heart size={13} fill={isFavorite ? 'currentColor' : 'none'} />
            </button>
            {currentTrack && (
              <AddToPlaylistButton
                track={currentTrack}
                compact
                placement="up"
                align="left"
                buttonClassName=""
                buttonStyle={{
                  width: 22,
                  height: 22,
                  color: 'rgba(247, 244, 236, 0.72)',
                }}
              />
            )}
          </div>
        </div>

        {/* Center: Bold Carbon-Ink Transport + Timestamps */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: '#F5E628',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(displayPositionMs)}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onToggleShuffle(); }} style={risoKey(false, shuffle)} title="Shuffle">
              <Shuffle size={12} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onPrev(); }} style={risoKey(false, false)} title="Previous">
              <SkipBack size={13} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onTogglePlayPause(); }} style={risoKey(true, false)} title={isPlaying ? 'Pause' : 'Play'}>
              {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onNext(); }} style={risoKey(false, false)} title="Next">
              <SkipForward size={13} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onCycleRepeat(); }} style={risoKey(false, repeatMode !== 'off')} title="Repeat">
              {repeatMode === 'one' ? <Repeat1 size={12} /> : <Repeat size={12} />}
            </button>
          </div>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: 'rgba(247, 244, 236, 0.62)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(effectiveDurationMs)}
          </span>
        </div>

        {/* Right: 16-Band Riso Spectrum + Stepped Volume */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 14 }}>
          <div style={{ width: 120, border: '1px solid rgba(245, 230, 40, 0.30)', padding: 2 }}>
            <PixelSpectrumCanvas
              theme="acid_riso"
              frameRef={latestFrameRef}
              width={116}
              height={22}
              isPlaying={isPlaying}
              active={visible}
            />
          </div>
          <SteppedVolumeControl
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            activeColor="#FF2A85"
            inactiveColor="rgba(247, 244, 236, 0.18)"
            iconColor="#F5E628"
          />
        </div>
      </div>
    </section>
  );
};

/* ============================================================================
   WORLD 6: PRISMATIC — VELVET-BLACK + CYAN/MAGENTA EDGES + PIXEL RAINBOW BAR
   ============================================================================ */

const PrismaticDeck: React.FC<WorldDeckProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  shuffle,
  repeatMode,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  latestFrameRef,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onHoverChange,
}) => {
  const prismKey = (primary = false, active = false): React.CSSProperties => ({
    height: 28,
    minWidth: primary ? 44 : 30,
    padding: primary ? '0 10px' : '0 6px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: primary ? '#FF2E88' : active ? '#00F0FF' : 'rgba(255, 255, 255, 0.06)',
    color: primary ? '#FAF7FF' : active ? '#0A0616' : '#FAF7FF',
    border: primary
      ? '1px solid #FF2E88'
      : active
        ? '1px solid #00F0FF'
        : '1px solid rgba(0, 240, 255, 0.28)',
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    cursor: 'pointer',
  });

  return (
    <section
      aria-label="Now Playing"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 220,
        background: 'rgba(10, 6, 22, 0.84)',
        color: '#FAF7FF',
        borderTop: '2px solid transparent',
        borderImage: 'linear-gradient(90deg, #00F0FF 0%, #9B5CFF 50%, #FF2E88 100%) 1',
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Full-Width Pixelated Rainbow Progress Bar */}
      <StageScrubber
        theme="prismatic"
        displayPositionMs={displayPositionMs}
        effectiveDurationMs={effectiveDurationMs}
        progressPct={progressPct}
        onPreview={onScrubPreview}
        onCommit={onScrubCommit}
      />

      <div
        style={{
          padding: '9px 18px',
          display: 'grid',
          gridTemplateColumns: 'minmax(200px, 1fr) auto minmax(200px, 1fr)',
          alignItems: 'center',
          gap: 16,
        }}
      >
        {/* Left: Cover + Title/Artist */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div
            style={{
              width: 48,
              height: 48,
              flexShrink: 0,
              overflow: 'hidden',
              border: '1px solid #00F0FF',
              boxShadow: '2px 2px 0 rgba(255, 46, 136, 0.72)',
            }}
          >
            <ArtworkPlate
              url={currentTrack?.artworkUrl}
              alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
              size={48}
              mode={artworkMode}
            />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: 15,
                fontWeight: 800,
                color: '#FAF7FF',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.title || 'No Track'}
            </div>
            <div
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 10.5,
                color: '#00F0FF',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.artistName || '—'}
            </div>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              disabled={!currentTrack}
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleFavorite();
              }}
              aria-label="Favorite"
              style={{
                color: isFavorite ? '#FF2E88' : 'rgba(250, 247, 255, 0.48)',
                cursor: currentTrack ? 'pointer' : 'not-allowed',
                display: 'inline-flex',
              }}
            >
              <Heart size={13} fill={isFavorite ? 'currentColor' : 'none'} />
            </button>
            {currentTrack && (
              <AddToPlaylistButton
                track={currentTrack}
                compact
                placement="up"
                align="left"
                buttonClassName=""
                buttonStyle={{
                  width: 22,
                  height: 22,
                  color: 'rgba(250, 247, 255, 0.68)',
                }}
              />
            )}
          </div>
        </div>

        {/* Center: Transport + Timestamps */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: '#00F0FF',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(displayPositionMs)}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onToggleShuffle(); }} style={prismKey(false, shuffle)} title="Shuffle">
              <Shuffle size={12} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onPrev(); }} style={prismKey(false, false)} title="Previous">
              <SkipBack size={13} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onTogglePlayPause(); }} style={prismKey(true, false)} title={isPlaying ? 'Pause' : 'Play'}>
              {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onNext(); }} style={prismKey(false, false)} title="Next">
              <SkipForward size={13} />
            </button>
            <button type="button" onClick={(e) => { e.currentTarget.blur(); onCycleRepeat(); }} style={prismKey(false, repeatMode !== 'off')} title="Repeat">
              {repeatMode === 'one' ? <Repeat1 size={12} /> : <Repeat size={12} />}
            </button>
          </div>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: 'rgba(218, 210, 242, 0.70)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatTimeMs(effectiveDurationMs)}
          </span>
        </div>

        {/* Right: 16-Band Rainbow Spectrum + Stepped Volume */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 14 }}>
          <div style={{ width: 120, border: '1px solid rgba(0, 240, 255, 0.34)', padding: 2 }}>
            <PixelSpectrumCanvas
              theme="prismatic"
              frameRef={latestFrameRef}
              width={116}
              height={22}
              isPlaying={isPlaying}
              active={visible}
            />
          </div>
          <SteppedVolumeControl
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            activeColor="#00F0FF"
            inactiveColor="rgba(255, 255, 255, 0.16)"
            iconColor="#FF2E88"
          />
        </div>
      </div>
    </section>
  );
};

/* ============================================================================
   DEFAULT FULLSCREEN MODE: FLOATING TELEMETRY PILL + SHARP MATTE BOTTOM-LEFT PLAQUE
   (Pairs with Synaptic Fluid / Infrared Signal & right-hand Instrument Serif lyrics)
   ============================================================================ */

interface PlaqueTelemetryPillProps {
  visible: boolean;
  reduceMotion: boolean;
  family: VisualizerFamily;
  palette: VisualizerPalette;
  telemetry: TelemetryHudData;
  onCycleFamily: () => void;
  onCyclePalette: () => void;
  onHoverChange: (hovered: boolean) => void;
}

const PlaqueTelemetryPill: React.FC<PlaqueTelemetryPillProps> = ({
  visible,
  reduceMotion,
  family,
  palette,
  telemetry,
  onCycleFamily,
  onCyclePalette,
  onHoverChange,
}) => {
  const familyMeta =
    VISUALIZER_FAMILY_META.find((m) => m.id === family) ?? VISUALIZER_FAMILY_META[2];
  const palName =
    palette === 'album_auto' ? 'Album Auto' : (VISUALIZER_PALETTES[palette]?.name ?? palette);

  return (
    <div
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        top: 16,
        left: 20,
        zIndex: 225,
        display: 'inline-flex',
        alignItems: 'stretch',
        background: 'rgba(13, 12, 22, 0.90)',
        border: '1px solid rgba(245, 239, 228, 0.24)',
        boxShadow: '2px 2px 0 rgba(0, 0, 0, 0.65)',
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, -6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          onCycleFamily();
        }}
        title="Click to cycle visualizer family (1–5)"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 7,
          padding: '5px 11px',
          borderRight: '1px solid rgba(245, 239, 228, 0.16)',
          color: '#F6F1E4',
          fontFamily: 'var(--font-display)',
          fontSize: 11.5,
          fontWeight: 800,
          letterSpacing: '0.01em',
          cursor: 'pointer',
        }}
      >
        <span
          aria-hidden="true"
          style={{ width: 6, height: 6, background: '#FF4D2A', display: 'inline-block' }}
        />
        <span>{familyMeta.name}</span>
      </button>

      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          onCyclePalette();
        }}
        title="Click to cycle color palette (P)"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '5px 10px',
          borderRight: '1px solid rgba(245, 239, 228, 0.16)',
          color: 'rgba(245, 239, 228, 0.80)',
          fontFamily: 'var(--font-body)',
          fontSize: 11,
          fontWeight: 500,
          cursor: 'pointer',
        }}
      >
        {palName}
      </button>

      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '5px 10px',
          borderRight: '1px solid rgba(245, 239, 228, 0.16)',
          fontFamily: 'var(--font-mono)',
          fontSize: 10.5,
          fontVariantNumeric: 'tabular-nums',
          color: 'rgba(245, 239, 228, 0.66)',
        }}
      >
        {telemetry.fps} fps
      </span>

      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '5px 10px',
          fontFamily: 'var(--font-mono)',
          fontSize: 10.5,
          fontVariantNumeric: 'tabular-nums',
          color: 'rgba(245, 239, 228, 0.66)',
        }}
      >
        {telemetry.bpm > 0 ? `${Math.round(telemetry.bpm)} bpm` : '-- bpm'}
      </span>
    </div>
  );
};

interface EditorialMattePlaqueProps extends WorldDeckProps {
  family: VisualizerFamily;
  setFamily: (f: VisualizerFamily) => void;
  isOsFullscreen: boolean;
  hasDisplayableLyrics: boolean;
  lyricsVisible: boolean;
  onToggleOsFullscreen: () => void;
  onToggleControls: () => void;
  onToggleHud: () => void;
  onToggleLyrics: () => void;
  onExit: () => void;
}

const EditorialMattePlaque: React.FC<EditorialMattePlaqueProps> = ({
  visible,
  reduceMotion,
  currentTrack,
  artworkMode,
  isPlaying,
  isFavorite,
  volume,
  muted,
  displayPositionMs,
  effectiveDurationMs,
  progressPct,
  controlsOpen,
  family,
  setFamily,
  isOsFullscreen,
  hasDisplayableLyrics,
  lyricsVisible,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleFavorite,
  onToggleMute,
  onSetVolume,
  onScrubPreview,
  onScrubCommit,
  onToggleOsFullscreen,
  onToggleControls,
  onToggleHud,
  onToggleLyrics,
  onExit,
  onHoverChange,
}) => {
  const accent = '#FF4D2A';
  const inkOnAccent = '#12101A';
  const queueOpen = useNavigationStore((s) => s.queueDrawerOpen);

  const formatLine = currentTrack
    ? [
        currentTrack.format ? currentTrack.format.toUpperCase() : null,
        currentTrack.bitrateKbps ? `${currentTrack.bitrateKbps} kbps` : null,
        currentTrack.provider.charAt(0).toUpperCase() + currentTrack.provider.slice(1),
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Standby';

  const btnStyle = (primary = false, active = false): React.CSSProperties => ({
    width: 28,
    height: 28,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: primary || active ? `1px solid ${accent}` : '1px solid rgba(245, 239, 228, 0.22)',
    background: primary ? accent : active ? 'rgba(255, 77, 42, 0.16)' : '#151321',
    color: primary ? inkOnAccent : active ? accent : '#F2ECE0',
    cursor: 'pointer',
  });

  const actionBtnStyle = (active = false): React.CSSProperties => ({
    height: 26,
    padding: '0 9px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    border: active ? `1px solid ${accent}` : '1px solid rgba(245, 239, 228, 0.22)',
    background: active ? accent : '#151321',
    color: active ? inkOnAccent : '#F2ECE0',
    fontFamily: 'var(--font-body)',
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });

  return (
    <section
      aria-label="Now Playing Plaque"
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        position: 'absolute',
        bottom: 24,
        left: 24,
        width: 416,
        maxWidth: 'calc(100vw - 48px)',
        zIndex: 220,
        background: 'rgba(13, 12, 22, 0.94)',
        border: '1px solid rgba(245, 239, 228, 0.28)',
        boxShadow: '3px 3px 0 0 rgba(0, 0, 0, 0.65)',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 13,
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, 6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Top Row: Album Art + Bold Title / Artist / Italic Album / Format */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
        <div
          style={{
            flexShrink: 0,
            width: 104,
            height: 104,
            overflow: 'hidden',
            border: '1px solid rgba(245, 239, 228, 0.28)',
            boxShadow: '2px 2px 0 0 rgba(0, 0, 0, 0.65)',
          }}
        >
          <ArtworkPlate
            url={currentTrack?.artworkUrl}
            alt={currentTrack?.albumTitle || currentTrack?.title || 'Now Playing'}
            size={104}
            mode={artworkMode}
          />
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            minWidth: 0,
            minHeight: 104,
            flex: 1,
            gap: 4,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <h1
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: 20,
                fontWeight: 800,
                lineHeight: 1.08,
                letterSpacing: '-0.02em',
                color: '#F6F1E4',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              {currentTrack?.title || 'Silent Stage'}
            </h1>
            <div
              style={{
                fontFamily: 'var(--font-body)',
                fontSize: 12.5,
                fontWeight: 500,
                color: '#DCD3C4',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.artistName || '—'}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div
              style={{
                fontFamily: 'var(--font-editorial)',
                fontStyle: 'italic',
                fontSize: 15,
                lineHeight: 1.15,
                color: 'rgba(245, 239, 228, 0.72)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {currentTrack?.albumTitle || ''}
            </div>
            <div
              className="font-mono"
              style={{
                fontSize: 9.5,
                color: 'rgba(245, 239, 228, 0.48)',
                letterSpacing: '0.03em',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {formatLine}
            </div>
          </div>
        </div>
      </div>

      {/* Scrubber Row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          paddingTop: 10,
          borderTop: '1px solid rgba(245, 239, 228, 0.16)',
        }}
      >
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            fontVariantNumeric: 'tabular-nums',
            color: 'rgba(245, 239, 228, 0.72)',
            minWidth: 32,
          }}
        >
          {formatTimeMs(displayPositionMs)}
        </span>
        <div style={{ flex: 1 }}>
          <StageScrubber
            theme="te_deck"
            displayPositionMs={displayPositionMs}
            effectiveDurationMs={effectiveDurationMs}
            progressPct={progressPct}
            onPreview={onScrubPreview}
            onCommit={onScrubCommit}
          />
        </div>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            fontVariantNumeric: 'tabular-nums',
            color: 'rgba(245, 239, 228, 0.56)',
            minWidth: 32,
            textAlign: 'right',
          }}
        >
          {formatTimeMs(effectiveDurationMs)}
        </span>
      </div>

      {/* Controls Row 1: Transport + Heart + Playlist + Vol  |  [1][2][3][4][5] Visualizer Switcher */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onPrev();
            }}
            aria-label="Previous"
            title="Previous"
            style={btnStyle(false, false)}
          >
            <SkipBack size={12} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onTogglePlayPause();
            }}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            style={btnStyle(true, false)}
          >
            {isPlaying ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onNext();
            }}
            aria-label="Next"
            title="Next"
            style={btnStyle(false, false)}
          >
            <SkipForward size={12} />
          </button>
          <button
            type="button"
            disabled={!currentTrack}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleFavorite();
            }}
            aria-label="Favorite"
            title={isFavorite ? 'Remove from Liked' : 'Like track'}
            style={btnStyle(false, isFavorite)}
          >
            <Heart size={12} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>
          {currentTrack && (
            <AddToPlaylistButton
              track={currentTrack}
              compact
              placement="up"
              align="left"
              buttonClassName=""
              buttonStyle={btnStyle(false, false)}
            />
          )}
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              useNavigationStore.getState().toggleQueueDrawer();
            }}
            aria-label="Up Next queue"
            title="Up Next queue (Q)"
            style={btnStyle(false, queueOpen)}
          >
            <ListMusic size={12} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleMute();
            }}
            aria-label={muted ? 'Unmute' : 'Mute'}
            title={muted ? 'Unmute (M)' : `Mute (${Math.round(volume * 100)}%)`}
            onWheel={(e) => {
              const delta = e.deltaY < 0 ? 0.05 : -0.05;
              const base = muted ? 0 : volume;
              onSetVolume(Math.max(0, Math.min(1, Math.round((base + delta) * 100) / 100)));
            }}
            style={btnStyle(false, muted)}
          >
            {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
          </button>
        </div>

        {/* Inline [1 2 3 4 5] Visualizer Family Selector */}
        <div
          role="group"
          aria-label="Visualizer Family"
          style={{ display: 'inline-flex', alignItems: 'center' }}
        >
          {VISUALIZER_FAMILY_META.map((item, idx) => {
            const active = family === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={(e) => {
                  e.currentTarget.blur();
                  setFamily(item.id);
                }}
                title={`[${item.hotkey}] ${item.name}`}
                style={{
                  width: 24,
                  height: 28,
                  marginLeft: idx > 0 ? -1 : 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10.5,
                  fontWeight: active ? 700 : 500,
                  background: active ? accent : '#151321',
                  color: active ? inkOnAccent : 'rgba(245, 239, 228, 0.72)',
                  border: active ? `1px solid ${accent}` : '1px solid rgba(245, 239, 228, 0.22)',
                  position: 'relative',
                  zIndex: active ? 1 : 0,
                  cursor: 'pointer',
                }}
              >
                {item.hotkey}
              </button>
            );
          })}
        </div>
      </div>

      {/* Controls Row 2: [⤢ Fullscreen] [Studio] [Lyrics] [Hide HUD] [× Exit] */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleOsFullscreen();
            }}
            title={isOsFullscreen ? 'Exit Monitor Fullscreen (F11)' : 'True Monitor Fullscreen (F11)'}
            aria-label={isOsFullscreen ? 'Exit Monitor Fullscreen' : 'Enter Monitor Fullscreen'}
            style={actionBtnStyle(isOsFullscreen)}
          >
            {isOsFullscreen ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
            <span>{isOsFullscreen ? 'Window' : 'Fullscreen'}</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleControls();
            }}
            title="Shader Studio (C)"
            style={actionBtnStyle(controlsOpen)}
          >
            <SlidersHorizontal size={11} />
            <span>Studio</span>
          </button>

          {hasDisplayableLyrics && (
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleLyrics();
              }}
              title="Toggle Lyrics (L)"
              style={actionBtnStyle(lyricsVisible)}
            >
              <AlignLeft size={11} />
              <span>Lyrics</span>
            </button>
          )}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleHud();
            }}
            title="Hide Controls — keeps song info & lyrics visible (H)"
            aria-label="Hide HUD Controls"
            style={actionBtnStyle(false)}
          >
            <EyeOff size={11} />
            <span>Hide</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onExit();
            }}
            title="Exit Visualizer Stage (Esc)"
            aria-label="Exit Visualizer Stage"
            style={{ ...actionBtnStyle(false), width: 26, padding: 0 }}
          >
            <X size={12} />
          </button>
        </div>
      </div>
    </section>
  );
};

/* ============================================================================
   FOLIA MONET-INSPIRED ALWAYS-VISIBLE SONG IDENTITY (HUD-Hidden Fullscreen Mode)
   Italic Artist -> Vertical Hairline -> Large Bold Title -> Uppercase Album + Framed Cover
   ============================================================================ */

interface MonetIdentityOverlayProps {
  currentTrack: NonNullable<ReturnType<typeof usePlayerStore.getState>['currentTrack']>;
  artworkMode: ReturnType<typeof useThemeStore.getState>['artworkMode'];
  progressPct: number;
  hasLyrics: boolean;
  compact: boolean;
  reduceMotion: boolean;
}

const MonetIdentityOverlay: React.FC<MonetIdentityOverlayProps> = ({
  currentTrack,
  artworkMode,
  progressPct,
  hasLyrics,
  compact,
  reduceMotion,
}) => {
  const albumMeta = [
    currentTrack.albumTitle || null,
    currentTrack.releaseYear ? String(currentTrack.releaseYear) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const settleAnimation = reduceMotion
    ? undefined
    : 'synapse-monet-settle 200ms cubic-bezier(0.22, 1, 0.36, 1) both';

  if (hasLyrics && compact) {
    // Narrow Window / Vertical Monitor Top Identity Banner (guaranteed 0 overlap with lyrics below!)
    return (
      <div
        aria-label="Now Playing"
        style={{
          position: 'absolute',
          top: 20,
          left: 24,
          right: 24,
          zIndex: 215,
          pointerEvents: 'none',
        }}
      >
        <div
          key={currentTrack.id}
          className="synapse-monet-plate"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            padding: '10px 14px',
            background: 'linear-gradient(180deg, rgba(10, 9, 20, 0.72) 0%, rgba(10, 9, 20, 0.34) 100%)',
            borderBottom: '1px solid rgba(246, 241, 228, 0.16)',
            animation: settleAnimation,
          }}
        >
          <div
            style={{
              position: 'relative',
              width: 72,
              height: 72,
              flexShrink: 0,
              border: '1px solid rgba(246, 241, 228, 0.30)',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.65)',
              background: '#0D0C16',
              overflow: 'hidden',
            }}
          >
            <ArtworkPlate
              url={currentTrack.artworkUrl}
              alt={currentTrack.albumTitle || currentTrack.title}
              size={72}
              mode={artworkMode}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                bottom: 0,
                height: 2,
                background: 'rgba(255, 255, 255, 0.18)',
              }}
            >
              <div style={{ width: `${progressPct}%`, height: '100%', background: '#FF4D2A' }} />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontFamily: 'var(--font-editorial)',
                fontStyle: 'italic',
                fontSize: 17,
                lineHeight: 1.15,
                color: '#F8EFE0',
                textShadow: '0 2px 10px rgba(0, 0, 0, 0.92)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack.artistName}
            </div>
            <h1
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: 'clamp(19px, 3.2vw, 26px)',
                fontWeight: 800,
                lineHeight: 1.1,
                letterSpacing: '-0.02em',
                color: '#FAF6EE',
                textShadow: '0 3px 14px rgba(0, 0, 0, 0.94)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack.title}
            </h1>
            {albumMeta && (
              <div
                className="font-mono"
                style={{
                  fontSize: 10,
                  letterSpacing: '0.1em',
                  textTransform: 'uppercase',
                  color: 'rgba(246, 241, 228, 0.72)',
                  textShadow: '0 2px 8px rgba(0, 0, 0, 0.94)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {albumMeta}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (hasLyrics) {
    // Monet Poster Left Column strictly bounded inside the left margin (never overlaps right-hand lyrics rail!)
    return (
      <div
        aria-label="Now Playing"
        style={{
          position: 'absolute',
          left: 36,
          top: '50%',
          transform: 'translateY(-50%)',
          width: 'min(332px, calc(34vw - 60px))',
          maxWidth: 332,
          zIndex: 215,
          pointerEvents: 'none',
          overflow: 'hidden',
        }}
      >
        <div
          key={currentTrack.id}
          className="synapse-monet-plate"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            animation: settleAnimation,
          }}
        >
        {/* Framed Album Cover with subtle bottom progress hairline */}
        <div
          style={{
            position: 'relative',
            width: 176,
            height: 176,
            border: '1px solid rgba(246, 241, 228, 0.30)',
            boxShadow: '0 16px 42px rgba(0, 0, 0, 0.65), 3px 3px 0 rgba(0, 0, 0, 0.72)',
            background: '#0D0C16',
            overflow: 'hidden',
          }}
        >
          <ArtworkPlate
            url={currentTrack.artworkUrl}
            alt={currentTrack.albumTitle || currentTrack.title}
            size={176}
            mode={artworkMode}
          />
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: 2,
              background: 'rgba(255, 255, 255, 0.16)',
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                background: '#FF4D2A',
              }}
            />
          </div>
        </div>

        {/* Folia Monet Editorial Typography Stack: Italic Artist -> Vertical Hairline -> Bold Title -> Uppercase Album */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div
            style={{
              fontFamily: 'var(--font-editorial)',
              fontStyle: 'italic',
              fontSize: 'clamp(19px, 1.8vw, 25px)',
              lineHeight: 1.15,
              color: '#F8EFE0',
              textShadow: '0 2px 14px rgba(0, 0, 0, 0.92)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {currentTrack.artistName}
          </div>

          <div
            aria-hidden="true"
            style={{
              width: 1,
              height: 36,
              background:
                'linear-gradient(180deg, rgba(255, 163, 42, 0.85) 0%, rgba(255, 163, 42, 0.0) 100%)',
            }}
          />

          <h1
            style={{
              fontFamily: 'var(--font-display)',
              fontSize: 'clamp(24px, 2.6vw, 38px)',
              fontWeight: 800,
              lineHeight: 1.06,
              letterSpacing: '-0.02em',
              color: '#FAF6EE',
              filter: 'drop-shadow(0 6px 18px rgba(0, 0, 0, 0.92))',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              paddingBlock: '0.12em',
              marginBlock: '-0.12em',
            }}
          >
            {currentTrack.title}
          </h1>

          {albumMeta && (
            <div
              className="font-mono"
              style={{
                fontSize: 11,
                letterSpacing: '0.1em',
                textTransform: 'uppercase',
                color: 'rgba(246, 241, 228, 0.72)',
                textShadow: '0 2px 10px rgba(0, 0, 0, 0.94)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                marginTop: 2,
              }}
            >
              {albumMeta}
            </div>
          )}
        </div>
        </div>
      </div>
    );
  }

  // Instrumental / No-Lyrics Monet Poster Corner (leaves 85%+ of canvas open for the live shader)
  return (
    <div
      aria-label="Now Playing"
      style={{
        position: 'absolute',
        left: 44,
        bottom: 42,
        maxWidth: 'min(560px, calc(100vw - 88px))',
        zIndex: 215,
        pointerEvents: 'none',
      }}
    >
      <div
        key={currentTrack.id}
        className="synapse-monet-plate"
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 20,
          animation: settleAnimation,
        }}
      >
      <div
        style={{
          position: 'relative',
          width: 132,
          height: 132,
          flexShrink: 0,
          border: '1px solid rgba(246, 241, 228, 0.30)',
          boxShadow: '0 16px 42px rgba(0, 0, 0, 0.65), 3px 3px 0 rgba(0, 0, 0, 0.72)',
          background: '#0D0C16',
          overflow: 'hidden',
        }}
      >
        <ArtworkPlate
          url={currentTrack.artworkUrl}
          alt={currentTrack.albumTitle || currentTrack.title}
          size={132}
          mode={artworkMode}
        />
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: 2,
            background: 'rgba(255, 255, 255, 0.16)',
          }}
        >
          <div style={{ width: `${progressPct}%`, height: '100%', background: '#FF4D2A' }} />
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
        <div
          style={{
            fontFamily: 'var(--font-editorial)',
            fontStyle: 'italic',
            fontSize: 21,
            lineHeight: 1.12,
            color: '#F8EFE0',
            textShadow: '0 2px 14px rgba(0, 0, 0, 0.92)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {currentTrack.artistName}
        </div>
        <div
          aria-hidden="true"
          style={{
            width: 1,
            height: 26,
            background:
              'linear-gradient(180deg, rgba(255, 163, 42, 0.85) 0%, rgba(255, 163, 42, 0.0) 100%)',
          }}
        />
        <h1
          style={{
            fontFamily: 'var(--font-display)',
            fontSize: 'clamp(24px, 2.5vw, 36px)',
            fontWeight: 800,
            lineHeight: 1.06,
            letterSpacing: '-0.02em',
            color: '#FAF6EE',
            filter: 'drop-shadow(0 6px 18px rgba(0, 0, 0, 0.92))',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {currentTrack.title}
        </h1>
        {albumMeta && (
          <div
            className="font-mono"
            style={{
              fontSize: 11,
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
              color: 'rgba(246, 241, 228, 0.72)',
              textShadow: '0 2px 10px rgba(0, 0, 0, 0.94)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {albumMeta}
          </div>
        )}
      </div>
      </div>
    </div>
  );
};
