import { create } from 'zustand';
import {
  currentMonitor,
  getCurrentWindow,
  LogicalPosition,
  LogicalSize,
  PhysicalPosition,
  PhysicalSize,
} from '@tauri-apps/api/window';
import { isTauriRuntime } from '../../services/bridge';
import { isMac } from '../../services/platform';
import {
  layoutForSize,
  MIN_SIZE,
  NORMAL_MIN_SIZE,
  parseRect,
  presetFor,
  resolveCompactRect,
  type CompactMode,
  type MiniLayout,
  type Rect,
} from './compactGeometry';

// Compact window modes. The app keeps its one window: entering a mode records the
// normal bounds (physical px, plus maximized / fullscreen), then resizes the same
// window in place, so the webview, the stores and playback never restart. Leaving
// puts every one of those back. The shell stays mounted underneath (hidden), so
// the page you were on is still there when you return.

type ViewMode = 'normal' | CompactMode;

interface NormalSnapshot {
  x: number;
  y: number;
  w: number;
  h: number;
  maximized: boolean;
  fullscreen: boolean;
}

interface Prefs {
  layout: MiniLayout;
  pinned: boolean;
  borderless: boolean;
  lyricsPinned: boolean;
}

const PREFS_KEY = 'synapse_compact_prefs';
const RECT_KEY = (mode: CompactMode) => `synapse_compact_rect:${mode}`;
/** Session-scoped so a webview reload mid-mode can still put the window back. */
const SNAPSHOT_KEY = 'synapse_compact_normal_bounds';

const DEFAULT_PREFS: Prefs = { layout: 'horizontal', pinned: true, borderless: false, lyricsPinned: false };

function readPrefs(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<Prefs> | null;
    if (!raw) return DEFAULT_PREFS;
    return {
      layout: raw.layout === 'square' ? 'square' : 'horizontal',
      pinned: raw.pinned !== false,
      borderless: raw.borderless === true,
      lyricsPinned: raw.lyricsPinned === true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function writePrefs(p: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // storage full / disabled
  }
}

function readRect(mode: CompactMode): Rect | null {
  try {
    return parseRect(JSON.parse(localStorage.getItem(RECT_KEY(mode)) ?? 'null'));
  } catch {
    return null;
  }
}

function writeRect(mode: CompactMode, rect: Rect): void {
  try {
    localStorage.setItem(RECT_KEY(mode), JSON.stringify(rect));
  } catch {
    // ignore
  }
}

function readSnapshot(): NormalSnapshot | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) ?? 'null') as NormalSnapshot | null;
    const rect = parseRect(raw);
    if (!raw || !rect) return null;
    return { ...rect, maximized: Boolean(raw.maximized), fullscreen: Boolean(raw.fullscreen) };
  } catch {
    return null;
  }
}

function writeSnapshot(s: NormalSnapshot | null): void {
  try {
    if (s) sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    // ignore
  }
}

async function workArea(): Promise<{ area: Rect; scale: number } | null> {
  try {
    const mon = await currentMonitor();
    if (!mon) return null;
    const scale = mon.scaleFactor || 1;
    const wa = mon.workArea ?? { position: mon.position, size: mon.size };
    return {
      scale,
      area: {
        x: wa.position.x / scale,
        y: wa.position.y / scale,
        w: wa.size.width / scale,
        h: wa.size.height / scale,
      },
    };
  } catch {
    return null;
  }
}

/** Current window rect in logical px (what we remember per mode). */
async function currentLogicalRect(): Promise<Rect | null> {
  if (!isTauriRuntime()) return null;
  try {
    const win = getCurrentWindow();
    const [pos, size, scale] = await Promise.all([win.outerPosition(), win.innerSize(), win.scaleFactor()]);
    return { x: pos.x / scale, y: pos.y / scale, w: size.width / scale, h: size.height / scale };
  } catch {
    return null;
  }
}

/**
 * macOS: the main window has native decorations with an overlay title bar, so the
 * traffic lights would float over the mini player. Compact modes drop the frame
 * (borderless, still resizable and shadowed) and leaving them puts the overlay
 * title bar back: re-enabling decorations restores a plain titled window, and the
 * overlay style re-adds the transparent bar and full-size content view.
 * Needs core:window:allow-set-decorations (+ allow-set-title-bar-style); without
 * them the calls fail quietly and the traffic lights simply stay visible.
 */
async function setMacFrame(framed: boolean): Promise<void> {
  if (!isMac) return;
  const win = getCurrentWindow();
  await win.setDecorations(framed).catch(() => {});
  if (framed) await win.setTitleBarStyle('overlay').catch(() => {});
}

/**
 * macOS animates leaving fullscreen (and un-zooming) for up to about a second and
 * reports the old size meanwhile; wait for the new size to land before reading it.
 */
async function settleMacWindow(before: { width: number; height: number }): Promise<void> {
  if (!isMac) return;
  const win = getCurrentWindow();
  let last = before;
  let stable = 0;
  for (let i = 0; i < 30; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const size = await win.innerSize().catch(() => last);
    const changed = size.width !== before.width || size.height !== before.height;
    if (size.width === last.width && size.height === last.height) {
      if (changed && ++stable >= 2) return;
    } else {
      stable = 0;
    }
    last = size;
  }
}

async function applyCompactGeometry(mode: CompactMode, layout: MiniLayout, prefs: Prefs, useRemembered: boolean) {
  const win = getCurrentWindow();
  await setMacFrame(false);
  const screen = await workArea();
  const rect = resolveCompactRect(mode, layout, useRemembered ? readRect(mode) : null, screen?.area ?? null);
  const min = MIN_SIZE[mode];
  await win.setMinSize(new LogicalSize(min.w, min.h));
  await win.setSize(new LogicalSize(rect.w, rect.h));
  await win.setPosition(new LogicalPosition(rect.x, rect.y));
  await win.setAlwaysOnTop(mode === 'mini' ? prefs.pinned : prefs.lyricsPinned);
  await win.setShadow(!(mode === 'mini' && prefs.borderless)).catch(() => {});
}

interface CompactState extends Prefs {
  mode: ViewMode;
  busy: boolean;
  enter: (mode: CompactMode) => Promise<void>;
  exit: () => Promise<void>;
  toggle: (mode: CompactMode) => Promise<void>;
  setLayout: (layout: MiniLayout) => Promise<void>;
  /** Layout follows the window shape as the user drags its edges. */
  syncLayoutToSize: (w: number, h: number) => void;
  togglePinned: () => Promise<void>;
  toggleBorderless: () => Promise<void>;
  /** Restores the normal window if a reload left it compact. */
  recoverAfterReload: () => Promise<void>;
}

let snapshot: NormalSnapshot | null = null;
let queue: Promise<unknown> = Promise.resolve();
/** Serializes window operations so rapid clicks never interleave resizes. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

export const useCompactMode = create<CompactState>((set, get) => {
  const prefs = readPrefs();
  const savePrefs = () => {
    const s = get();
    writePrefs({ layout: s.layout, pinned: s.pinned, borderless: s.borderless, lyricsPinned: s.lyricsPinned });
  };
  const rememberCurrent = async () => {
    const mode = get().mode;
    if (mode === 'normal') return;
    const rect = await currentLogicalRect();
    if (rect) writeRect(mode, rect);
  };

  return {
    ...prefs,
    mode: 'normal',
    busy: false,

    enter: (mode) =>
      serial(async () => {
        const prev = get().mode;
        if (prev === mode) return;
        set({ busy: true });
        try {
          if (isTauriRuntime()) {
            const win = getCurrentWindow();
            if (prev === 'normal') {
              const [pos, size, maximized, fullscreen] = await Promise.all([
                win.outerPosition(),
                win.innerSize(),
                win.isMaximized().catch(() => false),
                win.isFullscreen().catch(() => false),
              ]);
              if (fullscreen) await win.setFullscreen(false);
              if (maximized) await win.unmaximize();
              if (fullscreen || maximized) await settleMacWindow(size);
              // Fullscreen/maximized report the screen-filling size; the restore
              // bounds are re-read once the window has dropped back to normal.
              const [pos2, size2] =
                fullscreen || maximized ? await Promise.all([win.outerPosition(), win.innerSize()]) : [pos, size];
              snapshot = { x: pos2.x, y: pos2.y, w: size2.width, h: size2.height, maximized, fullscreen };
              writeSnapshot(snapshot);
            } else {
              await rememberCurrent();
            }
            // Flip the UI first so the shell is not squeezed into the small window.
            set({ mode });
            await applyCompactGeometry(mode, get().layout, get(), true);
          } else {
            set({ mode });
          }
        } catch (err) {
          console.warn('[SYNAPSE compact] enter failed', err);
        } finally {
          set({ busy: false });
        }
      }),

    exit: () =>
      serial(async () => {
        if (get().mode === 'normal') return;
        set({ busy: true });
        try {
          if (isTauriRuntime()) {
            await rememberCurrent();
            await restoreNormalWindow(snapshot ?? readSnapshot());
          }
        } catch (err) {
          console.warn('[SYNAPSE compact] exit failed', err);
        } finally {
          snapshot = null;
          writeSnapshot(null);
          set({ mode: 'normal', busy: false });
        }
      }),

    toggle: (mode) => (get().mode === mode ? get().exit() : get().enter(mode)),

    setLayout: (layout) =>
      serial(async () => {
        if (get().layout === layout) return;
        set({ layout });
        savePrefs();
        if (get().mode !== 'mini' || !isTauriRuntime()) return;
        // Keep the window's top-left; swap to the other preset size.
        const cur = await currentLogicalRect();
        const screen = await workArea();
        const preset = presetFor('mini', layout);
        const rect = resolveCompactRect(
          'mini',
          layout,
          cur ? { x: cur.x, y: cur.y, w: preset.w, h: preset.h } : null,
          screen?.area ?? null
        );
        const win = getCurrentWindow();
        await win.setSize(new LogicalSize(rect.w, rect.h));
        await win.setPosition(new LogicalPosition(rect.x, rect.y));
      }),

    syncLayoutToSize: (w, h) => {
      if (get().mode !== 'mini' || get().busy) return;
      const layout = layoutForSize(w, h);
      if (layout !== get().layout) {
        set({ layout });
        savePrefs();
      }
    },

    togglePinned: () =>
      serial(async () => {
        const mode = get().mode;
        if (mode === 'lyrics') set({ lyricsPinned: !get().lyricsPinned });
        else set({ pinned: !get().pinned });
        savePrefs();
        if (mode !== 'normal' && isTauriRuntime()) {
          await getCurrentWindow()
            .setAlwaysOnTop(mode === 'mini' ? get().pinned : get().lyricsPinned)
            .catch(() => {});
        }
      }),

    toggleBorderless: () =>
      serial(async () => {
        set({ borderless: !get().borderless });
        savePrefs();
        if (get().mode === 'mini' && isTauriRuntime()) {
          await getCurrentWindow().setShadow(!get().borderless).catch(() => {});
        }
      }),

    recoverAfterReload: () =>
      serial(async () => {
        const saved = readSnapshot();
        if (!saved || get().mode !== 'normal' || !isTauriRuntime()) return;
        try {
          await restoreNormalWindow(saved);
        } finally {
          writeSnapshot(null);
        }
      }),
  };
});

async function restoreNormalWindow(s: NormalSnapshot | null): Promise<void> {
  const win = getCurrentWindow();
  await win.setAlwaysOnTop(false).catch(() => {});
  await win.setShadow(true).catch(() => {});
  await setMacFrame(true);
  await win.setMinSize(new LogicalSize(NORMAL_MIN_SIZE.w, NORMAL_MIN_SIZE.h));
  if (s) {
    await win.setSize(new PhysicalSize(s.w, s.h));
    await win.setPosition(new PhysicalPosition(s.x, s.y));
    if (s.maximized) await win.maximize();
    if (s.fullscreen) await win.setFullscreen(true);
  } else {
    await win.setSize(new LogicalSize(1440, 900));
    await win.center().catch(() => {});
  }
}
