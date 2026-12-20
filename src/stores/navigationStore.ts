import { create } from 'zustand';
import type { NavRoute } from '../types/synapse';

export interface BreadcrumbStop {
  id: string;
  label: string;
  kind: NavRoute['view'];
  route: NavRoute;
  visitedAt: number;
}

const MAX_BREADCRUMBS = 6;
const MAX_HISTORY_STACK = 60;

function routeKey(route: NavRoute): string {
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

function defaultLabelForRoute(route: NavRoute): string {
  switch (route.view) {
    case 'discover':
      return 'INDEX // DISCOVER';
    case 'search':
      return route.initialQuery ? `QUERY: ${route.initialQuery}` : 'SEARCH';
    case 'album':
      return route.title?.trim() || 'ALBUM';
    case 'artist':
      return route.name?.trim() || 'ARTIST';
    case 'library':
      return `VAULT // ${(route.tab ?? 'albums').toUpperCase()}`;
    case 'playlist':
      return route.name?.trim() || 'PLAYLIST';
    case 'settings':
      return 'SYSTEM // CONFIG';
  }
}

function pushBreadcrumb(
  breadcrumbs: BreadcrumbStop[],
  route: NavRoute,
  explicitLabel?: string
): BreadcrumbStop[] {
  const id = routeKey(route);
  const label = explicitLabel?.trim() || defaultLabelForRoute(route);
  // Deduplicate existing entry for same route so rabbit-hole trail stays crisp
  const filtered = breadcrumbs.filter((b) => b.id !== id);
  const next: BreadcrumbStop = {
    id,
    label,
    kind: route.view,
    route,
    visitedAt: Date.now(),
  };
  return [...filtered, next].slice(-MAX_BREADCRUMBS);
}

export interface NavigationStoreState {
  currentRoute: NavRoute;
  backStack: NavRoute[];
  forwardStack: NavRoute[];
  breadcrumbs: BreadcrumbStop[];
  commandPaletteOpen: boolean;
  queueDrawerOpen: boolean;
  fullscreenOpen: boolean;
  portraitCompanion: boolean;

  navigate: (route: NavRoute, label?: string) => void;
  goBack: () => void;
  goForward: () => void;
  openDiscover: () => void;
  openAlbum: (albumId: string, title?: string) => void;
  openArtist: (artistId: string, name?: string) => void;
  openSearch: (query?: string) => void;
  openLibrary: (tab?: 'albums' | 'tracks' | 'playlists' | 'local' | 'history') => void;
  openPlaylist: (playlistId: string, name?: string) => void;
  openSettings: () => void;
  jumpToBreadcrumb: (index: number) => void;
  clearBreadcrumbs: () => void;

  toggleFullscreen: (force?: boolean) => void;
  setFullscreen: (open: boolean) => void;
  setPortraitCompanion: (open: boolean) => void;
  openPortraitCompanion: () => void;
  toggleQueueDrawer: (force?: boolean) => void;
  setQueueDrawer: (open: boolean) => void;
  toggleCommandPalette: (force?: boolean) => void;
  setCommandPalette: (open: boolean) => void;
}

const initialRoute: NavRoute = { view: 'library' };

export const useNavigationStore = create<NavigationStoreState>((set, get) => ({
  currentRoute: initialRoute,
  backStack: [],
  forwardStack: [],
  breadcrumbs: [
    {
      id: routeKey(initialRoute),
      label: defaultLabelForRoute(initialRoute),
      kind: 'library',
      route: initialRoute,
      visitedAt: Date.now(),
    },
  ],
  commandPaletteOpen: false,
  queueDrawerOpen: false,
  fullscreenOpen: false,
  portraitCompanion: false,

  navigate: (route, label) => {
    const state = get();
    const sameRoute = routeKey(state.currentRoute) === routeKey(route);

    if (sameRoute) {
      // Update route metadata (e.g. resolved album title) and breadcrumb label cleanly
      set({
        currentRoute: route,
        breadcrumbs: pushBreadcrumb(state.breadcrumbs, route, label),
        commandPaletteOpen: false,
      });
      return;
    }

    const nextBack = [...state.backStack, state.currentRoute].slice(-MAX_HISTORY_STACK);
    set({
      currentRoute: route,
      backStack: nextBack,
      forwardStack: [],
      breadcrumbs: pushBreadcrumb(state.breadcrumbs, route, label),
      commandPaletteOpen: false,
    });
  },

  goBack: () => {
    const state = get();
    if (state.backStack.length === 0) return;
    const prev = state.backStack[state.backStack.length - 1];
    const nextBack = state.backStack.slice(0, -1);
    const nextForward = [...state.forwardStack, state.currentRoute].slice(-MAX_HISTORY_STACK);
    set({
      currentRoute: prev,
      backStack: nextBack,
      forwardStack: nextForward,
      breadcrumbs: pushBreadcrumb(state.breadcrumbs, prev),
    });
  },

  goForward: () => {
    const state = get();
    if (state.forwardStack.length === 0) return;
    const next = state.forwardStack[state.forwardStack.length - 1];
    const nextForward = state.forwardStack.slice(0, -1);
    const nextBack = [...state.backStack, state.currentRoute].slice(-MAX_HISTORY_STACK);
    set({
      currentRoute: next,
      backStack: nextBack,
      forwardStack: nextForward,
      breadcrumbs: pushBreadcrumb(state.breadcrumbs, next),
    });
  },

  openDiscover: () => {
    get().navigate({ view: 'discover' }, 'INDEX // DISCOVER');
  },

  openAlbum: (albumId, title) => {
    get().navigate({ view: 'album', albumId, title }, title);
  },

  openArtist: (artistId, name) => {
    get().navigate({ view: 'artist', artistId, name }, name);
  },

  openSearch: (query) => {
    get().navigate(
      { view: 'search', initialQuery: query },
      query ? `QUERY: ${query}` : 'SEARCH'
    );
  },

  openLibrary: (tab) => {
    get().navigate({ view: 'library', tab });
  },

  openPlaylist: (playlistId, name) => {
    get().navigate({ view: 'playlist', playlistId, name }, name);
  },

  openSettings: () => {
    get().navigate({ view: 'settings' }, 'SYSTEM // CONFIG');
  },

  jumpToBreadcrumb: (index) => {
    const crumbs = get().breadcrumbs;
    if (index < 0 || index >= crumbs.length) return;
    const target = crumbs[index];
    get().navigate(target.route, target.label);
  },

  clearBreadcrumbs: () => {
    const current = get().currentRoute;
    set({
      breadcrumbs: [
        {
          id: routeKey(current),
          label: defaultLabelForRoute(current),
          kind: current.view,
          route: current,
          visitedAt: Date.now(),
        },
      ],
    });
  },

  toggleFullscreen: (force) => {
    set((s) => {
      const next = typeof force === 'boolean' ? force : !s.fullscreenOpen;
      return {
        fullscreenOpen: next,
        portraitCompanion: next ? s.portraitCompanion : false,
      };
    });
  },

  setFullscreen: (open) => {
    set((s) => ({
      fullscreenOpen: open,
      portraitCompanion: open ? s.portraitCompanion : false,
    }));
  },

  setPortraitCompanion: (open) => {
    set((s) => ({
      portraitCompanion: open,
      queueDrawerOpen: open ? false : s.queueDrawerOpen,
    }));
  },

  openPortraitCompanion: () => {
    set({ fullscreenOpen: true, portraitCompanion: true, queueDrawerOpen: false });
  },

  toggleQueueDrawer: (force) => {
    set((s) => ({
      queueDrawerOpen: typeof force === 'boolean' ? force : !s.queueDrawerOpen,
    }));
  },

  setQueueDrawer: (open) => {
    set({ queueDrawerOpen: open });
  },

  toggleCommandPalette: (force) => {
    set((s) => ({
      commandPaletteOpen: typeof force === 'boolean' ? force : !s.commandPaletteOpen,
    }));
  },

  setCommandPalette: (open) => {
    set({ commandPaletteOpen: open });
  },
}));
