import { cursorPosition, getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window';
import { isTauriRuntime } from './bridge';
import { withWindowVeil } from './windowVeil';
import { isMac } from './platform';

// Window dragging for the frameless window.
//
// A press only becomes a drag once the pointer travels a few pixels, so clicks
// and double-clicks on drag surfaces keep working. When the window is in OS
// fullscreen or maximized, a drag first restores it and places it under the
// cursor at the same relative x, the way Windows restores a maximized window
// dragged by its title bar, then hands the move to the OS.

const DRAG_THRESHOLD_PX = 4;
const INTERACTIVE_SELECTOR =
  'button, input, textarea, select, form, a, [role="slider"], [role="button"], [contenteditable="true"], [data-no-drag="true"]';

export function isWindowDragTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return !el.closest(INTERACTIVE_SELECTOR);
}

interface PressPoint {
  button: number;
  clientX: number;
  clientY: number;
}

let activeCleanup: (() => void) | null = null;

export function beginWindowDrag(e: PressPoint): void {
  if (e.button !== 0 || !isTauriRuntime()) return;
  activeCleanup?.();

  const startX = e.clientX;
  const startY = e.clientY;
  const viewportW = Math.max(1, window.innerWidth);

  const onMove = (ev: MouseEvent) => {
    if ((ev.buttons & 1) === 0) {
      cleanup();
      return;
    }
    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
    cleanup();
    void startDrag(startX / viewportW, startY);
  };
  const cleanup = () => {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mouseup', cleanup, true);
    window.removeEventListener('blur', cleanup);
    if (activeCleanup === cleanup) activeCleanup = null;
  };

  activeCleanup = cleanup;
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('mouseup', cleanup, true);
  window.addEventListener('blur', cleanup);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function startDrag(ratioX: number, grabY: number): Promise<void> {
  const win = getCurrentWindow();
  if (isMac) {
    // A Mac window in native fullscreen lives in its own Space and cannot be
    // dragged out; a zoomed window just moves. Hand the move straight to AppKit.
    try {
      if (await win.isFullscreen().catch(() => false)) return;
      await win.startDragging();
    } catch (err) {
      console.warn('[windowDrag] drag failed', err);
    }
    return;
  }
  try {
    const [fullscreen, maximized] = await Promise.all([
      win.isFullscreen().catch(() => false),
      win.isMaximized().catch(() => false),
    ]);

    if (fullscreen || maximized) {
      const before = await win.outerSize();
      if (fullscreen) await win.setFullscreen(false);
      if (maximized || (await win.isMaximized().catch(() => false))) await win.unmaximize();

      // Wait for the restored size to land (a few frames at most).
      let size = await win.outerSize();
      for (let i = 0; i < 8 && size.width === before.width && size.height === before.height; i += 1) {
        await nextFrame();
        size = await win.outerSize();
      }

      const [cursor, scale] = await Promise.all([cursorPosition(), win.scaleFactor()]);
      // Keep the grab point on the top strip of the restored window.
      const offsetY = Math.min(Math.max(grabY, 8), 22) * scale;
      const x = Math.round(cursor.x - ratioX * size.width);
      const y = Math.round(cursor.y - offsetY);
      await win.setPosition(new PhysicalPosition(x, y));
    }

    await win.startDragging();
  } catch (err) {
    console.warn('[windowDrag] drag failed', err);
  }
}

// Double-click on a drag surface: leave OS fullscreen if in it, else toggle maximize.
// macOS: the title bar double-click zooms (the system default action); in native
// fullscreen it does nothing, as on any Mac title bar.
export async function toggleWindowZoom(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const win = getCurrentWindow();
  if (isMac) {
    if (await win.isFullscreen().catch(() => false)) return false;
    await win.toggleMaximize();
    return win.isMaximized();
  }
  if (await win.isFullscreen().catch(() => false)) {
    await withWindowVeil(() => win.setFullscreen(false));
    return false;
  }
  await withWindowVeil(() => win.toggleMaximize());
  return win.isMaximized();
}
