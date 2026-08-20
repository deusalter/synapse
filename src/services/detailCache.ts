import type { AlbumDetail, AlbumSummary, ArtistDetail, Playlist } from '../types/synapse';
import { bridge } from './bridge';

// ============================================================================
// BOUNDED LRU + TTL CACHE PRIMITIVE
// ============================================================================

interface CacheEntry<V> {
  value: V;
  cachedAt: number;
}

class LruTtlCache<V> {
  private readonly map = new Map<string, CacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  private isExpired(entry: CacheEntry<V>): boolean {
    return this.ttlMs > 0 && Date.now() - entry.cachedAt > this.ttlMs;
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.isExpired(entry)) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency (move to tail of Map iteration order)
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  peek(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.isExpired(entry)) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  hasFresh(key: string): boolean {
    return this.peek(key) !== undefined;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, { value, cachedAt: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  delete(key: string): void {
    this.map.delete(key);
  }
}

// ============================================================================
// DETAIL CACHES & SUMMARY REGISTRY
// ============================================================================

const ALBUM_CACHE_MAX = 120;
const ALBUM_CACHE_TTL_MS = 15 * 60 * 1000;

const ARTIST_CACHE_MAX = 60;
const ARTIST_CACHE_TTL_MS = 15 * 60 * 1000;

const PLAYLIST_CACHE_MAX = 40;
const PLAYLIST_CACHE_TTL_MS = 5 * 60 * 1000;

const ALBUM_SUMMARY_MAX = 400;

const albumCache = new LruTtlCache<AlbumDetail>(ALBUM_CACHE_MAX, ALBUM_CACHE_TTL_MS);
const artistCache = new LruTtlCache<ArtistDetail>(ARTIST_CACHE_MAX, ARTIST_CACHE_TTL_MS);
const playlistCache = new LruTtlCache<Playlist>(PLAYLIST_CACHE_MAX, PLAYLIST_CACHE_TTL_MS);
const albumSummaryRegistry = new LruTtlCache<AlbumSummary>(ALBUM_SUMMARY_MAX, 0);

// Inflight Promise Deduplication Maps
const inflightAlbums = new Map<string, Promise<AlbumDetail>>();
const inflightArtists = new Map<string, Promise<ArtistDetail>>();
const inflightPlaylists = new Map<string, Promise<Playlist>>();

// ============================================================================
// SYNCHRONOUS CACHE ACCESSORS & SUMMARY REGISTRY
// ============================================================================

export function getCachedAlbumDetail(albumId: string): AlbumDetail | undefined {
  if (!albumId) return undefined;
  return albumCache.get(albumId);
}

export function getCachedArtistDetail(artistId: string): ArtistDetail | undefined {
  if (!artistId) return undefined;
  return artistCache.get(artistId);
}

export function getCachedPlaylistDetail(playlistId: string): Playlist | undefined {
  if (!playlistId) return undefined;
  return playlistCache.get(playlistId);
}

export function setCachedPlaylistDetail(pl: Playlist): void {
  if (!pl?.id) return;
  playlistCache.set(pl.id, pl);
}

export function invalidatePlaylistDetail(playlistId: string): void {
  if (!playlistId) return;
  playlistCache.delete(playlistId);
  inflightPlaylists.delete(playlistId);
}

export function rememberAlbumSummary(summary: AlbumSummary): void {
  if (!summary?.id) return;
  const existing = albumSummaryRegistry.peek(summary.id);
  if (existing) {
    // Fast O(1) no-op when metadata is already identical
    if (
      existing.title === summary.title &&
      existing.artistName === summary.artistName &&
      existing.artworkUrl === summary.artworkUrl &&
      existing.releaseYear === summary.releaseYear &&
      existing.releaseType === summary.releaseType &&
      existing.provider === summary.provider &&
      existing.label === summary.label &&
      existing.genre === summary.genre &&
      existing.trackCount === summary.trackCount
    ) {
      return;
    }
    albumSummaryRegistry.set(summary.id, {
      ...existing,
      ...summary,
      artistId: summary.artistId ?? existing.artistId,
      artworkUrl: summary.artworkUrl ?? existing.artworkUrl,
      releaseDate: summary.releaseDate ?? existing.releaseDate,
      releaseYear: summary.releaseYear ?? existing.releaseYear,
      trackCount: summary.trackCount ?? existing.trackCount,
      genre: summary.genre ?? existing.genre,
      label: summary.label ?? existing.label,
      catalogNumber: summary.catalogNumber ?? existing.catalogNumber,
    });
    return;
  }
  albumSummaryRegistry.set(summary.id, summary);
}

export function getRememberedAlbumSummary(albumId: string): AlbumSummary | undefined {
  if (!albumId) return undefined;
  return albumSummaryRegistry.get(albumId);
}

// ============================================================================
// CACHED + INFLIGHT-COALESCED FETCHERS
// ============================================================================

export function fetchAlbumDetailCached(
  albumId: string,
  forceRefresh = false
): Promise<AlbumDetail> {
  if (!forceRefresh) {
    const cached = albumCache.get(albumId);
    if (cached) return Promise.resolve(cached);

    const inflight = inflightAlbums.get(albumId);
    if (inflight) return inflight;
  }

  const req = bridge
    .getAlbumDetail(albumId)
    .then((detail) => {
      albumCache.set(albumId, detail);
      rememberAlbumSummary(detail);
      if (Array.isArray(detail.moreByArtist)) {
        for (const rel of detail.moreByArtist) {
          rememberAlbumSummary(rel);
        }
      }
      return detail;
    })
    .finally(() => {
      if (inflightAlbums.get(albumId) === req) {
        inflightAlbums.delete(albumId);
      }
    });

  inflightAlbums.set(albumId, req);
  return req;
}

export function fetchArtistDetailCached(
  artistId: string,
  forceRefresh = false
): Promise<ArtistDetail> {
  if (!forceRefresh) {
    const cached = artistCache.get(artistId);
    if (cached) return Promise.resolve(cached);

    const inflight = inflightArtists.get(artistId);
    if (inflight) return inflight;
  }

  const req = bridge
    .getArtistDetail(artistId)
    .then((detail) => {
      artistCache.set(artistId, detail);
      for (const rel of detail.albums) rememberAlbumSummary(rel);
      for (const rel of detail.epsAndSingles) rememberAlbumSummary(rel);
      for (const rel of detail.compilations) rememberAlbumSummary(rel);
      return detail;
    })
    .finally(() => {
      if (inflightArtists.get(artistId) === req) {
        inflightArtists.delete(artistId);
      }
    });

  inflightArtists.set(artistId, req);
  return req;
}

export function fetchPlaylistDetailCached(
  playlistId: string,
  forceRefresh = false
): Promise<Playlist> {
  if (!forceRefresh) {
    const cached = playlistCache.get(playlistId);
    if (cached) return Promise.resolve(cached);

    const inflight = inflightPlaylists.get(playlistId);
    if (inflight) return inflight;
  }

  const req = bridge
    .getPlaylistDetail(playlistId)
    .then((playlist) => {
      playlistCache.set(playlistId, playlist);
      return playlist;
    })
    .finally(() => {
      if (inflightPlaylists.get(playlistId) === req) {
        inflightPlaylists.delete(playlistId);
      }
    });

  inflightPlaylists.set(playlistId, req);
  return req;
}

// ============================================================================
// SMART HOVER PREFETCHER (DEBOUNCED + CONCURRENCY-CAPPED)
// ============================================================================

const ALBUM_PREFETCH_DEBOUNCE_MS = 85;
const ARTIST_PREFETCH_DEBOUNCE_MS = 95;
const MAX_CONCURRENT_PREFETCHES = 2;

let activePrefetches = 0;
const pendingAlbumPrefetches = new Map<string, ReturnType<typeof setTimeout>>();
const pendingArtistPrefetches = new Map<string, ReturnType<typeof setTimeout>>();

export function schedulePrefetchAlbum(albumId: string): void {
  if (!albumId) return;
  if (albumCache.hasFresh(albumId) || inflightAlbums.has(albumId)) return;
  if (pendingAlbumPrefetches.has(albumId)) return;

  const timer = setTimeout(() => {
    pendingAlbumPrefetches.delete(albumId);
    if (albumCache.hasFresh(albumId) || inflightAlbums.has(albumId)) return;
    if (activePrefetches >= MAX_CONCURRENT_PREFETCHES) return;

    activePrefetches += 1;
    void fetchAlbumDetailCached(albumId)
      .catch(() => {})
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
      });
  }, ALBUM_PREFETCH_DEBOUNCE_MS);

  pendingAlbumPrefetches.set(albumId, timer);
}

export function cancelPrefetchAlbum(albumId: string): void {
  if (!albumId) return;
  const timer = pendingAlbumPrefetches.get(albumId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingAlbumPrefetches.delete(albumId);
  }
}

export function schedulePrefetchArtist(artistId: string): void {
  if (!artistId) return;
  if (artistCache.hasFresh(artistId) || inflightArtists.has(artistId)) return;
  if (pendingArtistPrefetches.has(artistId)) return;

  const timer = setTimeout(() => {
    pendingArtistPrefetches.delete(artistId);
    if (artistCache.hasFresh(artistId) || inflightArtists.has(artistId)) return;
    if (activePrefetches >= MAX_CONCURRENT_PREFETCHES) return;

    activePrefetches += 1;
    void fetchArtistDetailCached(artistId)
      .catch(() => {})
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
      });
  }, ARTIST_PREFETCH_DEBOUNCE_MS);

  pendingArtistPrefetches.set(artistId, timer);
}

export function cancelPrefetchArtist(artistId: string): void {
  if (!artistId) return;
  const timer = pendingArtistPrefetches.get(artistId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingArtistPrefetches.delete(artistId);
  }
}
