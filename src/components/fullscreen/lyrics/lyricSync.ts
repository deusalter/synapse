import { create } from 'zustand';

/**
 * Per-track manual lyric sync offset (ms). Positive shows lyrics earlier.
 * Shared between the lyrics overlay (which applies it) and the visualizer Settings
 * panel (which edits it). Persisted per track in localStorage.
 */
const PREFIX = 'synapse_lyric_offset:';
const LIMIT = 10_000;

export function readTrackLyricOffset(trackId: string): number {
  try {
    const raw = localStorage.getItem(`${PREFIX}${trackId}`);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) ? Math.max(-LIMIT, Math.min(LIMIT, Math.round(n))) : 0;
  } catch {
    return 0;
  }
}

function writeTrackLyricOffset(trackId: string, ms: number): void {
  try {
    if (ms === 0) localStorage.removeItem(`${PREFIX}${trackId}`);
    else localStorage.setItem(`${PREFIX}${trackId}`, String(ms));
  } catch {
    // ignore
  }
}

interface LyricSyncState {
  offsets: Record<string, number>;
  nudge: (trackId: string, deltaMs: number) => void;
  reset: (trackId: string) => void;
}

export const useLyricSyncStore = create<LyricSyncState>((set, get) => ({
  offsets: {},
  nudge: (trackId, deltaMs) => {
    const cur = get().offsets[trackId] ?? readTrackLyricOffset(trackId);
    const next = Math.max(-LIMIT, Math.min(LIMIT, cur + deltaMs));
    writeTrackLyricOffset(trackId, next);
    set((s) => ({ offsets: { ...s.offsets, [trackId]: next } }));
  },
  reset: (trackId) => {
    writeTrackLyricOffset(trackId, 0);
    set((s) => ({ offsets: { ...s.offsets, [trackId]: 0 } }));
  },
}));

/** Current offset for a track (falls back to the stored value before any edit this session). */
export function useTrackLyricOffset(trackId: string | null | undefined): number {
  const live = useLyricSyncStore((s) => (trackId ? s.offsets[trackId] : undefined));
  if (!trackId) return 0;
  return live ?? readTrackLyricOffset(trackId);
}
