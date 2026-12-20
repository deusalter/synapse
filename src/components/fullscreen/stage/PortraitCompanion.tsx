import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Heart,
  ListMusic,
  ListStart,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Rows3,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import type { LyricsDocument, ThemeId, Track } from '../../../types/synapse';
import { usePlayerStore } from '../../../stores/playerStore';
import { useThemeStore } from '../../../stores/themeStore';
import { ArtworkPlate } from '../../visual/ArtworkPlate';
import { AddToPlaylistButton } from '../../views/_shared';
import { LyricsOverlay } from '../LyricsOverlay';
import type { LyricsFontMode } from '../VisualizerControls';
import { StageScrubber } from './Scrubbers';
import { PopoverVolumeButton } from './Volume';
import { blurThen, formatTimeMs, player, StageTime, useEffectivelyMuted, useIsFavorite } from './stageShared';
import { isMac } from '../../../services/platform';

interface PortraitCompanionProps {
  theme: ThemeId;
  lyrics: LyricsDocument | null;
  showLyrics: boolean;
  keepLyricsHeight: boolean;
  lyricsPending: boolean;
  isInstrumental: boolean;
  showTranslations: boolean;
  showRomanization: boolean;
  resolvedLyricsFont: LyricsFontMode;
  controlsOpen: boolean;
  queueCollapsed: boolean;
  onToggleQueueCollapsed: () => void;
  reserveTopRight: number;
  onSeek: (ms: number) => void;
  onToggleControls: () => void;
  onSwitchToPoster: () => void;
  onExit: () => void;
}

const COMPANION_KEY_STYLE: React.CSSProperties = {
  width: 30,
  height: 30,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: '1px solid rgba(245, 239, 228, 0.22)',
  background: 'rgba(18, 16, 28, 0.84)',
  color: '#f4f0e6',
  cursor: 'pointer',
};

const CompanionQueueRow: React.FC<{
  track: Track;
  index: number;
  queueIndex: number;
  priority: boolean;
  isNext: boolean;
}> = React.memo(({ track, index, queueIndex, priority, isNext }) => (
  <div
    className={`fs-comp-qrow${isNext ? ' fs-comp-qrow--next' : ''}${priority ? ' fs-comp-qrow--prio' : ''}`}
    role="button"
    tabIndex={0}
    onClick={() => void usePlayerStore.getState().queueJump(index)}
    onKeyDown={(e) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        void usePlayerStore.getState().queueJump(index);
      }
    }}
    title={`Play ${track.title}`}
  >
    <div className="fs-comp-qart">
      <ArtworkPlate url={track.artworkUrl} alt="" size={36} showRegistration={false} />
    </div>
    <div className="fs-comp-qtext">
      <div className="fs-comp-qtitle fs-ellip">{track.title}</div>
      <div className="fs-comp-qartist fs-ellip">{track.artistName}</div>
    </div>
    <span className="fs-comp-qdur font-mono">{formatTimeMs(track.durationMs)}</span>
    <div
      className="fs-comp-qacts"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {!isNext && (
        <button
          type="button"
          className="fs-comp-qbtn"
          title="Play next"
          aria-label={`Play ${track.title} next`}
          onClick={() => void usePlayerStore.getState().queueMove(index, queueIndex + 1)}
        >
          <ListStart size={12} />
        </button>
      )}
      <button
        type="button"
        className="fs-comp-qbtn fs-comp-qbtn--danger"
        title="Remove from queue"
        aria-label={`Remove ${track.title} from queue`}
        onClick={() => void usePlayerStore.getState().queueRemove(index)}
      >
        <X size={12} />
      </button>
    </div>
  </div>
));

/**
 * 3-tier vertical companion mode designed for portrait side monitors:
 *   1. Top deck: large album sleeve + editorial metadata + scrubber + transport
 *   2. Middle zone: live synced lyrics (collapses gracefully when instrumental)
 *   3. Bottom panel: interactive Up Next queue (expandable/collapsible)
 * Renders directly over FullscreenStage's live WebGL2 visualizer canvas.
 */
export const PortraitCompanion: React.FC<PortraitCompanionProps> = ({
  theme,
  lyrics,
  showLyrics,
  keepLyricsHeight,
  lyricsPending,
  isInstrumental,
  showTranslations,
  showRomanization,
  resolvedLyricsFont,
  controlsOpen,
  queueCollapsed,
  onToggleQueueCollapsed,
  reserveTopRight,
  onSeek,
  onToggleControls,
  onSwitchToPoster,
  onExit,
}) => {
  const track = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const priorityCount = usePlayerStore((s) => s.priorityCount);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const isFavorite = useIsFavorite();
  const muted = useEffectivelyMuted();
  const [confirmClear, setConfirmClear] = useState(false);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
    },
    []
  );

  const handleClearQueue = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      clearTimerRef.current = setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
    setConfirmClear(false);
    void usePlayerStore.getState().queueClear();
  };

  const upNextEntries = useMemo(() => {
    const start = Math.max(0, queueIndex + 1);
    const items: Array<{ track: Track; index: number; priority: boolean }> = [];
    for (let i = start; i < queue.length; i++) {
      items.push({
        track: queue[i],
        index: i,
        priority: i - start < priorityCount,
      });
    }
    return items;
  }, [queue, queueIndex, priorityCount]);

  const remainingMs = useMemo(
    () => upNextEntries.reduce((sum, e) => sum + (e.track.durationMs || 0), 0),
    [upNextEntries]
  );

  const formatLine = track
    ? [
        track.albumTitle || null,
        track.releaseYear ? String(track.releaseYear) : null,
        track.format ? track.format.toUpperCase() : null,
        track.bitrateKbps ? `${track.bitrateKbps} kbps` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Standby';

  const RepeatIcon = repeatMode === 'one' ? Repeat1 : Repeat;
  const scrubberLook =
    theme === 'art_flood'
      ? 'hairline'
      : theme === 'acid_riso' || theme === 'prismatic' || theme === 'nous_os' || theme === 'tdr_y2k'
        ? theme
        : 'te_deck';

  return (
    <div className="fs-companion" aria-label="Vertical Companion">
      {/* Minimal Top Bar */}
      <header
        className="fs-comp-header"
        style={{
          paddingRight: isMac ? 14 : Math.max(14, reserveTopRight + 10),
          paddingLeft: isMac ? 'max(14px, var(--mac-traffic-inset, 0px))' : 14,
        }}
      >
        <div className="fs-comp-hgroup">
          <button
            type="button"
            className="fs-comp-hbtn"
            onClick={blurThen(onExit)}
            title="Back to library (Esc)"
          >
            <ArrowLeft size={13} />
            <span>Library</span>
          </button>
        </div>

        <div className="fs-comp-hgroup">
          <button
            type="button"
            className="fs-comp-hbtn fs-comp-hbtn--active"
            onClick={blurThen(onSwitchToPoster)}
            title="Switch to Poster Stage (V)"
          >
            <Rows3 size={12} />
            <span>Poster Stage</span>
          </button>
          <button
            type="button"
            className={`fs-comp-hbtn${controlsOpen ? ' fs-comp-hbtn--accent' : ''}`}
            aria-pressed={controlsOpen}
            onClick={blurThen(onToggleControls)}
            title="Visualizer & Lyrics Settings (C)"
          >
            <SlidersHorizontal size={12} />
            <span>Settings</span>
          </button>
        </div>
      </header>

      {/* TIER 1: NOW PLAYING HERO DECK */}
      <section className="fs-comp-hero" aria-label="Now Playing">
        <div className="fs-comp-hero-top">
          <div className="fs-comp-cover">
            <ArtworkPlate
              url={track?.artworkUrl}
              alt={track?.albumTitle || track?.title || 'Now Playing'}
              size={148}
              mode={artworkMode}
            />
          </div>

          <div className="fs-comp-meta">
            <div className="fs-comp-meta-text">
              <h1 className="fs-comp-title">{track?.title || 'Silent Stage'}</h1>
              <div className="fs-comp-artist fs-ellip">{track?.artistName || '—'}</div>
              <div className="fs-comp-sub font-mono fs-ellip">{formatLine}</div>
            </div>

            <div className="fs-comp-controls">
              <div className="fs-comp-transport" role="group" aria-label="Playback Controls">
                <button
                  type="button"
                  className="fs-comp-key"
                  data-on={shuffle || undefined}
                  aria-pressed={shuffle}
                  onClick={blurThen(player.toggleShuffle)}
                  aria-label="Shuffle"
                  title={shuffle ? 'Shuffle On' : 'Shuffle Off'}
                >
                  <Shuffle size={13} />
                </button>
                <button
                  type="button"
                  className="fs-comp-key"
                  onClick={blurThen(player.prev)}
                  aria-label="Previous"
                  title="Previous"
                >
                  <SkipBack size={14} />
                </button>
                <button
                  type="button"
                  className="fs-comp-key fs-comp-key--play"
                  onClick={blurThen(player.togglePlayPause)}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                >
                  {isPlaying ? <Pause size={15} /> : <Play size={15} />}
                </button>
                <button
                  type="button"
                  className="fs-comp-key"
                  onClick={blurThen(player.next)}
                  aria-label="Next"
                  title="Next"
                >
                  <SkipForward size={14} />
                </button>
                <button
                  type="button"
                  className="fs-comp-key"
                  data-on={repeatMode !== 'off' || undefined}
                  aria-pressed={repeatMode !== 'off'}
                  onClick={blurThen(player.cycleRepeat)}
                  aria-label={`Repeat: ${repeatMode}`}
                  title={`Repeat: ${repeatMode}`}
                >
                  <RepeatIcon size={13} />
                </button>
              </div>

              <div className="fs-comp-extras">
                <button
                  type="button"
                  className="fs-comp-key"
                  data-on={isFavorite || undefined}
                  aria-pressed={isFavorite}
                  disabled={!track}
                  onClick={blurThen(player.toggleFavorite)}
                  aria-label="Favorite"
                  title={isFavorite ? 'Remove from Liked' : 'Like track'}
                >
                  <Heart size={13} fill={isFavorite ? 'currentColor' : 'none'} />
                </button>
                {track && (
                  <AddToPlaylistButton
                    track={track}
                    compact
                    placement="down"
                    align="right"
                    buttonClassName=""
                    buttonStyle={COMPANION_KEY_STYLE}
                  />
                )}
                <PopoverVolumeButton
                  align="right"
                  buttonStyle={{
                    ...COMPANION_KEY_STYLE,
                    color: muted ? 'var(--accent-primary, #ff4d2a)' : '#f4f0e6',
                    borderColor: muted ? 'var(--accent-primary, #ff4d2a)' : 'rgba(245, 239, 228, 0.22)',
                  }}
                />
              </div>
            </div>
          </div>
        </div>

        <div className="fs-comp-scrub">
          <span className="fs-time fs-time--pos">
            <StageTime part="pos" />
          </span>
          <div style={{ flex: 1 }}>
            <StageScrubber look={scrubberLook} />
          </div>
          <span className="fs-time fs-time--dur">
            <StageTime part="dur" />
          </span>
        </div>
      </section>

      {/* TIER 2: LIVE SYNCED LYRICS STAGE */}
      <section
        className={`fs-comp-lyrics${!keepLyricsHeight && (!showLyrics || !lyrics) ? ' fs-comp-lyrics--empty' : ''}`}
        aria-label="Lyrics"
      >
        {showLyrics && lyrics ? (
          <LyricsOverlay
            key={lyrics.trackId}
            lyrics={lyrics}
            showTranslations={showTranslations}
            showRomanization={showRomanization}
            onSeek={onSeek}
            paddingBottom={36}
            centered
            portrait
            fontOverride={resolvedLyricsFont}
          />
        ) : lyricsPending && keepLyricsHeight ? (
          <div className="fs-comp-instrumental">
            <Sparkles size={14} />
            <span className="font-mono">SYNCING LYRICS…</span>
          </div>
        ) : (
          <div className="fs-comp-instrumental">
            <Sparkles size={14} />
            <span className="font-mono">
              {isInstrumental ? 'INSTRUMENTAL · LIVE VISUALIZER' : 'LIVE VISUALIZER'}
            </span>
          </div>
        )}
      </section>

      {/* TIER 3: INTERACTIVE UP NEXT QUEUE */}
      <section
        className={`fs-comp-queue${queueCollapsed ? ' fs-comp-queue--collapsed' : ''}${
          !keepLyricsHeight && (!showLyrics || !lyrics) ? ' fs-comp-queue--tall' : ''
        }`}
        aria-label="Up Next Queue"
      >
        <div className="fs-comp-qhead">
          <button
            type="button"
            className="fs-comp-qtoggle"
            onClick={blurThen(onToggleQueueCollapsed)}
            aria-expanded={!queueCollapsed}
            title="Toggle Up Next panel (Q)"
          >
            <ListMusic size={13} />
            <span className="font-mono">UP NEXT</span>
            <span className="fs-comp-qcount font-mono">
              {upNextEntries.length}
              {remainingMs > 0 ? ` · ${formatTimeMs(remainingMs)}` : ''}
            </span>
            {queueCollapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>

          {upNextEntries.length > 0 && !queueCollapsed && (
            <button
              type="button"
              className="fs-comp-qclear font-mono"
              data-confirm={confirmClear || undefined}
              onClick={blurThen(handleClearQueue)}
            >
              {confirmClear ? 'Clear all?' : 'Clear'}
            </button>
          )}
        </div>

        {!queueCollapsed && (
          <div className="fs-comp-qlist">
            {upNextEntries.length === 0 ? (
              <div className="fs-comp-qempty font-mono">
                Queue is empty — switch to Library to add albums or tracks.
              </div>
            ) : (
              upNextEntries.slice(0, 60).map((entry, idx) => (
                <CompanionQueueRow
                  key={`${entry.track.id}-${entry.index}`}
                  track={entry.track}
                  index={entry.index}
                  queueIndex={queueIndex}
                  priority={entry.priority}
                  isNext={idx === 0}
                />
              ))
            )}
            {upNextEntries.length > 60 && (
              <div className="fs-comp-qmore font-mono">
                +{upNextEntries.length - 60} more in queue
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
