import { backdropAmount, useAlbumBackdropStore, useBackdropAmount } from '../../services/albumBackdrop';
import { usePresence } from '../../hooks/usePresence';
import { beginWindowDrag, isWindowDragTarget } from '../../services/windowDrag';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SynapseVisualizerEngine } from '../../visualizer/Engine';
import type { FiveStopPalette } from '../../visualizer/palettes';
import { bridge } from '../../services/bridge';
import { audioStreamBridge } from '../../services/audioStream';
import { ditherField } from '../../services/ditherField';
import { isLowPerf } from '../../services/perfTier';
import { isMac, onWindowFullscreenChange } from '../../services/platform';
import { useVisualizerStore, VISUALIZER_FAMILIES } from '../../stores/visualizerStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useTranslatedLyrics } from './lyrics/lyricTranslate';
import { LyricsOverlay, LYRICS_FOCAL_RATIO, getLyricsVeilBackground, type LyricsVeilLayout } from './LyricsOverlay';
import { useLyricsPrefs } from './lyrics/lyricsPrefs';
import { VisualizerControls, type LyricsFontMode, type StageLayoutMode } from './VisualizerControls';
import { MonetIdentityOverlay } from './stage/MonetIdentity';
import { StagePeekDock } from './stage/PeekDock';
import { EditorialMattePlaque, PlaqueTelemetryPill } from './stage/Plaque';
import { PortraitCompanion } from './stage/PortraitCompanion';
import { StageSeekStrip } from './stage/Scrubbers';
import { CAPTION_BTN_W, StageTopBar, StageWindowControls } from './stage/TopBar';
import { WorldDeck } from './stage/WorldDecks';
import {
  player,
  previewScrub,
  REDUCED_FADE_MS,
  RESTORE_T,
  SETTLE_T,
  STAGE_EASE,
  STUDIO_INSPECTOR_CLEARANCE,
  useStageScrub,
  type StageWorld,
} from './stage/stageShared';
import './stage/stage.css';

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
const CAPTION_FLOAT_H = 26;
const CURSOR_IDLE_MS = 2200;
const STAGE_LYRICS_PREF_KEY = 'synapse_stage_lyrics_pref';
const STAGE_LAYOUT_PREF_KEY = 'synapse_stage_layout_mode';
const STAGE_EXIT_MS = 340;
const LYRICS_EXIT_MS = 260;
const STAGE_SEEK_ACCENT: Record<StageWorld, string> = {
  nous_os: '#F2B84B',
  art_flood: '#E8A23C',
  tdr_y2k: '#CCFF00',
  te_deck: '#FF4F17',
  acid_riso: '#F5E628',
  prismatic: '#00F0FF',
  plaque: '#FF4D2A',
};

let persistedLyricsPref: boolean | null = null;

function readStageLayoutPref(): StageLayoutMode {
  try {
    const raw = localStorage.getItem(STAGE_LAYOUT_PREF_KEY);
    if (raw === 'plaque' || raw === 'world') return raw;
  } catch {
    // storage unavailable: use the default layout
  }
  return 'plaque';
}

/** Lyrics on/off lasts for the session (and survives the stage closing and reopening). */
function readPersistedLyricsPref(): boolean {
  if (persistedLyricsPref === null) {
    try {
      persistedLyricsPref = sessionStorage.getItem(STAGE_LYRICS_PREF_KEY) !== '0';
    } catch {
      persistedLyricsPref = true;
    }
  }
  return persistedLyricsPref;
}

function writePersistedLyricsPref(value: boolean): void {
  persistedLyricsPref = value;
  try {
    sessionStorage.setItem(STAGE_LYRICS_PREF_KEY, value ? '1' : '0');
  } catch {
    // storage unavailable: the choice lasts until reload
  }
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'password', 'url', 'tel', 'number']);

function isEditableTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  return target.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((target as HTMLInputElement).type.toLowerCase());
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
  const parsedFocal = Number(viewport.dataset.lyrFocal);
  const focal =
    viewport.dataset.lyrViewport === 'synced'
      ? Number.isFinite(parsedFocal) && parsedFocal > 0
        ? parsedFocal
        : LYRICS_FOCAL_RATIO
      : 0;
  return { x: c.left, y: v.top + v.height * focal };
}

type VisualizerState = ReturnType<typeof useVisualizerStore.getState>;
const engineConfig = (s: VisualizerState) => ({
  family: s.family,
  palette: s.palette,
  pixelScale: s.pixelScale,
  ditherMode: s.ditherMode,
  motionIntensity: s.motionIntensity,
  visualDensity: s.visualDensity,
  chromaticOffset: s.chromaticOffset,
});

export const FullscreenStage: React.FC = () => {
  // Stay mounted briefly after close so the stage can fade out instead of vanishing
  const presence = usePresence(useNavigationStore((s) => s.fullscreenOpen), STAGE_EXIT_MS);
  return presence.mounted ? <FullscreenStageActive closing={presence.closing} /> : null;
};

const FullscreenStageActive: React.FC<{ closing: boolean }> = ({ closing }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<SynapseVisualizerEngine | null>(null);
  const latestFrameRef = useRef<Float32Array | null>(null);
  const [visualReady, setVisualReady] = useState<boolean>(false);
  const closingRef = useRef<boolean>(closing);
  closingRef.current = closing;

  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const reduceMotion = sensoryLevel === 'hyperfocus' || ditherField.isReducedMotion();
  const lowPerf = isLowPerf();

  const setFullscreen = useNavigationStore((s) => s.setFullscreen);
  const portraitCompanion = useNavigationStore((s) => s.portraitCompanion);
  const setPortraitCompanion = useNavigationStore((s) => s.setPortraitCompanion);
  // Latch Companion mode during the 340ms exit fade so closing never flashes the Poster Stage
  const lastCompanionRef = useRef<boolean>(portraitCompanion);
  if (!closing) lastCompanionRef.current = portraitCompanion;
  const activeCompanion = closing ? lastCompanionRef.current : portraitCompanion;

  // Playback position, volume and the like are read by the parts that show them, so the
  // stage itself doesn't re-render as the song plays.
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const lyricsLoading = usePlayerStore((s) => s.lyricsLoading);
  const isScrubbing = useStageScrub((s) => s.previewMs !== null);

  const showTranslations = useVisualizerStore((s) => s.showTranslations);
  const showRomanization = useVisualizerStore((s) => s.showRomanization);
  const controlsOpen = useVisualizerStore((s) => s.controlsOpen);
  const hudVisible = useVisualizerStore((s) => s.hudVisible);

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
    // macOS reports leaving fullscreen (green button, Ctrl+Cmd+F) only after its animation.
    const offMacFs = isMac ? onWindowFullscreenChange((fs) => mounted && setIsOsFullscreen(fs)) : undefined;
    return () => {
      mounted = false;
      window.removeEventListener('resize', syncFs);
      offMacFs?.();
    };
  }, []);

  useEffect(() => {
    if (!isOsFullscreen) return;
    const timer = setTimeout(() => setHudAwake(false), 900);
    return () => clearTimeout(timer);
  }, [isOsFullscreen]);

  const handleToggleOsFullscreen = useCallback(() => {
    void bridge.windowToggleFullscreen().then(setIsOsFullscreen);
  }, []);

  // Strict track-ID guard: never render stale lyrics from a previous song.
  const matchedLyrics = lyrics && currentTrack && lyrics.trackId === currentTrack.id ? lyrics : null;

  // Instrumental / lyrics-less tracks show no lyrics UI at all
  const hasDisplayableLyrics = Boolean(
    matchedLyrics &&
      !matchedLyrics.isInstrumental &&
      (matchedLyrics.lines.length > 0 || Boolean(matchedLyrics.plainText?.trim()))
  );

  const [lyricsVisible, setLyricsVisible] = useState<boolean>(readPersistedLyricsPref);
  const [stageLayoutMode, setStageLayoutModeState] = useState<StageLayoutMode>(readStageLayoutPref);
  const [companionQueueCollapsed, setCompanionQueueCollapsed] = useState<boolean>(false);
  // Lyrics font / text style / motion live in the lyrics prefs store (persisted there)
  const lyricsFontMode = useLyricsPrefs((s) => s.font);
  const isLyricsMode = hasDisplayableLyrics && lyricsVisible;

  const setStageLayoutMode = useCallback((mode: StageLayoutMode) => {
    setStageLayoutModeState(mode);
    try {
      localStorage.setItem(STAGE_LAYOUT_PREF_KEY, mode);
    } catch {
      // storage unavailable: the choice lasts until the stage closes
    }
  }, []);

  // A scrub in progress belongs to the track it started on (and to this stage).
  useEffect(() => previewScrub(null), [currentTrack?.id]);
  useEffect(() => () => previewScrub(null), []);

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

  // Hovering the controls, an open settings panel, a scrub, or Companion mode keeps the HUD from settling.
  const holdChromeRef = useRef(false);
  holdChromeRef.current = hudHovered || controlsOpen || isScrubbing || activeCompanion;
  const settledRef = useRef(false);
  settledRef.current = hudIdle || !hudVisible;

  const showCursorOnly = useCallback(() => {
    setCursorIdle(false);
    if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
    cursorTimerRef.current = setTimeout(() => setCursorIdle(true), CURSOR_IDLE_MS);
  }, []);

  const wakeHud = useCallback(() => {
    setHudAwake(true);
    showCursorOnly();
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    const settle = () => {
      if (holdChromeRef.current) {
        idleTimerRef.current = setTimeout(settle, HUD_IDLE_MS);
        return;
      }
      setHudAwake(false);
      setHudIdle(true);
    };
    idleTimerRef.current = setTimeout(settle, HUD_IDLE_MS);
  }, [showCursorOnly]);

  const hudAwakeRef = useRef(true);
  hudAwakeRef.current = hudAwake;
  const lastMoveWakeRef = useRef(0);
  const moveTrailRef = useRef<{ x: number; y: number; start: number; travel: number } | null>(null);
  const handleStageMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const now = performance.now();
      // Full HUD up, or the dock already peeking: keep it alive (throttled so per-pixel moves don't churn timers).
      if (!settledRef.current || hudAwakeRef.current) {
        moveTrailRef.current = null;
        if (now - lastMoveWakeRef.current >= 160) {
          lastMoveWakeRef.current = now;
          wakeHud();
        }
        return;
      }
      if (now - lastMoveWakeRef.current >= 160) {
        lastMoveWakeRef.current = now;
        showCursorOnly();
      }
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

  // Once settled, hidden, or in Companion mode (whose mount unmounts the deck/top bar without
  // firing onMouseLeave), clear any leftover hover state so the HUD can auto-settle on return.
  useEffect(() => {
    if (hudIdle || !hudVisible || activeCompanion) setHudHovered(false);
  }, [activeCompanion, hudIdle, hudVisible]);

  // Always start with HUD visible whenever entering FullscreenStage
  useEffect(() => {
    useVisualizerStore.getState().setHudVisible(true);
  }, []);

  // Quantized Bayer sweep on stage enter & ripple back into desktop backdrop on exit
  useEffect(() => {
    if (useThemeStore.getState().sensoryLevel !== 'hyperfocus') ditherField.triggerSweep(1);
    return () => {
      if (useThemeStore.getState().sensoryLevel !== 'hyperfocus') {
        ditherField.triggerSweep(-1);
        ditherField.pulseUv(0.5, 0.5, 0.65);
      }
    };
  }, []);

  useEffect(() => {
    wakeHud();
    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
    };
  }, [wakeHud]);

  // Mount the WebGL2 visualizer and feed it audio frames from a rAF loop (no React re-renders).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const engine = new SynapseVisualizerEngine(canvas, engineConfig(useVisualizerStore.getState()));
    engineRef.current = engine;
    // Settings changes go straight to the engine (setConfig ignores unchanged values), so the
    // stage doesn't re-render for them.
    const unsubscribeConfig = useVisualizerStore.subscribe((s) => engine.setConfig(engineConfig(s)));

    // The extracted OKLab 5-stop album palette
    const applyPalette = (pal5: number[][]) => {
      if (pal5.length >= 5) engine.setAlbumPalette(pal5.slice(0, 5) as FiveStopPalette);
    };
    applyPalette(useThemeStore.getState().activeAlbumPalette5);
    const unsubscribePalette = useThemeStore.subscribe((st, prev) => {
      if (st.activeAlbumPalette5 !== prev.activeAlbumPalette5) applyPalette(st.activeAlbumPalette5);
    });

    // Album backdrop: the playing cover, printed under the visualizer
    engine.setAlbumArt(useAlbumBackdropStore.getState().art);
    const unsubscribeArt = useAlbumBackdropStore.subscribe((st, prev) => {
      if (st.version !== prev.version) engine.setAlbumArt(st.art);
    });
    const settings = usePlayerStore.getState().settings;
    engine.setAlbumArtAmount(backdropAmount(settings?.albumBackdrop, settings?.albumBackdropIntensity));

    // Pull audio frames directly inside Engine.tick() so there is only ONE rAF loop for the stage.
    engine.setAudioSampler((dtSec) => {
      const frame = audioStreamBridge.sampleFrame(dtSec);
      latestFrameRef.current = frame;
      return frame;
    });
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

    return () => {
      unsubscribeReady();
      unsubscribeArt();
      unsubscribeConfig();
      unsubscribePalette();
      clearTimeout(revealFallback);
      engine.setAudioSampler(null);
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // Backdrop strength follows the user's setting live
  const backdropAmt = useBackdropAmount();
  useEffect(() => {
    engineRef.current?.setAlbumArtAmount(backdropAmt);
  }, [backdropAmt]);

  const handleToggleLyrics = useCallback(() => {
    if (!hasDisplayableLyrics) return;
    setLyricsVisible((prevState) => {
      writePersistedLyricsPref(!prevState);
      return !prevState;
    });
  }, [hasDisplayableLyrics]);

  // Exit only closes the visualizer; the window keeps whatever fullscreen state it has.
  const handleExit = useCallback(() => {
    setControlsOpen(false);
    setHudVisible(true);
    setFullscreen(false);
  }, [setControlsOpen, setFullscreen, setHudVisible]);

  // Stage keyboard shortcuts (capture phase, so Space never gets trapped by a focused control)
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
        const vis = useVisualizerStore.getState();
        if (vis.controlsOpen && (nav.portraitCompanion || vis.hudVisible)) {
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

      const vis = useVisualizerStore.getState();
      const andWake = (fn: () => void) => () => {
        fn();
        wakeHud();
      };
      const digitFamily = e.key >= '1' && e.key <= '5' ? VISUALIZER_FAMILIES[Number(e.key) - 1] : undefined;
      const actions: Record<string, (() => void) | undefined> = {
        q: andWake(() => {
          const nav = useNavigationStore.getState();
          if (nav.portraitCompanion) {
            setCompanionQueueCollapsed((v) => !v);
          } else {
            nav.toggleQueueDrawer();
          }
        }),
        p: andWake(vis.cyclePalette),
        c: () => {
          toggleControls();
          restoreHud();
        },
        l: andWake(handleToggleLyrics),
        t: isLyricsMode ? andWake(() => vis.setShowTranslations(!vis.showTranslations)) : undefined,
        r: isLyricsMode ? andWake(() => vis.setShowRomanization(!vis.showRomanization)) : undefined,
        m: andWake(player.toggleMute),
        h: () => {
          if (useNavigationStore.getState().portraitCompanion) return;
          if (settledRef.current) restoreHud();
          else setHudVisible(false);
        },
        v: () => {
          const next = !useNavigationStore.getState().portraitCompanion;
          setPortraitCompanion(next);
          if (!next) restoreHud();
          else wakeHud();
        },
        f: handleExit,
      };
      const action =
        e.key >= '1' && e.key <= '5'
          ? andWake(() => digitFamily && vis.setFamily(digitFamily))
          : e.code === 'Space'
            ? andWake(player.togglePlayPause)
            : actions[e.key.toLowerCase()];
      if (!action) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      action();
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    handleExit,
    handleToggleLyrics,
    isLyricsMode,
    restoreHud,
    setControlsOpen,
    setHudVisible,
    setPortraitCompanion,
    toggleControls,
    wakeHud,
  ]);

  // Chrome settles out after a few idle seconds (lyrics and song identity stay) and only an
  // explicit ask brings it back; movement just peeks the dock.
  const showChrome = hudVisible && !hudIdle;
  // Hiding the HUD keeps lyrics and the song identity visible; only interactive controls hide.
  // While the next song's lyrics are still being fetched the stage keeps the layout it had:
  // dropping to the no-lyrics layout and coming back a moment later made every skip (and a
  // quick run of skips most of all) play two full layout changes. Only the answer moves it.
  const lyricsPending = Boolean(currentTrack) && !matchedLyrics && lyricsLoading;
  const lyricsStageLatchRef = useRef(false);
  if (!lyricsPending) lyricsStageLatchRef.current = isLyricsMode && Boolean(matchedLyrics);
  const showLyricsStage = lyricsPending
    ? lyricsStageLatchRef.current && lyricsVisible
    : lyricsStageLatchRef.current;

  const handleLyricSeek = useCallback((ms: number) => void usePlayerStore.getState().seek(ms), []);

  const isPlaque = stageLayoutMode === 'plaque';
  const world = isPlaque ? 'plaque' : theme;
  const isSideDeckWorld = isPlaque || theme === 'nous_os' || theme === 'tdr_y2k';
  const topBarHeight = isPlaque ? 0 : theme === 'nous_os' ? 32 : theme === 'art_flood' ? 36 : 34;
  const resolvedLyricsFont: LyricsFontMode =
    lyricsFontMode === 'auto' && isPlaque ? 'instrument-serif' : lyricsFontMode;

  // Separate true vertical monitors (`isPortrait`) from narrow landscape windows so tall
  // portrait displays get a dedicated concert-poster layout instead of a cramped banner fallback.
  const [viewportSize, setViewportSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setViewportSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isPortrait = viewportSize.h > viewportSize.w * 1.12;
  const isNarrowLandscape = !isPortrait && viewportSize.w < 1040;
  const isCompactOrPortrait = isPortrait || isNarrowLandscape;
  const isCompactStage = isPortrait || viewportSize.w < 900;

  const portraitMetrics = useMemo(() => {
    const { w, h } = viewportSize;
    const heroTop = Math.round(Math.max(36, Math.min(h * 0.045, 76)));
    const heroCover = Math.round(Math.max(196, Math.min(w * 0.44, h * 0.235, 420)));
    const posterCover = Math.round(Math.max(260, Math.min(w * 0.58, h * 0.34, 520)));
    // Reserve space for the hero sleeve + split clock + 2-line title/artist/album stack + breathing room
    const lyricsTopSettled = Math.round(heroTop + heroCover + 176);
    return { heroTop, heroCover, posterCover, lyricsTopSettled };
  }, [viewportSize]);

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
  const lyricsVeilLayout: LyricsVeilLayout = isPortrait
    ? 'portrait'
    : isNarrowLandscape
      ? 'stacked'
      : isSideDeckWorld || !showChrome
        ? 'side'
        : 'centered';

  // Adaptive focal safe-zone (stays active when the HUD is hidden). A gentle nudge only: the
  // DOM veil keeps lyrics legible, and in portrait lifts the shader halo up behind the hero sleeve.
  useEffect(() => {
    engineRef.current?.setSafeZone({
      focalOffsetX: !activeCompanion && isLyricsMode && lyricsVeilLayout === 'side' ? -0.08 : 0,
      focalOffsetY: !activeCompanion && isPortrait && isLyricsMode && !showChrome ? 0.22 : isPortrait ? 0.06 : 0,
      railWidth: 0,
      veilStrength: 0,
    });
  }, [activeCompanion, isLyricsMode, isPortrait, lyricsVeilLayout, showChrome]);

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
  const monetPresence = usePresence(Boolean(currentTrack) && !closing && !showChrome, RESTORE_T.identityOutMs);
  const captionShown = !closing && (nearTop || captionFocused || peekShown || (!isPlaque && showChrome));
  const lastMonetTrackRef = useRef(currentTrack);
  if (currentTrack) lastMonetTrackRef.current = currentTrack;
  const monetTrack = currentTrack ?? lastMonetTrackRef.current;
  const seekStripPresence = usePresence(!closing && (!showChrome || isPlaque), 160);
  const lastLyricsRef = useRef(matchedLyrics);
  if (matchedLyrics) lastLyricsRef.current = matchedLyrics;
  // Translations come in the listener's language (machine-translated when NetEase only has Chinese).
  const renderedLyrics = useTranslatedLyrics(matchedLyrics ?? lastLyricsRef.current, showTranslations);

  const staleLyrics = Boolean(renderedLyrics) && renderedLyrics?.trackId !== currentTrack?.id;
  const lyricsStageStyle = useMemo((): React.CSSProperties => {
    const box: React.CSSProperties = {
      position: 'absolute',
      left: 0,
      right: controlsOpen && lyricsLayoutHud && !isCompactStage ? STUDIO_INSPECTOR_CLEARANCE : 0,
      zIndex: 210,
      pointerEvents: 'auto',
      overflow: 'hidden',
      // Only the inspector clearance animates here; the HUD switch glides via the FLIP above.
      transition: reduceMotion ? 'none' : `right 200ms ${STAGE_EASE}`,
    };
    // Vertical monitors: dedicated lower-half reading zone beneath the hero poster when settled,
    // or spacious centered stage above the bottom control console when controls are visible.
    if (isPortrait) {
      if (!lyricsLayoutHud) {
        return { ...box, top: portraitMetrics.lyricsTopSettled, bottom: 28 };
      }
      const bottomClearance = isPlaque
        ? 288
        : theme === 'nous_os' || theme === 'tdr_y2k'
          ? 206
          : theme === 'te_deck'
            ? 192
            : 120;
      return {
        ...box,
        top: isPlaque ? 64 : topBarHeight + 16,
        bottom: bottomClearance,
      };
    }
    // Narrow landscape windows stack vertically so the compact banner and lyrics never collide.
    if (isNarrowLandscape) {
      if (!lyricsLayoutHud) return { ...box, top: 128, bottom: 16 };
      const narrowBottom = isPlaque
        ? 216
        : theme === 'nous_os' || theme === 'tdr_y2k'
          ? 206
          : theme === 'te_deck'
            ? isCompactStage
              ? 192
              : 124
            : 112;
      return { ...box, top: topBarHeight, bottom: narrowBottom };
    }
    // Wide landscape: with the HUD hidden or in side-deck worlds, lyrics take a column clear of the left.
    if (isSideDeckWorld || !lyricsLayoutHud) {
      return {
        ...box,
        top: lyricsLayoutHud ? topBarHeight : 0,
        // The lyric list has 40px of left padding in the non-centered layout.
        left: lyricsLayoutHud ? 'clamp(400px, 34vw, 464px)' : sideSpread.lyricsLeft - 40,
        bottom: 0,
      };
    }
    return { ...box, top: topBarHeight, bottom: theme === 'te_deck' ? 112 : theme === 'art_flood' ? 80 : 88 };
  }, [
    controlsOpen,
    lyricsLayoutHud,
    isPortrait,
    isNarrowLandscape,
    isCompactStage,
    isSideDeckWorld,
    isPlaque,
    portraitMetrics,
    reduceMotion,
    sideSpread,
    theme,
    topBarHeight,
  ]);

  const hideCursor = !activeCompanion && cursorIdle && !controlsOpen && !isScrubbing;
  const chromeProps = { visible: showChrome, reduceMotion, controlsOpen, onHoverChange: setHudHovered };
  const toggleCompanion = useCallback(() => {
    const next = !useNavigationStore.getState().portraitCompanion;
    setPortraitCompanion(next);
    if (!next) restoreHud();
  }, [restoreHud, setPortraitCompanion]);

  return (
    <div
      className={`synapse-fullscreen-stage${hideCursor ? ' synapse-stage--cursor-hidden' : ''}`}
      data-portrait={isPortrait ? '1' : undefined}
      data-compact-stage={isCompactStage ? '1' : undefined}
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
        if (
          target?.closest(
            'button, a, input, select, textarea, [role="slider"], [role="toolbar"], [role="dialog"], .lyr-inner'
          )
        ) {
          return;
        }
        restoreHud();
      }}
      style={{
        cursor: hideCursor ? 'none' : 'default',
        pointerEvents: closing ? 'none' : undefined,
        // Low-power mode fades without scaling the full-screen layer.
        animation: reduceMotion
          ? undefined
          : closing
            ? `${lowPerf ? 'synapse-veil-out' : 'synapse-stage-exit'} ${STAGE_EXIT_MS}ms `
              + 'cubic-bezier(0.33, 0, 0.2, 1) both'
            : `${lowPerf ? 'synapse-veil-in' : 'synapse-stage-enter'} 320ms cubic-bezier(0.16, 1, 0.3, 1) both`,
      }}
    >
      {/* Full-bleed live WebGL2 generative art */}
      <canvas
        ref={canvasRef}
        className="fs-visual"
        style={{
          opacity: visualReady ? 1 : 0,
          transform: visualReady || reduceMotion || lowPerf ? 'scale(1)' : 'scale(1.035)',
          transition: reduceMotion
            ? 'opacity 200ms linear'
            : 'opacity 900ms cubic-bezier(0.22, 1, 0.36, 1), transform 1400ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      />

      {/* Window buttons: hidden until the pointer nears the top, like a normal app's caption */}
      {!closing && (
        <StageWindowControls
          shown={activeCompanion || captionShown}
          inBar={activeCompanion || (!isPlaque && showChrome)}
          height={activeCompanion ? 40 : !isPlaque && showChrome ? topBarHeight : CAPTION_FLOAT_H}
          isOsFullscreen={isOsFullscreen}
          reduceMotion={reduceMotion}
          onToggleFullscreen={handleToggleOsFullscreen}
          onFocusChange={setCaptionFocused}
        />
      )}

      {activeCompanion ? (
        <PortraitCompanion
          theme={theme}
          lyrics={matchedLyrics && renderedLyrics?.trackId === matchedLyrics.trackId ? renderedLyrics : matchedLyrics}
          showLyrics={isLyricsMode}
          keepLyricsHeight={showLyricsStage}
          lyricsPending={lyricsPending}
          isInstrumental={Boolean(matchedLyrics?.isInstrumental)}
          showTranslations={showTranslations}
          showRomanization={showRomanization}
          resolvedLyricsFont={resolvedLyricsFont}
          controlsOpen={controlsOpen}
          queueCollapsed={companionQueueCollapsed}
          onToggleQueueCollapsed={() => setCompanionQueueCollapsed((v) => !v)}
          reserveTopRight={isMac ? 0 : CAPTION_BTN_W * 3}
          onSeek={handleLyricSeek}
          onToggleControls={() => {
            toggleControls();
            restoreHud();
          }}
          onSwitchToPoster={() => {
            setPortraitCompanion(false);
            restoreHud();
          }}
          onExit={handleExit}
        />
      ) : (
        <>
          {/* Peek dock: while settled, movement fades this in over the art (layout untouched) */}
          {!closing && (
            <StagePeekDock
              shown={peekShown}
              reduceMotion={reduceMotion}
              world={world}
              onShowControls={restoreHud}
              onHoverChange={setHudHovered}
              onActivity={wakeHud}
            />
          )}

          {/* Top bar or floating plaque pill (kept mounted so HUD hide transitions smoothly) */}
          {isPlaque ? (
            <PlaqueTelemetryPill visible={showChrome} reduceMotion={reduceMotion} onHoverChange={setHudHovered} />
          ) : (
            <StageTopBar
              theme={theme}
              visible={showChrome}
              reduceMotion={reduceMotion}
              controlsOpen={controlsOpen}
              isPortrait={isPortrait}
              reserveRight={isMac ? 0 : CAPTION_BTN_W * 3}
              onExit={handleExit}
              onToggleControls={toggleControls}
              onToggleHud={() => setHudVisible(false)}
              onToggleCompanion={toggleCompanion}
              onHoverChange={setHudHovered}
            />
          )}

          {/* Lyrics veil. Gradients can't transition, so the centered and side veils are two stacked
              layers that crossfade in step with the lyrics glide. The incoming layer leads and the
              outgoing one trails, so the art never flashes brighter mid-switch. */}
          {lyricsPresence.mounted && renderedLyrics && (
            <div
              aria-hidden="true"
              className="synapse-lyrics-veil fs-layer"
              style={{
                zIndex: 205,
                animation: reduceMotion
                  ? undefined
                  : lyricsPresence.closing
                    ? `synapse-veil-out ${LYRICS_EXIT_MS}ms ease both`
                    : 'synapse-veil-in 600ms ease both',
              }}
            >
              {lyricsVeilLayout === 'stacked' || lyricsVeilLayout === 'portrait' ? (
                <div className="fs-layer" style={{ background: getLyricsVeilBackground(theme, lyricsVeilLayout) }} />
              ) : (
                (['centered', 'side'] as const).map((layout) => {
                  const on = lyricsVeilLayout === layout;
                  const t = lyricsVeilLayout === 'side' ? SETTLE_T : RESTORE_T;
                  return (
                    <div
                      key={layout}
                      className="fs-layer"
                      style={{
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

          {/* Kinetic lyrics, keyed by track so stale lyrics never flash over the next song */}
          {lyricsPresence.mounted && renderedLyrics && (
            <div ref={lyricsBoxRef} style={lyricsStageStyle}>
              {/* Keyed by track: the last song's lines fade out in place while the next song's are
                  fetched, and the new ones make their own entrance into the same column. */}
              <div
                key={renderedLyrics.trackId}
                className="fs-layer"
                style={{
                  pointerEvents: lyricsPresence.closing || lyricsPending ? 'none' : 'auto',
                  // Lines already faded out for a song that turned out to have no lyrics stay out.
                  opacity: staleLyrics && (reduceMotion || lyricsPresence.closing) ? 0 : undefined,
                  animation: reduceMotion
                    ? undefined
                    : lyricsPresence.closing
                      ? staleLyrics
                        ? 'none'
                        : `synapse-veil-out ${LYRICS_EXIT_MS}ms ease both`
                      : lyricsPending
                        ? 'synapse-veil-out 160ms ease both'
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
                  portrait={isPortrait}
                  fontOverride={resolvedLyricsFont}
                />
              </div>
            </div>
          )}

          {/* Song identity, shown whenever the controls are out of sight so the song is always named */}
          {monetPresence.mounted && monetTrack && (
            <div
              className="fs-layer"
              style={{
                zIndex: 215,
                animation:
                  monetPresence.closing && !reduceMotion
                    ? `${showLyricsStage && !isCompactOrPortrait ? 'synapse-monet-glide-out' : 'synapse-veil-out'} ` +
                      `${RESTORE_T.identityOutMs}ms ${STAGE_EASE} both`
                    : undefined,
              }}
            >
              <MonetIdentityOverlay
                currentTrack={monetTrack}
                hasLyrics={showLyricsStage}
                compact={isNarrowLandscape}
                portrait={isPortrait}
                portraitMetrics={portraitMetrics}
                reduceMotion={reduceMotion}
                spread={sideSpread}
              />
            </div>
          )}

          {/* The world's transport deck, or the matte editorial plaque (kept mounted so HUD hide
              transitions smoothly) */}
          {isPlaque ? (
            <EditorialMattePlaque
              {...chromeProps}
              hasDisplayableLyrics={hasDisplayableLyrics}
              lyricsVisible={isLyricsMode}
              isPortrait={isPortrait}
              onToggleControls={toggleControls}
              onToggleHud={() => setHudVisible(false)}
              onToggleLyrics={handleToggleLyrics}
              onToggleCompanion={toggleCompanion}
              onExit={handleExit}
            />
          ) : (
            <WorldDeck {...chromeProps} theme={theme} frameRef={latestFrameRef} engineRef={engineRef} />
          )}

          {/* Full-width bottom-edge seek strip: always reachable, even with the HUD hidden */}
          {seekStripPresence.mounted && (
            <div
              className={`fs-layer${seekStripPresence.closing ? ' synapse-fade-out' : ''}`}
              style={{
                zIndex: 232,
                // Last in on settle: it arrives once the lyrics have mostly landed.
                animation:
                  seekStripPresence.closing || reduceMotion
                    ? undefined
                    : `synapse-veil-in ${SETTLE_T.stripMs}ms ${STAGE_EASE} ${SETTLE_T.stripDelayMs}ms both`,
              }}
            >
              <StageSeekStrip
                accent={STAGE_SEEK_ACCENT[world]}
                awake={hudAwake || hudHovered || isScrubbing}
                onActivity={wakeHud}
              />
            </div>
          )}
        </>
      )}

      {/* World-native floating settings window ([C]) */}
      <VisualizerControls
        open={controlsOpen && (activeCompanion || hudVisible)}
        onClose={() => setControlsOpen(false)}
        hasDisplayableLyrics={hasDisplayableLyrics}
        lyricsVisible={isLyricsMode}
        onToggleLyrics={handleToggleLyrics}
        stageLayoutMode={stageLayoutMode}
        onSetStageLayoutMode={setStageLayoutMode}
        isPortrait={isCompactStage || activeCompanion}
      />
    </div>
  );
};
