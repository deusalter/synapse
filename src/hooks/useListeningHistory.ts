import { useCallback, useEffect, useRef, useState } from 'react';
import type { AlbumSummary } from '../types/synapse';
import type { ListenEvent } from '../services/listeningInsights';
import { loadListenEvents, loadSavedAlbums } from '../services/personalData';
import { usePlayerStore } from '../stores/playerStore';

interface HistoryState {
  events: ListenEvent[];
  saved: AlbumSummary[];
  loaded: boolean;
}

// Shared across Discover visits and between the shelves and the ledger.
let cache: HistoryState = { events: [], saved: [], loaded: false };
let inflight: Promise<HistoryState> | null = null;
const subscribers = new Set<(s: HistoryState) => void>();

function fetchHistory(): Promise<HistoryState> {
  if (!inflight) {
    inflight = Promise.all([loadListenEvents(), loadSavedAlbums()])
      .then(([events, saved]) => {
        cache = { events, saved, loaded: true };
        subscribers.forEach((fn) => fn(cache));
        return cache;
      })
      .catch((err) => {
        console.warn('[personal] history load failed', err);
        cache = { ...cache, loaded: true };
        subscribers.forEach((fn) => fn(cache));
        return cache;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/**
 * Listening history + saved albums, refreshed on mount and shortly after the playing track
 * changes (that's when the previous play gets its final played/position numbers).
 */
export function useListeningHistory(): HistoryState & { reload: () => void } {
  const [state, setState] = useState<HistoryState>(cache);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const savedCount = usePlayerStore((s) => s.savedAlbumIds.size);
  const firstRun = useRef(true);

  useEffect(() => {
    subscribers.add(setState);
    return () => {
      subscribers.delete(setState);
    };
  }, []);

  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      void fetchHistory();
      return;
    }
    const t = window.setTimeout(() => void fetchHistory(), 1500);
    return () => window.clearTimeout(t);
  }, [currentTrackId, savedCount]);

  const reload = useCallback(() => void fetchHistory(), []);
  return { ...state, reload };
}
