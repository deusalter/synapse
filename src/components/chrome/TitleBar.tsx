import { usePresence } from '../../hooks/usePresence';
import { beginWindowDrag, isWindowDragTarget, toggleWindowZoom } from '../../services/windowDrag';
import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  Minus,
  Play,
  Search,
  Square,
  X,
} from 'lucide-react';
import type { AlbumSummary, ArtistSummary, SearchResults, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { ditherField } from '../../services/ditherField';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { GlyphStage, GlyphSynapseMark } from '../visual/SynapseIcons';
import { QualityBadge } from './PlaybackPath';
import { CompactModeButtons } from '../compact/CompactModeButtons';
import { isMac, shortcutLabel } from '../../services/platform';

type SearchProviderTab = 'all' | 'spotify' | 'local' | 'deezer' | 'netease';

const SEARCH_TABS: Array<{ id: SearchProviderTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'spotify', label: 'Spotify' },
  { id: 'local', label: 'Local' },
  { id: 'deezer', label: 'Catalog' },
  { id: 'netease', label: 'NetEase' },
];

const SEARCH_CACHE_MAX = 30;
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const SEARCH_DEBOUNCE_MS = 150;
const searchCache = new Map<string, { ts: number; data: SearchResults }>();

function getCachedSearch(key: string): SearchResults | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.data;
}

function setCachedSearch(key: string, data: SearchResults): void {
  searchCache.delete(key);
  searchCache.set(key, { ts: Date.now(), data });
  if (searchCache.size > SEARCH_CACHE_MAX) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey !== undefined) {
      searchCache.delete(oldestKey);
    }
  }
}

function formatDur(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const TDR_QUALITY_STYLE_BASE: React.CSSProperties = {
  fontSize: 8,
  padding: '2px 6px',
  letterSpacing: '0.06em',
};

const TDR_QUALITY_STYLE_LIVE: React.CSSProperties = {
  ...TDR_QUALITY_STYLE_BASE,
  background: 'rgba(204,255,0,0.12)',
  border: '1px solid rgba(204,255,0,0.48)',
  color: 'var(--accent-primary)',
};

const TDR_QUALITY_STYLE_IDLE: React.CSSProperties = {
  ...TDR_QUALITY_STYLE_BASE,
  background: 'rgba(0,229,255,0.10)',
  border: '1px solid rgba(0,229,255,0.35)',
  color: 'var(--accent-secondary)',
};

const TDR_QUALITY_ERROR_STYLE: React.CSSProperties = {
  background: 'rgba(255,51,68,0.12)',
  borderColor: 'var(--accent-danger)',
  color: 'var(--accent-danger)',
};

export const TitleBar: React.FC = () => {
  const theme = useThemeStore((s) => s.theme);
  const currentRoute = useNavigationStore((s) => s.currentRoute);
  const backCount = useNavigationStore((s) => s.backStack.length);
  const forwardCount = useNavigationStore((s) => s.forwardStack.length);
  const goBack = useNavigationStore((s) => s.goBack);
  const goForward = useNavigationStore((s) => s.goForward);
  const openDiscover = useNavigationStore((s) => s.openDiscover);
  const openSearch = useNavigationStore((s) => s.openSearch);
  const openLibrary = useNavigationStore((s) => s.openLibrary);
  const openSettings = useNavigationStore((s) => s.openSettings);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const setFullscreen = useNavigationStore((s) => s.setFullscreen);

  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);

  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Spotify-style inline live search dropdown state (never yanks you away to a separate page!)
  const [searchValue, setSearchValue] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchPresence = usePresence(searchOpen, 120);
  const [searchProvider, setSearchProvider] = useState<SearchProviderTab>('all');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResults | null>(null);
  const [recentQueries, setRecentQueries] = useState<string[]>([]);
  const [popoverRect, setPopoverRect] = useState<{ left: number; top: number; width: number } | null>(
    null
  );

  const searchFormRef = useRef<HTMLFormElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);

  const updatePopoverRect = () => {
    const el = searchFormRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPopoverRect({
      left: Math.max(12, Math.min(r.left, window.innerWidth - 580)),
      top: r.bottom + 6,
      width: Math.max(520, Math.min(620, Math.max(r.width + 120, 520))),
    });
  };

  useEffect(() => {
    if (!searchOpen) return;
    updatePopoverRect();
    const onResize = () => updatePopoverRect();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        searchFormRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setSearchOpen(false);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [searchOpen]);

  // Live debounced search directly inside the dropdown (with 0ms LRU cache fast-path)
  useEffect(() => {
    const trimmed = searchValue.trim();
    if (!trimmed) {
      reqSeqRef.current += 1;
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }

    const cacheKey = `${searchProvider}:${trimmed.toLowerCase()}`;
    const cached = getCachedSearch(cacheKey);
    if (cached) {
      reqSeqRef.current += 1;
      setSearchResults(cached);
      setSearchLoading(false);
      return;
    }

    const seq = ++reqSeqRef.current;
    setSearchLoading(true);
    const timer = setTimeout(() => {
      void bridge
        .searchCatalog(trimmed, searchProvider === 'all' ? null : searchProvider)
        .then((res) => {
          if (seq !== reqSeqRef.current) return;
          setCachedSearch(cacheKey, res);
          setSearchResults(res);
          setRecentQueries((prev) =>
            [trimmed, ...prev.filter((q) => q.toLowerCase() !== trimmed.toLowerCase())].slice(0, 6)
          );
        })
        .catch(() => {
          if (seq !== reqSeqRef.current) return;
          setSearchResults(null);
        })
        .finally(() => {
          if (seq === reqSeqRef.current) setSearchLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [searchValue, searchProvider]);

  useEffect(() => {
    let mounted = true;
    let resizeTimer: number | null = null;
    const syncMax = () => {
      void bridge.windowIsMaximized().then((val) => {
        if (mounted) setIsMaximized(val);
      });
      void bridge.windowIsFullscreen().then((val) => {
        if (mounted) setIsFullscreen(val);
      });
    };
    const onResize = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        syncMax();
      }, 150);
    };
    syncMax();
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      mounted = false;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const handleDragMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (!isWindowDragTarget(e.target)) return;
    beginWindowDrag(e);
  };

  const handleDragDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!isWindowDragTarget(e.target)) return;
    void toggleWindowZoom().then(setIsMaximized);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchValue.trim();
    if (!trimmed) return;
    setSearchOpen(false);
    searchInputRef.current?.blur();
    openSearch(trimmed);
  };

  const handlePickAlbum = (e: React.MouseEvent, alb: AlbumSummary) => {
    ditherField.pulseClient(e.clientX, e.clientY, 0.72);
    setSearchOpen(false);
    searchInputRef.current?.blur();
    openAlbum(alb.id, alb.title);
  };

  const handlePlayAlbumQuick = (e: React.MouseEvent, alb: AlbumSummary) => {
    e.stopPropagation();
    ditherField.pulseClient(e.clientX, e.clientY, 0.72);
    setSearchOpen(false);
    searchInputRef.current?.blur();
    void playAlbum(alb.id, 0);
  };

  const handlePickArtist = (e: React.MouseEvent, artist: ArtistSummary) => {
    ditherField.pulseClient(e.clientX, e.clientY, 0.72);
    setSearchOpen(false);
    searchInputRef.current?.blur();
    openArtist(artist.id, artist.name);
  };

  const handlePickTrack = (e: React.MouseEvent, track: Track, list: Track[], idx: number) => {
    ditherField.pulseClient(e.clientX, e.clientY, 0.72);
    setSearchOpen(false);
    searchInputRef.current?.blur();
    void playTrack(track, list, idx);
  };

  const isNous = theme === 'nous_os';
  const isTdr = theme === 'tdr_y2k';
  const isTe = theme === 'te_deck';
  const isRiso = theme === 'acid_riso';
  const isPrismatic = theme === 'prismatic';
  const isArtFlood = theme === 'art_flood';

  const libraryActive = currentRoute.view === 'library' || currentRoute.view === 'playlist';
  const discoverActive = currentRoute.view === 'discover';
  const settingsActive = currentRoute.view === 'settings';

  const renderNavButton = (tab: {
    id: 'library' | 'discover' | 'settings';
    label: string;
    active: boolean;
    onClick: () => void;
  }) => {
    const handleNavMouseEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
      ditherField.focusElement(e.currentTarget, 0.45);
    };
    const handleNavMouseLeave = () => {
      ditherField.releaseFocus();
    };
    const handleNavClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      ditherField.pulseElement(e.currentTarget, 0.60);
      tab.onClick();
    };

    if (isNous) {
      return (
        <button
          key={tab.id}
          type="button"
          data-nav-id={tab.id}
          aria-current={tab.active ? 'page' : undefined}
          onMouseEnter={handleNavMouseEnter}
          onMouseLeave={handleNavMouseLeave}
          onClick={handleNavClick}
          className="font-pixel synapse-tactile-btn"
          style={{
            height: 22,
            padding: '0 9px',
            fontSize: 9.5,
            letterSpacing: '0.04em',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
            background: tab.active ? 'var(--accent-secondary)' : 'transparent',
            color: tab.active ? 'var(--ink-on-secondary)' : 'var(--ink-secondary)',
            border: tab.active ? '1px solid #06060b' : '1px solid transparent',
            boxShadow: tab.active
              ? 'inset 1px 1px 0 rgba(255,255,255,0.34), inset -1px -1px 0 rgba(0,0,0,0.45)'
              : undefined,
            whiteSpace: 'nowrap',
          }}
        >
          {tab.active && (
            <span
              aria-hidden="true"
              style={{ width: 5, height: 5, background: 'var(--accent-quaternary)', display: 'inline-block' }}
            />
          )}
          {tab.label}
        </button>
      );
    }

    if (isTe) {
      return (
        <button
          key={tab.id}
          type="button"
          data-nav-id={tab.id}
          aria-current={tab.active ? 'page' : undefined}
          onMouseEnter={handleNavMouseEnter}
          onMouseLeave={handleNavMouseLeave}
          onClick={handleNavClick}
          className="font-mono synapse-tactile-btn"
          style={{
            height: 22,
            padding: '0 10px',
            borderRadius: 2.5,
            fontSize: 10,
            fontWeight: 500,
            letterSpacing: '0.07em',
            textTransform: 'uppercase',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            flexShrink: 0,
            background: tab.active
              ? 'linear-gradient(180deg, #2d3139 0%, #22252b 100%)'
              : 'transparent',
            color: tab.active ? '#f3f1ea' : '#8c929c',
            boxShadow: tab.active
              ? 'inset 0 1px 0 rgba(255,255,255,0.14), 0 1px 2px rgba(0,0,0,0.65)'
              : undefined,
            whiteSpace: 'nowrap',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 4,
              height: 4,
              borderRadius: '50%',
              background: tab.active ? 'var(--accent-primary)' : '#353942',
              boxShadow: tab.active ? '0 0 6px var(--accent-primary)' : undefined,
            }}
          />
          {tab.label}
        </button>
      );
    }

    if (isRiso) {
      return (
        <button
          key={tab.id}
          type="button"
          data-nav-id={tab.id}
          aria-current={tab.active ? 'page' : undefined}
          onMouseEnter={handleNavMouseEnter}
          onMouseLeave={handleNavMouseLeave}
          onClick={handleNavClick}
          className="synapse-tactile-btn"
          style={{
            height: '100%',
            padding: '0 12px',
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
            flexShrink: 0,
            borderRight: '1px solid rgba(243,237,224,0.14)',
            background: tab.active ? 'var(--accent-primary)' : 'transparent',
            color: tab.active ? '#faf6ec' : 'rgba(243,237,224,0.78)',
            boxShadow: tab.active ? 'inset 0 -2px 0 var(--accent-tertiary)' : undefined,
            whiteSpace: 'nowrap',
          }}
        >
          {tab.label}
        </button>
      );
    }

    if (isPrismatic) {
      return (
        <button
          key={tab.id}
          type="button"
          data-nav-id={tab.id}
          aria-current={tab.active ? 'page' : undefined}
          onMouseEnter={handleNavMouseEnter}
          onMouseLeave={handleNavMouseLeave}
          onClick={handleNavClick}
          className="font-display synapse-tactile-btn"
          style={{
            height: 25,
            padding: '0 11px',
            fontSize: 12,
            fontWeight: tab.active ? 700 : 600,
            letterSpacing: '0.02em',
            flexShrink: 0,
            background: tab.active ? 'rgba(255,46,136,0.18)' : 'transparent',
            color: tab.active ? '#ffffff' : 'rgba(240,232,255,0.72)',
            border: tab.active ? '1px solid rgba(255,46,136,0.6)' : '1px solid transparent',
            boxShadow: tab.active ? 'inset 0 -2px 0 var(--accent-secondary)' : undefined,
            whiteSpace: 'nowrap',
          }}
        >
          {tab.label}
        </button>
      );
    }

    if (isTdr) {
      return (
        <button
          key={tab.id}
          type="button"
          data-nav-id={tab.id}
          aria-current={tab.active ? 'page' : undefined}
          onMouseEnter={handleNavMouseEnter}
          onMouseLeave={handleNavMouseLeave}
          onClick={handleNavClick}
          className="font-pixel synapse-tactile-btn"
          style={{
            height: 22,
            padding: '0 9px',
            fontSize: 8.5,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
            flexShrink: 0,
            background: tab.active ? 'var(--accent-primary)' : 'transparent',
            color: tab.active ? 'var(--ink-on-primary)' : '#8ca0c4',
            clipPath:
              'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)',
            whiteSpace: 'nowrap',
          }}
        >
          {tab.label}
        </button>
      );
    }

    return (
      <button
        key={tab.id}
        type="button"
        data-nav-id={tab.id}
        aria-current={tab.active ? 'page' : undefined}
        onMouseEnter={handleNavMouseEnter}
        onMouseLeave={handleNavMouseLeave}
        onClick={handleNavClick}
        className="synapse-tactile-btn"
        style={{
          position: 'relative',
          height: '100%',
          padding: '0 4px',
          fontSize: 12.5,
          fontWeight: tab.active ? 700 : 500,
          flexShrink: 0,
          color: tab.active ? '#faf6ee' : 'rgba(250,246,238,0.66)',
          borderBottom: tab.active ? '2px solid var(--accent-primary)' : '2px solid transparent',
          whiteSpace: 'nowrap',
        }}
      >
        {tab.label}
      </button>
    );
  };

  const winCtrlHeight = isNous ? 20 : isTe ? 22 : isTdr ? 34 : 36;
  const winCtrlInk = isRiso ? '#f3ede0' : isTdr ? '#8ca0c4' : 'var(--ink-secondary)';

  const topAlbums = (searchResults?.albums ?? []).slice(0, 4);
  const topArtists = (searchResults?.artists ?? []).slice(0, 4);
  const topTracks = (searchResults?.tracks ?? []).slice(0, 5);
  const hasHits = topAlbums.length > 0 || topArtists.length > 0 || topTracks.length > 0;

  return (
    <>
      <header
        className="synapse-titlebar"
        onMouseDown={handleDragMouseDown}
        onDoubleClick={handleDragDoubleClick}
      >
        {/* MAIN ROW: [< >] [SYNAPSE] [Library] [ === SPOTIFY-STYLE INLINE SEARCH === ] [Discover] [Connections] [Visualizer F] */}
        <div
          className="synapse-titlebar-main"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: isNous ? 8 : isRiso ? 8 : 11,
            minWidth: 0,
            flex: '1 1 auto',
            height: '100%',
            overflow: 'hidden',
          }}
        >
          {/* Back / Forward History Controls */}
          <div
            data-no-drag="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: isNous || isTdr || isRiso || isPrismatic ? 3 : 0,
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={goBack}
              disabled={backCount === 0}
              title={`Back (${shortcutLabel('Alt+Left', 'Mod+[')})`}
              aria-label="Navigate Back"
              style={{
                width: 24,
                height: isNous ? 20 : 24,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: isArtFlood
                  ? 'none'
                  : isNous
                    ? '1px solid #06060b'
                    : isRiso
                      ? '1px solid rgba(243,237,224,0.3)'
                      : '1px solid var(--border-hairline)',
                background: isNous
                  ? '#252538'
                  : isArtFlood || isRiso
                    ? 'transparent'
                    : 'rgba(255,255,255,0.04)',
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(255,255,255,0.2), inset -1px -1px 0 rgba(0,0,0,0.65)'
                  : undefined,
                borderRadius: isTe ? 3 : 0,
                clipPath: isTdr
                  ? 'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)'
                  : undefined,
                color:
                  backCount > 0
                    ? isRiso
                      ? '#f3ede0'
                      : 'var(--ink-primary)'
                    : isRiso
                      ? 'rgba(243,237,224,0.35)'
                      : 'var(--ink-muted)',
                opacity: backCount > 0 ? 1 : 0.38,
                cursor: backCount > 0 ? 'pointer' : 'default',
              }}
            >
              <ChevronLeft size={13} strokeWidth={2.2} />
            </button>

            <button
              type="button"
              onClick={goForward}
              disabled={forwardCount === 0}
              title={`Forward (${shortcutLabel('Alt+Right', 'Mod+]')})`}
              aria-label="Navigate Forward"
              style={{
                width: 24,
                height: isNous ? 20 : 24,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: isArtFlood
                  ? 'none'
                  : isNous
                    ? '1px solid #06060b'
                    : isRiso
                      ? '1px solid rgba(243,237,224,0.3)'
                      : '1px solid var(--border-hairline)',
                background: isNous
                  ? '#252538'
                  : isArtFlood || isRiso
                    ? 'transparent'
                    : 'rgba(255,255,255,0.04)',
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(255,255,255,0.2), inset -1px -1px 0 rgba(0,0,0,0.65)'
                  : undefined,
                borderRadius: isTe ? 3 : 0,
                clipPath: isTdr
                  ? 'polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px)'
                  : undefined,
                color:
                  forwardCount > 0
                    ? isRiso
                      ? '#f3ede0'
                      : 'var(--ink-primary)'
                    : isRiso
                      ? 'rgba(243,237,224,0.35)'
                      : 'var(--ink-muted)',
                opacity: forwardCount > 0 ? 1 : 0.38,
                cursor: forwardCount > 0 ? 'pointer' : 'default',
              }}
            >
              <ChevronRight size={13} strokeWidth={2.2} />
            </button>
          </div>

          {/* SYNAPSE Brand Mark */}
          <button
            type="button"
            data-no-drag="true"
            onClick={() => openLibrary()}
            title="Library"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              flexShrink: 0,
              padding: isRiso
                ? '2px 8px'
                : isTe
                  ? '0 9px 0 7px'
                  : isNous
                    ? '0 9px 0 2px'
                    : '0 10px 0 2px',
              height: isTe ? 22 : isRiso ? 24 : 22,
              background: isRiso
                ? '#f5e628'
                : isTe
                  ? 'linear-gradient(180deg, #14161a 0%, #1b1e23 100%)'
                  : 'transparent',
              border: isRiso
                ? '1.5px solid #f3ede0'
                : isTe
                  ? '1px solid rgba(255,255,255,0.07)'
                  : 'none',
              borderRight:
                !isRiso && !isTe ? '1px solid rgba(255,255,255,0.14)' : undefined,
              borderRadius: isTe ? 3 : 0,
              boxShadow: isRiso
                ? '2px 2px 0 #ff2a85'
                : isTe
                  ? 'inset 0 1px 3px rgba(0,0,0,0.7)'
                  : undefined,
            }}
          >
            {isTe ? (
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: 'var(--accent-primary)',
                  boxShadow: '0 0 6px var(--accent-primary)',
                }}
              />
            ) : (
              <GlyphSynapseMark size={isNous ? 15 : 16} />
            )}
            <span
              className={`${isNous ? 'font-pixel' : isTe ? 'font-mono' : 'font-syne'} synapse-titlebar-brand-text`}
              style={{
                fontSize: isNous ? 11.5 : isTe ? 11 : isRiso ? 12.5 : 13.5,
                fontWeight: isNous ? 400 : 800,
                lineHeight: 1,
                letterSpacing: isTe ? '0.2em' : isTdr ? '0.2em' : '0.1em',
                color: isNous
                  ? 'var(--accent-primary)'
                  : isRiso
                    ? '#111014'
                    : isTe
                      ? '#e6e3da'
                      : '#ffffff',
                textShadow: isPrismatic
                  ? '-1px 0 0 rgba(0,240,255,0.72), 1px 0 0 rgba(255,46,136,0.76)'
                  : isNous
                    ? '1px 1px 0 #06060b'
                    : undefined,
                whiteSpace: 'nowrap',
              }}
            >
              SYNAPSE
            </span>
          </button>

          {/* 1. LIBRARY */}
          {!isTdr && (
            <div
              data-no-drag="true"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: isRiso || isArtFlood ? '100%' : undefined,
                flexShrink: 0,
              }}
            >
              {renderNavButton({
                id: 'library',
                label: 'Library',
                active: libraryActive,
                onClick: () => openLibrary(),
              })}
            </div>
          )}

          {/* 2. BIG SPOTIFY-STYLE INLINE SEARCH BAR */}
          <form
            ref={searchFormRef}
            onSubmit={handleSearchSubmit}
            data-no-drag="true"
            className="synapse-titlebar-search"
            style={{
              position: 'relative',
              flex: '1 1 280px',
              minWidth: 110,
              maxWidth: 520,
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 9,
                color: searchOpen
                  ? isNous
                    ? 'var(--accent-primary)'
                    : isTdr
                      ? 'var(--accent-primary)'
                      : isRiso
                        ? 'var(--accent-tertiary)'
                        : isPrismatic
                          ? 'var(--accent-secondary)'
                          : 'var(--accent-primary)'
                  : isRiso
                    ? 'rgba(243,237,224,0.62)'
                    : 'var(--ink-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              ref={searchInputRef}
              type="text"
              data-nav-id="search-input"
              aria-label="Search albums, artists, songs"
              value={searchValue}
              onFocus={(e) => {
                ditherField.pulseElement(e.currentTarget, 0.60);
                updatePopoverRect();
                setSearchOpen(true);
              }}
              onChange={(e) => {
                setSearchValue(e.target.value);
                if (!searchOpen) {
                  ditherField.pulseElement(e.currentTarget, 0.60);
                  updatePopoverRect();
                  setSearchOpen(true);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchOpen(false);
                  searchInputRef.current?.blur();
                }
              }}
              placeholder="Search albums, artists, songs…  (/)"
              style={{
                width: '100%',
                height: isNous ? 22 : isTe ? 23 : 26,
                paddingLeft: 29,
                paddingRight: searchValue ? 26 : 10,
                fontFamily: isNous || isTe ? 'var(--font-mono)' : 'var(--font-body)',
                fontSize: isNous ? 11.5 : 12,
                fontWeight: 500,
                color: isRiso ? '#faf6ec' : isTdr ? '#f4f6fa' : '#f3f1ff',
                background: isNous
                  ? '#0c0c14'
                  : isTe
                    ? '#101215'
                    : isTdr
                      ? '#080b12'
                      : isRiso
                        ? 'rgba(255,255,255,0.10)'
                        : isPrismatic
                          ? 'rgba(10,6,22,0.78)'
                          : 'rgba(255,255,255,0.08)',
                border: searchOpen
                  ? isNous
                    ? '1px solid var(--accent-primary)'
                    : isTdr
                      ? '1px solid var(--accent-primary)'
                      : isRiso
                        ? '1px solid var(--accent-tertiary)'
                        : isPrismatic
                          ? '1px solid var(--accent-secondary)'
                          : '1px solid var(--accent-primary)'
                  : isNous
                    ? '1px solid #06060b'
                    : isRiso
                      ? '1px solid rgba(243,237,224,0.34)'
                      : '1px solid rgba(255,255,255,0.16)',
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(0,0,0,0.85), inset -1px -1px 0 rgba(255,255,255,0.14)'
                  : isTe
                    ? 'inset 0 1px 3px rgba(0,0,0,0.75)'
                    : undefined,
                borderRadius: isTe ? 3 : 0,
                outline: 'none',
              }}
            />
            {searchValue && (
              <button
                type="button"
                onClick={() => {
                  setSearchValue('');
                  setSearchResults(null);
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
                title="Clear search"
                style={{
                  position: 'absolute',
                  right: 6,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: isRiso ? '#f3ede0' : 'var(--ink-secondary)',
                  cursor: 'pointer',
                }}
              >
                <X size={12} />
              </button>
            )}
          </form>

          {/* 3. DISCOVER & CONNECTIONS */}
          {!isTdr && (
            <nav
              aria-label="Primary Navigation"
              data-no-drag="true"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: isArtFlood ? 16 : isTe ? 3 : isRiso ? 0 : 4,
                height: isRiso || isArtFlood ? '100%' : undefined,
                flexShrink: 0,
              }}
            >
              {renderNavButton({
                id: 'discover',
                label: 'Discover',
                active: discoverActive,
                onClick: openDiscover,
              })}
              {renderNavButton({
                id: 'settings',
                label: 'Connections',
                active: settingsActive,
                onClick: openSettings,
              })}
            </nav>
          )}

          {/* 4. SINGLE VISUALIZER [F] BUTTON */}
          <button
            type="button"
            data-no-drag="true"
            data-nav-id="visualizer"
            onMouseEnter={(e) => ditherField.focusElement(e.currentTarget, 0.45)}
            onMouseLeave={() => ditherField.releaseFocus()}
            onClick={(e) => {
              ditherField.pulseElement(e.currentTarget, 0.60);
              setFullscreen(true);
            }}
            title="Open Visualizer Stage (F)"
            aria-label="Open Visualizer Stage"
            className={
              isNous || isTdr
                ? 'font-pixel synapse-tactile-btn'
                : isTe
                  ? 'font-mono synapse-tactile-btn'
                  : isPrismatic
                    ? 'font-display synapse-tactile-btn'
                    : 'synapse-tactile-btn'
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: isNous ? 5 : 6,
              height: isNous ? 22 : isTe ? 22 : 24,
              padding: '0 9px',
              flexShrink: 0,
              fontSize: isNous ? 9.5 : isTdr ? 8.5 : isTe ? 10 : isRiso ? 11 : 11.5,
              fontWeight: isNous || isTdr ? 400 : 700,
              letterSpacing: isTe || isRiso ? '0.06em' : isTdr ? '0.05em' : '0.03em',
              textTransform: isTe || isRiso || isTdr ? 'uppercase' : undefined,
              background: isNous
                ? 'var(--accent-primary)'
                : isTdr
                  ? 'rgba(204,255,0,0.16)'
                  : isTe
                    ? 'linear-gradient(180deg, #1b3230 0%, #122121 100%)'
                    : isRiso
                      ? 'var(--accent-primary)'
                      : isPrismatic
                        ? 'linear-gradient(95deg, rgba(255,46,136,0.28) 0%, rgba(0,240,255,0.24) 100%)'
                        : 'rgba(232,162,60,0.18)',
              color: isNous
                ? '#11101d'
                : isTdr
                  ? 'var(--accent-primary)'
                  : isTe
                    ? '#f0f4f2'
                    : isRiso
                      ? '#faf6ec'
                      : isPrismatic
                        ? '#ffffff'
                        : '#faf6ee',
              border: isNous
                ? '1px solid #06060b'
                : isTdr
                  ? 'none'
                  : isTe
                    ? '1px solid rgba(0,196,167,0.58)'
                    : isRiso
                      ? '1.5px solid #faf6ec'
                      : isPrismatic
                        ? '1px solid var(--accent-secondary)'
                        : '1px solid rgba(232,162,60,0.52)',
              borderRadius: isTe ? 3 : 0,
              boxShadow: isNous
                ? 'inset 1px 1px 0 rgba(255,255,255,0.45), inset -1px -1px 0 rgba(0,0,0,0.42)'
                : isTdr
                  ? 'inset 0 0 0 1px rgba(204,255,0,0.72)'
                  : isRiso
                    ? '2px 2px 0 var(--accent-tertiary)'
                    : isPrismatic
                      ? '0 0 10px rgba(0,240,255,0.26)'
                      : undefined,
              clipPath: isTdr
                ? 'polygon(5px 0, 100% 0, 100% calc(100% - 5px), calc(100% - 5px) 100%, 0 100%, 0 5px)'
                : undefined,
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            <GlyphStage
              size={isNous || isTdr ? 11 : 12}
              color={
                isNous
                  ? '#11101d'
                  : isTdr
                    ? 'var(--accent-primary)'
                    : isTe
                      ? 'var(--accent-secondary)'
                      : isRiso
                        ? 'var(--accent-tertiary)'
                        : isPrismatic
                          ? 'var(--accent-secondary)'
                          : 'var(--accent-primary)'
              }
            />
            <span className="synapse-titlebar-vis-label">Visualizer</span>
            <span
              className="font-mono synapse-titlebar-vis-key"
              style={{
                fontSize: 9,
                fontWeight: 700,
                lineHeight: 1,
                padding: '2px 4px',
                background: isNous
                  ? '#121122'
                  : isRiso
                    ? '#111014'
                    : isTdr
                      ? 'rgba(8,9,14,0.82)'
                      : 'rgba(0,0,0,0.34)',
                color: isNous
                  ? 'var(--accent-primary)'
                  : isRiso
                    ? 'var(--accent-tertiary)'
                    : isTdr
                      ? 'var(--accent-secondary)'
                      : isTe
                        ? 'var(--accent-secondary)'
                        : isPrismatic
                          ? 'var(--accent-tertiary)'
                          : 'var(--accent-primary)',
                border: isNous || isRiso ? 'none' : '1px solid rgba(255,255,255,0.18)',
              }}
            >
              F
            </span>
          </button>
        </div>

        {/* RIGHT CLUSTER: tDR Format Pill + Frameless Window Controls (- □ ×) */}
        <div
          className="synapse-titlebar-right"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            height: '100%',
            flexShrink: 0,
          }}
        >
          {isTdr && (
            <QualityBadge
              idleLabel="STANDBY"
              className="font-pixel"
              style={currentTrack ? TDR_QUALITY_STYLE_LIVE : TDR_QUALITY_STYLE_IDLE}
              errorStyle={TDR_QUALITY_ERROR_STYLE}
              placement="down"
              align="right"
            />
          )}

          {/* Mini player + windowed lyrics (every theme) */}
          <CompactModeButtons height={winCtrlHeight} ink={winCtrlInk} />

          {/* macOS draws its own traffic lights (overlay title bar); no custom buttons there */}
          {!isMac && (
          <div
            data-no-drag="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: isNous || isTe ? 4 : 0,
              height: '100%',
              marginRight: isNous || isTe ? 0 : -4,
              borderLeft: !isNous && !isTe ? '1px solid rgba(255,255,255,0.12)' : undefined,
            }}
          >
            <button
              type="button"
              onClick={() => void bridge.windowMinimize()}
              aria-label="Minimize Window"
              title="Minimize"
              style={{
                width: isNous ? 22 : isTe ? 26 : 36,
                height: winCtrlHeight,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: winCtrlInk,
                background: isNous
                  ? '#252538'
                  : isTe
                    ? 'linear-gradient(180deg, #262930 0%, #1c1f24 100%)'
                    : 'transparent',
                border: isNous
                  ? '1px solid #06060b'
                  : isTe
                    ? '1px solid rgba(255,255,255,0.08)'
                    : 'none',
                borderRadius: isTe ? 2.5 : 0,
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(255,255,255,0.2), inset -1px -1px 0 rgba(0,0,0,0.68)'
                  : undefined,
              }}
            >
              <Minus size={12} strokeWidth={2} />
            </button>

            <button
              type="button"
              onClick={() => {
                // In fullscreen this button is the way out (like F11); otherwise it maximizes.
                if (isFullscreen) {
                  void bridge.windowSetFullscreen(false).then(() => setIsFullscreen(false));
                  return;
                }
                void bridge.windowToggleMaximize().then(() => {
                  void bridge.windowIsMaximized().then(setIsMaximized);
                });
              }}
              aria-label={isFullscreen ? 'Exit Fullscreen' : isMaximized ? 'Restore Window' : 'Maximize Window'}
              title={isFullscreen ? 'Exit fullscreen (F11)' : isMaximized ? 'Restore' : 'Maximize (F11 for True Fullscreen)'}
              style={{
                width: isNous ? 22 : isTe ? 26 : 36,
                height: winCtrlHeight,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: winCtrlInk,
                background: isNous
                  ? '#252538'
                  : isTe
                    ? 'linear-gradient(180deg, #262930 0%, #1c1f24 100%)'
                    : 'transparent',
                border: isNous
                  ? '1px solid #06060b'
                  : isTe
                    ? '1px solid rgba(255,255,255,0.08)'
                    : 'none',
                borderRadius: isTe ? 2.5 : 0,
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(255,255,255,0.2), inset -1px -1px 0 rgba(0,0,0,0.68)'
                  : undefined,
              }}
            >
              {isMaximized || isFullscreen ? (
                <Copy size={10} strokeWidth={2} />
              ) : (
                <Square size={9.5} strokeWidth={2} />
              )}
            </button>

            <button
              type="button"
              onClick={() => void bridge.windowClose()}
              aria-label="Close Window"
              title="Close"
              style={{
                width: isNous ? 22 : isTe ? 26 : 36,
                height: winCtrlHeight,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: winCtrlInk,
                background: isNous
                  ? '#252538'
                  : isTe
                    ? 'linear-gradient(180deg, #262930 0%, #1c1f24 100%)'
                    : 'transparent',
                border: isNous
                  ? '1px solid #06060b'
                  : isTe
                    ? '1px solid rgba(255,255,255,0.08)'
                    : 'none',
                borderRadius: isTe ? 2.5 : 0,
                boxShadow: isNous
                  ? 'inset 1px 1px 0 rgba(255,255,255,0.2), inset -1px -1px 0 rgba(0,0,0,0.68)'
                  : undefined,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'var(--accent-danger)';
                e.currentTarget.style.color = '#ffffff';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = isNous
                  ? '#252538'
                  : isTe
                    ? 'linear-gradient(180deg, #262930 0%, #1c1f24 100%)'
                    : 'transparent';
                e.currentTarget.style.color = winCtrlInk;
              }}
            >
              <X size={13} strokeWidth={2} />
            </button>
          </div>
          )}
        </div>
      </header>

      {/* SPOTIFY-STYLE INLINE INSTANT SEARCH DROPDOWN (Never leaves your current screen!) */}
      {searchPresence.mounted && popoverRect && (
        <div
          ref={popoverRef}
          data-no-drag="true"
          className={`print-plate ${searchPresence.closing ? 'synapse-popover-exit' : 'synapse-popover-enter'}`}
          style={{
            position: 'fixed',
            left: popoverRect.left,
            top: popoverRect.top,
            width: popoverRect.width,
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: 'min(74vh, 620px)',
            zIndex: 9200,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg-surface)',
            backdropFilter: 'blur(18px)',
            WebkitBackdropFilter: 'blur(18px)',
            boxShadow: '0 22px 56px rgba(0, 0, 0, 0.84)',
          }}
        >
          {/* Provider Filter Strip */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '8px 12px',
              borderBottom: '1px solid var(--border-hairline)',
              background: 'var(--bg-elevated)',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {SEARCH_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSearchProvider(t.id)}
                  className={searchProvider === t.id ? 'btn btn--active' : 'btn btn--ghost'}
                  style={{ padding: '3px 9px', fontSize: 11, boxShadow: 'none' }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
              {searchLoading ? 'Searching…' : 'Esc to close'}
            </span>
          </div>

          {/* Dropdown Body */}
          <div
            style={{
              overflowY: 'auto',
              padding: '10px 12px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            {!searchValue.trim() ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {recentQueries.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                      Recent
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {recentQueries.map((q) => (
                        <button
                          key={q}
                          type="button"
                          className="btn btn--ghost"
                          onClick={() => setSearchValue(q)}
                          style={{
                            padding: '4px 10px',
                            fontSize: 11.5,
                            border: '1px solid var(--border-hairline)',
                          }}
                        >
                          {q}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', padding: '6px 2px' }}>
                  Type an album, artist, or song to search Spotify, Local, and catalog results right here.
                </div>
              </div>
            ) : searchLoading && !hasHits ? (
              <div className="font-mono" style={{ padding: '18px 4px', fontSize: 12, color: 'var(--ink-muted)' }}>
                Searching “{searchValue.trim()}”…
              </div>
            ) : !hasHits ? (
              <div style={{ padding: '18px 4px', fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                No instant matches for “{searchValue.trim()}”.
              </div>
            ) : (
              <>
                {/* Albums First */}
                {topAlbums.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                      Albums
                    </span>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      {topAlbums.map((alb) => (
                        <div
                          key={alb.id}
                          onClick={(e) => handlePickAlbum(e, alb)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 9,
                            padding: 6,
                            background: 'var(--bg-elevated)',
                            border: '1px solid var(--border-hairline)',
                            cursor: 'pointer',
                            minWidth: 0,
                          }}
                        >
                          <ArtworkPlate
                            url={alb.artworkUrl}
                            alt={alb.title}
                            size={42}
                            showRegistration={false}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: 12.5,
                                fontWeight: 700,
                                color: 'var(--ink-primary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {alb.title}
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                color: 'var(--ink-muted)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {alb.artistName}
                              {alb.releaseYear ? ` · ${alb.releaseYear}` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn--icon"
                            title={`Play ${alb.title}`}
                            aria-label={`Play ${alb.title}`}
                            onClick={(e) => handlePlayAlbumQuick(e, alb)}
                            style={{ width: 26, height: 26, flexShrink: 0 }}
                          >
                            <Play size={11} fill="currentColor" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Artists */}
                {topArtists.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                      Artists
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {topArtists.map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={(e) => handlePickArtist(e, art)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 7,
                            padding: '4px 10px 4px 5px',
                            background: 'var(--bg-elevated)',
                            border: '1px solid var(--border-hairline)',
                            color: 'var(--ink-primary)',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          <ArtworkPlate
                            url={art.imageUrl}
                            alt={art.name}
                            size={24}
                            showRegistration={false}
                          />
                          <span>{art.name}</span>
                          <ArrowUpRight size={12} style={{ color: 'var(--accent-primary)' }} />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Tracks */}
                {topTracks.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                      Songs
                    </span>
                    {topTracks.map((tr, idx) => (
                      <button
                        key={tr.id}
                        type="button"
                        onClick={(e) => handlePickTrack(e, tr, topTracks, idx)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 9,
                          padding: '5px 7px',
                          textAlign: 'left',
                          background: 'transparent',
                          border: '1px solid transparent',
                          cursor: 'pointer',
                          width: '100%',
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.background = 'var(--bg-elevated)';
                          e.currentTarget.style.borderColor = 'var(--border-hairline)';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = 'transparent';
                          e.currentTarget.style.borderColor = 'transparent';
                        }}
                      >
                        <ArtworkPlate
                          url={tr.artworkUrl}
                          alt={tr.albumTitle}
                          size={32}
                          showRegistration={false}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 12.5,
                              fontWeight: 600,
                              color: 'var(--ink-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {tr.title}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--ink-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {tr.artistName}
                            {tr.albumTitle ? ` · ${tr.albumTitle}` : ''}
                          </div>
                        </div>
                        <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', flexShrink: 0 }}>
                          {formatDur(tr.durationMs)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Footer: Open Full Search Results (optional) */}
          {searchValue.trim() && (
            <button
              type="button"
              onClick={(e) => {
                ditherField.pulseClient(e.clientX, e.clientY, 0.72);
                const q = searchValue.trim();
                setSearchOpen(false);
                searchInputRef.current?.blur();
                openSearch(q);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 12px',
                borderTop: '1px solid var(--border-hairline)',
                background: 'var(--bg-elevated)',
                fontSize: 11.5,
                fontWeight: 600,
                color: 'var(--accent-primary)',
                cursor: 'pointer',
              }}
            >
              <span>See all results for “{searchValue.trim()}”</span>
              <span className="font-mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
                Enter ↵
              </span>
            </button>
          )}
        </div>
      )}
    </>
  );
};
