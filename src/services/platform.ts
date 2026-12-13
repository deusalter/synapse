import { convertFileSrc } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

// One place that knows which OS the webview runs on. Everything platform-specific
// (window chrome, shortcut modifiers and labels, wording) reads `isMac` from here,
// and CSS branches on `html[data-platform='macos' | 'windows']`.
//
// Tauri renders with WKWebView on macOS (UA contains "Macintosh") and WebView2 on
// Windows; `navigator.platform` is "MacIntel" on every Mac, Apple silicon included.

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/.test(ua)) return false;
  const platform = navigator.platform || '';
  return /^Mac/i.test(platform) || /Macintosh|Mac OS X/.test(ua);
}

export const isMac: boolean = detectMac();
export const platformName: 'macos' | 'windows' = isMac ? 'macos' : 'windows';

/** Name of the OS file manager, for "Show in …" wording. */
export const fileManagerName = isMac ? 'Finder' : 'Explorer';

/**
 * The primary command modifier: Cmd on macOS (Ctrl there is a text-editing
 * modifier, e.g. Ctrl+K kills a line), Ctrl or Meta on Windows as before.
 */
export function hasPrimaryModifier(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
}

const MAC_MODIFIER_GLYPHS: Record<string, string> = {
  ctrl: '⌃',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  mod: '⌘',
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
  cmdorctrl: '⌘',
  commandorcontrol: '⌘',
};
const MAC_MODIFIER_ORDER = ['⌃', '⌥', '⇧', '⌘'];
const MAC_KEY_GLYPHS: Record<string, string> = {
  left: '←',
  arrowleft: '←',
  right: '→',
  arrowright: '→',
  up: '↑',
  arrowup: '↑',
  down: '↓',
  arrowdown: '↓',
  enter: '↩',
  return: '↩',
  escape: 'Esc',
  esc: 'Esc',
  backspace: '⌫',
  delete: '⌦',
  tab: '⇥',
  space: 'Space',
};

/**
 * Mac-style label for a shortcut written as `+`-separated tokens, e.g.
 * `'Mod+K'` → `⌘K`, `'Alt+Left'` → `⌥←`, `'CmdOrCtrl+Shift+P'` → `⇧⌘P`.
 */
export function formatMacShortcut(spec: string): string {
  const mods: string[] = [];
  const keys: string[] = [];
  for (const raw of spec.split('+').map((t) => t.trim()).filter(Boolean)) {
    const lower = raw.toLowerCase();
    const mod = MAC_MODIFIER_GLYPHS[lower];
    if (mod) {
      if (!mods.includes(mod)) mods.push(mod);
    } else {
      keys.push(MAC_KEY_GLYPHS[lower] ?? (raw.length === 1 ? raw.toUpperCase() : raw));
    }
  }
  mods.sort((a, b) => MAC_MODIFIER_ORDER.indexOf(a) - MAC_MODIFIER_ORDER.indexOf(b));
  return mods.join('') + keys.join('');
}

/**
 * Shortcut label for the current platform. Windows keeps its existing label text
 * verbatim; macOS gets the glyph form of `macSpec`.
 */
export function shortcutLabel(windowsLabel: string, macSpec: string): string {
  return isMac ? formatMacShortcut(macSpec) : windowsLabel;
}

/* ------------------------------------------------------------ custom protocols */

let synapseBase: string | null = null;

/**
 * Base URL of the app's `synapse` custom protocol, from Tauri itself:
 * `http://synapse.localhost/` on Windows (WebView2), `synapse://localhost/` on
 * macOS (WKWebView). Outside Tauri (browser preview) the Windows form is kept.
 */
export function synapseProtocolBase(): string {
  if (synapseBase) return synapseBase;
  let base = 'http://synapse.localhost/';
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    try {
      base = convertFileSrc('', 'synapse');
    } catch {
      // keep the default
    }
  }
  synapseBase = base.endsWith('/') ? base : `${base}/`;
  return synapseBase;
}

/** `synapse` protocol URL for a path such as `art/proxy`, in the current platform's form. */
export function synapseUrl(path: string): string {
  return synapseProtocolBase() + path.replace(/^\/+/, '');
}

/** True for URLs served by the app's own `synapse` protocol handler. */
export function isSynapseProtocolUrl(url: string): boolean {
  // macOS also gets the canonical `synapse://art/...` form straight from the backend.
  return url.startsWith(synapseProtocolBase()) || (isMac && url.startsWith('synapse://'));
}

/* ---------------------------------------------------------------- window state */

let windowFullscreen = false;
const fullscreenListeners = new Set<(fullscreen: boolean) => void>();

/** Last known OS-fullscreen state of the window (macOS only; always false elsewhere). */
export function isWindowFullscreen(): boolean {
  return windowFullscreen;
}

/** Subscribes to OS fullscreen changes, including the green button and Ctrl+Cmd+F (macOS only). */
export function onWindowFullscreenChange(fn: (fullscreen: boolean) => void): () => void {
  fullscreenListeners.add(fn);
  return () => fullscreenListeners.delete(fn);
}

function setWindowFullscreen(next: boolean): void {
  if (next === windowFullscreen) return;
  windowFullscreen = next;
  if (next) document.documentElement.dataset.windowFullscreen = 'true';
  else delete document.documentElement.dataset.windowFullscreen;
  fullscreenListeners.forEach((fn) => fn(next));
}

/**
 * macOS native fullscreen animates into its own Space and can be entered or left
 * without the app asking (green button, View menu, Ctrl+Cmd+F, Mission Control).
 * The window reports the new state only once the animation finishes, so the state
 * is re-read on every resize and again after the animation has had time to land.
 */
function startMacFullscreenSync(): void {
  if (!('__TAURI_INTERNALS__' in window)) return;
  let win: ReturnType<typeof getCurrentWindow>;
  try {
    win = getCurrentWindow();
  } catch {
    return;
  }
  const read = () => {
    void win
      .isFullscreen()
      .then(setWindowFullscreen)
      .catch(() => {});
  };
  let lateTimers: number[] = [];
  const onResize = () => {
    read();
    lateTimers.forEach((t) => window.clearTimeout(t));
    lateTimers = [350, 900, 1600].map((ms) => window.setTimeout(read, ms));
  };
  read();
  window.addEventListener('resize', onResize);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
}

/**
 * Called once before React mounts. Tags <html> with the platform and, on macOS,
 * installs the few document-level behaviours a native Mac app is expected to have.
 */
export function startPlatform(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.platform = platformName;
  if (!isMac) return;

  // Trackpad pinch arrives as WebKit gesture events; never let it zoom the UI.
  const stopGesture = (e: Event) => e.preventDefault();
  document.addEventListener('gesturestart', stopGesture);
  document.addEventListener('gesturechange', stopGesture);

  // WKWebView's own context menu offers Reload / Open Image in New Window, which
  // would navigate the app away. Keep it only where it is useful: text fields and
  // selected text (Copy / Look Up / Services). Dev builds keep it for Inspect Element.
  const devBuild = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  document.addEventListener('contextmenu', (e) => {
    if (devBuild || isEditableTarget(e.target)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    e.preventDefault();
  });

  startMacFullscreenSync();
}
