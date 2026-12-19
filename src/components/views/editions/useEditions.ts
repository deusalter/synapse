import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AlbumDetail, AlbumSummary } from '../../../types/synapse';
import { bridge } from '../../../services/bridge';
import { fetchAlbumDetailCached, getCachedAlbumDetail } from '../../../services/detailCache';
import {
  compareRecordings,
  findSiblings,
  groupAlbums,
  groupKeyFor,
  parseAlbumTitle,
  type AlbumGroup,
  type EditionEvidence,
} from './editionModel';
import { editionPrefs, knownEditions, registerEditions } from './editionPrefs';

export function useEditionPrefsState() {
  return useSyncExternalStore(editionPrefs.subscribe, editionPrefs.getState, editionPrefs.getState);
}

/** Group a list for cards (Search/Library). `extras` only attach to existing groups. */
const NO_EXTRAS: AlbumSummary[] = [];

export function useAlbumGroups(albums: AlbumSummary[], extras: AlbumSummary[] = NO_EXTRAS): AlbumGroup[] {
  const prefs = useEditionPrefsState();
  return useMemo(() => {
    registerEditions(albums);
    registerEditions(extras);
    return groupAlbums(albums, { preferred: prefs.preferred, splits: prefs.splits }, extras);
  }, [albums, extras, prefs]);
}

// ---------------------------------------------------------------------------
// Lazy discovery of other editions for the album page (existing bridge calls only).
// ---------------------------------------------------------------------------

const discoveryCache = new Map<string, Promise<AlbumSummary[]>>();
const MAX_DISCOVERY_CACHE = 128;

function discover(album: AlbumSummary): Promise<AlbumSummary[]> {
  const key = groupKeyFor(album);
  const hit = discoveryCache.get(key);
  if (hit) return hit;
  if (discoveryCache.size >= MAX_DISCOVERY_CACHE) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest !== undefined) discoveryCache.delete(oldest);
  }
  const query = `${album.artistName} ${parseAlbumTitle(album.title).base}`;
  const p = Promise.allSettled([bridge.searchCatalog(query, null), bridge.getLocalAlbums()]).then(
    ([search, local]) => {
      const out: AlbumSummary[] = [];
      if (search.status === 'fulfilled') out.push(...search.value.albums);
      else discoveryCache.delete(key);
      if (local.status === 'fulfilled') out.push(...local.value);
      // Keep only same-key albums in the registry so it stays small.
      const k = groupKeyFor(album);
      const same = out.filter((a) => groupKeyFor(a) === k);
      registerEditions(same);
      return same;
    }
  );
  discoveryCache.set(key, p);
  p.catch(() => discoveryCache.delete(key));
  return p;
}

export interface EditionsState {
  group: AlbumGroup | null;
  groupKey: string | null;
  discovering: boolean;
  evidence: Record<string, EditionEvidence>;
  /** Triggers recording-evidence fetches (album details) for every sibling. */
  requestEvidence: () => void;
}

const DISCOVERY_DELAY_MS = 700;
const EVIDENCE_LIMIT = 8;

export function useAlbumEditions(current: AlbumSummary | null, detail: AlbumDetail | null): EditionsState {
  const prefs = useEditionPrefsState();
  const [found, setFound] = useState<AlbumSummary[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [evidence, setEvidence] = useState<Record<string, EditionEvidence>>({});
  const [wantEvidence, setWantEvidence] = useState(false);
  const groupKey = current ? groupKeyFor(current) : null;
  const lastKey = useRef<string | null>(null);

  useEffect(() => {
    if (lastKey.current !== groupKey) {
      lastKey.current = groupKey;
      setFound([]);
      setEvidence({});
      setWantEvidence(false);
    }
    if (!current) return;
    let alive = true;
    setDiscovering(true);
    const timer = window.setTimeout(() => {
      void discover(current)
        .then((list) => alive && setFound(list))
        .finally(() => alive && setDiscovering(false));
    }, DISCOVERY_DELAY_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupKey, current?.id]);

  const group = useMemo(() => {
    if (!current) return null;
    const candidates = [...knownEditions(current), ...found];
    return findSiblings(current, candidates, { preferred: prefs.preferred, splits: prefs.splits });
  }, [current, found, prefs]);

  const siblingIds = group ? group.editions.map((e) => e.album.id).join('|') : '';

  useEffect(() => {
    if (!wantEvidence || !group || !detail || detail.tracks.length === 0) return;
    setEvidence({});
    let alive = true;
    const targets = group.editions
      .map((e) => e.album)
      .filter((a) => a.id !== detail.id)
      .slice(0, EVIDENCE_LIMIT);
    for (const a of targets) {
      const cached = getCachedAlbumDetail(a.id);
      const run = cached ? Promise.resolve(cached) : fetchAlbumDetailCached(a.id);
      void run
        .then((other) => {
          if (!alive) return;
          setEvidence((prev) => ({ ...prev, [a.id]: compareRecordings(detail, other) }));
        })
        .catch(() => {
          if (!alive) return;
          setEvidence((prev) => ({
            ...prev,
            [a.id]: {
              verdict: 'unknown',
              isrcOverlap: null,
              titleOverlap: 0,
              medianDurationDeltaMs: null,
              trackDelta: 0,
              sameUpc: false,
              notes: ['Could not load this edition'],
            },
          }));
        });
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantEvidence, siblingIds, detail?.id]);

  return {
    group,
    groupKey,
    discovering,
    evidence,
    requestEvidence: () => setWantEvidence(true),
  };
}

// One-shot flag: a card's "N editions" badge asks the album page to open its selector.
let pendingOpen: string | null = null;
export function requestEditionPanel(albumId: string) {
  pendingOpen = albumId;
}
export function consumeEditionPanelRequest(albumId: string): boolean {
  if (pendingOpen !== albumId) return false;
  pendingOpen = null;
  return true;
}
