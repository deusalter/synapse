/**
 * Data access for Discover's personal shelves and listening stats. All reads are local (native
 * history, saved albums, the on-device acoustic index); nothing here calls out to a service.
 */
import { invoke } from '@tauri-apps/api/core';
import type { AlbumSummary, Track } from '../types/synapse';
import { bridge, isTauriRuntime } from './bridge';
import { eventsFromHistoryEntries, normalizeEvents, type ListenEvent } from './listeningInsights';

/** Private listening: no outbound personalized calls (credit lookups etc.) while this is on. */
export function isPrivateMode(): boolean {
  try {
    return localStorage.getItem('synapse.private') === '1';
  } catch {
    return false;
  }
}

/**
 * Full play history, newest first, accidental clicks included (they're classified, not dropped).
 * Native builds expose `listening_history`; older builds and the browser preview only log track
 * starts, so durations are reconstructed from the gaps between them.
 */
export async function loadListenEvents(): Promise<ListenEvent[]> {
  if (isTauriRuntime()) {
    try {
      return normalizeEvents(await invoke<unknown>('listening_history'));
    } catch (err) {
      console.warn('[personal] listening_history unavailable, using start log', err);
    }
  }
  const entries = await bridge.getListeningHistory(1000);
  return eventsFromHistoryEntries(entries);
}

export async function loadSavedAlbums(): Promise<AlbumSummary[]> {
  try {
    return await bridge.getSavedAlbums();
  } catch {
    return [];
  }
}

export interface AcousticMatch {
  track: Track;
  /** 0..1, higher is closer. */
  score: number;
  /** Short human hints from the feature diff, e.g. "similar tempo". */
  traits: string[];
}

export interface AcousticIndexStatus {
  analyzed: number;
  total: number;
  running: boolean;
}

/** Tracks from the local library that sound like `trackId`. Browser preview: none. */
export async function acousticSimilar(trackId: string, limit = 12): Promise<AcousticMatch[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<AcousticMatch[]>('acoustic_similar_tracks', { trackId, limit });
  } catch (err) {
    console.warn('[personal] acoustic similarity unavailable', err);
    return [];
  }
}

/** Ask the backend to fingerprint un-analyzed local files in the background (idempotent). */
export async function acousticIndexLibrary(): Promise<AcousticIndexStatus | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<AcousticIndexStatus>('acoustic_index_library');
  } catch {
    return null;
  }
}
