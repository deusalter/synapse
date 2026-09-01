import { backdropAmount, useAlbumBackdropStore, useBackdropAmount } from '../../services/albumBackdrop';
import { usePresence } from '../../hooks/usePresence';
import { beginWindowDrag, isWindowDragTarget } from '../../services/windowDrag';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  Repeat1,
  Heart,
  Volume,
  Volume1,
  Volume2,
  VolumeX,
  ChevronUp,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  X,
  EyeOff,
  AlignLeft,
  ListMusic,
  ArrowLeft,
  Minus,
  Square,
  Copy,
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
import { useTranslatedLyrics } from './lyrics/lyricTranslate';
import {
  LyricsOverlay,
  LYRICS_FOCAL_RATIO,
  getLyricsVeilBackground,
  type LyricsVeilLayout,
} from './LyricsOverlay';
import { useLyricsPrefs } from './lyrics/lyricsPrefs';
import { formatSeekTime, hideSeekHover, showSeekHover, wheelSeek } from '../chrome/SeekAssist';
import {
  VisualizerControls,
  VISUALIZER_FAMILY_META,
  type LyricsFontMode,
  type StageLayoutMode,
} from './VisualizerControls';

// Top band of the stage that moves the window (drag) or leaves OS fullscreen (double-click).
const STAGE_DRAG_BAND_PX = 56;
const HUD_IDLE_MS = 3000;
/** Once settled, a stray nudge only shows the cursor. Peeking the dock and window buttons
 *  takes a deliberate move (this much pointer travel within WAKE_WINDOW_MS) or heading for
 *  the top or bottom edge. The full controls only return on an explicit ask. */
const WAKE_TRAVEL_PX = 120;
const WAKE_WINDOW_MS = 650;
const WAKE_EDGE_BOTTOM_PX = 150;
/** Window buttons (minimize / fullscreen / close) appear when the pointer is this close to the top. */
const CAPTION_REVEAL_PX = 64;
const CAPTION_BTN_W = 44;
const CAPTION_W = CAPTION_BTN_W * 3;
/** Floating window buttons sit this far in from the top-right corner. */
const CAPTION_FLOAT_INSET = 14;
const CAPTION_FLOAT_H = 26;
const CURSOR_IDLE_MS = 2200;
const STUDIO_INSPECTOR_CLEARANCE = 348;
const VOLUME_STEPS = 8;
const STAGE_LYRICS_PREF_KEY = 'synapse_stage_lyrics_pref';
const STAGE_LAYOUT_PREF_KEY = 'synapse_stage_layout_mode';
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

/*
 * Settle / restore choreography. Every piece of the switch between the full-controls look and
 * the settled (hidden-controls) look runs on one easing and one timeline, so it reads as a
 * single move instead of several things snapping at slightly different moments.
 *
 * Settle (~740ms):  chrome fades out 0-260 · lyrics glide to the spread 60-740 · veil crossfades
 *                   60-680 · identity slides in 220-740 (lands with the lyrics) · seek strip 320-640
 * Restore (~700ms): identity + seek strip leave 0-200 · lyrics glide back 90-690 · veil crossfades
 *                   90-690 · chrome fades in 140-560
 */
const STAGE_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SETTLE_T = {
  chromeOutMs: 260,
  glideDelayMs: 60,
  glideMs: 680,
  identityDelayMs: 220,
  identityMs: 520,
  stripDelayMs: 320,
  stripMs: 320,
} as const;
const RESTORE_T = {
  identityOutMs: 200,
  glideDelayMs: 90,
  glideMs: 600,
  chromeDelayMs: 140,
  chromeInMs: 420,
} as const;
/** Reduced motion: plain short fades, nothing travels. */
const REDUCED_FADE_MS = 180;

/** Fade timing shared by every deck, bar and plaque that follows `showChrome`. */
function chromeFade(visible: boolean, reduceMotion: boolean): string {
  if (reduceMotion) return `opacity ${REDUCED_FADE_MS}ms linear`;
  return visible
    ? `opacity ${RESTORE_T.chromeInMs}ms ${STAGE_EASE} ${RESTORE_T.chromeDelayMs}ms, transform ${RESTORE_T.chromeInMs}ms ${STAGE_EASE} ${RESTORE_T.chromeDelayMs}ms`
    : `opacity ${SETTLE_T.chromeOutMs}ms ${STAGE_EASE}, transform ${SETTLE_T.chromeOutMs}ms ${STAGE_EASE}`;
}

/** Where the lyric column's focal point sits on screen: the column's left edge and the
 *  height the active line rests at. FLIP anchors on this so the active line glides
 *  without jumping when the box resizes. */
function readLyricsAnchor(box: HTMLElement): { x: number; y: number } | null {
  const col = box.querySelector<HTMLElement>('[data-lyr-col]');
  const viewport = box.querySelector<HTMLElement>('[data-lyr-viewport]');
  if (!col || !viewport) return null;
  const c = col.getBoundingClientRect();
  const v = viewport.getBoundingClientRect();
  const focal = viewport.dataset.lyrViewport === 'synced' ? LYRICS_FOCAL_RATIO : 0;
  return { x: c.left, y: v.top + v.height * focal };
}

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

  useEffect(() => {
    if (!isOsFullscreen) return;
    const timer = setTimeout(() => setHudAwake(false), 900);
    return () => clearTimeout(timer);
  }, [isOsFullscreen]);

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
  // Lyrics font / text style / motion live in the lyrics prefs store (persisted there)
  const lyricsFontMode = useLyricsPrefs((s) => s.font);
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

  // Smooth zero-stutter scrubber state (commits seek only on release)
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubPreviewMs, setScrubPreviewMs] = useState<number>(0);

  useEffect(() => {
    setIsScrubbing(false);
  }, [currentTrack?.id]);

  // HUD states. `hudIdle`: after HUD_IDLE_MS without activity the stage settles into the
  // hidden look and, like pressing Hide, stays there until an explicit ask (click the art, H,
  // or the dock's Show controls). Pointer or key activity only sets `hudAwake`: with the
  // full HUD up that holds off the idle timer; in the settled look it just peeks the
  // floating dock and window buttons over the art, without changing the layout.
  const [hudAwake, setHudAwake] = useState<boolean>(true);
  const [hudIdle, setHudIdle] = useState<boolean>(false);
  const [cursorIdle, setCursorIdle] = useState<boolean>(false);
  const [hudHovered, setHudHovered] = useState<boolean>(false);
  const [nearTop, setNearTop] = useState<boolean>(false);
  const [captionFocused, setCaptionFocused] = useState<boolean>(false);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Hovering the controls, an open settings panel or a scrub keeps the HUD from settling.
  const holdChromeRef = useRef(false);
  holdChromeRef.current = hudHovered || controlsOpen || isScrubbing;
  const settledRef = useRef(false);
  settledRef.current = hudIdle || !hudVisible;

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
    const settle = () => {
      if (holdChromeRef.current) {
        idleTimerRef.current = setTimeout(settle, HUD_IDLE_MS);
        return;
      }
      setHudAwake(false);
      setHudIdle(true);
    };
    idleTimerRef.current = setTimeout(settle, HUD_IDLE_MS);
    cursorTimerRef.current = setTimeout(() => {
      setCursorIdle(true);
    }, CURSOR_IDLE_MS);
  }, []);

  const hudAwakeRef = useRef(true);
  hudAwakeRef.current = hudAwake;
  const showCursorOnly = useCallback(() => {
    setCursorIdle(false);
    if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
    cursorTimerRef.current = setTimeout(() => setCursorIdle(true), CURSOR_IDLE_MS);
  }, []);
  const moveTrailRef = useRef<{ x: number; y: number; start: number; travel: number } | null>(null);
  const handleStageMouseMove = useCallback(
    (e: React.MouseEvent) => {
      // Full HUD up, or the dock already peeking: keep it alive.
      if (!settledRef.current || hudAwakeRef.current) {
        moveTrailRef.current = null;
        wakeHud();
        return;
      }
      showCursorOnly();
      const now = performance.now();
      const trail = moveTrailRef.current;
      if (!trail || now - trail.start > WAKE_WINDOW_MS) {
        moveTrailRef.current = { x: e.clientX, y: e.clientY, start: now, travel: 0 };
      } else {
        trail.travel += Math.hypot(e.clientX - trail.x, e.clientY - trail.y);
        trail.x = e.clientX;
        trail.y = e.clientY;
      }
      const towardControls =
        e.clientY <= CAPTION_REVEAL_PX || e.clientY >= window.innerHeight - WAKE_EDGE_BOTTOM_PX;
      if (towardControls || (moveTrailRef.current?.travel ?? 0) >= WAKE_TRAVEL_PX) {
        moveTrailRef.current = null;
        wakeHud();
      }
    },
    [showCursorOnly, wakeHud]
  );

  /** Explicit ask for the full controls: leaves the settled look. */
  const restoreHud = useCallback(() => {
    setHudIdle(false);
    setHudVisible(true);
    wakeHud();
  }, [setHudVisible, wakeHud]);

  // Once settled, a hover state left over from the hidden deck must not pin the dock open.
  useEffect(() => {
    if (hudIdle) setHudHovered(false);
  }, [hudIdle]);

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

    // Album backdrop: the playing cover, printed under the visualizer
    engine.setAlbumArt(useAlbumBackdropStore.getState().art);
    const unsubscribeArt = useAlbumBackdropStore.subscribe((st, prev) => {
      if (st.version !== prev.version) engine.setAlbumArt(st.art);
    });
    {
      const settings = usePlayerStore.getState().settings;
      engine.setAlbumArtAmount(backdropAmount(settings?.albumBackdrop, settings?.albumBackdropIntensity));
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
      unsubscribeArt();
      clearTimeout(revealFallback);
      cancelAnimationFrame(rafId);
      clearInterval(telemetryTimer);
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // Backdrop strength follows the user's setting live
  const backdropAmt = useBackdropAmount();
  useEffect(() => {
    engineRef.current?.setAlbumArtAmount(backdropAmt);
  }, [backdropAmt]);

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
        // Esc leaves the visualizer for the library. The window stays fullscreen:
        // leaving that is the window's job (the square button top right, or F11).
        handleExit();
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
        restoreHud();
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
        if (settledRef.current) {
          restoreHud();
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
    restoreHud,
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

  // Chrome settles out after a few idle seconds (lyrics and song identity stay) and only an
  // explicit ask brings it back; movement just peeks the dock.
  const showChrome = hudVisible && !hudIdle;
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
    lyricsFontMode === 'auto' && stageLayoutMode === 'plaque' ? 'instrument-serif' : lyricsFontMode;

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
  // Hidden-HUD spread: song identity and lyrics read as one centered two-column group that
  // scales with the screen, instead of a small block pinned to the edge and lyrics floating mid-screen.
  const sideSpread = useMemo(() => {
    const { w, h } = viewportSize;
    const identityW = Math.round(Math.max(200, Math.min(w * 0.17, h * 0.38, 420)));
    const gap = Math.round(Math.max(48, Math.min(w * 0.05, 128)));
    const lyricsVisualW = Math.min(720, w * 0.38);
    const inset = Math.round(Math.max(40, (w - (identityW + gap + lyricsVisualW)) / 2));
    // No-lyrics corner plate: the art owns the canvas, the plate just scales with it.
    const cornerInset = Math.round(Math.max(32, Math.min(w * 0.035, 88)));
    const cornerCover = Math.round(Math.max(120, Math.min(w * 0.095, h * 0.2, 240)));
    return { inset, identityW, lyricsLeft: inset + identityW + gap, cornerInset, cornerCover };
  }, [viewportSize]);

  // Where the lyrics actually sit drives both the DOM veil and the shader's focal safe-zone,
  // so neither paints a dark band over art that has no lyrics on it.
  const lyricsVeilLayout: LyricsVeilLayout = isCompactOrPortrait
    ? 'stacked'
    : isSideDeckWorld || !showChrome
      ? 'side'
      : 'centered';

  // 4. Sync adaptive focal safe-zone to the lyrics layout (stays active when HUD is hidden)
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (isLyricsMode && lyricsVeilLayout === 'side') {
      // A gentle nudge only: the DOM veil keeps lyrics legible, and a hard shader rail split the
      // screen into a bright left half and a muddy right half.
      engine.setSafeZone({
        focalOffsetX: -0.08,
        focalOffsetY: 0.0,
        railWidth: 0.0,
        veilStrength: 0.0,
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
  // When the HUD hides or shows, the lyrics column moves to a different box. FLIP it: read
  // where the column's focal point is, switch the layout, then play a transform from the old
  // spot to the new one, so the lyrics glide (active line readable throughout) instead of
  // blinking out and teleporting. Both steps run in layout effects, before paint.
  // Idling out is the same as pressing Hide: the layout follows whether chrome is showing.
  const [lyricsLayoutHud, setLyricsLayoutHud] = useState<boolean>(showChrome);
  const lyricsBoxRef = useRef<HTMLDivElement | null>(null);
  const lyricsFirstRef = useRef<{ x: number; y: number } | null>(null);
  const lyricsGlideRef = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    if (showChrome === lyricsLayoutHud) return;
    const box = lyricsBoxRef.current;
    // Read mid-glide positions too (getBoundingClientRect includes a running animation), so
    // reversing halfway starts from where the lyrics actually are. Layouts where the column
    // doesn't actually move come out as a zero delta and skip the glide.
    lyricsFirstRef.current = box && showLyricsStage ? readLyricsAnchor(box) : null;
    setLyricsLayoutHud(showChrome);
  }, [showChrome, lyricsLayoutHud, showLyricsStage]);
  useLayoutEffect(() => {
    const first = lyricsFirstRef.current;
    lyricsFirstRef.current = null;
    const box = lyricsBoxRef.current;
    if (!first || !box || typeof box.animate !== 'function') return;
    lyricsGlideRef.current?.cancel();
    lyricsGlideRef.current = null;
    const last = readLyricsAnchor(box);
    if (!last) return;
    const dx = first.x - last.x;
    const dy = first.y - last.y;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    if (reduceMotion) {
      lyricsGlideRef.current = box.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REDUCED_FADE_MS,
        easing: 'linear',
      });
      return;
    }
    const t = lyricsLayoutHud ? RESTORE_T : SETTLE_T;
    lyricsGlideRef.current = box.animate(
      [
        { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: t.glideMs, delay: t.glideDelayMs, easing: STAGE_EASE, fill: 'backwards' }
    );
  }, [lyricsLayoutHud, reduceMotion]);

  const lyricsPresence = usePresence(showLyricsStage, LYRICS_EXIT_MS);

  // HUD-hidden extras (restore bar, song identity, bottom seek strip) ease in and out with the HUD.
  const peekShown = !closing && (!hudVisible || hudIdle) && (hudAwake || hudHovered);
  // Whenever the controls are out of sight (Hide pressed, or idled out) the song identity
  // takes the left column, exactly like hide mode.
  const monetPresence = usePresence(
    Boolean(currentTrack) && !closing && !showChrome,
    RESTORE_T.identityOutMs
  );
  const usesTopBar = stageLayoutMode !== 'plaque';
  const captionShown =
    !closing && (nearTop || captionFocused || peekShown || (usesTopBar && showChrome));
  const lastMonetTrackRef = useRef(currentTrack);
  if (currentTrack) lastMonetTrackRef.current = currentTrack;
  const monetTrack = currentTrack ?? lastMonetTrackRef.current;
  const seekStripPresence = usePresence(!closing && (!showChrome || stageLayoutMode === 'plaque'), 160);
  const lastLyricsRef = useRef(matchedLyrics);
  if (matchedLyrics) lastLyricsRef.current = matchedLyrics;
  // Translations come in the listener's language (machine-translated when NetEase only has Chinese).
  const renderedLyrics = useTranslatedLyrics(matchedLyrics ?? lastLyricsRef.current, showTranslations);

  const lyricsStageStyle: React.CSSProperties = useMemo(() => {
    const layoutHud = lyricsLayoutHud;
    const rightPad = controlsOpen && layoutHud ? STUDIO_INSPECTOR_CLEARANCE : 0;
    // Only the inspector clearance animates here; the HUD switch glides via the FLIP above.
    const boxTransition = reduceMotion ? 'none' : `right 200ms ${STAGE_EASE}`;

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
        transition: boxTransition,
      };
    }

    // Wide landscape: whenever HUD is hidden OR in side-deck worlds, guarantee a strict non-overlapping left column
    if (isSideDeckWorld || !layoutHud) {
      return {
        position: 'absolute',
        top: layoutHud ? topBarHeight : 0,
        // The lyric list has 40px of left padding in the non-centered layout.
        left: layoutHud ? 'clamp(400px, 34vw, 464px)' : sideSpread.lyricsLeft - 40,
        right: rightPad,
        bottom: 0,
        zIndex: 210,
        pointerEvents: 'auto',
        overflow: 'hidden',
        transition: boxTransition,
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
      transition: boxTransition,
    };
  }, [controlsOpen, lyricsLayoutHud, isCompactOrPortrait, isSideDeckWorld, reduceMotion, sideSpread, stageLayoutMode, theme, topBarHeight]);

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
      onMouseMove={(e) => {
        handleStageMouseMove(e);
        setNearTop(e.clientY <= CAPTION_REVEAL_PX);
      }}
      onMouseLeave={() => setNearTop(false)}
      onMouseDown={(e) => {
        wakeHud();
        if (e.clientY <= STAGE_DRAG_BAND_PX && isWindowDragTarget(e.target)) beginWindowDrag(e);
      }}
      onDoubleClick={(e) => {
        if (e.clientY <= STAGE_DRAG_BAND_PX && isWindowDragTarget(e.target)) handleToggleOsFullscreen();
      }}
      onClick={(e) => {
        // Settled: a click on the art (anything that isn't a control or a lyric line) asks for
        // the full controls back.
        if (!settledRef.current) return;
        const target = e.target as Element | null;
        if (target?.closest('button, a, input, select, textarea, [role="slider"], [role="toolbar"], [role="dialog"], .lyr-inner')) return;
        restoreHud();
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
        /* Settle: the identity column trails the lyrics as they glide right to make room. */
        @keyframes synapse-monet-glide-in {
          from { opacity: 0; transform: translate3d(-28px, 0, 0); }
          to { opacity: 1; transform: translate3d(0, 0, 0); }
        }
        @keyframes synapse-monet-rise-in {
          from { opacity: 0; transform: translate3d(0, 8px, 0); }
          to { opacity: 1; transform: translate3d(0, 0, 0); }
        }
        /* Restore: it steps back out of the lyrics' way before they glide over its column. */
        @keyframes synapse-monet-glide-out {
          from { opacity: 1; transform: translate3d(0, 0, 0); }
          to { opacity: 0; transform: translate3d(-16px, 0, 0); }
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

      {/* PEEK DOCK: while settled, movement fades this in over the art (layout untouched) */}
      {!closing && (
        <StagePeekDock
          shown={peekShown}
          reduceMotion={reduceMotion}
          world={stageLayoutMode === 'plaque' ? 'plaque' : theme}
          isPlaying={isPlaying}
          volume={volume}
          muted={isEffectivelyMuted}
          onPrev={() => void prev()}
          onTogglePlayPause={() => void togglePlayPause()}
          onNext={() => void next()}
          onToggleMute={() => void toggleMute()}
          onSetVolume={(v) => void setVolume(v)}
          onQueue={() => useNavigationStore.getState().toggleQueueDrawer()}
          onShowControls={restoreHud}
          onHoverChange={setHudHovered}
          onActivity={wakeHud}
        />
      )}

      {/* WINDOW BUTTONS: hidden until the pointer nears the top, like a normal app's caption */}
      {!closing && (
        <StageWindowControls
          shown={captionShown}
          inBar={usesTopBar && showChrome}
          height={usesTopBar && showChrome ? topBarHeight : CAPTION_FLOAT_H}
          isOsFullscreen={isOsFullscreen}
          reduceMotion={reduceMotion}
          onToggleFullscreen={handleToggleOsFullscreen}
          onFocusChange={setCaptionFocused}
        />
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
          reserveRight={CAPTION_W}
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
            animation: reduceMotion
              ? undefined
              : lyricsPresence.closing
                ? `synapse-veil-out ${LYRICS_EXIT_MS}ms ease both`
                : 'synapse-veil-in 600ms ease both',
          }}
        >
          {/* Gradients can't transition, so the centered and side veils are two stacked layers
              that crossfade in step with the lyrics glide. The incoming layer leads and the
              outgoing one trails, so the art never flashes brighter mid-switch. */}
          {lyricsVeilLayout === 'stacked' ? (
            <div style={{ position: 'absolute', inset: 0, background: getLyricsVeilBackground(theme, 'stacked') }} />
          ) : (
            (['centered', 'side'] as const).map((layout) => {
              const on = lyricsVeilLayout === layout;
              const t = lyricsVeilLayout === 'side' ? SETTLE_T : RESTORE_T;
              return (
                <div
                  key={layout}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: getLyricsVeilBackground(theme, layout),
                    opacity: on ? 1 : 0,
                    transition: reduceMotion
                      ? `opacity ${REDUCED_FADE_MS}ms linear`
                      : on
                        ? `opacity ${t.glideMs}ms ${STAGE_EASE} ${t.glideDelayMs}ms`
                        : `opacity ${t.glideMs - 80}ms ease ${t.glideDelayMs + 100}ms`,
                  }}
                />
              );
            })
          )}
        </div>
      )}

      {lyricsPresence.mounted && renderedLyrics && (
        <div ref={lyricsBoxRef} style={lyricsStageStyle}>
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
            onSeek={handleLyricSeek}
            paddingBottom={isCompactOrPortrait ? 24 : isSideDeckWorld ? 64 : 32}
            centered={isCompactOrPortrait || (!isSideDeckWorld && lyricsLayoutHud)}
            fontOverride={resolvedLyricsFont}
          />
          </div>
        </div>
      )}

      {/* FOLIA MONET-INSPIRED ALWAYS-VISIBLE SONG IDENTITY (Shown whenever HUD controls are hidden so you ALWAYS know what song is playing!) */}
      {monetPresence.mounted && monetTrack && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 215,
            pointerEvents: 'none',
            animation:
              monetPresence.closing && !reduceMotion
                ? `${showLyricsStage && !isCompactOrPortrait ? 'synapse-monet-glide-out' : 'synapse-veil-out'} ${RESTORE_T.identityOutMs}ms ${STAGE_EASE} both`
                : undefined,
          }}
        >
        <MonetIdentityOverlay
          currentTrack={monetTrack}
          artworkMode={artworkMode}
          progressPct={progressPct}
          hasLyrics={showLyricsStage}
          compact={isCompactOrPortrait}
          reduceMotion={reduceMotion}
          spread={sideSpread}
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
          className={seekStripPresence.closing ? 'synapse-fade-out' : undefined}
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 232,
            pointerEvents: 'none',
            // Last in on settle: it arrives once the lyrics have mostly landed.
            animation:
              seekStripPresence.closing || reduceMotion
                ? undefined
                : `synapse-veil-in ${SETTLE_T.stripMs}ms ${STAGE_EASE} ${SETTLE_T.stripDelayMs}ms both`,
          }}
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
      />
    </div>
  );
};


/* ============================================================================
   WINDOW BUTTONS (minimize / fullscreen / close)
   Appear when the pointer nears the top edge, like a normal app's caption.
   The middle button toggles true fullscreen, so the stage needs no
   dedicated fullscreen control.
   ============================================================================ */

interface StageWindowControlsProps {
  shown: boolean;
  /** Sitting inside the visible top bar: no backing of its own. */
  inBar: boolean;
  height: number;
  isOsFullscreen: boolean;
  reduceMotion: boolean;
  onToggleFullscreen: () => void;
  onFocusChange: (focused: boolean) => void;
}

const StageWindowControls: React.FC<StageWindowControlsProps> = ({
  shown,
  inBar,
  height,
  isOsFullscreen,
  reduceMotion,
  onToggleFullscreen,
  onFocusChange,
}) => {
  const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
  return (
    <div
      role="group"
      aria-label="Window"
      data-no-drag="true"
      data-stage-window-controls
      onFocus={() => onFocusChange(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusChange(false);
      }}
      style={{
        position: 'absolute',
        top: inBar ? 0 : CAPTION_FLOAT_INSET,
        right: inBar ? 0 : CAPTION_FLOAT_INSET,
        zIndex: 270,
        display: 'flex',
        height,
        overflow: 'hidden',
        // Bare glyphs that blend into the art; only the hovered button gets a soft wash.
        background: 'transparent',
        borderRadius: 'var(--radius-btn)',
        opacity: shown ? 1 : 0,
        transform: shown || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, -8px, 0)',
        pointerEvents: shown ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : `opacity 180ms ${ease}, transform 200ms ${ease}, top 200ms ${ease}, right 200ms ${ease}, height 200ms ${ease}, background-color 200ms ease, border-color 200ms ease, box-shadow 200ms ease`,
      }}
    >
      <button
        type="button"
        className={`stage-caption-btn${inBar ? '' : ' stage-caption-btn--float'}`}
        tabIndex={shown ? 0 : -1}
        onClick={(e) => {
          e.currentTarget.blur();
          void bridge.windowMinimize();
        }}
        aria-label="Minimize"
        title="Minimize"
        style={{ width: CAPTION_BTN_W }}
      >
        <Minus size={14} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        className={`stage-caption-btn${inBar ? '' : ' stage-caption-btn--float'}`}
        tabIndex={shown ? 0 : -1}
        onClick={(e) => {
          e.currentTarget.blur();
          onToggleFullscreen();
        }}
        aria-label={isOsFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        title={isOsFullscreen ? 'Exit fullscreen (F11)' : 'Fullscreen (F11)'}
        style={{ width: CAPTION_BTN_W }}
      >
        {isOsFullscreen ? <Copy size={11} strokeWidth={1.75} /> : <Square size={11} strokeWidth={1.75} />}
      </button>
      <button
        type="button"
        className={`stage-caption-btn stage-caption-btn--close${inBar ? '' : ' stage-caption-btn--float'}`}
        tabIndex={shown ? 0 : -1}
        onClick={() => void bridge.windowClose()}
        aria-label="Close"
        title="Close"
        style={{ width: CAPTION_BTN_W }}
      >
        <X size={15} strokeWidth={1.75} />
      </button>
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
      className="stage-bar-btn"
      aria-pressed={open}
      title="Up Next (Q)"
      style={{
        height,
        padding: '0 9px',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontFamily: font,
        fontSize,
        fontWeight: open ? 700 : 500,
        background: open && !borderless ? activeBg : 'transparent',
        color: open ? (borderless ? activeBg : activeInk) : text,
        border: 'none',
        borderRadius: radius,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      <ListMusic size={12} />
      <span>Queue</span>
      {upNext > 0 && <span style={{ opacity: 0.6, fontVariantNumeric: 'tabular-nums' }}>{upNext}</span>}
    </button>
  );
};

interface StageTopBarProps {
  theme: ThemeId;
  /** Room kept free on the right for the window buttons. */
  reserveRight: number;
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
  controlsOpen,
  reserveRight,
  onExit,
  onToggleControls,
  onToggleHud,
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
          studioLabel: 'Settings',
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
          studioLabel: 'SETTINGS',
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
          studioLabel: 'SETTINGS',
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
          studioLabel: 'SETTINGS',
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
          studioLabel: 'SETTINGS',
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
          studioLabel: 'Settings',
          clipPath: undefined,
          borderImage: undefined,
        };
    }
  }, [theme]);

  const isNousOs = theme === 'nous_os';
  const isArtFlood = theme === 'art_flood';
  const btnH = isNousOs ? 22 : 24;
  const barBtn = (active: boolean): React.CSSProperties => ({
    height: btnH,
    padding: '0 9px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontFamily: barConfig.font,
    fontSize: barConfig.fontSize,
    fontWeight: active ? 700 : 500,
    letterSpacing: isArtFlood ? '0.01em' : '0.03em',
    background: active && !isArtFlood ? barConfig.activeBg : 'transparent',
    color: active ? (isArtFlood ? barConfig.accent : barConfig.activeInk) : barConfig.text,
    border: 'none',
    borderBottom: isArtFlood ? `2px solid ${active ? barConfig.accent : 'transparent'}` : undefined,
    borderRadius: barConfig.radius,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });

  // Deliberately sparse: back, queue, settings, hide. Everything else lives in Settings.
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
        padding: `0 ${10 + reserveRight}px 0 10px`,
        background: barConfig.bg,
        borderBottom: barConfig.borderBottom,
        borderImage: barConfig.borderImage,
        boxShadow: barConfig.shadow,
        clipPath: barConfig.clipPath,
        opacity: visible ? 1 : 0,
        transform:
          visible || reduceMotion ? 'translate3d(0, 0, 0)' : 'translate3d(0, -6px, 0)',
        pointerEvents: visible ? 'auto' : 'none',
        transition: chromeFade(visible, reduceMotion),
      }}
    >
      <button
        type="button"
        className="stage-bar-btn"
        onClick={(e) => {
          e.currentTarget.blur();
          onExit();
        }}
        title="Back to library (Esc)"
        aria-label="Back to library"
        style={{ ...barBtn(false), padding: '0 7px' }}
      >
        <ArrowLeft size={14} />
      </button>

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <StageQueueButton
          height={btnH}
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
          className="stage-bar-btn"
          aria-pressed={controlsOpen}
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleControls();
          }}
          title="Settings (C)"
          style={barBtn(controlsOpen)}
        >
          <SlidersHorizontal size={12} />
          <span>{barConfig.studioLabel}</span>
        </button>
        <button
          type="button"
          className="stage-bar-btn"
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleHud();
          }}
          title="Hide controls (H). Lyrics stay visible."
          style={barBtn(false)}
        >
          <EyeOff size={12} />
          <span>Hide</span>
        </button>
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
 * Volume: speaker (mute toggle, glyph follows the level) + a level track drawn in the
 * world's own deck language (see VOLUME_SKINS). The track thickens on hover, shows the
 * level while dragging, and follows the scroll wheel and arrow keys.
 */
type StageWorld = ThemeId | 'plaque';

interface VolumeSkin {
  /** line: continuous track · segments: LED blocks · fader: recessed groove with a cap */
  kind: 'line' | 'segments' | 'fader';
  trackH: number;
  trackHActive: number;
  radius: number;
  /** dot: round handle shown on hover · tick: print registration mark · block: square cap */
  thumb: 'dot' | 'tick' | 'block' | 'none';
  thumbColor?: string;
  thumbBorder?: string;
  /** Overrides the flat fill (e.g. a gradient). */
  fill?: string;
  glow?: string;
  trackInset?: string;
  segments?: number;
  readoutBg: string;
  readoutInk: string;
  readoutBorder?: string;
  readoutShadow?: string;
  readoutRadius: number;
  readoutFont: string;
}

const VOLUME_SKINS: Record<StageWorld, VolumeSkin> = {
  // Editorial print: a hairline rule with a registration tick.
  art_flood: {
    kind: 'line',
    trackH: 2,
    trackHActive: 3,
    radius: 0,
    thumb: 'tick',
    thumbColor: '#FAF5EC',
    readoutBg: '#FAF5EC',
    readoutInk: '#120F0D',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Retro OS: a sunken LED meter.
  nous_os: {
    kind: 'segments',
    trackH: 7,
    trackHActive: 9,
    radius: 0,
    thumb: 'none',
    segments: 10,
    trackInset: 'inset 1px 1px 0 #07060F, inset -1px -1px 0 rgba(244, 241, 234, 0.18)',
    readoutBg: '#F2B84B',
    readoutInk: '#121122',
    readoutBorder: '1px solid #FFE09E',
    readoutRadius: 0,
    readoutFont: 'var(--font-pixel-micro)',
  },
  // Wipeout telemetry: thin lime bars.
  tdr_y2k: {
    kind: 'segments',
    trackH: 6,
    trackHActive: 9,
    radius: 0,
    thumb: 'none',
    segments: 12,
    readoutBg: '#CCFF00',
    readoutInk: '#08090E',
    readoutRadius: 0,
    readoutFont: 'var(--font-pixel-micro)',
  },
  // Hardware: a recessed fader groove with a machined cap.
  te_deck: {
    kind: 'fader',
    trackH: 4,
    trackHActive: 4,
    radius: 1,
    thumb: 'block',
    thumbColor: '#D4D0C5',
    trackInset: 'inset 0 1px 1px rgba(0, 0, 0, 0.7), 0 1px 0 rgba(255, 255, 255, 0.08)',
    readoutBg: '#121210',
    readoutInk: '#FF4F17',
    readoutBorder: '1px solid #42403B',
    readoutRadius: 2,
    readoutFont: 'var(--font-mono)',
  },
  // Riso print: a thick flat ink bar with a square, outlined cap.
  acid_riso: {
    kind: 'line',
    trackH: 5,
    trackHActive: 7,
    radius: 0,
    thumb: 'block',
    thumbColor: '#F5E628',
    thumbBorder: '1px solid #111014',
    readoutBg: '#F5E628',
    readoutInk: '#111014',
    readoutShadow: '2px 2px 0 #FF2A85',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Prismatic: a neon spectrum line.
  prismatic: {
    kind: 'line',
    trackH: 3,
    trackHActive: 4,
    radius: 0,
    thumb: 'block',
    thumbColor: '#FAF7FF',
    fill: 'linear-gradient(90deg, #00F0FF 0%, #9B5CFF 55%, #FF2E88 100%)',
    glow: '0 0 8px rgba(0, 240, 255, 0.45)',
    readoutBg: 'rgba(10, 6, 22, 0.94)',
    readoutInk: '#00F0FF',
    readoutBorder: '1px solid #00F0FF',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
  // Editorial matte plaque: hairline rule, accent tick.
  plaque: {
    kind: 'line',
    trackH: 2,
    trackHActive: 3,
    radius: 0,
    thumb: 'tick',
    thumbColor: '#F2ECE0',
    readoutBg: '#F2ECE0',
    readoutInk: '#12101A',
    readoutRadius: 0,
    readoutFont: 'var(--font-mono)',
  },
};

/** Plain rounded fallback for callers that don't name a world. */
const DEFAULT_VOLUME_SKIN: VolumeSkin = {
  kind: 'line',
  trackH: 3,
  trackHActive: 5,
  radius: 999,
  thumb: 'dot',
  readoutBg: 'rgba(10, 9, 20, 0.86)',
  readoutInk: '#F4F1EA',
  readoutRadius: 4,
  readoutFont: 'var(--font-mono)',
};

interface SteppedVolumeProps {
  volume: number;
  muted: boolean;
  onToggleMute: () => void;
  onSetVolume: (v: number) => void;
  activeColor: string;
  inactiveColor: string;
  iconColor: string;
  /** World look; defaults to a plain rounded track. */
  skin?: VolumeSkin;
  width?: number;
  /** Slider only (the caller already shows a speaker button). */
  hideIcon?: boolean;
}

const VOLUME_KEY_STEP = 0.05;
const VOLUME_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

const SteppedVolumeControl: React.FC<SteppedVolumeProps> = ({
  volume,
  muted,
  onToggleMute,
  onSetVolume,
  activeColor,
  inactiveColor,
  iconColor,
  skin = DEFAULT_VOLUME_SKIN,
  width = 92,
  hideIcon = false,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const level = muted ? 0 : Math.min(1, Math.max(0, volume));
  const levelRef = useRef(level);
  levelRef.current = level;
  const setRef = useRef(onSetVolume);
  setRef.current = onSetVolume;
  const active = hovered || dragging;
  const roundedTrack = skin.radius >= 999;

  const SpeakerIcon = level <= 0.001 ? VolumeX : level < 0.34 ? Volume : level < 0.67 ? Volume1 : Volume2;

  const applyFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = (clientX - rect.left) / Math.max(1, rect.width);
    onSetVolume(Math.round(Math.min(1, Math.max(0, ratio)) * 100) / 100);
  };

  // Native non-passive wheel listener so the page (lyrics, stage) doesn't scroll too.
  useEffect(() => {
    const el = trackRef.current?.parentElement;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.deltaY < 0 ? 1 : -1;
      const next = Math.round(Math.min(1, Math.max(0, levelRef.current + dir * VOLUME_KEY_STEP)) * 100) / 100;
      setRef.current(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const trackH = active ? skin.trackHActive : skin.trackH;
  const pct = level * 100;
  const levelTransition = dragging ? 'none' : 'width 90ms linear';
  const fillBg = skin.fill ?? activeColor;
  const thumbColor = skin.thumbColor ?? activeColor;

  let track: React.ReactNode;
  if (skin.kind === 'segments') {
    const count = skin.segments ?? VOLUME_STEPS;
    track = (
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: '50%',
          height: trackH,
          transform: 'translateY(-50%)',
          display: 'flex',
          gap: 2,
          padding: skin.trackInset ? 1 : 0,
          boxShadow: skin.trackInset,
          transition: `height 160ms ${VOLUME_EASE}`,
        }}
      >
        {Array.from({ length: count }, (_, i) => {
          // The block the level ends in lights partially, so the meter still reads 1% steps.
          const lit = Math.min(1, Math.max(0, level * count - i));
          return (
            <span
              key={i}
              style={{
                position: 'relative',
                flex: 1,
                background: inactiveColor,
                overflow: 'hidden',
              }}
            >
              <span
                style={{
                  position: 'absolute',
                  inset: 0,
                  background: activeColor,
                  opacity: lit,
                  boxShadow: lit > 0.5 && active ? `0 0 6px ${activeColor}` : undefined,
                  transition: dragging ? 'none' : 'opacity 90ms linear',
                }}
              />
            </span>
          );
        })}
      </div>
    );
  } else {
    track = (
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: '50%',
          height: trackH,
          transform: 'translateY(-50%)',
          borderRadius: roundedTrack ? 999 : skin.radius,
          background: inactiveColor,
          boxShadow: skin.trackInset,
          overflow: 'hidden',
          transition: `height 160ms ${VOLUME_EASE}`,
        }}
      >
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: `${pct}%`,
            background: fillBg,
            backgroundSize: skin.fill ? `${width}px 100%` : undefined,
            boxShadow: skin.glow,
            borderRadius: roundedTrack ? 999 : 0,
            transition: levelTransition,
          }}
        />
      </div>
    );
  }

  let thumb: React.ReactNode = null;
  if (skin.kind !== 'segments' && skin.thumb !== 'none') {
    const leftTransition = dragging ? '' : ', left 90ms linear';
    if (skin.thumb === 'dot') {
      thumb = (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: '50%',
            left: `${pct}%`,
            width: 11,
            height: 11,
            marginLeft: -5.5,
            marginTop: -5.5,
            borderRadius: '50%',
            background: thumbColor,
            boxShadow: '0 1px 6px rgba(0, 0, 0, 0.55)',
            transform: active ? 'scale(1)' : 'scale(0)',
            transition: `transform 160ms ${VOLUME_EASE}${leftTransition}`,
          }}
        />
      );
    } else if (skin.thumb === 'tick') {
      // Always present: a thin upright mark, like a print registration tick.
      const h = active ? 14 : 10;
      thumb = (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: '50%',
            left: `${pct}%`,
            width: 2,
            height: h,
            marginLeft: -1,
            marginTop: -h / 2,
            background: thumbColor,
            boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.35)',
            transition: `height 160ms ${VOLUME_EASE}, margin-top 160ms ${VOLUME_EASE}${leftTransition}`,
          }}
        />
      );
    } else {
      // Square cap (riso / prism) or a fader cap (hardware): always present.
      const fader = skin.kind === 'fader';
      const w = fader ? 8 : active ? 10 : 8;
      const h = fader ? 14 : active ? 10 : 8;
      thumb = (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: '50%',
            left: `${pct}%`,
            width: w,
            height: h,
            marginLeft: -w / 2,
            marginTop: -h / 2,
            borderRadius: fader ? 1 : 0,
            background: fader
              ? `linear-gradient(180deg, ${thumbColor} 0%, ${thumbColor} 44%, #8E8A80 46%, #8E8A80 54%, ${thumbColor} 56%)`
              : thumbColor,
            border: skin.thumbBorder,
            boxShadow: fader
              ? 'inset 0 1px 0 rgba(255, 255, 255, 0.5), 0 2px 0 #141412, 0 2px 4px rgba(0, 0, 0, 0.5)'
              : skin.glow ?? '1px 1px 0 rgba(0, 0, 0, 0.45)',
            transition: `width 160ms ${VOLUME_EASE}, height 160ms ${VOLUME_EASE}, margin 160ms ${VOLUME_EASE}${leftTransition}`,
          }}
        />
      );
    }
  }

  return (
    <div
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}
    >
      {!hideIcon && (
      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          onToggleMute();
        }}
        aria-label={muted ? 'Unmute (M)' : 'Mute (M)'}
        title={muted ? 'Unmute (M)' : 'Mute (M)'}
        style={{
          width: 24,
          height: 24,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: muted ? activeColor : iconColor,
          borderRadius: roundedTrack ? 999 : skin.radius,
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        <SpeakerIcon size={15} />
      </button>
      )}

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Volume"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-valuetext={`${Math.round(pct)}%`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          draggingRef.current = true;
          setDragging(true);
          applyFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          applyFromClientX(e.clientX);
        }}
        onPointerUp={(e) => {
          if (!draggingRef.current) return;
          draggingRef.current = false;
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
          setDragging(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            onSetVolume(Math.min(1, Math.round((level + VOLUME_KEY_STEP) * 100) / 100));
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            onSetVolume(Math.max(0, Math.round((level - VOLUME_KEY_STEP) * 100) / 100));
          }
        }}
        style={{
          position: 'relative',
          width,
          height: 20,
          cursor: 'pointer',
          touchAction: 'none',
          flexShrink: 0,
          outline: 'none',
        }}
      >
        {track}
        {thumb}
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            bottom: '100%',
            left: `${pct}%`,
            transform: `translate(-50%, ${dragging ? -2 : 2}px)`,
            marginBottom: 5,
            padding: '2px 6px',
            fontFamily: skin.readoutFont,
            fontSize: skin.readoutFont === 'var(--font-pixel-micro)' ? 9 : 10,
            fontWeight: 700,
            letterSpacing: '0.04em',
            fontVariantNumeric: 'tabular-nums',
            color: skin.readoutInk,
            background: skin.readoutBg,
            border: skin.readoutBorder,
            boxShadow: skin.readoutShadow,
            borderRadius: skin.readoutRadius,
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            opacity: dragging ? 1 : 0,
            transition: `opacity 140ms ease, transform 160ms ${VOLUME_EASE}`,
          }}
        >
          {Math.round(pct)}%
        </div>
      </div>
    </div>
  );
};

/**
 * Speaker button that opens a volume slider above it on hover (decks too tight for an
 * inline slider). Click still mutes; the wheel still nudges.
 */
const PopoverVolumeButton: React.FC<{
  volume: number;
  muted: boolean;
  onToggleMute: () => void;
  onSetVolume: (v: number) => void;
  buttonStyle: React.CSSProperties;
  accent: string;
  iconSize?: number;
  skin?: VolumeSkin;
  /** The popover card, so it reads as part of the deck it opens from. */
  panelStyle?: React.CSSProperties;
  inactiveColor?: string;
  labelColor?: string;
}> = ({
  volume,
  muted,
  onToggleMute,
  onSetVolume,
  buttonStyle,
  accent,
  iconSize = 12,
  skin,
  panelStyle,
  inactiveColor = 'rgba(244, 241, 234, 0.2)',
  labelColor = '#F4F1EA',
}) => {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const level = muted ? 0 : volume;
  const SpeakerIcon = level <= 0.001 ? VolumeX : level < 0.34 ? Volume : level < 0.67 ? Volume1 : Volume2;
  const openNow = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    setOpen(true);
  };
  const closeSoon = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), 260);
  };
  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);
  return (
    <div
      style={{ position: 'relative', display: 'inline-flex' }}
      onPointerEnter={openNow}
      onPointerLeave={closeSoon}
      onFocus={openNow}
      onBlur={closeSoon}
    >
      <button
        type="button"
        onClick={(e) => {
          e.currentTarget.blur();
          onToggleMute();
        }}
        aria-label={muted ? 'Unmute' : 'Mute'}
        title={muted ? 'Unmute (M)' : 'Mute (M)'}
        onWheel={(e) => {
          const delta = e.deltaY < 0 ? 0.05 : -0.05;
          onSetVolume(Math.max(0, Math.min(1, Math.round((level + delta) * 100) / 100)));
        }}
        style={buttonStyle}
      >
        <SpeakerIcon size={iconSize} />
      </button>
      <div
        style={{
          position: 'absolute',
          left: '50%',
          bottom: '100%',
          paddingBottom: 8,
          transform: `translate3d(-50%, ${open ? 0 : 6}px, 0)`,
          opacity: open ? 1 : 0,
          visibility: open ? 'visible' : 'hidden',
          pointerEvents: open ? 'auto' : 'none',
          transition: `opacity 160ms ease, transform 200ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear ${open ? 0 : 200}ms`,
          zIndex: 5,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 12px',
            background: 'rgba(12, 11, 22, 0.94)',
            border: '1px solid rgba(244, 241, 234, 0.2)',
            boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)',
            ...panelStyle,
          }}
        >
          <SteppedVolumeControl
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            activeColor={accent}
            inactiveColor={inactiveColor}
            iconColor={labelColor}
            skin={skin}
            width={120}
            hideIcon
          />
          <span
            style={{
              minWidth: 30,
              textAlign: 'right',
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              fontWeight: 700,
              fontVariantNumeric: 'tabular-nums',
              color: labelColor,
            }}
          >
            {Math.round(level * 100)}%
          </span>
        </div>
      </div>
    </div>
  );
};

/**
 * Peek dock: while the stage is settled (idled out or hidden), movement fades this in over
 * the art. Playback, volume, queue and a way back to the full controls, all without
 * changing the layout underneath. It is drawn as a small piece of the current world's deck
 * (DOCK_SKINS): flat print fills, bevels, hardware keys or neon, never generic glass.
 */
interface StagePeekDockProps {
  shown: boolean;
  reduceMotion: boolean;
  world: StageWorld;
  isPlaying: boolean;
  volume: number;
  muted: boolean;
  onPrev: () => void;
  onTogglePlayPause: () => void;
  onNext: () => void;
  onToggleMute: () => void;
  onSetVolume: (v: number) => void;
  onQueue: () => void;
  onShowControls: () => void;
  onHoverChange: (hovered: boolean) => void;
  onActivity: () => void;
}

interface DockKeySkin {
  size: number;
  radius: number;
  color: string;
  bg: string;
  border: string;
  shadow?: string;
  hoverBg: string;
  hoverColor: string;
  hoverBorder?: string;
  hoverShadow?: string;
}

interface DockSkin {
  shell: React.CSSProperties;
  gap: number;
  key: DockKeySkin;
  primary: DockKeySkin;
  divider: string;
  label: React.CSSProperties;
  labelHover: React.CSSProperties;
  volume: { active: string; inactive: string; icon: string; width: number };
}

const bevel = (light: string, dark: string) => ({
  borderTop: `1px solid ${light}`,
  borderLeft: `1px solid ${light}`,
  borderRight: `1px solid ${dark}`,
  borderBottom: `1px solid ${dark}`,
});

const DOCK_SKINS: Record<StageWorld, DockSkin> = {
  art_flood: {
    shell: {
      padding: '6px 8px 8px',
      background: 'rgba(18, 15, 13, 0.9)',
      border: '1px solid rgba(250, 245, 236, 0.16)',
      // The deck's terracotta hairline, carried over as the dock's bottom rule.
      boxShadow: 'inset 0 -2px 0 #D64C34, 0 18px 44px rgba(0, 0, 0, 0.4)',
    },
    gap: 2,
    key: {
      size: 32,
      radius: 0,
      color: '#FAF5EC',
      bg: 'transparent',
      border: '1px solid transparent',
      hoverBg: 'rgba(250, 245, 236, 0.08)',
      hoverColor: '#E8A23C',
    },
    primary: {
      size: 36,
      radius: 0,
      color: '#FAF5EC',
      bg: '#D64C34',
      border: '1px solid #D64C34',
      hoverBg: '#E25A41',
      hoverColor: '#FAF5EC',
    },
    divider: 'rgba(250, 245, 236, 0.16)',
    label: {
      height: 28,
      padding: '0 11px 0 8px',
      fontFamily: 'var(--font-mono)',
      fontSize: 10,
      fontWeight: 600,
      letterSpacing: '0.14em',
      textTransform: 'uppercase',
      color: 'rgba(250, 245, 236, 0.82)',
      background: 'transparent',
      border: '1px solid rgba(250, 245, 236, 0.22)',
    },
    labelHover: { color: '#FAF5EC', border: '1px solid rgba(250, 245, 236, 0.5)' },
    volume: { active: '#D64C34', inactive: 'rgba(250, 245, 236, 0.22)', icon: 'rgba(250, 245, 236, 0.72)', width: 96 },
  },
  nous_os: {
    shell: {
      padding: 5,
      background: '#151428',
      ...bevel('rgba(244, 241, 234, 0.36)', '#07060F'),
      boxShadow:
        'inset 1px 1px 0 rgba(244, 241, 234, 0.10), inset -1px -1px 0 rgba(0, 0, 0, 0.65), 4px 4px 0 rgba(5, 4, 12, 0.80)',
    },
    gap: 3,
    key: {
      size: 28,
      radius: 0,
      color: '#F4F1EA',
      bg: '#1E1C38',
      border: '',
      hoverBg: '#2A2750',
      hoverColor: '#F2B84B',
    },
    primary: {
      size: 30,
      radius: 0,
      color: '#121122',
      bg: '#F2B84B',
      border: '',
      hoverBg: '#FFC965',
      hoverColor: '#121122',
    },
    divider: 'rgba(244, 241, 234, 0.18)',
    label: {
      height: 28,
      padding: '0 9px 0 6px',
      fontFamily: 'var(--font-pixel-micro)',
      fontSize: 9,
      fontWeight: 700,
      letterSpacing: '0.05em',
      textTransform: 'uppercase',
      color: '#F4F1EA',
      background: '#1E1C38',
      ...bevel('rgba(244, 241, 234, 0.28)', '#07060F'),
    },
    labelHover: { background: '#2A2750', color: '#F2B84B' },
    volume: { active: '#F2B84B', inactive: '#2C294A', icon: '#C8C4DC', width: 92 },
  },
  tdr_y2k: {
    shell: {
      padding: '6px 12px',
      background: '#08090E',
      border: '1px solid rgba(0, 229, 255, 0.48)',
      clipPath:
        'polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px)',
    },
    gap: 4,
    key: {
      size: 28,
      radius: 0,
      color: '#E8F7FF',
      bg: '#111624',
      border: '1px solid rgba(0, 229, 255, 0.32)',
      hoverBg: '#111624',
      hoverColor: '#00E5FF',
      hoverBorder: '1px solid #00E5FF',
    },
    primary: {
      size: 30,
      radius: 0,
      color: '#08090E',
      bg: '#CCFF00',
      border: '1px solid #CCFF00',
      hoverBg: '#DBFF4D',
      hoverColor: '#08090E',
    },
    divider: 'rgba(0, 229, 255, 0.28)',
    label: {
      height: 28,
      padding: '0 10px 0 7px',
      fontFamily: 'var(--font-pixel-micro)',
      fontSize: 9,
      fontWeight: 700,
      letterSpacing: '0.07em',
      textTransform: 'uppercase',
      color: '#CCFF00',
      background: 'transparent',
      border: '1px solid rgba(204, 255, 0, 0.45)',
    },
    labelHover: { background: '#CCFF00', color: '#08090E', border: '1px solid #CCFF00' },
    volume: { active: '#CCFF00', inactive: 'rgba(0, 229, 255, 0.18)', icon: '#00E5FF', width: 96 },
  },
  te_deck: {
    shell: {
      padding: '7px 9px',
      background: '#252522',
      border: '1px solid #42403B',
      borderRadius: 3,
      boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 6px 0 rgba(10, 10, 9, 0.58), 0 16px 36px rgba(0, 0, 0, 0.35)',
    },
    gap: 4,
    key: {
      size: 30,
      radius: 2,
      color: '#F5F2EA',
      bg: '#32312D',
      border: '1px solid #484640',
      shadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 2px 0 #141412',
      hoverBg: '#3B3A35',
      hoverColor: '#FFFFFF',
    },
    primary: {
      size: 32,
      radius: 2,
      color: '#121210',
      bg: '#FF4F17',
      border: '1px solid #FF7345',
      shadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 2px 0 #141412',
      hoverBg: '#FF6633',
      hoverColor: '#121210',
    },
    divider: '#3D3C37',
    label: {
      height: 30,
      padding: '0 10px 0 7px',
      fontFamily: 'var(--font-mono)',
      fontSize: 10,
      fontWeight: 700,
      letterSpacing: '0.08em',
      textTransform: 'uppercase',
      color: '#F5F2EA',
      background: '#32312D',
      border: '1px solid #484640',
      borderRadius: 2,
      boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 2px 0 #141412',
    },
    labelHover: { background: '#3B3A35' },
    volume: { active: '#FF4F17', inactive: '#141412', icon: '#D4D0C5', width: 100 },
  },
  acid_riso: {
    shell: {
      padding: '6px 8px',
      background: '#111014',
      border: '1px solid #F5E628',
      boxShadow: '3px 3px 0 #FF2A85',
    },
    gap: 4,
    key: {
      size: 30,
      radius: 0,
      color: '#F7F4EC',
      bg: '#1A1820',
      border: '1px solid rgba(247, 244, 236, 0.24)',
      hoverBg: '#F5E628',
      hoverColor: '#111014',
      hoverBorder: '1px solid #F5E628',
    },
    primary: {
      size: 32,
      radius: 0,
      color: '#111014',
      bg: '#FF2A85',
      border: '1px solid #FF2A85',
      shadow: '2px 2px 0 #F5E628',
      hoverBg: '#FF4F9B',
      hoverColor: '#111014',
    },
    divider: 'rgba(247, 244, 236, 0.22)',
    label: {
      height: 30,
      padding: '0 10px 0 7px',
      fontFamily: 'var(--font-mono)',
      fontSize: 10,
      fontWeight: 700,
      letterSpacing: '0.08em',
      textTransform: 'uppercase',
      color: '#F5E628',
      background: 'transparent',
      border: '1px solid #F5E628',
    },
    labelHover: { background: '#F5E628', color: '#111014' },
    volume: { active: '#FF2A85', inactive: 'rgba(247, 244, 236, 0.18)', icon: '#F5E628', width: 96 },
  },
  prismatic: {
    shell: {
      padding: '6px 9px',
      background: 'rgba(10, 6, 22, 0.86)',
      backdropFilter: 'blur(14px) saturate(150%)',
      WebkitBackdropFilter: 'blur(14px) saturate(150%)',
      border: '1px solid transparent',
      borderImage: 'linear-gradient(90deg, #00F0FF 0%, #9B5CFF 50%, #FF2E88 100%) 1',
      boxShadow: '0 0 28px rgba(155, 92, 255, 0.22), 0 16px 40px rgba(0, 0, 0, 0.4)',
    },
    gap: 4,
    key: {
      size: 30,
      radius: 0,
      color: '#FAF7FF',
      bg: 'rgba(255, 255, 255, 0.06)',
      border: '1px solid rgba(0, 240, 255, 0.28)',
      hoverBg: 'rgba(0, 240, 255, 0.12)',
      hoverColor: '#00F0FF',
      hoverBorder: '1px solid #00F0FF',
      hoverShadow: '0 0 10px rgba(0, 240, 255, 0.45)',
    },
    primary: {
      size: 32,
      radius: 0,
      color: '#FAF7FF',
      bg: '#FF2E88',
      border: '1px solid #FF2E88',
      shadow: '0 0 14px rgba(255, 46, 136, 0.45)',
      hoverBg: '#FF4D9C',
      hoverColor: '#FAF7FF',
      hoverShadow: '0 0 20px rgba(255, 46, 136, 0.65)',
    },
    divider: 'rgba(0, 240, 255, 0.24)',
    label: {
      height: 30,
      padding: '0 10px 0 7px',
      fontFamily: 'var(--font-mono)',
      fontSize: 10,
      fontWeight: 700,
      letterSpacing: '0.08em',
      textTransform: 'uppercase',
      color: '#00F0FF',
      background: 'rgba(0, 240, 255, 0.06)',
      border: '1px solid rgba(0, 240, 255, 0.4)',
    },
    labelHover: { background: 'rgba(0, 240, 255, 0.16)', boxShadow: '0 0 12px rgba(0, 240, 255, 0.4)' },
    volume: { active: '#00F0FF', inactive: 'rgba(255, 255, 255, 0.16)', icon: '#FF2E88', width: 100 },
  },
  plaque: {
    shell: {
      padding: 7,
      background: 'rgba(13, 12, 22, 0.94)',
      border: '1px solid rgba(245, 239, 228, 0.28)',
      boxShadow: '3px 3px 0 0 rgba(0, 0, 0, 0.65)',
    },
    gap: 4,
    key: {
      size: 30,
      radius: 0,
      color: '#F2ECE0',
      bg: '#151321',
      border: '1px solid rgba(245, 239, 228, 0.22)',
      hoverBg: '#1E1B2E',
      hoverColor: '#FFFFFF',
      hoverBorder: '1px solid rgba(245, 239, 228, 0.5)',
    },
    primary: {
      size: 32,
      radius: 0,
      color: '#12101A',
      bg: '#FF4D2A',
      border: '1px solid #FF4D2A',
      hoverBg: '#FF6847',
      hoverColor: '#12101A',
    },
    divider: 'rgba(245, 239, 228, 0.2)',
    label: {
      height: 30,
      padding: '0 10px 0 7px',
      fontFamily: 'var(--font-body)',
      fontSize: 11,
      fontWeight: 600,
      color: '#F2ECE0',
      background: '#151321',
      border: '1px solid rgba(245, 239, 228, 0.22)',
    },
    labelHover: { border: '1px solid #FF4D2A', color: '#FFFFFF' },
    volume: { active: '#FF4D2A', inactive: 'rgba(245, 239, 228, 0.2)', icon: 'rgba(242, 236, 224, 0.86)', width: 100 },
  },
};

/** Bevelled worlds (nous_os) get light/dark edges instead of a flat border. */
function dockKeyBorder(world: StageWorld, k: DockKeySkin, primary: boolean, hover: boolean): React.CSSProperties {
  if (world === 'nous_os') {
    return primary ? bevel('#FFE09E', '#07060F') : bevel('rgba(244, 241, 234, 0.28)', '#07060F');
  }
  return { border: hover && k.hoverBorder ? k.hoverBorder : k.border };
}

const PeekIconButton: React.FC<{
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  world: StageWorld;
  primary?: boolean;
}> = ({ label, onClick, children, world, primary = false }) => {
  const [hover, setHover] = useState(false);
  const skin = DOCK_SKINS[world];
  const k = primary ? skin.primary : skin.key;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onClick={(e) => {
        e.stopPropagation();
        e.currentTarget.blur();
        onClick();
      }}
      style={{
        width: k.size,
        height: k.size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: k.radius,
        flexShrink: 0,
        cursor: 'pointer',
        color: hover ? k.hoverColor : k.color,
        background: hover ? k.hoverBg : k.bg,
        ...dockKeyBorder(world, k, primary, hover),
        boxShadow: hover && k.hoverShadow ? k.hoverShadow : k.shadow,
        transition: 'background 140ms ease, color 140ms ease, box-shadow 160ms ease, border-color 140ms ease',
      }}
    >
      {children}
    </button>
  );
};

const StagePeekDock: React.FC<StagePeekDockProps> = ({
  shown,
  reduceMotion,
  world,
  isPlaying,
  volume,
  muted,
  onPrev,
  onTogglePlayPause,
  onNext,
  onToggleMute,
  onSetVolume,
  onQueue,
  onShowControls,
  onHoverChange,
  onActivity,
}) => {
  const skin = DOCK_SKINS[world];
  const [labelHover, setLabelHover] = useState(false);
  const divider = (
    <span
      aria-hidden="true"
      style={{ width: 1, height: 20, background: skin.divider, margin: '0 6px', flexShrink: 0 }}
    />
  );
  const iconSize = world === 'te_deck' || world === 'nous_os' || world === 'tdr_y2k' ? 13 : 15;
  return (
    <div
      role="toolbar"
      aria-label="Playback"
      aria-hidden={!shown || undefined}
      onPointerEnter={() => onHoverChange(true)}
      onPointerLeave={() => onHoverChange(false)}
      onPointerMove={onActivity}
      style={{
        position: 'absolute',
        left: '50%',
        bottom: 34,
        zIndex: 262,
        display: 'flex',
        alignItems: 'center',
        gap: skin.gap,
        ...skin.shell,
        opacity: shown ? 1 : 0,
        transform: `translate3d(-50%, ${shown || reduceMotion ? 0 : 10}px, 0)`,
        pointerEvents: shown ? 'auto' : 'none',
        visibility: shown ? 'visible' : 'hidden',
        transition: reduceMotion
          ? 'none'
          : `opacity 220ms ${STAGE_EASE}, transform 260ms cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear ${shown ? 0 : 260}ms`,
      }}
    >
      <PeekIconButton label="Previous" onClick={onPrev} world={world}>
        <SkipBack size={iconSize} fill="currentColor" />
      </PeekIconButton>
      <PeekIconButton label={isPlaying ? 'Pause (Space)' : 'Play (Space)'} onClick={onTogglePlayPause} world={world} primary>
        {isPlaying ? (
          <Pause size={iconSize + 1} fill="currentColor" />
        ) : (
          <Play size={iconSize + 1} fill="currentColor" style={{ marginLeft: 2 }} />
        )}
      </PeekIconButton>
      <PeekIconButton label="Next" onClick={onNext} world={world}>
        <SkipForward size={iconSize} fill="currentColor" />
      </PeekIconButton>
      {divider}
      <SteppedVolumeControl
        volume={volume}
        muted={muted}
        onToggleMute={onToggleMute}
        onSetVolume={onSetVolume}
        activeColor={skin.volume.active}
        inactiveColor={skin.volume.inactive}
        iconColor={skin.volume.icon}
        skin={VOLUME_SKINS[world]}
        width={skin.volume.width}
      />
      {divider}
      <PeekIconButton label="Up next (Q)" onClick={onQueue} world={world}>
        <ListMusic size={iconSize} />
      </PeekIconButton>
      <button
        type="button"
        title="Show the full controls (H, or click the art)"
        onPointerEnter={() => setLabelHover(true)}
        onPointerLeave={() => setLabelHover(false)}
        onClick={(e) => {
          e.stopPropagation();
          e.currentTarget.blur();
          onShowControls();
        }}
        style={{
          marginLeft: 4,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          flexShrink: 0,
          transition: 'background 140ms ease, color 140ms ease, border-color 140ms ease, box-shadow 160ms ease',
          ...skin.label,
          ...(labelHover ? skin.labelHover : null),
        }}
      >
        <ChevronUp size={13} />
        Controls
      </button>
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
        transition: chromeFade(visible, reduceMotion),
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
            skin={VOLUME_SKINS.nous_os}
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
      transition: chromeFade(visible, reduceMotion),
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
          skin={VOLUME_SKINS.art_flood}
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
        transition: chromeFade(visible, reduceMotion),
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
            skin={VOLUME_SKINS.tdr_y2k}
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
        transition: chromeFade(visible, reduceMotion),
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
          skin={VOLUME_SKINS.te_deck}
          inactiveColor="#141412"
          iconColor="#D4D0C5"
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
        transition: chromeFade(visible, reduceMotion),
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
            skin={VOLUME_SKINS.acid_riso}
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
        transition: chromeFade(visible, reduceMotion),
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
            skin={VOLUME_SKINS.prismatic}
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
        transition: chromeFade(visible, reduceMotion),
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
          color: 'rgba(245, 239, 228, 0.80)',
          fontFamily: 'var(--font-body)',
          fontSize: 11,
          fontWeight: 500,
          cursor: 'pointer',
        }}
      >
        {palName}
      </button>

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
        transition: chromeFade(visible, reduceMotion),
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
          <PopoverVolumeButton
            volume={volume}
            muted={muted}
            onToggleMute={onToggleMute}
            onSetVolume={onSetVolume}
            buttonStyle={btnStyle(false, muted)}
            accent="#FF4D2A"
            skin={VOLUME_SKINS.plaque}
            inactiveColor="rgba(245, 239, 228, 0.2)"
            labelColor="#F2ECE0"
            panelStyle={{
              background: 'rgba(13, 12, 22, 0.96)',
              border: '1px solid rgba(245, 239, 228, 0.28)',
              boxShadow: '3px 3px 0 0 rgba(0, 0, 0, 0.65)',
            }}
          />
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

      {/* Controls Row 2: [Settings] [Lyrics] [Hide HUD] [× Exit] */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleControls();
            }}
            title="Settings (C)"
            style={actionBtnStyle(controlsOpen)}
          >
            <SlidersHorizontal size={11} />
            <span>Settings</span>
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
  spread: { inset: number; identityW: number; cornerInset: number; cornerCover: number };
}

const MonetIdentityOverlay: React.FC<MonetIdentityOverlayProps> = ({
  currentTrack,
  artworkMode,
  progressPct,
  hasLyrics,
  compact,
  reduceMotion,
  spread,
}) => {
  const albumMeta = [
    currentTrack.albumTitle || null,
    currentTrack.releaseYear ? String(currentTrack.releaseYear) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // The first track shown enters as part of the settle choreography (in step with the lyrics
  // glide); later track changes while settled just swap in quickly.
  const entryTrackIdRef = useRef(currentTrack.id);
  const choreographed = currentTrack.id === entryTrackIdRef.current;
  const settleAnimation = reduceMotion
    ? `synapse-veil-in ${REDUCED_FADE_MS}ms linear both`
    : !choreographed
      ? `synapse-monet-settle 220ms ${STAGE_EASE} both`
      : hasLyrics && !compact
        ? `synapse-monet-glide-in ${SETTLE_T.identityMs}ms ${STAGE_EASE} ${SETTLE_T.identityDelayMs}ms both`
        : `synapse-monet-rise-in ${SETTLE_T.identityMs}ms ${STAGE_EASE} ${SETTLE_T.identityDelayMs}ms both`;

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
    // Left column of the hidden-HUD spread: cover + title stack, sized with the screen and
    // vertically centred beside the lyrics (see sideSpread in FullscreenStage).
    const size = spread.identityW;
    return (
      <div
        aria-label="Now Playing"
        style={{
          position: 'absolute',
          left: spread.inset,
          top: '50%',
          transform: 'translateY(-50%)',
          width: size,
          zIndex: 215,
          pointerEvents: 'none',
        }}
      >
        <div
          key={currentTrack.id}
          className="synapse-monet-plate"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: Math.round(size * 0.085),
            animation: settleAnimation,
          }}
        >
          <div
            style={{
              position: 'relative',
              width: size,
              height: size,
              boxShadow: '0 24px 60px rgba(0, 0, 0, 0.5), 0 4px 14px rgba(0, 0, 0, 0.35)',
              background: '#0D0C16',
              borderRadius: 3,
              overflow: 'hidden',
            }}
          >
            <ArtworkPlate
              url={currentTrack.artworkUrl}
              alt={currentTrack.albumTitle || currentTrack.title}
              size={size}
              mode={artworkMode}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                bottom: 0,
                height: 3,
                background: 'rgba(255, 255, 255, 0.14)',
              }}
            >
              <div
                style={{
                  width: `${progressPct}%`,
                  height: '100%',
                  background: 'var(--accent-primary, #FF4D2A)',
                }}
              />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: Math.round(size * 0.02) }}>
            <h1
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: Math.round(Math.min(44, Math.max(24, size * 0.1))),
                fontWeight: 800,
                lineHeight: 1.08,
                letterSpacing: '-0.02em',
                color: '#FAF6EE',
                textShadow: '0 2px 18px rgba(0, 0, 0, 0.55)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                paddingBlock: '0.08em',
                marginBlock: '-0.08em',
              }}
            >
              {currentTrack.title}
            </h1>
            <div
              style={{
                fontFamily: 'var(--font-editorial)',
                fontStyle: 'italic',
                fontSize: Math.round(Math.min(28, Math.max(17, size * 0.064))),
                lineHeight: 1.2,
                color: 'rgba(248, 239, 224, 0.9)',
                textShadow: '0 2px 14px rgba(0, 0, 0, 0.55)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack.artistName}
            </div>
            {albumMeta && (
              <div
                className="font-mono"
                style={{
                  fontSize: Math.round(Math.min(13, Math.max(10, size * 0.03))),
                  letterSpacing: '0.12em',
                  textTransform: 'uppercase',
                  color: 'rgba(246, 241, 228, 0.74)',
                  textShadow: '0 2px 10px rgba(0, 0, 0, 0.6)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  marginTop: Math.round(size * 0.02),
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

  // Instrumental / no-lyrics: a corner plate that scales with the screen and leaves the
  // canvas to the shader. A soft shadow pool keeps it legible over bright art.
  const cover = spread.cornerCover;
  return (
    <div
      aria-label="Now Playing"
      style={{
        position: 'absolute',
        left: spread.cornerInset,
        bottom: spread.cornerInset,
        maxWidth: `min(${cover * 4.2}px, calc(100vw - ${spread.cornerInset * 2}px))`,
        zIndex: 215,
        pointerEvents: 'none',
      }}
    >
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: -spread.cornerInset * 2,
          bottom: -spread.cornerInset * 2,
          width: `calc(100% + ${spread.cornerInset * 5}px)`,
          height: `calc(100% + ${spread.cornerInset * 4}px)`,
          background: 'radial-gradient(ellipse at 18% 82%, rgba(6, 5, 12, 0.5) 0%, rgba(6, 5, 12, 0.22) 45%, transparent 72%)',
          zIndex: -1,
        }}
      />
      <div
        key={currentTrack.id}
        className="synapse-monet-plate"
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: Math.round(cover * 0.16),
          animation: settleAnimation,
        }}
      >
        <div
          style={{
            position: 'relative',
            width: cover,
            height: cover,
            flexShrink: 0,
            boxShadow: '0 20px 50px rgba(0, 0, 0, 0.5), 0 4px 12px rgba(0, 0, 0, 0.35)',
            background: '#0D0C16',
            borderRadius: 3,
            overflow: 'hidden',
          }}
        >
          <ArtworkPlate
            url={currentTrack.artworkUrl}
            alt={currentTrack.albumTitle || currentTrack.title}
            size={cover}
            mode={artworkMode}
          />
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: 3,
              background: 'rgba(255, 255, 255, 0.14)',
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                background: 'var(--accent-primary, #FF4D2A)',
              }}
            />
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: Math.round(cover * 0.03),
            minWidth: 0,
            paddingBottom: 2,
          }}
        >
          <h1
            style={{
              fontFamily: 'var(--font-display)',
              fontSize: Math.round(Math.min(52, Math.max(26, cover * 0.2))),
              fontWeight: 800,
              lineHeight: 1.06,
              letterSpacing: '-0.02em',
              color: '#FAF6EE',
              textShadow: '0 2px 18px rgba(0, 0, 0, 0.55)',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              paddingBlock: '0.08em',
              marginBlock: '-0.08em',
            }}
          >
            {currentTrack.title}
          </h1>
          <div
            style={{
              fontFamily: 'var(--font-editorial)',
              fontStyle: 'italic',
              fontSize: Math.round(Math.min(28, Math.max(17, cover * 0.12))),
              lineHeight: 1.2,
              color: 'rgba(248, 239, 224, 0.9)',
              textShadow: '0 2px 14px rgba(0, 0, 0, 0.55)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {currentTrack.artistName}
          </div>
          {albumMeta && (
            <div
              className="font-mono"
              style={{
                fontSize: Math.round(Math.min(13, Math.max(10, cover * 0.055))),
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color: 'rgba(246, 241, 228, 0.74)',
                textShadow: '0 2px 10px rgba(0, 0, 0, 0.6)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                marginTop: Math.round(cover * 0.03),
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
