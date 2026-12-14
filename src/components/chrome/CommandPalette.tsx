import { usePresence } from '../../hooks/usePresence';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Compass,
  Disc3,
  Layers,
  ListOrdered,
  Music2,
  Palette,
  Plug,
  RefreshCw,
  Search,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import type { ArtworkMode, SearchResults, VisualizerFamily } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { ditherField } from '../../services/ditherField';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
import { useVisualizerStore } from '../../stores/visualizerStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';

type PaletteSection = 'Commands' | 'Albums' | 'Artists' | 'Tracks' | 'Search';

interface PaletteItem {
  id: string;
  section: PaletteSection;
  title: string;
  subtitle: string;
  badge?: string;
  artworkUrl?: string | null;
  icon: React.ReactNode;
  run: () => void;
}

const VIS_FAMILY_INFO: Record<VisualizerFamily, { name: string; subtitle: string }> = {
  synaptic_fluid: {
    name: 'Synaptic Fluid',
    subtitle: 'Flowing ink curl advection · Launch fullscreen',
  },
  event_horizon: {
    name: 'Event Horizon',
    subtitle: 'Black hole with the spectrum as its disk · Launch fullscreen',
  },
  pulsar_ridge: {
    name: 'Pulsar Ridge',
    subtitle: 'The last two seconds as a mountain range · Launch fullscreen',
  },
  gate_run: {
    name: 'Gate Run',
    subtitle: 'Corridor flown at one gate per beat · Launch fullscreen',
  },
  cover_relief: {
    name: 'Cover Relief',
    subtitle: 'The album cover engraved and raised by the music · Launch fullscreen',
  },
};

const ARTWORK_MODE_NAMES: Record<ArtworkMode, string> = {
  raw: 'Original',
  bayer: 'Bayer',
  xerox: 'Xerox',
  riso_2p: 'Riso',
};

export const CommandPalette: React.FC = () => {
  const open = useNavigationStore((s) => s.commandPaletteOpen);
  const setCommandPalette = useNavigationStore((s) => s.setCommandPalette);
  const openDiscover = useNavigationStore((s) => s.openDiscover);
  const openSearch = useNavigationStore((s) => s.openSearch);
  const openLibrary = useNavigationStore((s) => s.openLibrary);
  const openSettings = useNavigationStore((s) => s.openSettings);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const toggleFullscreen = useNavigationStore((s) => s.toggleFullscreen);
  const toggleQueueDrawer = useNavigationStore((s) => s.toggleQueueDrawer);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const refreshProviderStatus = usePlayerStore((s) => s.refreshProviderStatus);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const currentTheme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const setArtworkMode = useThemeStore((s) => s.setArtworkMode);

  const setFamily = useVisualizerStore((s) => s.setFamily);

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (open) {
      ditherField.pulseUv(0.5, 0.65, 0.58);
      setQuery('');
      setResults(null);
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // Debounced 180ms live catalog search
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults(null);
      setLoading(false);
      return;
    }

    const seq = ++reqSeqRef.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void bridge
        .searchCatalog(trimmed)
        .then((res) => {
          if (seq === reqSeqRef.current) {
            setResults(res);
            setLoading(false);
          }
        })
        .catch(() => {
          if (seq === reqSeqRef.current) {
            setResults(null);
            setLoading(false);
          }
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, open]);

  const baseCommands = useMemo<PaletteItem[]>(
    () => [
      {
        id: 'cmd-fullscreen',
        section: 'Commands',
        title: 'Open Fullscreen Visualizer',
        subtitle: 'Enter generative WebGL2 visuals and synced lyrics',
        badge: 'F',
        icon: <Sparkles size={16} />,
        run: () => toggleFullscreen(true),
      },
      {
        id: 'cmd-world-nous-os',
        section: 'Commands',
        title: 'Switch World: Nous Pixel OS',
        subtitle: 'Spatial cybernetic OS desktop over coarse 5px Bayer wallpaper',
        badge: currentTheme === 'nous_os' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('nous_os'),
      },
      {
        id: 'cmd-world-art-flood',
        section: 'Commands',
        title: 'Switch World: Art-Flood Tapestry',
        subtitle: 'Borderless translucent ink wash & warm terracotta editorial gallery',
        badge: currentTheme === 'art_flood' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('art_flood'),
      },
      {
        id: 'cmd-world-tdr-y2k',
        section: 'Commands',
        title: 'Switch World: WipEout / tDR Y2K',
        subtitle: 'Chamfered obsidian vector HUD with acid lime & signal cyan',
        badge: currentTheme === 'tdr_y2k' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('tdr_y2k'),
      },
      {
        id: 'cmd-world-te-deck',
        section: 'Commands',
        title: 'Switch World: Hardware Deck',
        subtitle: 'Sculpted anodized graphite & ivory with OLED deck & rotary knob',
        badge: currentTheme === 'te_deck' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('te_deck'),
      },
      {
        id: 'cmd-world-acid-riso',
        section: 'Commands',
        title: 'Switch World: Acid Risograph',
        subtitle: 'Warm cotton paper, carbon ink, fluorescent pink & acid yellow',
        badge: currentTheme === 'acid_riso' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('acid_riso'),
      },
      {
        id: 'cmd-world-prismatic',
        section: 'Commands',
        title: 'Switch World: Prismatic Dither',
        subtitle: 'Velvet ultraviolet, rainbow Bayer dither & saturated chromatic borders',
        badge: currentTheme === 'prismatic' ? 'Active' : 'World',
        icon: <Palette size={16} />,
        run: () => setTheme('prismatic'),
      },
      ...(Object.keys(VIS_FAMILY_INFO) as VisualizerFamily[]).map((fam) => ({
        id: `cmd-vis-${fam}`,
        section: 'Commands' as const,
        title: `Visualizer: ${VIS_FAMILY_INFO[fam].name}`,
        subtitle: VIS_FAMILY_INFO[fam].subtitle,
        badge: 'Visual',
        icon: <Sparkles size={16} />,
        run: () => {
          setFamily(fam);
          toggleFullscreen(true);
        },
      })),
      {
        id: 'cmd-artwork-cycle',
        section: 'Commands',
        title: 'Cycle Artwork Print Filter',
        subtitle: `Current: ${ARTWORK_MODE_NAMES[artworkMode]} (Original · Bayer · Xerox · Riso)`,
        badge: ARTWORK_MODE_NAMES[artworkMode],
        icon: <Layers size={16} />,
        run: () => {
          const order: ArtworkMode[] = ['raw', 'bayer', 'xerox', 'riso_2p'];
          const next = order[(order.indexOf(artworkMode) + 1) % order.length];
          setArtworkMode(next);
        },
      },
      {
        id: 'cmd-connections',
        section: 'Commands',
        title: 'Go to Connections',
        subtitle: 'Local folders, Spotify, NetEase, Last.fm & Discord',
        icon: <Plug size={16} />,
        run: () => openSettings(),
      },
      {
        id: 'cmd-rescan',
        section: 'Commands',
        title: 'Rescan Local Library',
        subtitle: 'Index local audio files, tags & embedded album covers',
        icon: <RefreshCw size={16} />,
        run: () => {
          pushToast('info', 'Rescanning local library…');
          void bridge
            .rescanLocalLibrary()
            .then((report) => {
              void refreshProviderStatus();
              pushToast(
                'success',
                `Indexed ${report.tracksIndexed} tracks across ${report.albumsIndexed} albums`
              );
            })
            .catch((err) => {
              pushToast(
                'error',
                `Rescan failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
        },
      },
      {
        id: 'cmd-discover',
        section: 'Commands',
        title: 'Go to Discover',
        subtitle: 'Editorial albums, featured picks & charts',
        icon: <Compass size={16} />,
        run: () => openDiscover(),
      },
      {
        id: 'cmd-library',
        section: 'Commands',
        title: 'Go to Library',
        subtitle: 'Saved albums, favorite tracks, local music & history',
        icon: <Disc3 size={16} />,
        run: () => openLibrary(),
      },
      {
        id: 'cmd-queue',
        section: 'Commands',
        title: 'Toggle Up Next Queue',
        subtitle: 'View or reorder upcoming tracks',
        badge: 'Q',
        icon: <ListOrdered size={16} />,
        run: () => toggleQueueDrawer(),
      },
      {
        id: 'cmd-playpause',
        section: 'Commands',
        title: 'Play / Pause',
        subtitle: 'Toggle audio playback',
        badge: 'Space',
        icon: <Music2 size={16} />,
        run: () => void togglePlayPause(),
      },
    ],
    [
      artworkMode,
      currentTheme,
      openDiscover,
      openLibrary,
      openSettings,
      pushToast,
      refreshProviderStatus,
      setArtworkMode,
      setFamily,
      setTheme,
      toggleFullscreen,
      togglePlayPause,
      toggleQueueDrawer,
    ]
  );

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();

    if (!q) {
      return baseCommands.slice(0, 14);
    }

    const list: PaletteItem[] = [];

    if (results) {
      results.albums.slice(0, 4).forEach((album) => {
        list.push({
          id: `alb-${album.id}`,
          section: 'Albums',
          title: album.title,
          subtitle: `${album.artistName}${album.releaseYear ? ` · ${album.releaseYear}` : ''}`,
          badge: album.releaseYear ? String(album.releaseYear) : undefined,
          artworkUrl: album.artworkUrl,
          icon: <Disc3 size={16} />,
          run: () => openAlbum(album.id, album.title),
        });
      });

      results.artists.slice(0, 3).forEach((artist) => {
        list.push({
          id: `art-${artist.id}`,
          section: 'Artists',
          title: artist.name,
          subtitle: artist.genres.slice(0, 3).join(' · ') || 'Artist',
          artworkUrl: artist.imageUrl,
          icon: <User size={16} />,
          run: () => openArtist(artist.id, artist.name),
        });
      });

      results.tracks.slice(0, 5).forEach((track, idx) => {
        list.push({
          id: `trk-${track.id}`,
          section: 'Tracks',
          title: track.title,
          subtitle: `${track.artistName} — ${track.albumTitle}`,
          badge: 'Play',
          artworkUrl: track.artworkUrl,
          icon: <Music2 size={16} />,
          run: () => void playTrack(track, results.tracks, idx),
        });
      });
    }

    const matchedCommands = baseCommands.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(q) ||
        cmd.subtitle.toLowerCase().includes(q) ||
        (cmd.badge && cmd.badge.toLowerCase().includes(q))
    );
    list.push(...matchedCommands.slice(0, 6));

    list.push({
      id: 'cmd-full-search',
      section: 'Search',
      title: `Search everything for “${query.trim()}”`,
      subtitle: 'Open full search across your library, Spotify, NetEase & the catalog',
      badge: 'Enter',
      icon: <Search size={16} />,
      run: () => openSearch(query.trim()),
    });

    return list;
  }, [query, results, baseCommands, openAlbum, openArtist, openSearch, playTrack]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, results]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-palette-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const presence = usePresence(open, 140);
  if (!presence.mounted) return null;
  const closing = presence.closing;

  const executeItem = (item: PaletteItem) => {
    setCommandPalette(false);
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setCommandPalette(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev - 1 + items.length) % items.length : 0));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[activeIndex];
      if (target) {
        executeItem(target);
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search and Command Palette"
      className={closing ? 'synapse-fade-out' : 'synapse-fade-in'}
      onClick={() => setCommandPalette(false)}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        background: 'rgba(12, 10, 20, 0.56)',
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '10vh',
      }}
    >
      <div
        className={`print-plate ${closing ? 'synapse-modal-exit' : 'synapse-modal-enter'}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        style={{
          width: 640,
          maxWidth: '92vw',
          background: 'var(--bg-surface-solid)',
          border: '1.5px solid var(--border-strong)',
          boxShadow: '6px 6px 0 var(--accent-primary)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--ink-primary)',
        }}
      >
        {/* Search Input Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '14px 18px',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <Search size={18} strokeWidth={2} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search albums, artists, tracks, or commands…"
            aria-label="Search albums, artists, tracks, or commands"
            style={{
              flex: 1,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              color: 'var(--ink-primary)',
              fontFamily: 'var(--font-body)',
              fontSize: 15.5,
              fontWeight: 500,
              userSelect: 'text',
              WebkitUserSelect: 'text',
            }}
          />
          {loading && (
            <span
              className="font-editorial"
              style={{ fontSize: 14, fontStyle: 'italic', color: 'var(--accent-primary)' }}
            >
              Searching…
            </span>
          )}
          <button
            type="button"
            onClick={() => setCommandPalette(false)}
            aria-label="Close Command Palette"
            className="btn btn--ghost"
            style={{ width: 28, height: 28, padding: 0 }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Results List */}
        <div
          ref={listRef}
          style={{
            maxHeight: 'min(380px, 54vh)',
            overflowY: 'auto',
            paddingBottom: 8,
            scrollPaddingBottom: 8,
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {items.map((item, idx) => {
            const active = idx === activeIndex;
            const prevSection = idx > 0 ? items[idx - 1].section : null;
            const showHeader = prevSection !== item.section;

            return (
              <React.Fragment key={item.id}>
                {showHeader && (
                  <div
                    className="font-editorial"
                    style={{
                      height: 36,
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      padding: '6px 18px 2px',
                      fontSize: 14.5,
                      fontStyle: 'italic',
                      color: 'var(--ink-muted)',
                      borderTop: idx > 0 ? '1px solid var(--border-hairline)' : undefined,
                    }}
                  >
                    {item.section}
                  </div>
                )}

                <button
                  type="button"
                  data-palette-idx={idx}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeItem(item)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    width: '100%',
                    height: 56,
                    flexShrink: 0,
                    padding: '0 18px',
                    textAlign: 'left',
                    borderLeft: active
                      ? '3px solid var(--accent-primary)'
                      : '3px solid transparent',
                    background: active
                      ? 'color-mix(in srgb, var(--accent-primary) 13%, var(--bg-elevated))'
                      : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                    transition: 'background 90ms ease',
                  }}
                >
                  {item.artworkUrl !== undefined ? (
                    <ArtworkPlate
                      url={item.artworkUrl}
                      alt={item.title}
                      size={36}
                      showRegistration={false}
                    />
                  ) : (
                    <span
                      style={{
                        width: 32,
                        height: 32,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: active
                          ? 'color-mix(in srgb, var(--accent-primary) 20%, transparent)'
                          : 'var(--bg-elevated)',
                        border: '1px solid var(--border-hairline)',
                        color: active ? 'var(--accent-primary)' : 'var(--ink-muted)',
                        flexShrink: 0,
                      }}
                    >
                      {item.icon}
                    </span>
                  )}

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      className="font-display"
                      style={{
                        fontSize: 13.5,
                        fontWeight: active ? 700 : 600,
                        color: 'var(--ink-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {item.title}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--ink-muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {item.subtitle}
                    </div>
                  </div>

                  {item.badge && (
                    <span
                      className={`stamp-tag font-mono ${active ? 'stamp-tag--accent' : ''}`}
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontVariantNumeric: 'tabular-nums',
                        fontSize: 10.5,
                        fontWeight: 500,
                        padding: '3px 7px',
                      }}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </div>

        {/* Footer Key Hints */}
        <div
          style={{
            padding: '9px 18px',
            borderTop: '1px solid var(--border-hairline)',
            background: 'var(--bg-elevated)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11.5,
            color: 'var(--ink-muted)',
          }}
        >
          <span>↑↓ Navigate · Enter Select · Esc Close</span>
          <span
            className="font-editorial"
            style={{ fontSize: 15, fontStyle: 'italic', color: 'var(--ink-secondary)' }}
          >
            Synapse
          </span>
        </div>
      </div>
    </div>
  );
};
