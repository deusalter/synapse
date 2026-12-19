import { create } from 'zustand';
import type { AlbumBackdropMode } from '../types/synapse';
import { loadArtworkCanvas } from './artPipeline';
import { usePlayerStore } from '../stores/playerStore';

// The playing album's cover, prepared once for the shaders that paint it as a
// backdrop (the app's ambient field and the visualizer's final print pass).

interface AlbumBackdropState {
  /** Square cover-cropped canvas of the current artwork, or null when there is none. */
  art: HTMLCanvasElement | null;
  /** Bumps every time `art` changes, so renderers know to re-upload. */
  version: number;
}

export const useAlbumBackdropStore = create<AlbumBackdropState>(() => ({ art: null, version: 0 }));

let loadSeq = 0;
let lastUrl: string | null = null;

function syncArtwork(url: string | null | undefined): void {
  const mode = usePlayerStore.getState().settings?.albumBackdrop ?? 'subtle';
  if (mode === 'off') {
    if (lastUrl !== null) {
      lastUrl = null;
      ++loadSeq;
      useAlbumBackdropStore.setState((s) => (s.art ? { art: null, version: s.version + 1 } : s));
    }
    return;
  }
  const next = url || null;
  if (next === lastUrl) return;
  lastUrl = next;
  const seq = ++loadSeq;
  if (!next) {
    useAlbumBackdropStore.setState((s) => ({ art: null, version: s.version + 1 }));
    return;
  }
  void loadArtworkCanvas(next, 512)
    .then((canvas) => {
      if (seq !== loadSeq) return;
      useAlbumBackdropStore.setState((s) => ({ art: canvas, version: s.version + 1 }));
    })
    .catch(() => {
      if (seq !== loadSeq) return;
      useAlbumBackdropStore.setState((s) => ({ art: null, version: s.version + 1 }));
    });
}

let started = false;
/** Starts following the playing track's artwork. Safe to call more than once. */
export function startAlbumBackdrop(): void {
  if (started || typeof document === 'undefined') return;
  started = true;
  syncArtwork(usePlayerStore.getState().currentTrack?.artworkUrl);
  const syncModeAttr = () => {
    const mode = usePlayerStore.getState().settings?.albumBackdrop ?? 'subtle';
    document.documentElement.setAttribute('data-album-backdrop', mode);
  };
  syncModeAttr();
  usePlayerStore.subscribe((state, prev) => {
    const modeChanged = state.settings?.albumBackdrop !== prev.settings?.albumBackdrop;
    if (modeChanged) syncModeAttr();
    if (state.currentTrack?.artworkUrl !== prev.currentTrack?.artworkUrl || modeChanged) {
      syncArtwork(state.currentTrack?.artworkUrl);
    }
  });
}

/** How strongly the cover shows, 0..1, from the user's backdrop settings. */
export function backdropAmount(mode: AlbumBackdropMode | undefined, intensity: number | undefined): number {
  const m = mode ?? 'subtle';
  if (m === 'off') return 0;
  const i = Math.min(1, Math.max(0, intensity ?? 0.6));
  return (m === 'full' ? 1.0 : 0.55) * (0.25 + 0.75 * i);
}

export function useBackdropAmount(): number {
  return usePlayerStore((s) => backdropAmount(s.settings?.albumBackdrop, s.settings?.albumBackdropIntensity));
}

export function useBackdropMode(): AlbumBackdropMode {
  return usePlayerStore((s) => s.settings?.albumBackdrop ?? 'subtle');
}
