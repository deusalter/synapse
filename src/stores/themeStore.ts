import { flushSync } from 'react-dom';
import { create } from 'zustand';
import type { AppSettings, ArtworkMode, SensoryLevel, ThemeId } from '../types/synapse';
import { DEFAULT_ALBUM_PALETTE, type AlbumPalette, type Rgb01 } from '../services/artPipeline';
import { bridge } from '../services/bridge';

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => unknown;
};

export const THEME_ORDER: ThemeId[] = [
  'nous_os',
  'art_flood',
  'tdr_y2k',
  'te_deck',
  'acid_riso',
  'prismatic',
];

const THEME_DEFAULT_SPOTS: Record<ThemeId, { spotA: string; spotB: string }> = {
  nous_os: { spotA: '#415FD6', spotB: '#F2B84B' },
  art_flood: { spotA: '#D64C34', spotB: '#E8A23C' },
  tdr_y2k: { spotA: '#CCFF00', spotB: '#00E5FF' },
  te_deck: { spotA: '#FF4F17', spotB: '#00C4A7' },
  acid_riso: { spotA: '#FF2A85', spotB: '#1B47E6' },
  prismatic: { spotA: '#FF2E88', spotB: '#00F0FF' },
};

/** Gracefully maps any legacy saved ThemeId from older SQLite databases into the 6 visual worlds */
export function normalizeThemeId(raw: string | undefined | null): ThemeId {
  switch (raw) {
    case 'nous_os':
    case 'art_flood':
    case 'tdr_y2k':
    case 'te_deck':
    case 'acid_riso':
    case 'prismatic':
      return raw;
    case 'riso_press':
      return 'acid_riso';
    case 'hyper_grid':
      return 'tdr_y2k';
    case 'nous_codex':
    default:
      return 'nous_os';
  }
}

function applyThemeToDom(
  theme: ThemeId,
  sensoryLevel: SensoryLevel,
  spotA: string,
  spotB: string
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-sensory', sensoryLevel);
  root.style.setProperty('--spot-a', spotA);
  root.style.setProperty('--spot-b', spotB);
}

export interface ThemeStoreState {
  theme: ThemeId;
  sensoryLevel: SensoryLevel;
  artworkMode: ArtworkMode;
  activeSpotA: string;
  activeSpotB: string;
  activeAlbumPalette5: Rgb01[];
  hasAlbumSpotOverride: boolean;

  setTheme: (theme: ThemeId, persist?: boolean) => void;
  cycleTheme: () => void;
  setSensoryLevel: (level: SensoryLevel, persist?: boolean) => void;
  setArtworkMode: (mode: ArtworkMode, persist?: boolean) => void;
  setAlbumPalette: (palette: AlbumPalette) => void;
  resetSpotInks: () => void;
  hydrateFromSettings: (settings: AppSettings) => void;
  applyDomAttributes: () => void;
}

const initialTheme: ThemeId = 'art_flood';
const initialSensory: SensoryLevel = 'standard';
const initialSpots = THEME_DEFAULT_SPOTS[initialTheme];

// Apply immediately on first load so zero flash of unstyled theme occurs
applyThemeToDom(initialTheme, initialSensory, initialSpots.spotA, initialSpots.spotB);

export const useThemeStore = create<ThemeStoreState>((set, get) => ({
  theme: initialTheme,
  sensoryLevel: initialSensory,
  artworkMode: 'raw',
  activeSpotA: initialSpots.spotA,
  activeSpotB: initialSpots.spotB,
  activeAlbumPalette5: [...DEFAULT_ALBUM_PALETTE.stops],
  hasAlbumSpotOverride: false,

  setTheme: (rawTheme, persist = true) => {
    const theme = normalizeThemeId(rawTheme);
    const state = get();
    const defaults = THEME_DEFAULT_SPOTS[theme];
    const spotA = state.hasAlbumSpotOverride ? state.activeSpotA : defaults.spotA;
    const spotB = state.hasAlbumSpotOverride ? state.activeSpotB : defaults.spotB;

    const apply = () => {
      applyThemeToDom(theme, state.sensoryLevel, spotA, spotB);
      set({ theme, activeSpotA: spotA, activeSpotB: spotB });
    };

    // Cross-fade between worlds instead of swapping the whole shell in one frame.
    const doc = typeof document !== 'undefined' ? (document as ViewTransitionDocument) : null;
    const canCrossFade =
      theme !== state.theme &&
      Boolean(doc?.startViewTransition) &&
      doc?.visibilityState === 'visible' &&
      state.sensoryLevel !== 'hyperfocus' &&
      !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (canCrossFade && doc?.startViewTransition) {
      doc.startViewTransition(() => flushSync(apply));
    } else {
      apply();
    }

    if (persist) {
      void bridge.patchSettings({ theme }).catch(() => {});
    }
  },

  cycleTheme: () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(get().theme) + 1) % THEME_ORDER.length];
    get().setTheme(next, true);
  },

  setSensoryLevel: (sensoryLevel, persist = true) => {
    const state = get();
    applyThemeToDom(state.theme, sensoryLevel, state.activeSpotA, state.activeSpotB);
    set({ sensoryLevel });

    if (persist) {
      void bridge.patchSettings({ sensoryLevel }).catch(() => {});
    }
  },

  setArtworkMode: (artworkMode, persist = true) => {
    set({ artworkMode });
    if (persist) {
      void bridge.patchSettings({ artworkMode }).catch(() => {});
    }
  },

  setAlbumPalette: (palette) => {
    const state = get();
    applyThemeToDom(state.theme, state.sensoryLevel, palette.spotA, palette.spotB);
    set({
      activeSpotA: palette.spotA,
      activeSpotB: palette.spotB,
      activeAlbumPalette5: [...palette.stops],
      hasAlbumSpotOverride: true,
    });
  },

  resetSpotInks: () => {
    const state = get();
    const defaults = THEME_DEFAULT_SPOTS[state.theme];
    applyThemeToDom(state.theme, state.sensoryLevel, defaults.spotA, defaults.spotB);
    set({
      activeSpotA: defaults.spotA,
      activeSpotB: defaults.spotB,
      activeAlbumPalette5: [...DEFAULT_ALBUM_PALETTE.stops],
      hasAlbumSpotOverride: false,
    });
  },

  hydrateFromSettings: (settings) => {
    const state = get();
    const theme = normalizeThemeId(settings.theme);
    const defaults = THEME_DEFAULT_SPOTS[theme];
    const spotA = state.hasAlbumSpotOverride ? state.activeSpotA : defaults.spotA;
    const spotB = state.hasAlbumSpotOverride ? state.activeSpotB : defaults.spotB;

    applyThemeToDom(theme, settings.sensoryLevel, spotA, spotB);
    set({
      theme,
      sensoryLevel: settings.sensoryLevel,
      artworkMode: settings.artworkMode,
      activeSpotA: spotA,
      activeSpotB: spotB,
    });
  },

  applyDomAttributes: () => {
    const { theme, sensoryLevel, activeSpotA, activeSpotB } = get();
    applyThemeToDom(theme, sensoryLevel, activeSpotA, activeSpotB);
  },
}));
