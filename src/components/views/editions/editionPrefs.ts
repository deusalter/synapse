/**
 * Persisted edition preferences + a session registry of known editions per work.
 *
 * Stored in localStorage under `synapse.editions.v1`:
 *  - preferred[groupKey] = album id the user picked (respected on every reopen);
 *  - summaries[albumId]  = snapshot of preferred albums so the page can render them at frame 0
 *    after an app restart, before any network call;
 *  - splits[groupKey]    = album ids the user marked "not the same album".
 */
import type { AlbumSummary } from '../../../types/synapse';
import { groupKeyFor, type GroupOptions } from './editionModel.ts';

export const EDITION_PREFS_KEY = 'synapse.editions.v1';

export interface EditionPrefsState {
  preferred: Record<string, string>;
  splits: Record<string, string[]>;
  summaries: Record<string, AlbumSummary>;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function empty(): EditionPrefsState {
  return { preferred: {}, splits: {}, summaries: {} };
}

export function createEditionPrefs(storage: StorageLike | null = defaultStorage()) {
  let state: EditionPrefsState = empty();
  try {
    const raw = storage?.getItem(EDITION_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<EditionPrefsState>;
      state = {
        preferred: parsed.preferred ?? {},
        splits: parsed.splits ?? {},
        summaries: parsed.summaries ?? {},
      };
    }
  } catch {
    state = empty();
  }
  const listeners = new Set<() => void>();

  const commit = (next: EditionPrefsState) => {
    state = next;
    try {
      storage?.setItem(EDITION_PREFS_KEY, JSON.stringify(next));
    } catch {
      /* quota / private mode: keep in memory */
    }
    listeners.forEach((l) => l());
  };

  return {
    getState: () => state,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    options(): GroupOptions {
      return { preferred: state.preferred, splits: state.splits };
    },
    preferredFor(groupKey: string): string | null {
      return state.preferred[groupKey] ?? null;
    },
    setPreferred(groupKey: string, album: AlbumSummary) {
      const summaries = { ...state.summaries };
      const prev = state.preferred[groupKey];
      if (prev && prev !== album.id) delete summaries[prev];
      summaries[album.id] = album;
      commit({ ...state, preferred: { ...state.preferred, [groupKey]: album.id }, summaries });
    },
    clearPreferred(groupKey: string) {
      const preferred = { ...state.preferred };
      const summaries = { ...state.summaries };
      const prev = preferred[groupKey];
      delete preferred[groupKey];
      if (prev) delete summaries[prev];
      commit({ ...state, preferred, summaries });
    },
    split(groupKey: string, albumId: string) {
      const list = new Set(state.splits[groupKey] ?? []);
      list.add(albumId);
      const preferred = { ...state.preferred };
      if (preferred[groupKey] === albumId) delete preferred[groupKey];
      commit({ ...state, preferred, splits: { ...state.splits, [groupKey]: [...list] } });
    },
    unsplit(groupKey: string, albumId: string) {
      const list = (state.splits[groupKey] ?? []).filter((id) => id !== albumId);
      const splits = { ...state.splits };
      if (list.length) splits[groupKey] = list;
      else delete splits[groupKey];
      commit({ ...state, splits });
    },
    summary(albumId: string): AlbumSummary | null {
      return state.summaries[albumId] ?? null;
    },
  };
}

export type EditionPrefs = ReturnType<typeof createEditionPrefs>;

/** App-wide instance (browser). */
export const editionPrefs: EditionPrefs = createEditionPrefs();

// ---------------------------------------------------------------------------
// Session registry: every edition we have seen, by group key (fed by Search/Library/Album).
// ---------------------------------------------------------------------------

const registry = new Map<string, Map<string, AlbumSummary>>();
const MAX_REGISTRY_GROUPS = 2500;

export function registerEditions(albums: AlbumSummary[]): void {
  for (const a of albums) {
    const key = groupKeyFor(a);
    let bucket = registry.get(key);
    if (!bucket) {
      if (registry.size >= MAX_REGISTRY_GROUPS) {
        const oldest = registry.keys().next().value;
        if (oldest !== undefined) registry.delete(oldest);
      }
      bucket = new Map();
      registry.set(key, bucket);
    }
    bucket.set(a.id, a);
  }
}

export function knownEditions(album: Pick<AlbumSummary, 'artistName' | 'title' | 'releaseType'>): AlbumSummary[] {
  return [...(registry.get(groupKeyFor(album))?.values() ?? [])];
}
