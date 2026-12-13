// Pure geometry and lyric helpers for the compact window modes (mini player and
// windowed lyrics). No Tauri or DOM imports, so `node --test` can load this file
// directly (tests/unit/compactGeometry.test.mjs).

export type CompactMode = 'mini' | 'lyrics';
export type MiniLayout = 'horizontal' | 'square';

export interface Size {
  w: number;
  h: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Logical-pixel window sizes each mode opens at. */
export const PRESET_SIZE: Record<'horizontal' | 'square' | 'lyrics', Size> = {
  horizontal: { w: 440, h: 136 },
  square: { w: 320, h: 320 },
  lyrics: { w: 440, h: 680 },
};

/** Smallest the user may resize each mode to (logical px). */
export const MIN_SIZE: Record<CompactMode, Size> = {
  mini: { w: 260, h: 96 },
  lyrics: { w: 320, h: 360 },
};

/** The normal app window's minimum, restored on exit (matches tauri.conf.json). */
export const NORMAL_MIN_SIZE: Size = { w: 1024, h: 680 };

/** Wide windows get the strip layout; anything closer to square gets the tile. */
export function layoutForSize(w: number, h: number): MiniLayout {
  if (!(w > 0) || !(h > 0)) return 'horizontal';
  return w / h >= 1.45 ? 'horizontal' : 'square';
}

export function presetFor(mode: CompactMode, layout: MiniLayout): Size {
  return mode === 'lyrics' ? PRESET_SIZE.lyrics : PRESET_SIZE[layout];
}

/** Keeps a window rect inside a work area, shrinking it only if it cannot fit. */
export function clampRectToArea(rect: Rect, area: Rect): Rect {
  const w = Math.min(rect.w, area.w);
  const h = Math.min(rect.h, area.h);
  const x = Math.min(Math.max(rect.x, area.x), area.x + area.w - w);
  const y = Math.min(Math.max(rect.y, area.y), area.y + area.h - h);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** Where a compact window opens when it has no remembered spot. */
export function defaultPlacement(mode: CompactMode, size: Size, area: Rect, margin = 24): Rect {
  const x = area.x + area.w - size.w - margin;
  const y =
    mode === 'lyrics'
      ? area.y + Math.round((area.h - size.h) / 2)
      : area.y + area.h - size.h - margin;
  return clampRectToArea({ x, y, w: size.w, h: size.h }, area);
}

/** A remembered rect is reused only if most of it still lands on the current screen. */
export function isMostlyVisible(rect: Rect, area: Rect, minFraction = 0.6): boolean {
  const ix = Math.max(0, Math.min(rect.x + rect.w, area.x + area.w) - Math.max(rect.x, area.x));
  const iy = Math.max(0, Math.min(rect.y + rect.h, area.y + area.h) - Math.max(rect.y, area.y));
  const areaOf = rect.w * rect.h;
  return areaOf > 0 && (ix * iy) / areaOf >= minFraction;
}

export function parseRect(raw: unknown): Rect | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const nums = [r.x, r.y, r.w, r.h];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  if ((r.w as number) < 50 || (r.h as number) < 50) return null;
  return { x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number };
}

/** Picks the rect a compact mode should open at, in logical px. */
export function resolveCompactRect(
  mode: CompactMode,
  layout: MiniLayout,
  remembered: Rect | null,
  area: Rect | null
): Rect {
  const preset = presetFor(mode, layout);
  const min = MIN_SIZE[mode];
  if (remembered) {
    const sized = {
      ...remembered,
      w: Math.max(min.w, remembered.w),
      h: Math.max(min.h, remembered.h),
    };
    // A remembered mini rect only counts when it matches the requested layout.
    const layoutOk = mode === 'lyrics' || layoutForSize(sized.w, sized.h) === layout;
    if (layoutOk && (!area || isMostlyVisible(sized, area))) {
      return area ? clampRectToArea(sized, area) : sized;
    }
    if (area && isMostlyVisible(sized, area)) {
      // Keep the spot, swap to the preset size for the new layout.
      return clampRectToArea({ x: sized.x, y: sized.y, w: preset.w, h: preset.h }, area);
    }
  }
  if (!area) return { x: 80, y: 80, w: preset.w, h: preset.h };
  return defaultPlacement(mode, preset, area);
}

/* ---------------------------------------------------------------- lyrics */

export interface TimedLyricLine {
  startMs: number;
  endMs: number;
  text: string;
  translation?: string | null;
  isBackground?: boolean;
}

/** Index of the line whose start is the latest one at or before `ms`; -1 before the first. */
export function findActiveLineIndex(lines: readonly TimedLyricLine[], ms: number): number {
  const n = lines.length;
  if (n === 0 || ms < lines[0].startMs) return -1;
  let lo = 0;
  let hi = n - 1;
  let result = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].startMs <= ms) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/**
 * The one or two lines the mini player shows: the sung line and what comes next.
 * During a gap longer than `gapMs` after a line ends, the current slot is empty so
 * a stale line does not hang on screen through an instrumental break.
 */
export function miniLyricPair(
  lines: readonly TimedLyricLine[],
  ms: number,
  gapMs = 4000
): { current: string; next: string; index: number } {
  const visible = lines.filter((l) => l.text.trim() && !l.isBackground);
  const idx = findActiveLineIndex(visible, ms);
  if (idx < 0) {
    return { current: '', next: visible[0]?.text ?? '', index: -1 };
  }
  const line = visible[idx];
  const nextLine = visible[idx + 1];
  const ended = line.endMs > line.startMs && ms > line.endMs + gapMs;
  return {
    current: ended ? '' : line.text,
    next: nextLine?.text ?? '',
    index: idx,
  };
}
