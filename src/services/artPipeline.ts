import type { ArtworkMode, ThemeId } from '../types/synapse';
import { isMac, synapseUrl } from './platform';

export type Rgb01 = [number, number, number];

export interface AlbumPalette {
  /** 5 perceptually ordered stops in [0..1] RGB: [shadow, deepMid, spotA, spotB, highlight] */
  stops: [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01];
  /** Primary vivid spot ink hex */
  spotA: string;
  /** Secondary vivid accent ink hex */
  spotB: string;
  /** 5 hex stops corresponding to `stops` */
  hexStops: [string, string, string, string, string];
}

export interface DitherOptions {
  theme?: ThemeId;
  size?: number;
  spotA?: string;
  spotB?: string;
  palette?: AlbumPalette;
}

class LRUCache<K, V> {
  private readonly maxEntries: number;
  private readonly map = new Map<K, V>();
  private readonly onEvict?: (key: K, value: V) => void;

  constructor(maxEntries: number, onEvict?: (key: K, value: V) => void) {
    this.maxEntries = maxEntries;
    this.onEvict = onEvict;
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    const existing = this.map.get(key);
    if (existing !== undefined) {
      this.map.delete(key);
      if (existing !== value) {
        this.onEvict?.(key, existing);
      }
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestVal = this.map.get(oldestKey);
        this.map.delete(oldestKey);
        if (oldestVal !== undefined) {
          this.onEvict?.(oldestKey, oldestVal);
        }
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    if (this.onEvict) {
      for (const [k, v] of this.map.entries()) {
        this.onEvict(k, v);
      }
    }
    this.map.clear();
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }

  get size(): number {
    return this.map.size;
  }
}

const MAX_CACHE_ENTRIES = 120;
const PALETTE_STORAGE_KEY = 'synapse_oklab_palette_cache_v1';

// Consumer ref-counting for blob: URLs so LRU eviction never revokes a blob URL
// that is still mounted in persistent chrome (TransportChassis, SpatialSidebar, hidden views).
const ditherBlobRefCounts = new Map<string, number>();
const ditherBlobPendingRevoke = new Set<string>();

function revokeBlobUrlSafe(url: string): void {
  if (!url.startsWith('blob:')) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}

function scheduleBlobRevoke(url: string): void {
  if (!url.startsWith('blob:')) return;
  if ((ditherBlobRefCounts.get(url) ?? 0) > 0) {
    ditherBlobPendingRevoke.add(url);
    return;
  }
  ditherBlobPendingRevoke.delete(url);
  revokeBlobUrlSafe(url);
}

/** Retains a dithered blob: URL while a component renders it so LRU eviction defers revocation. */
export function retainDitherUrl(url: string | null | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  ditherBlobRefCounts.set(url, (ditherBlobRefCounts.get(url) ?? 0) + 1);
}

/** Releases a previously retained dithered blob: URL, revoking it if already evicted from LRU. */
export function releaseDitherUrl(url: string | null | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  const next = (ditherBlobRefCounts.get(url) ?? 0) - 1;
  if (next <= 0) {
    ditherBlobRefCounts.delete(url);
    if (ditherBlobPendingRevoke.delete(url)) {
      revokeBlobUrlSafe(url);
    }
  } else {
    ditherBlobRefCounts.set(url, next);
  }
}

const paletteCache = new LRUCache<string, AlbumPalette>(MAX_CACHE_ENTRIES);
const ditherCache = new LRUCache<string, string>(MAX_CACHE_ENTRIES, (_k, url) => scheduleBlobRevoke(url));
const inflightImages = new Map<string, Promise<HTMLImageElement>>();
const inflightPalettes = new Map<string, Promise<AlbumPalette>>();
const inflightDithers = new Map<string, Promise<string>>();
const persistentPaletteKeys = new Set<string>();

// Precomputed 256-entry sRGB -> linear LUT (eliminates ~307,000 Math.pow calls per dithered card!)
const SRGB_TO_LINEAR_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// Budgeted concurrency queue + exclusive per-slot canvas pool so 32-60 dithered cards
// never freeze the main thread AND two concurrent toBlob() calls never share one canvas.
const MAX_CONCURRENT_DITHERS = 2;
interface DitherCanvasSlot {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}
let activeDithers = 0;
const ditherWaiters: Array<() => void> = [];
const freeDitherSlots: DitherCanvasSlot[] = [];

function acquireDitherSlot(): Promise<void> {
  if (activeDithers < MAX_CONCURRENT_DITHERS) {
    activeDithers++;
    return Promise.resolve();
  }
  return new Promise((resolve) => ditherWaiters.push(resolve));
}

function releaseDitherSlot(): void {
  const next = ditherWaiters.shift();
  if (next) {
    // Yield one animation frame between queued cards so scrolling/animations stay 60fps+
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => next());
    } else {
      setTimeout(next, 0);
    }
  } else {
    activeDithers = Math.max(0, activeDithers - 1);
  }
}

function checkoutDitherCanvas(size: number): DitherCanvasSlot | null {
  let slot = freeDitherSlots.pop();
  if (!slot) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    slot = { canvas, ctx };
  }
  if (slot.canvas.width !== size || slot.canvas.height !== size) {
    slot.canvas.width = size;
    slot.canvas.height = size;
  }
  return slot;
}

function returnDitherCanvas(slot: DitherCanvasSlot): void {
  if (freeDitherSlots.length < MAX_CONCURRENT_DITHERS) {
    freeDitherSlots.push(slot);
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function isValidRgb01(v: unknown): v is Rgb01 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    typeof v[1] === 'number' &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

function isValidAlbumPalette(v: unknown): v is AlbumPalette {
  if (!v || typeof v !== 'object') return false;
  const p = v as Partial<AlbumPalette>;
  return (
    typeof p.spotA === 'string' &&
    typeof p.spotB === 'string' &&
    Array.isArray(p.stops) &&
    p.stops.length === 5 &&
    p.stops.every(isValidRgb01) &&
    Array.isArray(p.hexStops) &&
    p.hexStops.length === 5 &&
    p.hexStops.every((h) => typeof h === 'string')
  );
}

function hydratePaletteCacheFromStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const start = Math.max(0, parsed.length - MAX_CACHE_ENTRIES);
    for (let i = start; i < parsed.length; i++) {
      const entry = parsed[i];
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        isValidAlbumPalette(entry[1])
      ) {
        paletteCache.set(entry[0], entry[1]);
        persistentPaletteKeys.add(entry[0]);
      }
    }
  } catch {
    // Ignore storage corruption or quota/security errors
  }
}

function flushPaletteCacheToStorage(): void {
  persistTimer = null;
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const serialized: Array<[string, AlbumPalette]> = [];
    for (const [key, value] of paletteCache.entries()) {
      if (persistentPaletteKeys.has(key)) {
        serialized.push([key, value]);
      }
    }
    window.localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // Ignore quota exceeded / private-mode storage errors
  }
}

function schedulePalettePersist(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  if (persistTimer !== null) return;
  persistTimer = setTimeout(flushPaletteCacheToStorage, 250);
}

hydratePaletteCacheFromStorage();

// Reusable 48x48 offscreen canvas & typed arrays for zero-GC cold palette extraction
const SAMPLE_DIM = 48;
const SAMPLE_PIXELS = SAMPLE_DIM * SAMPLE_DIM;
let sharedSampleCanvas: HTMLCanvasElement | null = null;
let sharedSampleCtx: CanvasRenderingContext2D | null = null;
const sampleL = new Float32Array(SAMPLE_PIXELS);
const sampleA = new Float32Array(SAMPLE_PIXELS);
const sampleB = new Float32Array(SAMPLE_PIXELS);
const sampleMinDists = new Float32Array(SAMPLE_PIXELS);

function getSharedSampleContext(): CanvasRenderingContext2D | null {
  if (sharedSampleCtx) return sharedSampleCtx;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_DIM;
  canvas.height = SAMPLE_DIM;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  sharedSampleCanvas = canvas;
  sharedSampleCtx = ctx;
  return ctx;
}

export function getCachedAlbumPalette(imageUrl: string): AlbumPalette | undefined {
  if (!imageUrl) return DEFAULT_ALBUM_PALETTE;
  return paletteCache.get(imageUrl);
}

export const DEFAULT_ALBUM_PALETTE: AlbumPalette = {
  stops: [
    [0.051, 0.059, 0.047], // #0D0F0C Obsidian
    [0.141, 0.165, 0.129], // #242A21 Deep moss
    [0.0, 0.325, 0.992],   // #0053FD Electric cobalt
    [0.886, 0.659, 0.294], // #E2A84B Alchemical ochre
    [0.918, 0.894, 0.827], // #EAE4D3 Warm parchment
  ],
  spotA: '#0053FD',
  spotB: '#E2A84B',
  hexStops: ['#0D0F0C', '#242A21', '#0053FD', '#E2A84B', '#EAE4D3'],
};

// 4x4 Bayer ordered dithering threshold matrix (0..15)
const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

// ============================================================================
// COLOR MATH (sRGB <-> Linear <-> OKLab)
// ============================================================================

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const clamped = clamp01(c);
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

export function rgb01ToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bCh = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  return [L, a, bCh];
}

export function oklabToRgb01(L: number, a: number, b: number): Rgb01 {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgb(lr), linearToSrgb(lg), linearToSrgb(lb)];
}

export function rgb01ToHex([r, g, b]: Rgb01): string {
  const toByte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function hexToRgb01(hex: string): Rgb01 {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    return [r, g, b];
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }
  return [0.0, 0.325, 0.992];
}

function hexToRgb255(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb01(hex);
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function oklabDistSq(a: [number, number, number], b: [number, number, number]): number {
  const dL = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dL * dL + da * da + db * db;
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0 || 1337;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isTauriWebView(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Resolves an artwork URL for safe Canvas2D pixel readback (dithering / OKLab extraction).
 * Inside Tauri:
 *  - Windows (WebView2): rewrites canonical `synapse://art/...` to `http://synapse.localhost/art/...`;
 *    macOS (WKWebView) loads the canonical custom-scheme URL as is.
 *  - Routes remote `https://` artwork URLs through the `synapse` protocol's `art/proxy?url=...`
 *    (`http://synapse.localhost/…` on Windows, `synapse://localhost/…` on macOS)
 *    so CDNs lacking CORS headers never taint the 2D canvas.
 */
export function resolveCanvasArtworkUrl(url: string): string {
  if (!url || !isTauriWebView()) return url;
  if (url.startsWith('synapse://art/')) {
    if (isMac) return url;
    return `http://synapse.localhost/art/${url.slice('synapse://art/'.length)}`;
  }
  if (url.startsWith('https://')) {
    if (url.startsWith('https://synapse.localhost/')) return url;
    return `${synapseUrl('art/proxy')}?url=${encodeURIComponent(url)}`;
  }
  return url;
}

function loadImageOnce(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined') {
      reject(new Error('Image API unavailable'));
      return;
    }
    const img = new Image();
    if (!src.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load artwork: ${src.slice(0, 64)}`));
    img.src = src;
  });
}

async function loadImage(url: string): Promise<HTMLImageElement> {
  const existing = inflightImages.get(url);
  if (existing) return existing;

  const task = (async () => {
    const resolved = resolveCanvasArtworkUrl(url);
    try {
      return await loadImageOnce(resolved);
    } catch (err) {
      // Graceful fallback if a proxy request is rejected/unreachable
      if (resolved !== url && !url.startsWith('synapse://')) {
        return loadImageOnce(url);
      }
      throw err;
    }
  })();

  inflightImages.set(url, task);
  try {
    return await task;
  } finally {
    inflightImages.delete(url);
  }
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  width: number,
  height: number
): void {
  const iw = img.naturalWidth || img.width || width;
  const ih = img.naturalHeight || img.height || height;
  const scale = Math.max(width / iw, height / ih);
  const sw = width / scale;
  const sh = height / scale;
  const sx = (iw - sw) * 0.5;
  const sy = (ih - sh) * 0.5;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
}

// ============================================================================
// OKLAB K-MEANS++ PALETTE EXTRACTION (5 PERCEPTUAL STOPS + SPOT INKS)
// ============================================================================

function fallbackPaletteForUrl(imageUrl: string): AlbumPalette {
  const presets: [string, string][] = [
    ['#0053FD', '#E2A84B'],
    ['#FF48B0', '#3255A4'],
    ['#C8FF00', '#00F0FF'],
    ['#E85D22', '#3B9EAA'],
    ['#E11D74', '#FFB511'],
    ['#0F766E', '#F15060'],
  ];
  const [spotA, spotB] = presets[hashString(imageUrl) % presets.length];
  const stops: [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
    [0.055, 0.063, 0.051],
    [0.16, 0.18, 0.15],
    hexToRgb01(spotA),
    hexToRgb01(spotB),
    [0.918, 0.894, 0.827],
  ];
  return {
    stops,
    spotA,
    spotB,
    hexStops: [
      rgb01ToHex(stops[0]),
      rgb01ToHex(stops[1]),
      spotA,
      spotB,
      rgb01ToHex(stops[4]),
    ],
  };
}

export async function extractAlbumPalette(imageUrl: string): Promise<AlbumPalette> {
  if (!imageUrl) return DEFAULT_ALBUM_PALETTE;
  const cached = paletteCache.get(imageUrl);
  if (cached) return cached;

  const inflight = inflightPalettes.get(imageUrl);
  if (inflight) return inflight;

  if (typeof document === 'undefined') {
    const fb = fallbackPaletteForUrl(imageUrl);
    paletteCache.set(imageUrl, fb);
    return fb;
  }

  const task = (async (): Promise<AlbumPalette> => {
    try {
      const img = await loadImage(imageUrl);
      const ctx = getSharedSampleContext();
      if (!ctx || !sharedSampleCanvas) throw new Error('2D context unavailable');

      ctx.clearRect(0, 0, SAMPLE_DIM, SAMPLE_DIM);
      drawCover(ctx, img, SAMPLE_DIM, SAMPLE_DIM);
      const { data } = ctx.getImageData(0, 0, SAMPLE_DIM, SAMPLE_DIM);

      let pointCount = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const [L, a, b] = rgb01ToOklab(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
        sampleL[pointCount] = L;
        sampleA[pointCount] = a;
        sampleB[pointCount] = b;
        pointCount++;
      }

      if (pointCount < 8) {
        const fb = fallbackPaletteForUrl(imageUrl);
        paletteCache.set(imageUrl, fb);
        return fb;
      }

      // Deterministic k-means++ with k = 8 in OKLab space
      const k = Math.min(8, pointCount);
      const rng = createSeededRng(hashString(imageUrl));
      const centroids: [number, number, number][] = [];

      // Pick first centroid with high chroma or median index
      let firstIdx = Math.floor(rng() * pointCount);
      let maxChroma = -1;
      for (let i = 0; i < pointCount; i += 3) {
        const c = Math.hypot(sampleA[i], sampleB[i]);
        if (c > maxChroma) {
          maxChroma = c;
          firstIdx = i;
        }
      }
      centroids.push([sampleL[firstIdx], sampleA[firstIdx], sampleB[firstIdx]]);

      for (let c = 1; c < k; c++) {
        let totalDist = 0;
        const cLen = centroids.length;
        for (let i = 0; i < pointCount; i++) {
          const pL = sampleL[i];
          const pA = sampleA[i];
          const pB = sampleB[i];
          let best = Infinity;
          for (let j = 0; j < cLen; j++) {
            const cj = centroids[j];
            const dL = pL - cj[0];
            const dA = pA - cj[1];
            const dB = pB - cj[2];
            const d = dL * dL + dA * dA + dB * dB;
            if (d < best) best = d;
          }
          sampleMinDists[i] = best;
          totalDist += best;
        }
        if (totalDist <= 1e-9) {
          const fallbackIdx = (c * 31) % pointCount;
          centroids.push([sampleL[fallbackIdx], sampleA[fallbackIdx], sampleB[fallbackIdx]]);
          continue;
        }
        let target = rng() * totalDist;
        let chosen = pointCount - 1;
        for (let i = 0; i < pointCount; i++) {
          target -= sampleMinDists[i];
          if (target <= 0) {
            chosen = i;
            break;
          }
        }
        centroids.push([sampleL[chosen], sampleA[chosen], sampleB[chosen]]);
      }

      // Lloyd iterations
      const counts = new Int32Array(k);
      const sumL = new Float64Array(k);
      const sumA = new Float64Array(k);
      const sumB = new Float64Array(k);

      for (let iter = 0; iter < 10; iter++) {
        counts.fill(0);
        sumL.fill(0);
        sumA.fill(0);
        sumB.fill(0);

        for (let i = 0; i < pointCount; i++) {
          const pL = sampleL[i];
          const pA = sampleA[i];
          const pB = sampleB[i];
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let c = 0; c < k; c++) {
            const cc = centroids[c];
            const dL = pL - cc[0];
            const dA = pA - cc[1];
            const dB = pB - cc[2];
            const d = dL * dL + dA * dA + dB * dB;
            if (d < bestDist) {
              bestDist = d;
              bestIdx = c;
            }
          }
          counts[bestIdx]++;
          sumL[bestIdx] += pL;
          sumA[bestIdx] += pA;
          sumB[bestIdx] += pB;
        }

        for (let c = 0; c < k; c++) {
          if (counts[c] > 0) {
            centroids[c][0] = sumL[c] / counts[c];
            centroids[c][1] = sumA[c] / counts[c];
            centroids[c][2] = sumB[c] / counts[c];
          }
        }
      }

      interface Cluster {
        lab: [number, number, number];
        count: number;
        chroma: number;
        hue: number;
      }

      const clusters: Cluster[] = centroids
        .map((lab, idx) => ({
          lab,
          count: counts[idx],
          chroma: Math.hypot(lab[1], lab[2]),
          hue: Math.atan2(lab[2], lab[1]),
        }))
        .filter((cl) => cl.count > 0);

      if (clusters.length === 0) {
        const fb = fallbackPaletteForUrl(imageUrl);
        paletteCache.set(imageUrl, fb);
        return fb;
      }

      // Order clusters by lightness
      const byLightness = [...clusters].sort((a, b) => a.lab[0] - b.lab[0]);
      const darkest = byLightness[0].lab;
      const lightest = byLightness[byLightness.length - 1].lab;

      // Pick vivid primary spot ink A (favor high chroma + readable lightness 0.40..0.85)
      let spotACluster = clusters[0];
      let bestScoreA = -Infinity;
      for (const cl of clusters) {
        const lPenalty = cl.lab[0] < 0.25 || cl.lab[0] > 0.92 ? 0.45 : 1.0;
        const weightBoost = 0.65 + 0.35 * Math.min(1, cl.count / (pointCount * 0.12));
        const score = cl.chroma * lPenalty * weightBoost;
        if (score > bestScoreA) {
          bestScoreA = score;
          spotACluster = cl;
        }
      }

      // Pick vivid secondary accent ink B with strong perceptual & hue separation from A
      let spotBCluster = clusters[clusters.length > 1 ? 1 : 0];
      let bestScoreB = -Infinity;
      for (const cl of clusters) {
        if (cl === spotACluster && clusters.length > 1) continue;
        let dh = Math.abs(cl.hue - spotACluster.hue);
        if (dh > Math.PI) dh = 2 * Math.PI - dh;
        const dist = Math.sqrt(oklabDistSq(cl.lab, spotACluster.lab));
        const score = (cl.chroma * 1.4 + 0.04) * (0.4 + dh / Math.PI) * (0.5 + dist * 2.0);
        if (score > bestScoreB) {
          bestScoreB = score;
          spotBCluster = cl;
        }
      }

      // Ensure spot inks have crisp perceptual visibility
      const refineSpot = (lab: [number, number, number], fallbackHue: number): Rgb01 => {
        let [L, a, b] = lab;
        const chroma = Math.hypot(a, b);
        L = Math.max(0.46, Math.min(0.84, L));
        if (chroma < 0.035) {
          // Monochrome sleeve: keep refined editorial tint
          a = Math.cos(fallbackHue) * 0.04;
          b = Math.sin(fallbackHue) * 0.04;
        } else if (chroma < 0.14) {
          const boost = Math.min(1.45, 0.16 / chroma);
          a *= boost;
          b *= boost;
        }
        return oklabToRgb01(L, a, b);
      };

      const shadowStop: Rgb01 = oklabToRgb01(
        Math.min(0.22, darkest[0]),
        darkest[1] * 0.6,
        darkest[2] * 0.6
      );
      const deepMidRef = byLightness[Math.min(1, byLightness.length - 1)].lab;
      const deepMidStop: Rgb01 = oklabToRgb01(
        Math.max(0.26, Math.min(0.46, deepMidRef[0] * 0.85 + 0.08)),
        deepMidRef[1] * 0.8,
        deepMidRef[2] * 0.8
      );
      const spotARgb = refineSpot(spotACluster.lab, 0.9);
      const spotBRgb = refineSpot(spotBCluster.lab, 3.8);
      const highlightStop: Rgb01 = oklabToRgb01(
        Math.max(0.84, lightest[0]),
        lightest[1] * 0.35,
        lightest[2] * 0.35
      );

      const stops: [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
        shadowStop,
        deepMidStop,
        spotARgb,
        spotBRgb,
        highlightStop,
      ];
      const spotA = rgb01ToHex(spotARgb);
      const spotB = rgb01ToHex(spotBRgb);
      const palette: AlbumPalette = {
        stops,
        spotA,
        spotB,
        hexStops: [
          rgb01ToHex(stops[0]),
          rgb01ToHex(stops[1]),
          spotA,
          spotB,
          rgb01ToHex(stops[4]),
        ],
      };

      paletteCache.set(imageUrl, palette);
      persistentPaletteKeys.add(imageUrl);
      schedulePalettePersist();
      return palette;
    } catch {
      const fb = fallbackPaletteForUrl(imageUrl);
      paletteCache.set(imageUrl, fb);
      return fb;
    }
  })();

  inflightPalettes.set(imageUrl, task);
  try {
    return await task;
  } finally {
    inflightPalettes.delete(imageUrl);
  }
}

// ============================================================================
// ARTWORK DITHERING PIPELINE (RAW / BAYER 4x4 / XEROX ATKINSON / RISO 2-PASS)
// ============================================================================

function getThemeXeroxInks(theme: ThemeId): { ink: [number, number, number]; paper: [number, number, number] } {
  switch (theme) {
    case 'acid_riso':
      return { ink: [17, 16, 20], paper: [240, 233, 216] }; // Carbon Ink on Uncoated Cotton
    case 'tdr_y2k':
      return { ink: [8, 9, 14], paper: [236, 242, 246] }; // Vector Obsidian on Titanium
    case 'te_deck':
      return { ink: [25, 27, 31], paper: [232, 229, 220] }; // Graphite on Anodized Ivory
    default:
      return { ink: [14, 13, 24], paper: [238, 232, 220] };
  }
}

function getThemePaperStock(theme: ThemeId): [number, number, number] {
  switch (theme) {
    case 'acid_riso':
      return [240, 233, 216];
    case 'te_deck':
      return [232, 229, 220];
    case 'tdr_y2k':
      return [236, 242, 246];
    default:
      return [236, 230, 218];
  }
}

function applyBayer4x4(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  w: number,
  h: number,
  palette: AlbumPalette,
  theme: ThemeId
): void {
  // Build 5-tone ramp blending artwork stops with theme ink/paper endpoints
  const themeInks = getThemeXeroxInks(theme);
  const ramp: [number, number, number][] = [
    [
      Math.round(palette.stops[0][0] * 255 * 0.7 + themeInks.ink[0] * 0.3),
      Math.round(palette.stops[0][1] * 255 * 0.7 + themeInks.ink[1] * 0.3),
      Math.round(palette.stops[0][2] * 255 * 0.7 + themeInks.ink[2] * 0.3),
    ],
    [
      Math.round(palette.stops[1][0] * 255),
      Math.round(palette.stops[1][1] * 255),
      Math.round(palette.stops[1][2] * 255),
    ],
    [
      Math.round(palette.stops[2][0] * 255),
      Math.round(palette.stops[2][1] * 255),
      Math.round(palette.stops[2][2] * 255),
    ],
    [
      Math.round(palette.stops[3][0] * 255),
      Math.round(palette.stops[3][1] * 255),
      Math.round(palette.stops[3][2] * 255),
    ],
    [
      Math.round(palette.stops[4][0] * 255 * 0.75 + themeInks.paper[0] * 0.25),
      Math.round(palette.stops[4][1] * 255 * 0.75 + themeInks.paper[1] * 0.25),
      Math.round(palette.stops[4][2] * 255 * 0.75 + themeInks.paper[2] * 0.25),
    ],
  ];

  // Order ramp by perceptual luminance so ordered dither transitions smoothly
  ramp.sort((a, b) => {
    const la = 0.299 * a[0] + 0.587 * a[1] + 0.114 * a[2];
    const lb = 0.299 * b[0] + 0.587 * b[1] + 0.114 * b[2];
    return la - lb;
  });

  // 2x2 crisp pixel blocks
  const block = 2;
  for (let by = 0; by < h; by += block) {
    const gy = (by / block) & 3;
    for (let bx = 0; bx < w; bx += block) {
      const gx = (bx / block) & 3;
      const idx = (by * w + bx) * 4;
      const r = src[idx];
      const g = src[idx + 1];
      const b = src[idx + 2];

      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const threshold = (BAYER_4X4[(gy << 2) | gx] + 0.5) / 16 - 0.5;
      const scaled = clamp01(lum + threshold * 0.24) * 4;
      const toneIdx = Math.min(4, Math.max(0, Math.round(scaled)));
      const col = ramp[toneIdx];

      for (let dy = 0; dy < block && by + dy < h; dy++) {
        for (let dx = 0; dx < block && bx + dx < w; dx++) {
          const outIdx = ((by + dy) * w + (bx + dx)) * 4;
          dst[outIdx] = col[0];
          dst[outIdx + 1] = col[1];
          dst[outIdx + 2] = col[2];
          dst[outIdx + 3] = 255;
        }
      }
    }
  }
}

function applyAtkinsonXerox(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  w: number,
  h: number,
  theme: ThemeId
): void {
  const { ink, paper } = getThemeXeroxInks(theme);
  const lumBuf = new Float32Array(w * h);

  // Compute luminance with subtle archival S-curve contrast boost
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    let lum = (0.299 * src[p] + 0.587 * src[p + 1] + 0.114 * src[p + 2]) / 255;
    lum = clamp01((lum - 0.5) * 1.28 + 0.5);
    lumBuf[i] = lum;
  }

  // Genuine Atkinson 1-bit error diffusion (distributes 6/8 of quantization error)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const oldVal = lumBuf[i];
      const newVal = oldVal >= 0.5 ? 1.0 : 0.0;
      const err = (oldVal - newVal) * 0.125; // 1/8

      const col = newVal > 0.5 ? paper : ink;
      const out = i * 4;
      dst[out] = col[0];
      dst[out + 1] = col[1];
      dst[out + 2] = col[2];
      dst[out + 3] = 255;

      if (x + 1 < w) lumBuf[i + 1] += err;
      if (x + 2 < w) lumBuf[i + 2] += err;
      if (y + 1 < h) {
        const row1 = i + w;
        if (x - 1 >= 0) lumBuf[row1 - 1] += err;
        lumBuf[row1] += err;
        if (x + 1 < w) lumBuf[row1 + 1] += err;
      }
      if (y + 2 < h) {
        lumBuf[i + 2 * w] += err;
      }
    }
  }
}

function applyRiso2Pass(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  w: number,
  h: number,
  spotAHex: string,
  spotBHex: string,
  theme: ThemeId
): void {
  const paper = getThemePaperStock(theme);
  const inkA = hexToRgb255(spotAHex);
  const inkB = hexToRgb255(spotBHex);

  const labA = rgb01ToOklab(inkA[0] / 255, inkA[1] / 255, inkA[2] / 255);
  const labB = rgb01ToOklab(inkB[0] / 255, inkB[1] / 255, inkB[2] / 255);
  const aL = labA[0], aA = labA[1], aB = labA[2];
  const bL = labB[0], bA = labB[1], bB = labB[2];

  const plateA = new Uint8Array(w * h);
  const plateB = new Uint8Array(w * h);

  // Separate image into two Risograph ink drums using precomputed sRGB->linear LUT + zero-alloc scalar OKLab
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const bayerRow = (y & 3) << 2;
    for (let x = 0; x < w; x++) {
      const pIdx = rowOff + x;
      const idx = pIdx << 2;
      const r8 = src[idx];
      const g8 = src[idx + 1];
      const b8 = src[idx + 2];

      const lum = (0.299 * r8 + 0.587 * g8 + 0.114 * b8) * (1 / 255);
      const darkness = lum >= 1 ? 0 : lum <= 0 ? 1 : 1 - lum;

      // Inline scalar OKLab conversion (no Math.pow, no tuple allocation)
      const rl = SRGB_TO_LINEAR_LUT[r8];
      const gl = SRGB_TO_LINEAR_LUT[g8];
      const bl = SRGB_TO_LINEAR_LUT[b8];
      const l_ = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl);
      const m_ = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl);
      const s_ = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl);
      const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
      const A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
      const B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

      const dAL = L - aL, dAA = A - aA, dAB = B - aB;
      const dBL = L - bL, dBA = A - bA, dBB = B - bB;
      const dA = Math.sqrt(dAL * dAL + dAA * dAA + dAB * dAB);
      const dB = Math.sqrt(dBL * dBL + dBA * dBA + dBB * dBB);
      let affinityA = dB / (dA + dB + 1e-4);
      if (affinityA < 0) affinityA = 0;
      else if (affinityA > 1) affinityA = 1;
      const affinityB = 1 - affinityA;

      let densityA = darkness * (0.45 + 0.95 * affinityA) * 1.15;
      if (densityA > 1) densityA = 1;
      let densityB = darkness * (0.45 + 0.95 * affinityB) * 1.15;
      if (densityB > 1) densityB = 1;

      const tA = (BAYER_4X4[bayerRow | (x & 3)] + 0.5) * 0.0625;
      const rx = (x + y) & 3;
      const ry = (x - y + 4096) & 3;
      const tB = (BAYER_4X4[(ry << 2) | rx] + 0.5) * 0.0625;

      plateA[pIdx] = densityA > tA ? 1 : 0;
      plateB[pIdx] = densityB > tB ? 1 : 0;
    }
  }

  // Precompute the 4 possible overprint combinations (paper, paper+A, paper+B, paper+A+B)
  const pR = paper[0] / 255, pG = paper[1] / 255, pB = paper[2] / 255;
  const mAR = 0.12 + 0.88 * (inkA[0] / 255);
  const mAG = 0.12 + 0.88 * (inkA[1] / 255);
  const mAB = 0.12 + 0.88 * (inkA[2] / 255);
  const mBR = 0.12 + 0.88 * (inkB[0] / 255);
  const mBG = 0.12 + 0.88 * (inkB[1] / 255);
  const mBB = 0.12 + 0.88 * (inkB[2] / 255);

  const lutR = [
    Math.round(clamp01(pR) * 255),
    Math.round(clamp01(pR * mAR) * 255),
    Math.round(clamp01(pR * mBR) * 255),
    Math.round(clamp01(pR * mAR * mBR) * 255),
  ];
  const lutG = [
    Math.round(clamp01(pG) * 255),
    Math.round(clamp01(pG * mAG) * 255),
    Math.round(clamp01(pG * mBG) * 255),
    Math.round(clamp01(pG * mAG * mBG) * 255),
  ];
  const lutB = [
    Math.round(clamp01(pB) * 255),
    Math.round(clamp01(pB * mAB) * 255),
    Math.round(clamp01(pB * mBB) * 255),
    Math.round(clamp01(pB * mAB * mBB) * 255),
  ];

  const misregX = 2;
  const misregY = 1;

  for (let y = 0; y < h; y++) {
    const syB = y - misregY;
    const rowOff = y * w;
    const rowOffB = syB * w;
    const validY = syB >= 0 && syB < h;
    for (let x = 0; x < w; x++) {
      const pIdx = rowOff + x;
      const hasA = plateA[pIdx];
      const sxB = x - misregX;
      const hasB = validY && sxB >= 0 && sxB < w ? plateB[rowOffB + sxB] : 0;
      const combo = hasA | (hasB << 1);
      const outIdx = pIdx << 2;
      dst[outIdx] = lutR[combo];
      dst[outIdx + 1] = lutG[combo];
      dst[outIdx + 2] = lutB[combo];
      dst[outIdx + 3] = 255;
    }
  }
}

export async function renderDitheredArtwork(
  imageUrl: string,
  mode: ArtworkMode,
  options: DitherOptions = {}
): Promise<string> {
  if (!imageUrl || mode === 'raw' || typeof document === 'undefined') {
    return imageUrl;
  }

  const theme: ThemeId = options.theme ?? 'nous_os';
  const size = Math.max(64, Math.min(512, options.size ?? 240));
  const cacheKey = `${imageUrl}|${mode}|${theme}|${size}|${options.spotA ?? ''}|${options.spotB ?? ''}`;

  const cached = ditherCache.get(cacheKey);
  if (cached) return cached;

  const inflight = inflightDithers.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<string> => {
    try {
      const [img, palette] = await Promise.all([
        loadImage(imageUrl),
        options.palette ? Promise.resolve(options.palette) : extractAlbumPalette(imageUrl),
      ]);

      await acquireDitherSlot();
      const slot = checkoutDitherCanvas(size);
      try {
        if (!slot) return imageUrl;
        const { canvas, ctx } = slot;

        drawCover(ctx, img, size, size);
        const srcImg = ctx.getImageData(0, 0, size, size);
        const outImg = ctx.createImageData(size, size);

        if (mode === 'bayer') {
          applyBayer4x4(srcImg.data, outImg.data, size, size, palette, theme);
        } else if (mode === 'xerox') {
          applyAtkinsonXerox(srcImg.data, outImg.data, size, size, theme);
        } else if (mode === 'riso_2p') {
          const spotA = options.spotA ?? palette.spotA;
          const spotB = options.spotB ?? palette.spotB;
          applyRiso2Pass(srcImg.data, outImg.data, size, size, spotA, spotB, theme);
        } else {
          return imageUrl;
        }

        ctx.putImageData(outImg, 0, 0);

        // Async off-main-thread PNG encoding + Blob URL (avoids sync toDataURL stall & base64 heap bloat)
        const resultUrl = await new Promise<string>((resolve) => {
          try {
            if (typeof canvas.toBlob === 'function') {
              canvas.toBlob((blob) => {
                try {
                  if (blob) {
                    resolve(URL.createObjectURL(blob));
                  } else {
                    resolve(canvas.toDataURL('image/png'));
                  }
                } catch {
                  resolve(imageUrl);
                }
              }, 'image/png');
            } else {
              resolve(canvas.toDataURL('image/png'));
            }
          } catch {
            resolve(imageUrl);
          }
        });

        ditherCache.set(cacheKey, resultUrl);
        return resultUrl;
      } finally {
        if (slot) returnDitherCanvas(slot);
        releaseDitherSlot();
      }
    } catch {
      return imageUrl;
    }
  })();

  inflightDithers.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightDithers.delete(cacheKey);
  }
}

export function clearArtPipelineCache(): void {
  paletteCache.clear();
  ditherCache.clear();
  persistentPaletteKeys.clear();
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(PALETTE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function getArtPipelineCacheStats(): { palettes: number; dithered: number; maxEntries: number } {
  return {
    palettes: paletteCache.size,
    dithered: ditherCache.size,
    maxEntries: MAX_CACHE_ENTRIES,
  };
}

// ============================================================================
// ALBUM BACKDROP SOURCE (square, cover-cropped canvas safe for WebGL upload)
// ============================================================================

const backdropCanvasCache = new Map<string, HTMLCanvasElement>();
const BACKDROP_CACHE_MAX = 6;

/**
 * Loads artwork through the CORS-safe path and draws it, cover-cropped, into a
 * square canvas. The canvas is untainted, so it can be uploaded as a WebGL texture.
 */
export async function loadArtworkCanvas(imageUrl: string, size = 512): Promise<HTMLCanvasElement> {
  const key = `${size}|${imageUrl}`;
  const cached = backdropCanvasCache.get(key);
  if (cached) {
    // Refresh LRU recency so actively displayed artwork stays hot
    backdropCanvasCache.delete(key);
    backdropCanvasCache.set(key, cached);
    return cached;
  }
  const img = await loadImage(imageUrl);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.imageSmoothingQuality = 'high';
  drawCover(ctx, img, size, size);
  backdropCanvasCache.set(key, canvas);
  if (backdropCanvasCache.size > BACKDROP_CACHE_MAX) {
    const oldest = backdropCanvasCache.keys().next().value;
    if (oldest !== undefined) {
      // Remove from cache without mutating width/height in case the store still references it
      backdropCanvasCache.delete(oldest);
    }
  }
  return canvas;
}
