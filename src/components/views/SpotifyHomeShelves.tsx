import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RefreshCw } from 'lucide-react';
import type {
  AlbumSummary,
  ArtistSummary,
  Playlist,
  SpotifyHomeItem,
  SpotifyHomePayload,
  SpotifyHomeShelf,
} from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { ditherField } from '../../services/ditherField';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate, prewarmArtworkUrls } from '../visual/ArtworkPlate';
import { AlbumSleeveCard, formatRelativeTime, providerTagClass } from './_shared';
import './SpotifyHomeShelves.css';

/**
 * "From your Spotify": the user's personalized Spotify Home shelves (Made For You, Daily Mixes,
 * Recently played, ...) at the top of Discover. Loads independently of Discover's own payload,
 * shows a skeleton while loading, then cross-fades in. Renders nothing when Spotify isn't
 * connected. A failed or empty fetch hides the section quietly (console.warn only) and retries a
 * few times with backoff; a (re)connection starts over.
 */

type Phase = 'idle' | 'loading' | 'ready' | 'hidden';

// The backend caches for ~30 min; this only avoids re-invoking on every Discover visit.
const FRONTEND_TTL_MS = 10 * 60 * 1000;
const CROSSFADE_MS = 360;
const COLLAPSE_MS = 460;
/** Shelves shown before "Show more", so Discover's own content stays near the top. */
const INITIAL_SHELVES = 3;
/** Quiet retries after a failed/empty fetch while Spotify reports connected. */
const RETRY_DELAYS_MS = [6_000, 30_000, 120_000];

let cachedHome: SpotifyHomePayload | null = null;
let cachedHomeAt = 0;

function itemKey(item: SpotifyHomeItem): string {
  switch (item.kind) {
    case 'playlist':
      return item.playlist.id;
    case 'album':
      return item.album.id;
    case 'artist':
      return item.artist.id;
  }
}

function itemArtwork(item: SpotifyHomeItem): string | null | undefined {
  switch (item.kind) {
    case 'playlist':
      return item.playlist.artworkUrl;
    case 'album':
      return item.album.artworkUrl;
    case 'artist':
      return item.artist.imageUrl;
  }
}

export const SpotifyHomeShelves: React.FC<{ gap?: number }> = ({ gap = 24 }) => {
  const spotifyConnected = usePlayerStore((s) => Boolean(s.providerStatus?.spotifyConnected));
  // The browser preview has no Spotify session; its bridge serves mock shelves instead.
  const eligible = spotifyConnected || !bridge.isTauriRuntime();

  const [payload, setPayload] = useState<SpotifyHomePayload | null>(() => cachedHome);
  const [phase, setPhase] = useState<Phase>(() =>
    cachedHome ? 'ready' : eligible ? 'loading' : 'idle'
  );
  const [skeletonMounted, setSkeletonMounted] = useState(() => !cachedHome && eligible);
  const [gone, setGone] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const aliveRef = useRef(true);
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const retryRef = useRef<{ timer: number | null; attempt: number }>({ timer: null, attempt: 0 });

  const clearRetry = useCallback(() => {
    if (retryRef.current.timer !== null) window.clearTimeout(retryRef.current.timer);
    retryRef.current.timer = null;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearRetry();
    };
  }, [clearRetry]);

  const load = useCallback(
    async (force: boolean) => {
      clearRetry();
      if (force) setRefreshing(true);
      let failed = false;
      try {
        const next = await bridge.spotifyHome(force);
        if (!aliveRef.current || !eligibleRef.current) return;
        if (!next || next.shelves.length === 0) {
          // `null` = the backend had no live session yet (e.g. still reconnecting).
          failed = true;
          if (!cachedHome) setPhase('hidden');
          return;
        }
        cachedHome = next;
        cachedHomeAt = Date.now();
        retryRef.current.attempt = 0;
        setPayload(next);
        setGone(false);
        setPhase('ready');
      } catch (err) {
        console.warn('[discover] Spotify Home shelves unavailable:', err);
        failed = true;
        if (aliveRef.current && !cachedHome) setPhase('hidden');
      } finally {
        if (aliveRef.current) setRefreshing(false);
        const attempt = retryRef.current.attempt;
        if (failed && !cachedHome && aliveRef.current && eligibleRef.current && attempt < RETRY_DELAYS_MS.length) {
          retryRef.current.attempt = attempt + 1;
          retryRef.current.timer = window.setTimeout(() => {
            retryRef.current.timer = null;
            if (aliveRef.current && eligibleRef.current) void load(false);
          }, RETRY_DELAYS_MS[attempt]);
        }
      }
    },
    [clearRetry]
  );

  useEffect(() => {
    clearRetry();
    retryRef.current.attempt = 0;
    if (!eligible) {
      // Disconnected: drop anything we were showing.
      if (cachedHome) {
        cachedHome = null;
        cachedHomeAt = 0;
        setPhase('hidden');
      } else {
        setPhase((p) => (p === 'idle' ? p : 'hidden'));
      }
      return;
    }
    setGone(false);
    if (!cachedHome) {
      setPhase('loading');
      setSkeletonMounted(true);
      void load(false);
    } else if (Date.now() - cachedHomeAt > FRONTEND_TTL_MS) {
      void load(false);
    }
  }, [eligible, load, clearRetry]);

  // Keep the skeleton mounted while it cross-fades out under the arriving shelves.
  useEffect(() => {
    if (phase !== 'ready' || !skeletonMounted) return;
    const t = window.setTimeout(() => setSkeletonMounted(false), CROSSFADE_MS + 40);
    return () => window.clearTimeout(t);
  }, [phase, skeletonMounted]);

  // After collapsing, unmount entirely so Discover's gap closes.
  useEffect(() => {
    if (phase !== 'hidden') return;
    const t = window.setTimeout(() => setGone(true), COLLAPSE_MS + 40);
    return () => window.clearTimeout(t);
  }, [phase]);

  useEffect(() => {
    if (!payload) return;
    prewarmArtworkUrls(
      payload.shelves.flatMap((s) => s.items.slice(0, 8).map(itemArtwork)),
      200,
      12
    );
  }, [payload]);

  // Animated height: the outer box tracks the measured content height.
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    setHeight(el.offsetHeight);
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [phase === 'idle' || gone]);

  if (phase === 'idle' || gone) return null;

  const collapsed = phase === 'hidden';
  const ready = phase === 'ready' && payload;
  const shelfCount = payload?.shelves.length ?? 0;

  return (
    <div
      className="sp-home"
      aria-busy={phase === 'loading'}
      style={{
        height: collapsed ? 0 : (height ?? 'auto'),
        opacity: collapsed ? 0 : 1,
        marginBottom: collapsed ? -gap : 0,
      }}
    >
      <div ref={innerRef} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <header
          style={{
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
            <h2 className="font-display" style={{ fontSize: 19, fontWeight: 800 }}>
              From your Spotify
            </h2>
            <span
              key={ready ? 'ready' : 'loading'}
              className="font-mono"
              style={{
                fontSize: 11.5,
                color: 'var(--ink-muted)',
                animation: 'synapseViewEnter 320ms ease both',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {ready
                ? [
                    payload.greeting,
                    `${shelfCount} ${shelfCount === 1 ? 'shelf' : 'shelves'}`,
                    `updated ${formatRelativeTime(payload.fetchedAt * 1000).toLowerCase()}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : 'Loading your mixes…'}
            </span>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span
              className={providerTagClass('spotify')}
              style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, padding: '2px 6px' }}
            >
              Spotify
            </span>
            {ready && (
              <button
                type="button"
                className="btn--icon"
                title="Refresh Spotify recommendations"
                aria-label="Refresh Spotify recommendations"
                disabled={refreshing}
                onClick={() => void load(true)}
                style={{ width: 26, height: 26 }}
              >
                <RefreshCw size={12} className={refreshing ? 'led-live' : undefined} />
              </button>
            )}
          </div>
        </header>

        <div className="sp-home__stack">
          {skeletonMounted && (
            <div
              className="sp-home__layer"
              aria-hidden
              style={{ opacity: ready ? 0 : 1, pointerEvents: 'none' }}
            >
              <SkeletonShelf />
            </div>
          )}
          {ready && (
            <div className="sp-home__layer" style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
              {(expanded ? payload.shelves : payload.shelves.slice(0, INITIAL_SHELVES)).map((shelf, i) => (
                <Shelf key={shelf.id} shelf={shelf} index={i < INITIAL_SHELVES ? i : i - INITIAL_SHELVES} />
              ))}
              {shelfCount > INITIAL_SHELVES && (
                <div style={{ display: 'flex', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    style={{ padding: '6px 14px', fontSize: 12, boxShadow: 'none' }}
                  >
                    {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    {expanded
                      ? 'Show fewer'
                      : `Show ${shelfCount - INITIAL_SHELVES} more from Spotify`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const SkeletonShelf: React.FC = () => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
    <div className="print-plate sp-home__skel" style={{ width: 150, height: 16 }} />
    <div className="sp-home__row" style={{ overflowX: 'hidden' }}>
      {Array.from({ length: 9 }).map((_, i) => (
        <div
          key={i}
          className="print-plate sp-home__skel"
          style={{ height: 232, opacity: 0.55 - i * 0.03 }}
        />
      ))}
    </div>
  </div>
);

const Shelf: React.FC<{ shelf: SpotifyHomeShelf; index: number }> = ({ shelf, index }) => {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const syncArrows = useCallback(() => {
    const el = rowRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 4);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    syncArrows();
    const ro = new ResizeObserver(syncArrows);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncArrows, shelf.items.length]);

  const scrollBy = (dir: 1 | -1) => {
    const el = rowRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(200, el.clientWidth * 0.85), behavior: 'smooth' });
  };

  return (
    <section
      className="sp-home__shelf-in"
      style={{ display: 'flex', flexDirection: 'column', gap: 10, ['--sp-i' as string]: index }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <h3
            className="font-display"
            style={{ fontSize: 15.5, fontWeight: 700, color: 'var(--ink-primary)', lineHeight: 1.2 }}
          >
            {shelf.title}
          </h3>
          {shelf.subtitle && (
            <div
              className="font-mono"
              style={{
                fontSize: 11,
                color: 'var(--ink-muted)',
                marginTop: 2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {shelf.subtitle}
            </div>
          )}
        </div>
        {(canLeft || canRight) && (
          <div style={{ display: 'inline-flex', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              className="btn--icon"
              aria-label={`Scroll ${shelf.title} left`}
              disabled={!canLeft}
              onClick={() => scrollBy(-1)}
              style={{ width: 26, height: 26, opacity: canLeft ? 1 : 0.4 }}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              className="btn--icon"
              aria-label={`Scroll ${shelf.title} right`}
              disabled={!canRight}
              onClick={() => scrollBy(1)}
              style={{ width: 26, height: 26, opacity: canRight ? 1 : 0.4 }}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>

      <div ref={rowRef} className="sp-home__row" onScroll={syncArrows}>
        {shelf.items.map((item, j) => (
          <div
            key={itemKey(item)}
            className="sp-home__card-in"
            style={{ display: 'flex', minWidth: 0, ['--sp-i' as string]: index, ['--sp-j' as string]: Math.min(j, 9) }}
          >
            <HomeItemCard item={item} />
          </div>
        ))}
      </div>
    </section>
  );
};

const HomeItemCard: React.FC<{ item: SpotifyHomeItem }> = ({ item }) => {
  switch (item.kind) {
    case 'album':
      return <HomeAlbumCard album={item.album} />;
    case 'playlist':
      return <HomePlaylistCard playlist={item.playlist} />;
    case 'artist':
      return <HomeArtistCard artist={item.artist} />;
  }
};

const HomeAlbumCard: React.FC<{ album: AlbumSummary }> = ({ album }) => {
  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const saved = usePlayerStore((s) => s.savedAlbumIds.has(album.id)) || Boolean(album.isSaved);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openSearch = useNavigationStore((s) => s.openSearch);

  const onOpen = useCallback((a: AlbumSummary) => openAlbum(a.id, a.title), [openAlbum]);
  const onPlay = useCallback((a: AlbumSummary) => void playAlbum(a.id, 0), [playAlbum]);
  const onArtist = useCallback(
    (a: AlbumSummary) => {
      if (a.artistId) openArtist(a.artistId, a.artistName);
      else openSearch(a.artistName);
    },
    [openArtist, openSearch]
  );
  const onToggleSave = useCallback((a: AlbumSummary) => void toggleSaveAlbum(a), [toggleSaveAlbum]);

  return (
    <div style={{ display: 'flex', width: '100%' }}>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <AlbumSleeveCard
          album={album}
          saved={saved}
          onOpen={onOpen}
          onPlay={onPlay}
          onArtistClick={onArtist}
          onToggleSave={onToggleSave}
        />
      </div>
    </div>
  );
};

const HomePlaylistCard: React.FC<{ playlist: Playlist }> = ({ playlist }) => {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const pushToast = usePlayerStore((s) => s.pushToast);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);

  const handlePlay = async (e: React.MouseEvent) => {
    e.stopPropagation();
    ditherField.pulseClient(e.clientX, e.clientY, 0.8);
    try {
      const detail = await bridge.getPlaylistDetail(playlist.id);
      const tracks = detail.tracks ?? [];
      if (tracks.length === 0) {
        pushToast('info', `Playlist "${playlist.name}" has no tracks yet`);
        return;
      }
      await playTrack(tracks[0], tracks, 0);
    } catch (err) {
      pushToast('error', `Could not play playlist: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <article
      className="specimen-card"
      onClick={(e) => {
        ditherField.pulseClient(e.clientX, e.clientY, 0.8);
        openPlaylist(playlist.id, playlist.name);
      }}
      onMouseEnter={(e) => ditherField.focusElement(e.currentTarget, 0.62)}
      onMouseLeave={() => ditherField.releaseFocus()}
      style={{ padding: 10, gap: 9, width: '100%' }}
    >
      <ArtworkPlate
        url={playlist.artworkUrl}
        alt={playlist.name}
        size="full"
        showRegistration={false}
        onQuickPlay={(e) => void handlePlay(e)}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1, minWidth: 0 }}>
        <div
          className="font-display"
          title={playlist.name}
          style={{
            fontSize: 13.5,
            fontWeight: 700,
            lineHeight: 1.2,
            color: 'var(--ink-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {playlist.name}
        </div>
        {playlist.description && (
          <div
            className="sp-home__clamp2"
            title={playlist.description}
            style={{ fontSize: 12, lineHeight: 1.3, color: 'var(--ink-secondary)' }}
          >
            {playlist.description}
          </div>
        )}
        <span
          className="font-mono"
          style={{ fontSize: 10.5, color: 'var(--ink-muted)', marginTop: 'auto', paddingTop: 5 }}
        >
          Playlist
        </span>
      </div>
    </article>
  );
};

const HomeArtistCard: React.FC<{ artist: ArtistSummary }> = ({ artist }) => {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const pushToast = usePlayerStore((s) => s.pushToast);
  const openArtist = useNavigationStore((s) => s.openArtist);

  const handlePlay = async (e: React.MouseEvent) => {
    e.stopPropagation();
    ditherField.pulseClient(e.clientX, e.clientY, 0.8);
    try {
      const detail = await bridge.getArtistDetail(artist.id);
      const tracks = detail.topTracks ?? [];
      if (tracks.length === 0) {
        pushToast('info', `No top tracks found for ${artist.name}`);
        return;
      }
      await playTrack(tracks[0], tracks, 0);
    } catch (err) {
      pushToast('error', `Could not play artist: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <article
      className="specimen-card"
      onClick={(e) => {
        ditherField.pulseClient(e.clientX, e.clientY, 0.8);
        openArtist(artist.id, artist.name);
      }}
      onMouseEnter={(e) => ditherField.focusElement(e.currentTarget, 0.62)}
      onMouseLeave={() => ditherField.releaseFocus()}
      style={{ padding: 10, gap: 9, width: '100%' }}
    >
      <div className="sp-home__artist-art">
        <ArtworkPlate
          url={artist.imageUrl}
          alt={artist.name}
          size="full"
          showRegistration={false}
          onQuickPlay={(e) => void handlePlay(e)}
        />
      </div>
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1, minWidth: 0, textAlign: 'center' }}
      >
        <div
          className="font-display"
          title={artist.name}
          style={{
            fontSize: 13.5,
            fontWeight: 700,
            lineHeight: 1.2,
            color: 'var(--ink-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {artist.name}
        </div>
        <span
          className="font-mono"
          style={{ fontSize: 10.5, color: 'var(--ink-muted)', marginTop: 'auto', paddingTop: 5 }}
        >
          Artist
        </span>
      </div>
    </article>
  );
};
