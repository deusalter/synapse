import { usePresence } from './hooks/usePresence';
import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, FileAudio, X } from 'lucide-react';
import type { NavRoute } from './types/synapse';
import { bridge } from './services/bridge';
import { ditherField } from './services/ditherField';
import { useNavigationStore } from './stores/navigationStore';
import { usePlayerStore, type ToastItem } from './stores/playerStore';
import { useThemeStore } from './stores/themeStore';
import { AmbientCanvas } from './components/visual/AmbientCanvas';
import { TitleBar } from './components/chrome/TitleBar';
import { SpatialSidebar } from './components/chrome/SpatialSidebar';
import { NavRail } from './components/chrome/NavRail';
import { TransportChassis } from './components/chrome/TransportChassis';
import { LibraryView, type LibraryTab } from './components/views/LibraryView';
import { SeekHoverBubble } from './components/chrome/SeekAssist';
import { useCompactMode } from './components/compact/compactMode';
import { isLowPerf } from './services/perfTier';
import { hasPrimaryModifier, isMac, shortcutLabel } from './services/platform';

// Only the shell and Library (the initial route) are needed for first paint; everything else loads on first use.
const loadStage = () => import('./components/fullscreen/FullscreenStage');
const FullscreenStage = lazy(() => loadStage().then((m) => ({ default: m.FullscreenStage })));
const QueueDrawer = lazy(() => import('./components/chrome/QueueDrawer').then((m) => ({ default: m.QueueDrawer })));
const CommandPalette = lazy(() =>
  import('./components/chrome/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const DiscoverView = lazy(() =>
  import('./components/views/DiscoverView').then((m) => ({ default: m.DiscoverView })),
);
const SearchView = lazy(() => import('./components/views/SearchView').then((m) => ({ default: m.SearchView })));
const AlbumDetailView = lazy(() =>
  import('./components/views/AlbumDetailView').then((m) => ({ default: m.AlbumDetailView })),
);
const ArtistView = lazy(() => import('./components/views/ArtistView').then((m) => ({ default: m.ArtistView })));
const PlaylistDetailView = lazy(() =>
  import('./components/views/PlaylistDetailView').then((m) => ({ default: m.PlaylistDetailView })),
);
const SettingsView = lazy(() => import('./components/views/SettingsView').then((m) => ({ default: m.SettingsView })));
const CompactHost = lazy(() => import('./components/compact/CompactPlayer').then((m) => ({ default: m.CompactHost })));

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class ViewErrorBoundary extends React.Component<
  { children: React.ReactNode; resetKey: string },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error?.message || 'Unexpected render error' };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: '' });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 40 }}>
          <div
            className="print-plate print-plate--offset"
            style={{
              padding: 28,
              maxWidth: 480,
              borderLeft: '4px solid var(--accent-danger)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <h2
              className="font-editorial"
              style={{
                fontSize: 28,
                fontWeight: 400,
                fontStyle: 'italic',
                lineHeight: 1.1,
                color: 'var(--ink-primary)',
              }}
            >
              Something went awry
            </h2>
            <p
              style={{
                fontSize: 13.5,
                color: 'var(--ink-secondary)',
                lineHeight: 1.5,
              }}
            >
              {this.state.message}
            </p>
            <button
              type="button"
              className="btn btn--primary"
              style={{ width: 'fit-content', marginTop: 4 }}
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              Reload view
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function getRouteKey(route: NavRoute): string {
  switch (route.view) {
    case 'discover':
      return 'discover';
    case 'search':
      return `search:${route.initialQuery ?? ''}`;
    case 'album':
      return `album:${route.albumId}`;
    case 'artist':
      return `artist:${route.artistId}`;
    case 'library':
      return `library:${route.tab ?? 'albums'}`;
    case 'playlist':
      return `playlist:${route.playlistId}`;
    case 'settings':
      return 'settings';
  }
}

function getNousWindowTitle(route: NavRoute): { title: string; subtitle?: string } {
  switch (route.view) {
    case 'discover':
      return { title: 'RECORD SHELF' };
    case 'search':
      return {
        title: 'CATALOG SEARCH',
        subtitle: route.initialQuery ? `“${route.initialQuery}”` : undefined,
      };
    case 'album':
      return { title: 'ALBUM', subtitle: route.title };
    case 'artist':
      return { title: 'ARTIST', subtitle: route.name };
    case 'library':
      return {
        title: 'LIBRARY',
        subtitle: route.tab ? route.tab.toUpperCase() : undefined,
      };
    case 'playlist':
      return { title: 'PLAYLIST', subtitle: route.name };
    case 'settings':
      return { title: 'CONNECTIONS' };
  }
}

const TOAST_ACCENT_COLOR: Record<ToastItem['level'], string> = {
  info: 'var(--accent-secondary)',
  success: 'var(--accent-primary)',
  warn: 'var(--accent-tertiary)',
  error: 'var(--accent-danger)',
};

/** Isolated toast host so toast push/exit/dismiss never re-renders the root App shell. */
const ToastHost: React.FC<{ isCompact: boolean }> = React.memo(({ isCompact }) => {
  const theme = useThemeStore((s) => s.theme);
  const toasts = usePlayerStore((s) => s.toasts);
  const dismissToast = usePlayerStore((s) => s.dismissToast);
  if (toasts.length === 0 || isCompact) return null;
  return (
    <div
      aria-live="polite"
      style={{
        position: 'fixed',
        right: 20,
        bottom: theme === 'nous_os' ? 18 : 'calc(var(--transport-h) + 16px)',
        zIndex: 9500,
        display: 'flex',
        flexDirection: 'column',
        maxWidth: 360,
        pointerEvents: 'none',
      }}
    >
      {toasts.map((toast) => {
        const accentColor = TOAST_ACCENT_COLOR[toast.level] ?? TOAST_ACCENT_COLOR.info;
        return (
          <div
            key={toast.id}
            style={{
              display: 'grid',
              gridTemplateRows: toast.leaving ? '0fr' : '1fr',
              paddingTop: toast.leaving ? 0 : 8,
              transition:
                'grid-template-rows 200ms cubic-bezier(0.4, 0, 0.2, 1) 60ms, padding-top 200ms cubic-bezier(0.4, 0, 0.2, 1) 60ms',
            }}
          >
            <div style={{ minHeight: 0, overflowY: toast.leaving ? 'clip' : 'visible' }}>
              <div
                className={`print-plate ${toast.leaving ? 'synapse-toast-exit' : 'synapse-toast-enter'}`}
                style={{
                  pointerEvents: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '10px 14px',
                  borderLeft: `4px solid ${accentColor}`,
                  color: 'var(--ink-primary)',
                }}
              >
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 500,
                    lineHeight: 1.4,
                    flex: 1,
                    wordBreak: 'break-word',
                  }}
                >
                  {toast.message}
                </span>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  aria-label="Dismiss notification"
                  style={{
                    color: 'var(--ink-muted)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                    width: 24,
                    height: 24,
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
});

export default function App() {
  const theme = useThemeStore((s) => s.theme);
  const currentRoute = useNavigationStore((s) => s.currentRoute);
  const backCount = useNavigationStore((s) => s.backStack.length);
  const goBack = useNavigationStore((s) => s.goBack);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const queueDrawerOpen = useNavigationStore((s) => s.queueDrawerOpen);
  const commandPaletteOpen = useNavigationStore((s) => s.commandPaletteOpen);
  const compactMode = useCompactMode((s) => s.mode);
  const isCompact = compactMode !== 'normal';
  const mainRef = useRef<HTMLElement | null>(null);
  const didMountRouteRef = useRef(false);
  const [dragOver, setDragOver] = useState(false);
  const dragPresence = usePresence(dragOver, 160);
  const [lastLibraryTab, setLastLibraryTab] = useState<LibraryTab>(
    currentRoute.view === 'library' && currentRoute.tab ? currentRoute.tab : 'albums'
  );
  const libraryScrollTopRef = useRef(0);
  const isLibraryActiveRef = useRef(currentRoute.view === 'library');
  const prevRouteViewRef = useRef<NavRoute['view']>(currentRoute.view);

  const isLibrary = currentRoute.view === 'library';
  const libraryVisited = useRef(false);
  if (isLibrary) libraryVisited.current = true;
  const stageWanted = useRef(false);
  if (fullscreenOpen) stageWanted.current = true;
  const queueWanted = useRef(false);
  if (queueDrawerOpen) queueWanted.current = true;
  const paletteWanted = useRef(false);
  if (commandPaletteOpen) paletteWanted.current = true;
  if (!isLibrary) {
    isLibraryActiveRef.current = false;
  }

  const routeKey = getRouteKey(currentRoute);

  // Warm the stage chunk once the app is idle so the first F press is instant (skipped on weak machines)
  useEffect(() => {
    if (isLowPerf()) return;
    const timer = window.setTimeout(() => void loadStage(), 4000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (currentRoute.view === 'library' && currentRoute.tab) {
      setLastLibraryTab(currentRoute.tab);
    }
  }, [currentRoute]);

  // Subtle passive cursor drift coupled directly into the WebGL2 Bayer dither backdrop
  useEffect(() => {
    if (fullscreenOpen) return;
    let lastMove = 0;
    const onPointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - lastMove < 36) return;
      lastMove = now;
      ditherField.setPointerClient(e.clientX, e.clientY, 0.24, 0.20);
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [fullscreenOpen]);

  // Brief Bayer threshold sweep on route switches (skip initial mount)
  useEffect(() => {
    if (!didMountRouteRef.current) {
      didMountRouteRef.current = true;
      return;
    }
    ditherField.triggerSweep(1);
  }, [routeKey]);

  // Hydrate settings, audio stream, library, and backend event subscriptions
  useEffect(() => {
    void usePlayerStore.getState().init();
    // A reload while the mini player / lyrics window was open would leave the
    // window small; put the normal bounds back.
    void useCompactMode.getState().recoverAfterReload();
  }, []);

  // The full shell stays mounted (hidden) during compact modes; keep its scroll spot.
  const compactScrollRef = useRef(0);
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    if (isCompact) {
      compactScrollRef.current = el.scrollTop;
    } else if (compactScrollRef.current > 0) {
      el.scrollTop = compactScrollRef.current;
      compactScrollRef.current = 0;
    }
  }, [isCompact]);

  // Global OS drag-and-drop import for local audio files & music folders
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void bridge
      .onFileDrop({
        onHover: (hovering) => {
          if (active) setDragOver(hovering);
        },
        onDrop: (paths) => {
          if (!active) return;
          setDragOver(false);
          if (!paths || paths.length === 0) return;

          const player = usePlayerStore.getState();
          void bridge
            .importLocalPaths(paths, true)
            .then(async (report) => {
              await Promise.all([
                player.refreshProviderStatus(),
                player.refreshLibrary(),
              ]);
              if (report.foldersAdded.length > 0 && report.tracksAdded > 0) {
                player.pushToast(
                  'success',
                  `Added ${report.foldersAdded.length === 1 ? 'folder' : `${report.foldersAdded.length} folders`} & scanned ${report.tracksAdded} ${report.tracksAdded === 1 ? 'track' : 'tracks'}`
                );
              } else if (report.tracksAdded > 0 || report.importedTracks.length > 0) {
                const count = report.tracksAdded || report.importedTracks.length;
                player.pushToast(
                  'success',
                  `Imported ${count} ${count === 1 ? 'track' : 'tracks'}`
                );
              } else if (report.foldersAdded.length > 0) {
                player.pushToast(
                  'info',
                  `Added ${report.foldersAdded.length === 1 ? 'folder' : `${report.foldersAdded.length} folders`} to Local Library`
                );
              } else {
                player.pushToast('warn', 'No supported audio files found in drop');
              }
            })
            .catch((err) => {
              player.pushToast(
                'error',
                `Import failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
        },
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // Ignore when file-drop hook is unavailable
      });

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  // Track Library scroll offset passively so returning to Library restores exact position at 0ms
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const onScroll = () => {
      if (isLibraryActiveRef.current) {
        libraryScrollTopRef.current = el.scrollTop;
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [theme]);

  // Restore exact Library scrollTop when returning to Library; scroll to top for other views
  useLayoutEffect(() => {
    const el = mainRef.current;
    const prevView = prevRouteViewRef.current;
    prevRouteViewRef.current = currentRoute.view;

    if (!el) {
      isLibraryActiveRef.current = currentRoute.view === 'library';
      return;
    }

    if (currentRoute.view === 'library') {
      if (prevView !== 'library') {
        el.scrollTop = libraryScrollTopRef.current;
      }
      isLibraryActiveRef.current = true;
    } else {
      isLibraryActiveRef.current = false;
      el.scrollTop = 0;
    }
  }, [currentRoute, theme]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const nav = useNavigationStore.getState();
      const player = usePlayerStore.getState();
      const currentTheme = useThemeStore.getState().theme;
      const editable = isEditableElement(e.target);
      const compact = useCompactMode.getState().mode !== 'normal';

      // Compact modes (mini player / lyrics window): Escape returns to the full
      // window; the full-shell overlays and navigation keys stay off.
      if (compact) {
        if (e.key === 'Escape') {
          e.preventDefault();
          void useCompactMode.getState().exit();
          return;
        }
        if (
          e.key === 'F11' ||
          e.altKey ||
          (hasPrimaryModifier(e) && e.key.toLowerCase() === 'k') ||
          (!editable && ['/', 'f', 'q'].includes(e.key.toLowerCase()))
        ) {
          return;
        }
      }

      // F11 always toggles true OS borderless fullscreen
      if (e.key === 'F11') {
        e.preventDefault();
        void bridge.windowToggleFullscreen();
        return;
      }

      // Ctrl+K / Cmd+K always toggles Command Palette
      if (hasPrimaryModifier(e) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        nav.toggleCommandPalette();
        return;
      }

      // macOS: Cmd+, opens Settings; Cmd+[ / Cmd+] go back / forward (Finder, Safari, Music).
      // Every other Cmd shortcut (Q, W, H, M, C, V, X, A, Z, Ctrl+Cmd+F) is left to the system menu.
      if (isMac && !compact && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === ',') {
          e.preventDefault();
          if (nav.commandPaletteOpen) nav.setCommandPalette(false);
          if (nav.fullscreenOpen) nav.setFullscreen(false);
          nav.openSettings();
          return;
        }
        if (!editable && (e.key === '[' || e.key === ']')) {
          e.preventDefault();
          if (e.key === '[') nav.goBack();
          else nav.goForward();
          return;
        }
      }

      // Escape dismisses topmost overlay (CommandPalette -> QueueDrawer -> Fullscreen)
      if (e.key === 'Escape') {
        if (nav.commandPaletteOpen) {
          e.preventDefault();
          nav.setCommandPalette(false);
          return;
        }
        if (nav.queueDrawerOpen) {
          e.preventDefault();
          nav.setQueueDrawer(false);
          return;
        }
        if (nav.fullscreenOpen) {
          e.preventDefault();
          nav.setFullscreen(false);
          return;
        }
        return;
      }

      // Never hijack typing inside inputs, textareas, selects, or open command palette
      if (editable || nav.commandPaletteOpen) {
        return;
      }

      // Alt+ArrowLeft / Alt+ArrowRight -> Browser-style Back / Forward history
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          nav.goBack();
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          nav.goForward();
          return;
        }
      }

      // Forward slash focuses the top bar Search input directly
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const searchEl = document.querySelector<HTMLInputElement>('[data-nav-id="search-input"]');
        if (searchEl) {
          searchEl.focus();
          searchEl.select();
        } else {
          nav.openSearch();
        }
        return;
      }

      // Space -> Play / Pause (never trapped by a previously clicked <button>)
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (document.activeElement instanceof HTMLButtonElement) {
          document.activeElement.blur();
        } else if (e.target instanceof HTMLButtonElement) {
          e.target.blur();
        }
        void player.togglePlayPause();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();

      if (lower === 'f') {
        e.preventDefault();
        nav.toggleFullscreen();
        return;
      }

      if (lower === 'q') {
        e.preventDefault();
        nav.toggleQueueDrawer();
        return;
      }

      if (lower === 'm') {
        e.preventDefault();
        void player.toggleMute();
        return;
      }

      if (e.key === 'ArrowUp' && !e.shiftKey) {
        e.preventDefault();
        const baseVol = player.muted ? 0 : player.volume;
        const nextVol = Math.min(1, Math.round((baseVol + 0.05) * 100) / 100);
        void player.setVolume(nextVol);
        return;
      }

      if (e.key === 'ArrowDown' && !e.shiftKey) {
        e.preventDefault();
        const baseVol = player.muted ? 0 : player.volume;
        const nextVol = Math.max(0, Math.round((baseVol - 0.05) * 100) / 100);
        void player.setVolume(nextVol);
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) {
          void player.prev();
        } else {
          void player.seek(Math.max(0, player.positionMs - 5000));
        }
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) {
          void player.next();
        } else {
          const maxMs =
            player.durationMs || player.currentTrack?.durationMs || player.positionMs + 5000;
          void player.seek(Math.min(maxMs, player.positionMs + 5000));
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const routeResetKey = routeKey;

  const renderNonLibraryView = () => {
    let viewNode: React.ReactNode;
    switch (currentRoute.view) {
      case 'discover':
        viewNode = <DiscoverView />;
        break;
      case 'search':
        viewNode = <SearchView initialQuery={currentRoute.initialQuery} />;
        break;
      case 'album':
        viewNode = <AlbumDetailView albumId={currentRoute.albumId} />;
        break;
      case 'artist':
        viewNode = <ArtistView artistId={currentRoute.artistId} />;
        break;
      case 'playlist':
        viewNode = <PlaylistDetailView playlistId={currentRoute.playlistId} />;
        break;
      case 'settings':
        viewNode = <SettingsView />;
        break;
      case 'library':
        return null;
    }

    return (
      <div key={routeKey} className="synapse-view-enter" style={{ minHeight: '100%' }}>
        {viewNode}
      </div>
    );
  };

  const renderActiveView = () => (
    <>
      {/* Animations restart when display flips back from none, so Library enters like other views */}
      <div
        aria-hidden={!isLibrary || undefined}
        className="synapse-view-enter"
        style={{ display: isLibrary ? 'block' : 'none', minHeight: '100%' }}
      >
        <ViewErrorBoundary resetKey="library-persistent">
          <Suspense fallback={null}>
            {libraryVisited.current && (
              <LibraryView
                initialTab={lastLibraryTab}
                isActive={isLibrary}
                onTabChange={setLastLibraryTab}
              />
            )}
          </Suspense>
        </ViewErrorBoundary>
      </div>
      {!isLibrary && (
        <ViewErrorBoundary resetKey={routeResetKey}>
          <Suspense fallback={null}>{renderNonLibraryView()}</Suspense>
        </ViewErrorBoundary>
      )}
    </>
  );

  const nousWin = getNousWindowTitle(currentRoute);

  return (
    <>
      {/* Live WebGL2 Pixelated Polychrome Bayer Backdrop */}
      <AmbientCanvas />

      {/* Mini player / windowed lyrics: the same window, resized */}
      {isCompact && (
        <Suspense fallback={null}>
          <CompactHost />
        </Suspense>
      )}

      {/* Full shell stays mounted while compact so views keep their state */}
      <div style={{ display: isCompact ? 'none' : 'contents' }} inert={isCompact || undefined}>
      {/* Adaptive Desktop Shell */}
      {theme === 'nous_os' ? (
        /* DIRECTION E (DEFAULT): Nous Pixel OS Spatial Multi-Window Desktop */
        <div className="synapse-shell synapse-shell--nous">
          <TitleBar />
          <div className="nous-desktop">
            <SpatialSidebar />

            <section className="nous-main-window print-plate" aria-label={nousWin.title}>
              <div className="os-titlebar os-titlebar--active">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {backCount > 0 && (
                    <button
                      type="button"
                      onClick={goBack}
                      className="os-gadget-btn"
                      title={`Back (${shortcutLabel('Alt+Left', 'Mod+[')})`}
                      aria-label="Back"
                    >
                      <ArrowLeft size={10} />
                      <span>BACK</span>
                    </button>
                  )}
                  <div className="os-title-plaque">
                    <span className="os-title-pip" />
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {nousWin.title}
                    </span>
                  </div>
                  {nousWin.subtitle && (
                    <span
                      className="font-mono"
                      style={{
                        fontSize: 10,
                        color: '#b9b5d4',
                        background: '#12121e',
                        border: '1px solid rgba(255,255,255,0.12)',
                        padding: '1px 6px',
                        height: 18,
                        display: 'inline-flex',
                        alignItems: 'center',
                        maxWidth: 320,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {nousWin.subtitle}
                    </span>
                  )}
                </div>

                <span
                  className="font-mono"
                  style={{
                    fontSize: 9.5,
                    color: '#8a85aa',
                    background: '#12121e',
                    border: '1px solid rgba(255,255,255,0.1)',
                    padding: '1px 6px',
                    height: 18,
                    display: 'inline-flex',
                    alignItems: 'center',
                  }}
                >
                  SYNAPSE OS
                </span>
              </div>

              <main ref={mainRef} className="synapse-main nous-window-body">
                {renderActiveView()}
              </main>
            </section>
          </div>
        </div>
      ) : theme === 'tdr_y2k' ? (
        /* DIRECTION B: WipEout / tDR Y2K (34px Top + 56px Left Rail + Main + 78px Deck) */
        <div className="synapse-shell synapse-shell--tdr">
          <TitleBar />
          <NavRail />

          <main ref={mainRef} className="synapse-main">
            {renderActiveView()}
          </main>

          <TransportChassis />
        </div>
      ) : (
        /* DIRECTIONS A, C, D, F: Clean Full-Width Shell (36px Top + Full Main + Bottom Deck) */
        <div className="synapse-shell synapse-shell--classic">
          <TitleBar />

          <main ref={mainRef} className="synapse-main">
            {renderActiveView()}
          </main>

          <TransportChassis />
        </div>
      )}

      {/* Overlays: lazy-mount on first open so startup never fetches unused overlay chunks */}
      <Suspense fallback={null}>
        {queueWanted.current && <QueueDrawer />}
        {paletteWanted.current && <CommandPalette />}
      </Suspense>
      <ViewErrorBoundary resetKey="fullscreen-stage">
        <Suspense fallback={null}>{stageWanted.current && <FullscreenStage />}</Suspense>
      </ViewErrorBoundary>
      <SeekHoverBubble />
      </div>

      {/* Global Drag-and-Drop Overlay */}
      {dragPresence.mounted && (
        <div
          aria-live="assertive"
          className={dragPresence.closing ? 'synapse-fade-out' : 'synapse-fade-in'}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 999,
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 28,
            background: 'color-mix(in srgb, var(--bg-void) 76%, transparent)',
            backdropFilter: 'blur(6px)',
            WebkitBackdropFilter: 'blur(6px)',
          }}
        >
          <div
            className="print-plate print-plate--offset"
            style={{
              width: '100%',
              maxWidth: 520,
              padding: '32px 36px',
              border: '2px solid var(--accent-primary)',
              background: 'var(--bg-elevated)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              gap: 12,
            }}
          >
            <div
              style={{
                width: 48,
                height: 48,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px solid var(--accent-primary)',
                background: 'var(--bg-surface)',
                color: 'var(--accent-primary)',
              }}
            >
              <FileAudio size={24} />
            </div>
            <div
              className="font-display"
              style={{
                fontSize: 22,
                fontWeight: 800,
                color: 'var(--ink-primary)',
                lineHeight: 1.15,
              }}
            >
              Drop audio files or music folders
            </div>
            <div
              className="font-mono"
              style={{
                fontSize: 11.5,
                color: 'var(--ink-secondary)',
                lineHeight: 1.5,
              }}
            >
              FLAC · MP3 · WAV · OGG · M4A · AAC — folders scan to Library, files play right away
            </div>
          </div>
        </div>
      )}

      {/* Toast Notifications */}
      <ToastHost isCompact={isCompact} />

      {/* Tactile Paper Grain & Vivid Print Weave Overlays (skipped during fullscreen where GLSL opticalPrint renders grain/scanlines directly) */}
      {!isCompact && !fullscreenOpen && <div className="synapse-grain-overlay" aria-hidden="true" />}
      {!isCompact && !fullscreenOpen && <div className="synapse-scanlines" aria-hidden="true" />}
    </>
  );
}
