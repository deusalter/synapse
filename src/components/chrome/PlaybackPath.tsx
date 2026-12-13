import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { Play } from 'lucide-react';
import { usePlayerStore } from '../../stores/playerStore';
import { usePresence } from '../../hooks/usePresence';
import type {
  PlaybackPath as PlaybackPathView,
  PlaybackSource as PlaybackPathSource,
  ProviderKind,
  Track,
} from '../../types/synapse';

/* ============================================================================
   PLAYBACK PATH: the one place that turns "what is actually coming out of the
   speakers" into labels. Transport, title bar, sidebar and track rows all read
   from here so the source wording never drifts between surfaces.
   ============================================================================ */

export type { PlaybackPathView, PlaybackPathSource };

/** The store keeps this reference stable while the path is unchanged. */
export function usePlaybackPath(): PlaybackPathView | null {
  return usePlayerStore((s) => s.playbackPath);
}

export function usePreviewAvailable(): boolean {
  return usePlayerStore((s) => s.previewAvailable);
}

export type PlaybackStatus = 'idle' | 'resolving' | 'buffering' | 'error' | 'playing' | 'paused';

export function usePlaybackStatus(): PlaybackStatus {
  return usePlayerStore((s) => {
    if (!s.currentTrack) return 'idle';
    if (s.error) return 'error';
    if (s.isBuffering) return s.playbackPath ? 'buffering' : 'resolving';
    return s.isPlaying ? 'playing' : 'paused';
  });
}

/** Catalog rows (public metadata) are matched to a real source only at playback. */
export function isCatalogProvider(provider: ProviderKind): boolean {
  return provider === 'deezer' || provider === 'musicbrainz';
}

const LOSSLESS = new Set(['flac', 'alac', 'wav', 'wave', 'aiff', 'aif', 'ape', 'wv', 'dsd', 'dsf', 'pcm']);

function isLosslessFormat(format: string | null | undefined): boolean {
  return Boolean(format && LOSSLESS.has(format.toLowerCase()));
}

const SOURCE_SHORT: Record<PlaybackPathSource, string> = {
  local: 'LOCAL',
  spotify: 'SPOTIFY',
  netease: 'NETEASE',
  preview: 'PREVIEW',
};

const SOURCE_NAME: Record<PlaybackPathSource, string> = {
  local: 'Local file',
  spotify: 'Spotify',
  netease: 'NetEase',
  preview: 'Preview clip',
};

/** "FLAC", "OGG 320K", "320K" or null. Bitrate only for lossy formats; lossless kbps is noise. */
function formatQuality(format: string | null | undefined, kbps: number | null | undefined): string | null {
  // Older catalog and session entries carry the requested rate in "OGG 320".
  const fmt = format ? format.toUpperCase().replace(/\s+\d+K?$/, '') : null;
  if (isLosslessFormat(format)) return fmt;
  const rate = kbps && kbps > 0 ? `${Math.round(kbps)}K` : null;
  if (fmt && rate) return `${fmt} ${rate}`;
  return fmt ?? rate;
}

export function formatKhz(hz: number | null | undefined): string | null {
  if (!hz || hz <= 0) return null;
  const khz = hz / 1000;
  return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`;
}

/** Badge text for a resolved path, e.g. "SPOTIFY · OGG 320K", "LOCAL · FLAC", "PREVIEW". */
export function pathLabel(path: PlaybackPathView): string {
  if (path.source === 'preview') return 'PREVIEW';
  const quality = formatQuality(path.format, path.bitrateKbps);
  return quality ? `${SOURCE_SHORT[path.source]} · ${quality}` : SOURCE_SHORT[path.source];
}

/**
 * Short source label for the current track. Before the path resolves, only states
 * what is actually known: catalog rows say nothing about format or preview yet.
 */
export function sourceLabel(
  track: Track | null,
  path: PlaybackPathView | null,
  status: PlaybackStatus,
  idleLabel = 'IDLE'
): string {
  if (!track) return idleLabel;
  if (status === 'error') return 'FAILED';
  if (path) return pathLabel(path);
  if (status === 'resolving') return 'LOADING';
  if (isCatalogProvider(track.provider)) return 'CATALOG';
  if (track.isPreviewOnly) return 'PREVIEW';
  const quality = formatQuality(track.format, track.bitrateKbps);
  const src = track.provider === 'netease' ? 'NETEASE' : track.provider.toUpperCase();
  return quality ? `${src} · ${quality}` : src;
}

export function useSourceLabel(idleLabel = 'IDLE'): string {
  const track = usePlayerStore(useShallow((s) => s.currentTrack));
  const path = usePlaybackPath();
  const status = usePlaybackStatus();
  return sourceLabel(track, path, status, idleLabel);
}

/** Stamp-tag class for a resolved source, matching the provider tags used in lists. */
export function pathTagClass(source: PlaybackPathSource): string {
  switch (source) {
    case 'local':
      return 'stamp-tag stamp-tag--accent';
    case 'spotify':
      return 'stamp-tag stamp-tag--ochre';
    case 'netease':
      return 'stamp-tag stamp-tag--cobalt';
    default:
      return 'stamp-tag';
  }
}

export function pathSourceName(source: PlaybackPathSource): string {
  return SOURCE_NAME[source];
}

const SOURCE_TAG: Record<PlaybackPathSource, string> = {
  local: 'Local',
  spotify: 'Spotify',
  netease: 'NetEase',
  preview: 'Preview',
};

/** List-tag wording for a resolved source, matching providerLabel() for real providers. */
export function pathSourceTag(source: PlaybackPathSource): string {
  return SOURCE_TAG[source];
}

const STATUS_TEXT: Record<PlaybackStatus, string> = {
  idle: 'Idle',
  resolving: 'Finding a stream',
  buffering: 'Buffering',
  error: 'Playback failed',
  playing: 'Playing',
  paused: 'Paused',
};

/* ============================================================================
   PLAY PREVIEW ACTION
   ============================================================================ */

/** The store action toasts its own failures and ignores repeat clicks while in flight. */
function usePlayPreviewAction(): () => void {
  const playPreview = usePlayerStore((s) => s.playPreview);
  return useCallback(() => void playPreview(), [playPreview]);
}

/* ============================================================================
   QUALITY BADGE (clickable) + PATH DETAILS POPOVER
   ============================================================================ */

export interface QualityBadgeProps {
  /** Label when nothing is loaded ("IDLE", "STANDBY"). */
  idleLabel?: string;
  /** Opens above the badge (transport) or below it (title bar, sidebar). */
  placement?: 'up' | 'down';
  /** Which badge edge the popover lines up with. */
  align?: 'left' | 'right';
  /** The skin's own badge look; the badge never imposes colors of its own. */
  className?: string;
  style?: React.CSSProperties;
  /** Overrides merged onto the badge while playback has failed. */
  errorStyle?: React.CSSProperties;
  /** Look for the failure-state "Preview" action; defaults to the badge look. */
  actionStyle?: React.CSSProperties;
  actionClassName?: string;
}

const DEFAULT_ERROR_STYLE: React.CSSProperties = { color: 'var(--accent-danger)' };

const POPOVER_WIDTH = 268;
const POPOVER_GAP = 6;
const VIEWPORT_PAD = 8;

const QualityBadgeInner: React.FC<QualityBadgeProps> = ({
  idleLabel = 'IDLE',
  placement = 'up',
  align = 'left',
  className,
  style,
  errorStyle = DEFAULT_ERROR_STYLE,
  actionStyle,
  actionClassName,
}) => {
  const track = usePlayerStore(useShallow((s) => s.currentTrack));
  const path = usePlaybackPath();
  const status = usePlaybackStatus();
  const previewAvailable = usePreviewAvailable();
  const playPreview = usePlayPreviewAction();
  const label = sourceLabel(track, path, status, idleLabel);

  const [open, setOpen] = useState(false);
  const presence = usePresence(open, 120);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  const showPreviewAction = status === 'error' && previewAvailable;

  // Nothing to inspect: close if the track goes away while open.
  useEffect(() => {
    if (!track) setOpen(false);
  }, [track]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const dotColor = status === 'error' ? 'var(--accent-danger)' : 'currentColor';
  const dotOpacity = status === 'idle' ? 0.3 : status === 'paused' ? 0.55 : 1;
  const dotPulse = status === 'buffering' || status === 'resolving';

  const ariaLabel = track
    ? `Playback: ${label}, ${STATUS_TEXT[status].toLowerCase()}. Show playback path details`
    : 'Playback path: nothing playing';

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0, minWidth: 0 }}>
      <button
        ref={triggerRef}
        type="button"
        className={className}
        disabled={!track}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={track ? `${STATUS_TEXT[status]} · details` : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          cursor: track ? 'pointer' : 'default',
          whiteSpace: 'nowrap',
          maxWidth: 200,
          ...style,
          ...(status === 'error' ? errorStyle : null),
        }}
      >
        <span
          aria-hidden="true"
          className={dotPulse ? 'led-live' : undefined}
          style={{
            width: 5,
            height: 5,
            flexShrink: 0,
            background: dotColor,
            opacity: dotOpacity,
            animationDuration: dotPulse ? '0.9s' : undefined,
          }}
        />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
      </button>

      {showPreviewAction && (
        <button
          type="button"
          className={actionClassName ?? className}
          onClick={(e) => {
            e.stopPropagation();
            playPreview();
          }}
          aria-label={`Full stream unavailable. Play preview of ${track?.title ?? 'this track'}`}
          title="Full stream unavailable · play preview"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            ...(actionStyle ?? style),
          }}
        >
          <Play size={9} fill="currentColor" aria-hidden="true" />
          <span>PREVIEW</span>
        </button>
      )}

      {presence.mounted && track && (
        <PlaybackPathPopover
          id={popoverId}
          anchorRef={triggerRef}
          placement={placement}
          align={align}
          closing={presence.closing}
          track={track}
          path={path}
          status={status}
          previewAvailable={previewAvailable}
          onPlayPreview={() => {
            playPreview();
            close(true);
          }}
          onClose={close}
        />
      )}
    </span>
  );
};

export const QualityBadge = React.memo(QualityBadgeInner);

interface PlaybackPathPopoverProps {
  id: string;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  placement: 'up' | 'down';
  align: 'left' | 'right';
  closing: boolean;
  track: Track;
  path: PlaybackPathView | null;
  status: PlaybackStatus;
  previewAvailable: boolean;
  onPlayPreview: () => void;
  onClose: (restoreFocus: boolean) => void;
}

const PlaybackPathPopover: React.FC<PlaybackPathPopoverProps> = ({
  id,
  anchorRef,
  placement,
  align,
  closing,
  track,
  path,
  status,
  previewAvailable,
  onPlayPreview,
  onClose,
}) => {
  const error = usePlayerStore((s) => s.error);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties>({ visibility: 'hidden' });

  // Fixed position from the anchor so clipped transport/sidebar containers can't cut it off.
  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = align === 'left' ? r.left : r.right - POPOVER_WIDTH;
      left = Math.min(Math.max(VIEWPORT_PAD, left), vw - POPOVER_WIDTH - VIEWPORT_PAD);
      setPos(
        placement === 'up'
          ? { left, bottom: Math.max(VIEWPORT_PAD, vh - r.top + POPOVER_GAP) }
          : { left, top: Math.min(vh - VIEWPORT_PAD, r.bottom + POPOVER_GAP) }
      );
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchorRef, placement, align]);

  // Focus moves into the dialog on open; Escape, outside click and focus leaving close it.
  useEffect(() => {
    if (closing) return;
    panelRef.current?.focus({ preventScroll: true });
  }, [closing]);

  useEffect(() => {
    if (closing) return;
    const inside = (node: EventTarget | null) =>
      node instanceof Node &&
      (panelRef.current?.contains(node) || anchorRef.current?.contains(node));
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target)) onClose(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        onClose(true);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!inside(e.target)) onClose(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [closing, anchorRef, onClose]);

  const rows: Array<{ k: string; v: string }> = [];
  if (path) {
    rows.push({ k: 'Source', v: pathSourceName(path.source) });
    const fmt = path.format ? path.format.toUpperCase() : null;
    if (fmt) rows.push({ k: 'Format', v: isLosslessFormat(path.format) ? `${fmt} · lossless` : fmt });
    if (path.bitrateKbps && path.bitrateKbps > 0) {
      rows.push({ k: 'Bitrate', v: `${Math.round(path.bitrateKbps)} kbps` });
    }
    const srcRate = formatKhz(path.sourceSampleRate);
    const outRate = formatKhz(path.outputSampleRate);
    if (srcRate && outRate && path.sourceSampleRate !== path.outputSampleRate) {
      rows.push({ k: 'Sample rate', v: `${srcRate} → ${outRate}` });
    } else if (srcRate || outRate) {
      rows.push({ k: 'Sample rate', v: (srcRate ?? outRate) as string });
    }
    if (path.outputDevice) rows.push({ k: 'Output', v: path.outputDevice });
  } else {
    rows.push({
      k: 'Source',
      v: status === 'error' ? 'No stream' : status === 'resolving' ? 'Finding a stream…' : 'Not resolved yet',
    });
  }
  if (isCatalogProvider(track.provider) && (!path || path.source !== 'preview')) {
    rows.push({ k: 'Matched', v: 'From catalog listing' });
  }

  const resampled =
    path?.sourceSampleRate && path.outputSampleRate && path.sourceSampleRate !== path.outputSampleRate;

  const panel = (
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-label="Playback path"
      tabIndex={-1}
      className={`print-plate print-plate--offset ${closing ? 'synapse-popover-exit' : 'synapse-popover-enter'}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: 'fixed',
        ...pos,
        width: POPOVER_WIDTH,
        background: 'var(--bg-elevated)',
        color: 'var(--ink-primary)',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
        zIndex: 460,
        padding: 11,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        outline: 'none',
        transformOrigin: placement === 'up' ? 'bottom' : 'top',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingBottom: 7,
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.04em', color: 'var(--ink-secondary)' }}>
          Playback path
        </span>
        <span
          role="status"
          className="font-mono"
          style={{
            fontSize: 10,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            color: status === 'error' ? 'var(--accent-danger)' : 'var(--ink-muted)',
          }}
        >
          <span
            aria-hidden="true"
            className={status === 'buffering' || status === 'resolving' ? 'led-live' : undefined}
            style={{
              width: 5,
              height: 5,
              background:
                status === 'error'
                  ? 'var(--accent-danger)'
                  : status === 'playing'
                    ? 'var(--accent-primary)'
                    : 'currentColor',
            }}
          />
          {STATUS_TEXT[status]}
        </span>
      </div>

      <dl
        style={{
          margin: 0,
          display: 'grid',
          gridTemplateColumns: 'auto minmax(0, 1fr)',
          columnGap: 12,
          rowGap: 5,
          fontSize: 12,
        }}
      >
        {rows.map((row) => (
          <React.Fragment key={row.k}>
            <dt style={{ color: 'var(--ink-muted)' }}>{row.k}</dt>
            <dd
              className="font-mono"
              style={{
                margin: 0,
                textAlign: 'right',
                color: 'var(--ink-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 11.5,
              }}
              title={row.v}
            >
              {row.v}
            </dd>
          </React.Fragment>
        ))}
      </dl>

      {(path?.reason || resampled) && (
        <p style={{ margin: 0, fontSize: 11, lineHeight: 1.4, color: 'var(--ink-muted)' }}>
          {path?.reason}
          {path?.reason && resampled ? ' ' : ''}
          {resampled ? 'Resampled for the output device.' : ''}
        </p>
      )}

      {status === 'error' && error && (
        <p
          role="alert"
          style={{ margin: 0, fontSize: 11, lineHeight: 1.4, color: 'var(--accent-danger)', overflowWrap: 'anywhere' }}
        >
          {error}
        </p>
      )}

      {status === 'error' && previewAvailable && (
        <button
          type="button"
          className="btn btn--primary"
          onClick={onPlayPreview}
          aria-label={`Full stream unavailable. Play preview of ${track.title}`}
          style={{ width: '100%', padding: '6px 10px', fontSize: 11.5, justifyContent: 'center' }}
        >
          <Play size={11} fill="currentColor" aria-hidden="true" /> Play preview
        </button>
      )}
    </div>
  );

  return createPortal(panel, document.body);
};

/* ============================================================================
   ROW SOURCE TAG: what a list row may honestly claim about its audio
   ============================================================================ */

export interface RowAudioInfo {
  /** Tag to show in the row's format slot, or null. */
  format: { label: string; className: string } | null;
  /** Whether the inline "Preview" stamp next to the title is truthful. */
  showPreviewStamp: boolean;
}

/**
 * The active row reports the resolved path. Other rows only show what their own
 * provider guarantees: catalog rows may still match Spotify or a local file, so
 * they promise neither a format nor a preview.
 */
export function rowAudioInfo(track: Track, activePath: PlaybackPathView | null): RowAudioInfo {
  if (activePath) {
    return {
      format: { label: pathLabel(activePath), className: pathTagClass(activePath.source) },
      showPreviewStamp: false,
    };
  }
  if (isCatalogProvider(track.provider)) return { format: null, showPreviewStamp: false };
  const quality = formatQuality(track.format, track.bitrateKbps);
  return {
    format: quality ? { label: quality, className: 'stamp-tag' } : null,
    showPreviewStamp: Boolean(track.isPreviewOnly),
  };
}
