import { prefersReducedMotion } from '../../hooks/usePresence';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Disc3, Play } from 'lucide-react';
import type { ArtworkMode } from '../../types/synapse';
import { releaseDitherUrl, renderDitheredArtwork, retainDitherUrl } from '../../services/artPipeline';
import { isSynapseProtocolUrl, synapseUrl } from '../../services/platform';
import { useThemeStore } from '../../stores/themeStore';

export interface ArtworkPlateProps {
  url?: string | null;
  alt: string;
  size?: number | 'full';
  mode?: ArtworkMode;
  eager?: boolean;
  catalogTag?: string;
  showRegistration?: boolean;
  hasTopRightOverlay?: boolean;
  onQuickPlay?: (e: React.MouseEvent) => void;
  className?: string;
}

const FILTER_LABELS: Record<Exclude<ArtworkMode, 'raw'>, string> = {
  bayer: 'Bayer',
  xerox: 'Xerox',
  riso_2p: 'Riso',
};

const SPOTIFY_640_PREFIX = 'https://i.scdn.co/image/ab67616d0000b273';
const SPOTIFY_300_PREFIX = 'https://i.scdn.co/image/ab67616d00001e02';

const MAX_LOADED_ART_URLS = 600;
const PREWARM_CONCURRENCY = 6;
const PREWARM_IDLE_DELAY_MS = 80;

const prewarmedArtUrls = new Set<string>();
const loadedArtUrls = new Set<string>();
const prewarmQueue: string[] = [];
let activePrewarms = 0;
let prewarmScheduled = false;

function markArtUrlLoaded(url: string): void {
  if (!url) return;
  if (loadedArtUrls.has(url)) {
    loadedArtUrls.delete(url);
  }
  loadedArtUrls.add(url);
  if (loadedArtUrls.size > MAX_LOADED_ART_URLS) {
    const oldest = loadedArtUrls.values().next().value;
    if (oldest !== undefined) {
      loadedArtUrls.delete(oldest);
    }
  }
}

function markArtUrlPrewarmed(url: string): void {
  if (!url) return;
  prewarmedArtUrls.add(url);
  if (prewarmedArtUrls.size > MAX_LOADED_ART_URLS) {
    const oldest = prewarmedArtUrls.values().next().value;
    if (oldest !== undefined) prewarmedArtUrls.delete(oldest);
  }
}

function drainPrewarmQueue(): void {
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    prewarmQueue.length = 0;
    return;
  }

  while (activePrewarms < PREWARM_CONCURRENCY && prewarmQueue.length > 0) {
    const resolved = prewarmQueue.shift()!;
    if (loadedArtUrls.has(resolved)) continue;

    activePrewarms += 1;
    const img = new Image();
    img.decoding = 'async';

    const done = (loaded: boolean) => {
      if (loaded) {
        markArtUrlLoaded(resolved);
      }
      activePrewarms = Math.max(0, activePrewarms - 1);
      drainPrewarmQueue();
    };

    img.onload = () => {
      if (typeof img.decode === 'function') {
        void img.decode().then(
          () => done(true),
          () => done(true)
        );
      } else {
        done(true);
      }
    };
    img.onerror = () => done(false);
    img.src = resolved;
  }
}

function schedulePrewarmDrain(): void {
  if (prewarmScheduled || prewarmQueue.length === 0) return;
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;

  prewarmScheduled = true;
  window.setTimeout(() => {
    const run = () => {
      prewarmScheduled = false;
      drainPrewarmQueue();
    };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 240 });
    } else {
      run();
    }
  }, PREWARM_IDLE_DELAY_MS);
}

export function resolveOptimizedArtUrl(
  rawUrl: string,
  size: number | 'full',
  preferHiRes: boolean
): string {
  let optimizedUrl = rawUrl;
  const useThumbnail = !preferHiRes && (typeof size === 'number' ? size <= 240 : true);
  if (useThumbnail && optimizedUrl.startsWith(SPOTIFY_640_PREFIX)) {
    optimizedUrl = SPOTIFY_300_PREFIX + optimizedUrl.slice(SPOTIFY_640_PREFIX.length);
  }
  if (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window &&
    optimizedUrl.startsWith('https://')
  ) {
    // http://synapse.localhost/art/proxy on Windows, synapse://localhost/art/proxy on macOS
    return `${synapseUrl('art/proxy')}?url=${encodeURIComponent(optimizedUrl)}`;
  }
  return optimizedUrl;
}

export function prewarmArtworkUrls(
  rawUrls: Array<string | null | undefined>,
  size: number | 'full' = 200,
  limit = 36
): void {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;
  if (!rawUrls.length || limit <= 0) return;

  let enqueued = 0;
  for (const raw of rawUrls) {
    if (enqueued >= limit) break;
    if (!raw) continue;
    const resolved = resolveOptimizedArtUrl(raw, size, false);
    if (!resolved || prewarmedArtUrls.has(resolved) || loadedArtUrls.has(resolved)) {
      continue;
    }
    markArtUrlPrewarmed(resolved);
    prewarmQueue.push(resolved);
    enqueued += 1;
  }

  if (enqueued > 0) {
    schedulePrewarmDrain();
  }
}

const ART_FADE_MS = 240;

const ArtworkPlateInner: React.FC<ArtworkPlateProps> = ({
  url,
  alt,
  size = 'full',
  mode,
  eager = false,
  catalogTag: _catalogTag,
  showRegistration,
  hasTopRightOverlay: _hasTopRightOverlay = false,
  onQuickPlay,
  className = '',
}) => {
  const effectiveMode: ArtworkMode = useThemeStore((s) =>
    mode !== undefined ? mode : s.artworkMode
  );
  const ditherTheme = useThemeStore((s) => (effectiveMode === 'raw' ? null : s.theme));

  const isNumericSize = typeof size === 'number';
  const preferHiRes = isNumericSize && size >= 250;
  const optimizedUrl = url ? resolveOptimizedArtUrl(url, size, preferHiRes) : null;

  const [failedOptimizedUrl, setFailedOptimizedUrl] = useState<string | null>(null);
  const useRawFallback = Boolean(optimizedUrl && failedOptimizedUrl === optimizedUrl);
  const activeSourceUrl = url ? (useRawFallback ? url : optimizedUrl!) : null;

  const [rendered, setRendered] = useState<{ sourceUrl: string; src: string } | null>(
    activeSourceUrl ? { sourceUrl: activeSourceUrl, src: activeSourceUrl } : null
  );
  const [imgError, setImgError] = useState(false);
  const [hovered, setHovered] = useState(false);

  const showInsetFrame = showRegistration ?? (isNumericSize ? size >= 110 : true);
  const showFilterPill = effectiveMode !== 'raw' && (!isNumericSize || size >= 110);

  useEffect(() => {
    setImgError(false);

    if (!activeSourceUrl) {
      setRendered(null);
      return;
    }

    if (effectiveMode === 'raw') {
      setRendered((prev) =>
        prev && prev.sourceUrl === activeSourceUrl && prev.src === activeSourceUrl
          ? prev
          : { sourceUrl: activeSourceUrl, src: activeSourceUrl }
      );
      return;
    }

    let cancelled = false;
    const ditherSize = isNumericSize
      ? Math.max(64, Math.min(320, Math.round(size * 1.25)))
      : 240;

    // Immediately reset to the new source URL so old album art never lingers
    setRendered((prev) =>
      prev && prev.sourceUrl === activeSourceUrl
        ? prev
        : { sourceUrl: activeSourceUrl, src: activeSourceUrl }
    );

    void renderDitheredArtwork(activeSourceUrl, effectiveMode, {
      theme: ditherTheme ?? 'nous_os',
      size: ditherSize,
    }).then((resultUrl) => {
      if (!cancelled) {
        setRendered({ sourceUrl: activeSourceUrl, src: resultUrl });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [activeSourceUrl, effectiveMode, ditherTheme, isNumericSize, size]);

  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);

  // Synchronously guarantee stale art from a previous `url` is never painted
  const displaySrc = !activeSourceUrl
    ? null
    : rendered && rendered.sourceUrl === activeSourceUrl
      ? rendered.src
      : activeSourceUrl;

  const handleImgError = useCallback(() => {
    // If a cached dithered blob: URL failed (e.g. browser purge), fall back to the source URL
    // rather than permanently latching broken-image state.
    if (displaySrc && displaySrc.startsWith('blob:') && activeSourceUrl) {
      setRendered({ sourceUrl: activeSourceUrl, src: activeSourceUrl });
      return;
    }
    if (optimizedUrl && url && optimizedUrl !== url && failedOptimizedUrl !== optimizedUrl) {
      setFailedOptimizedUrl(optimizedUrl);
      return;
    }
    setImgError(true);
  }, [displaySrc, activeSourceUrl, optimizedUrl, url, failedOptimizedUrl]);

  const isAlreadyLoaded = Boolean(displaySrc && loadedArtUrls.has(displaySrc));

  // Cross-fade: a new image fades in over the previous one (which stays underneath
  // only until the new one has loaded), instead of a hard swap on track change or
  // when the dithered render replaces the raw image.
  const [revealedSrc, setRevealedSrc] = useState<string | null>(() =>
    isAlreadyLoaded ? displaySrc : null
  );
  const lastRevealedRef = useRef<string | null>(revealedSrc);
  const [underSrc, setUnderSrc] = useState<string | null>(null);
  const fadeArt = !prefersReducedMotion();

  // Retain active blob: URLs in a single layout effect so a crossfade underlay retains
  // its URL BEFORE the outgoing displaySrc releases it (never revoking mid-crossfade).
  const retainedBlobsRef = useRef<Set<string>>(new Set());
  useLayoutEffect(() => {
    const next = new Set<string>();
    if (displaySrc && displaySrc.startsWith('blob:')) next.add(displaySrc);
    if (underSrc && underSrc.startsWith('blob:')) next.add(underSrc);
    // Keep the outgoing revealed blob retained across the commit that schedules
    // setUnderSrc(lastRevealedRef.current) so it is never revoked mid-handoff.
    if (
      fadeArt &&
      displaySrc &&
      lastRevealedRef.current &&
      displaySrc !== lastRevealedRef.current &&
      lastRevealedRef.current.startsWith('blob:')
    ) {
      next.add(lastRevealedRef.current);
    }
    const prev = retainedBlobsRef.current;
    for (const url of next) {
      if (!prev.has(url)) retainDitherUrl(url);
    }
    for (const url of prev) {
      if (!next.has(url)) releaseDitherUrl(url);
    }
    retainedBlobsRef.current = next;
  }, [displaySrc, underSrc, fadeArt]);

  useEffect(() => {
    return () => {
      for (const url of retainedBlobsRef.current) {
        releaseDitherUrl(url);
      }
      retainedBlobsRef.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    if (!displaySrc || displaySrc === lastRevealedRef.current) return;
    if (!fadeArt) {
      setRevealedSrc(displaySrc);
      return;
    }
    setUnderSrc(lastRevealedRef.current);
    // Never let the old art outstay a slow load.
    const timer = setTimeout(() => {
      lastRevealedRef.current = null;
      setUnderSrc(null);
    }, 900);
    return () => clearTimeout(timer);
  }, [displaySrc, fadeArt]);

  const fadeClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (fadeClearTimerRef.current) clearTimeout(fadeClearTimerRef.current);
    };
  }, []);

  const handleImgLoad = useCallback(() => {
    if (displaySrc) {
      markArtUrlLoaded(displaySrc);
      lastRevealedRef.current = displaySrc;
      setRevealedSrc(displaySrc);
      if (fadeClearTimerRef.current) clearTimeout(fadeClearTimerRef.current);
      fadeClearTimerRef.current = setTimeout(() => {
        fadeClearTimerRef.current = null;
        setUnderSrc(null);
      }, ART_FADE_MS + 40);
    }
  }, [displaySrc]);

  const isLocalProxied = Boolean(
    displaySrc && isSynapseProtocolUrl(displaySrc)
  );

  const containerStyle: React.CSSProperties = isNumericSize
    ? {
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        flexShrink: 0,
      }
    : {
        width: '100%',
        aspectRatio: '1 / 1',
      };

  const hasValidImage = Boolean(displaySrc) && !imgError;
  const playBtnSize = isNumericSize && size < 96 ? 28 : 40;

  return (
    <div
      className={className}
      onMouseEnter={onQuickPlay ? handleMouseEnter : undefined}
      onMouseLeave={onQuickPlay ? handleMouseLeave : undefined}
      style={{
        ...containerStyle,
        position: 'relative',
        overflow: 'hidden',
        background: 'var(--bg-elevated)',
        border: '1px solid var(--border-hairline)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {hasValidImage && underSrc && underSrc !== displaySrc && (
        <img
          aria-hidden="true"
          src={underSrc}
          alt=""
          draggable={false}
          onError={() => {
            lastRevealedRef.current = null;
            setUnderSrc(null);
          }}
          className={effectiveMode !== 'raw' ? 'pixelated' : undefined}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block',
          }}
        />
      )}
      {hasValidImage ? (
        <img
          src={displaySrc!}
          alt={alt}
          draggable={false}
          decoding="async"
          loading={eager || isLocalProxied || isAlreadyLoaded ? 'eager' : 'lazy'}
          onLoad={handleImgLoad}
          onError={handleImgError}
          className={effectiveMode !== 'raw' ? 'pixelated' : undefined}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block',
            position: 'relative',
            opacity: !fadeArt || revealedSrc === displaySrc ? 1 : 0,
            transition: [
              onQuickPlay ? 'transform 220ms ease' : null,
              fadeArt && revealedSrc === displaySrc ? `opacity ${ART_FADE_MS}ms ease` : null,
            ]
              .filter(Boolean)
              .join(', ') || undefined,
            transform: onQuickPlay && hovered ? 'scale(1.025)' : 'scale(1)',
          }}
        />
      ) : (
        <div
          aria-label={alt}
          style={{
            width: '100%',
            height: '100%',
            position: 'relative',
            background:
              'linear-gradient(135deg, color-mix(in srgb, var(--accent-secondary) 22%, var(--bg-surface-solid)) 0%, color-mix(in srgb, var(--accent-primary) 16%, var(--bg-elevated)) 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--ink-muted)',
          }}
        >
          <Disc3
            size={isNumericSize ? Math.max(16, Math.min(36, Math.round(size * 0.36))) : 34}
            strokeWidth={1.5}
            style={{ opacity: 0.6 }}
          />
        </div>
      )}

      {/* Subtle fine-art inner print border */}
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--ink-primary) 12%, transparent)',
          pointerEvents: 'none',
        }}
      />

      {/* Ultra-subtle inset fine-art passe-partout hairline when showRegistration is active */}
      {showInsetFrame && (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 5,
            border: '1px solid color-mix(in srgb, var(--ink-primary) 16%, transparent)',
            pointerEvents: 'none',
          }}
        />
      )}

      {/* Discreet pixel-art filter pill only when a non-raw print filter is active */}
      {showFilterPill && (
        <span
          className="font-pixel"
          style={{
            position: 'absolute',
            left: 8,
            bottom: 8,
            padding: '3px 7px',
            fontSize: 10,
            lineHeight: 1,
            fontWeight: 600,
            background: 'var(--bg-paper-plate)',
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
            border: '1px solid var(--border-strong)',
            color: 'var(--ink-primary)',
            pointerEvents: 'none',
            zIndex: 2,
          }}
        >
          {FILTER_LABELS[effectiveMode]}
        </span>
      )}

      {/* Tactile Quick Play button on hover */}
      {onQuickPlay && (
        <button
          type="button"
          aria-label={`Play ${alt}`}
          title={`Play ${alt}`}
          onClick={(e) => {
            e.stopPropagation();
            onQuickPlay(e);
          }}
          style={{
            position: 'absolute',
            right: 10,
            bottom: 10,
            width: playBtnSize,
            height: playBtnSize,
            borderRadius: '50%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--accent-primary)',
            color: 'var(--ink-on-primary)',
            border: '1.5px solid var(--ink-primary)',
            boxShadow: '3px 3px 0 0 color-mix(in srgb, var(--plate-shadow) 82%, transparent)',
            opacity: hovered ? 1 : 0,
            transform: hovered ? 'translateY(0) scale(1)' : 'translateY(6px) scale(0.92)',
            transition: 'opacity 140ms ease, transform 160ms ease',
            zIndex: 3,
          }}
        >
          <Play
            size={isNumericSize && size < 96 ? 12 : 17}
            fill="currentColor"
            strokeWidth={2}
            style={{ marginLeft: 2 }}
          />
        </button>
      )}
    </div>
  );
};

export const ArtworkPlate = React.memo(ArtworkPlateInner);
