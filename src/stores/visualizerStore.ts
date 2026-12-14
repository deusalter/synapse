import { create } from 'zustand';
import type {
  AppSettings,
  AudioCaptureMode,
  DitherMode,
  VisualizerFamily,
  VisualizerPalette,
} from '../types/synapse';
import { bridge } from '../services/bridge';
import { audioStreamBridge } from '../services/audioStream';

/** In hotkey order (1..5). */
export const VISUALIZER_FAMILIES: VisualizerFamily[] = [
  'synaptic_fluid',
  'event_horizon',
  'pulsar_ridge',
  'gate_run',
  'cover_relief',
];

/** Saved settings may still name a family that has since been replaced. */
const REPLACED_FAMILIES: Record<string, VisualizerFamily> = {
  morphogenesis: 'cover_relief',
  topography: 'pulsar_ridge',
  hyperbolic_lattice: 'event_horizon',
  cellular_strata: 'gate_run',
};

function knownFamily(saved: string): VisualizerFamily {
  if ((VISUALIZER_FAMILIES as string[]).includes(saved)) return saved as VisualizerFamily;
  return REPLACED_FAMILIES[saved] ?? 'synaptic_fluid';
}

export const VISUALIZER_PALETTES: VisualizerPalette[] = [
  'album_auto',
  'nous_parchment',
  'acid_riso',
  'phosphor_crt',
  'cobalt_xerox',
  'infrared_signal',
  'monochrome_woodcut',
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

// Debounced patch coalescing for continuous slider faders
let pendingPatch: Partial<AppSettings> = {};
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleSettingsPersist(patch: Partial<AppSettings>, immediate = false): void {
  pendingPatch = { ...pendingPatch, ...patch };
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  const flush = () => {
    const toSave = pendingPatch;
    pendingPatch = {};
    persistTimer = null;
    void bridge.patchSettings(toSave).catch(() => {});
  };

  if (immediate) {
    flush();
  } else {
    persistTimer = setTimeout(flush, 180);
  }
}

export interface VisualizerStoreState {
  family: VisualizerFamily;
  palette: VisualizerPalette;
  pixelScale: number;
  ditherMode: DitherMode;
  motionIntensity: number;
  visualDensity: number;
  chromaticOffset: number;
  audioCaptureMode: AudioCaptureMode;
  showTranslations: boolean;
  showRomanization: boolean;
  controlsOpen: boolean;
  hudVisible: boolean;

  setFamily: (family: VisualizerFamily) => void;
  cycleFamily: () => void;
  setPalette: (palette: VisualizerPalette) => void;
  cyclePalette: () => void;
  setPixelScale: (scale: number) => void;
  setDitherMode: (mode: DitherMode) => void;
  setMotionIntensity: (value: number) => void;
  setVisualDensity: (value: number) => void;
  setChromaticOffset: (value: number) => void;
  setAudioCaptureMode: (mode: AudioCaptureMode) => Promise<string>;
  setShowTranslations: (show: boolean) => void;
  setShowRomanization: (show: boolean) => void;
  toggleControls: (force?: boolean) => void;
  setControlsOpen: (open: boolean) => void;
  setHudVisible: (visible: boolean) => void;
  toggleHud: () => void;
  resetDefaults: () => void;
  hydrateFromSettings: (settings: AppSettings) => void;
}

const DEFAULT_LOOK = {
  family: 'synaptic_fluid' as VisualizerFamily,
  palette: 'infrared_signal' as VisualizerPalette,
  pixelScale: 2,
  ditherMode: 'bayer8' as DitherMode,
  motionIntensity: 1.0,
  visualDensity: 1.0,
  chromaticOffset: 0.65,
};

/** Clamps a slider value to 2 decimals (avoids float noise in persisted settings). */
function slider(value: number, min: number, max: number): number {
  return Number(clamp(value, min, max).toFixed(2));
}

export const useVisualizerStore = create<VisualizerStoreState>((set, get) => ({
  ...DEFAULT_LOOK,
  audioCaptureMode: 'auto',
  showTranslations: false,
  showRomanization: false,
  controlsOpen: false,
  hudVisible: true,

  setFamily: (family) => {
    set({ family });
    scheduleSettingsPersist({ visualizerFamily: family }, true);
  },

  cycleFamily: () => {
    const cur = get().family;
    const next = VISUALIZER_FAMILIES[(VISUALIZER_FAMILIES.indexOf(cur) + 1) % VISUALIZER_FAMILIES.length];
    get().setFamily(next);
  },

  setPalette: (palette) => {
    set({ palette });
    scheduleSettingsPersist({ visualizerPalette: palette }, true);
  },

  cyclePalette: () => {
    const cur = get().palette;
    const next = VISUALIZER_PALETTES[(VISUALIZER_PALETTES.indexOf(cur) + 1) % VISUALIZER_PALETTES.length];
    get().setPalette(next);
  },

  setPixelScale: (scale) => {
    const clamped = Math.round(clamp(scale, 1, 6));
    set({ pixelScale: clamped });
    scheduleSettingsPersist({ pixelScale: clamped });
  },

  setDitherMode: (ditherMode) => {
    set({ ditherMode });
    scheduleSettingsPersist({ ditherMode }, true);
  },

  setMotionIntensity: (value) => {
    const motionIntensity = slider(value, 0.2, 2.0);
    set({ motionIntensity });
    scheduleSettingsPersist({ motionIntensity });
  },

  setVisualDensity: (value) => {
    const visualDensity = slider(value, 0.3, 1.8);
    set({ visualDensity });
    scheduleSettingsPersist({ visualDensity });
  },

  setChromaticOffset: (value) => {
    const chromaticOffset = slider(value, 0.0, 2.0);
    set({ chromaticOffset });
    scheduleSettingsPersist({ chromaticOffset });
  },

  setAudioCaptureMode: async (audioCaptureMode) => {
    set({ audioCaptureMode });
    scheduleSettingsPersist({ audioCaptureMode }, true);
    try {
      const activeLabel = await bridge.setAudioCaptureMode(audioCaptureMode);
      audioStreamBridge.setCaptureModeLabel(activeLabel);
      return activeLabel;
    } catch {
      return audioCaptureMode;
    }
  },

  setShowTranslations: (showTranslations) => {
    set({ showTranslations });
    scheduleSettingsPersist({ showTranslations }, true);
  },

  setShowRomanization: (showRomanization) => {
    set({ showRomanization });
    scheduleSettingsPersist({ showRomanization }, true);
  },

  toggleControls: (force) => {
    set((s) => ({
      controlsOpen: typeof force === 'boolean' ? force : !s.controlsOpen,
    }));
  },

  setControlsOpen: (controlsOpen) => {
    set({ controlsOpen });
  },

  setHudVisible: (hudVisible) => {
    set({ hudVisible });
  },

  toggleHud: () => {
    set((s) => ({ hudVisible: !s.hudVisible }));
  },

  resetDefaults: () => {
    const { family, palette, ...rest } = DEFAULT_LOOK;
    set(DEFAULT_LOOK);
    scheduleSettingsPersist({ visualizerFamily: family, visualizerPalette: palette, ...rest }, true);
  },

  hydrateFromSettings: (settings) => {
    set({
      family: knownFamily(settings.visualizerFamily),
      palette: settings.visualizerPalette,
      pixelScale: clamp(settings.pixelScale, 1, 6),
      ditherMode: settings.ditherMode,
      motionIntensity: clamp(settings.motionIntensity, 0.2, 2.0),
      visualDensity: clamp(settings.visualDensity, 0.3, 1.8),
      chromaticOffset: clamp(settings.chromaticOffset, 0.0, 2.0),
      audioCaptureMode: settings.audioCaptureMode,
      showTranslations: settings.showTranslations,
      showRomanization: settings.showRomanization,
    });
  },
}));
