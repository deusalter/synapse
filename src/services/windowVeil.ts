import { isMac } from './platform';

// Masks OS window state changes (fullscreen on/off, maximize/restore).
//
// Those changes resize the window in one jump and the page reflows mid-frame,
// which reads as a hard cut. Instead, a full-window veil fades in, the change
// runs underneath it, and once the new size has settled the veil fades out.

const FADE_IN_MS = 110;
const FADE_OUT_MS = 260;
const SETTLE_TIMEOUT_MS = 450;

let veilEl: HTMLDivElement | null = null;
let chain: Promise<unknown> = Promise.resolve();

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function veilColor(): string {
  // Match whatever is on screen: the visualizer stage when it is open, else the page.
  const stage = document.querySelector<HTMLElement>('.synapse-fullscreen-stage');
  const source = stage ?? document.body;
  const bg = getComputedStyle(source).backgroundColor;
  if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return '#0A0914';
  return bg;
}

function ensureVeil(): HTMLDivElement {
  if (veilEl && veilEl.isConnected) return veilEl;
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  Object.assign(el.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483000',
    pointerEvents: 'none',
    opacity: '0',
    willChange: 'opacity',
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(el);
  veilEl = el;
  return el;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function waitForResize(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener('resize', onResize);
      clearTimeout(timer);
      resolve();
    };
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      // Resize can fire more than once while the OS settles; wait for a quiet gap.
      if (settle) clearTimeout(settle);
      settle = setTimeout(finish, 60);
    };
    const timer = setTimeout(finish, timeoutMs);
    window.addEventListener('resize', onResize);
  });
}

export function withWindowVeil<T>(change: () => Promise<T>): Promise<T> {
  // macOS animates zoom and fullscreen itself (fullscreen snapshots the window
  // into its own Space), so an opaque veil would only show up in that animation.
  if (typeof document === 'undefined' || prefersReducedMotion() || isMac) return change();

  const run = async (): Promise<T> => {
    const el = ensureVeil();
    el.style.background = veilColor();
    el.style.transition = `opacity ${FADE_IN_MS}ms cubic-bezier(0.4, 0, 1, 1)`;
    el.style.opacity = '1';
    await wait(FADE_IN_MS);

    const resized = waitForResize(SETTLE_TIMEOUT_MS);
    let result: T;
    try {
      result = await change();
      await resized;
      // Give layout and the visualizer canvas two frames at the new size.
      await nextFrame();
      await nextFrame();
    } finally {
      el.style.transition = `opacity ${FADE_OUT_MS}ms cubic-bezier(0.16, 1, 0.3, 1)`;
      el.style.opacity = '0';
    }
    return result;
  };

  const next = chain.then(run, run);
  chain = next.catch(() => undefined);
  return next;
}
