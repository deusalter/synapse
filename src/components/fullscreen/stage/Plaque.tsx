import React from 'react';
import {
  AlignLeft, EyeOff, Heart, ListMusic, Pause, Play, Rows3, SkipBack, SkipForward, SlidersHorizontal, X,
} from 'lucide-react';
import { VISUALIZER_PALETTES } from '../../../visualizer/palettes';
import { useVisualizerStore } from '../../../stores/visualizerStore';
import { usePlayerStore } from '../../../stores/playerStore';
import { useNavigationStore } from '../../../stores/navigationStore';
import { AddToPlaylistButton } from '../../views/_shared';
import { VISUALIZER_FAMILY_META } from '../VisualizerControls';
import { StageScrubber } from './Scrubbers';
import { PopoverVolumeButton } from './Volume';
import { DeckArt, DeckShell } from './WorldDecks';
import { blurThen, chromeStyle, player, StageTime, useEffectivelyMuted, useIsFavorite } from './stageShared';

/*
 * Default fullscreen layout: a floating family / palette pill top-left and a sharp matte plaque
 * bottom-left (pairs with Synaptic Fluid / Infrared Signal and the right-hand serif lyrics).
 */

export const PlaqueTelemetryPill: React.FC<{
  visible: boolean;
  reduceMotion: boolean;
  onHoverChange: (hovered: boolean) => void;
}> = ({ visible, reduceMotion, onHoverChange }) => {
  const family = useVisualizerStore((s) => s.family);
  const palette = useVisualizerStore((s) => s.palette);
  const familyMeta = VISUALIZER_FAMILY_META.find((m) => m.id === family) ?? VISUALIZER_FAMILY_META[0];
  const palName = palette === 'album_auto' ? 'Album Auto' : (VISUALIZER_PALETTES[palette]?.name ?? palette);
  return (
    <div
      aria-hidden={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      className="fs-pill"
      style={chromeStyle(visible, reduceMotion, -6)}
    >
      <button
        type="button"
        className="fs-pill-family"
        onClick={blurThen(() => useVisualizerStore.getState().cycleFamily())}
        title="Click to cycle visualizer family (1–5)"
      >
        <span aria-hidden="true" className="fs-pill-dot" />
        <span>{familyMeta.name}</span>
      </button>
      <button
        type="button"
        className="fs-pill-palette"
        onClick={blurThen(() => useVisualizerStore.getState().cyclePalette())}
        title="Click to cycle color palette (P)"
      >
        {palName}
      </button>
    </div>
  );
};

const ACCENT = '#FF4D2A';
const INK_ON_ACCENT = '#12101A';

function plaqueKey(primary = false, active = false): React.CSSProperties {
  return {
    width: 28,
    height: 28,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: primary || active ? `1px solid ${ACCENT}` : '1px solid rgba(245, 239, 228, 0.22)',
    background: primary ? ACCENT : active ? 'rgba(255, 77, 42, 0.16)' : '#151321',
    color: primary ? INK_ON_ACCENT : active ? ACCENT : '#F2ECE0',
    cursor: 'pointer',
  };
}
/** Constant so the memoised AddToPlaylistButton doesn't re-render with the plaque. */
const ADD_BUTTON_STYLE = plaqueKey();

const PlaqueAction: React.FC<{
  active?: boolean;
  title: string;
  label?: string;
  onClick: () => void;
  icon: React.ReactNode;
  text?: string;
}> = ({ active = false, title, label, onClick, icon, text }) => (
  <button
    type="button"
    className="fs-pq-action"
    data-on={active || undefined}
    onClick={blurThen(onClick)}
    title={title}
    aria-label={label}
    style={text ? undefined : { width: 26, padding: 0 }}
  >
    {icon}
    {text && <span>{text}</span>}
  </button>
);

export const EditorialMattePlaque: React.FC<{
  visible: boolean;
  reduceMotion: boolean;
  controlsOpen: boolean;
  hasDisplayableLyrics: boolean;
  lyricsVisible: boolean;
  isPortrait?: boolean;
  onToggleControls: () => void;
  onToggleHud: () => void;
  onToggleLyrics: () => void;
  onToggleCompanion?: () => void;
  onExit: () => void;
  onHoverChange: (hovered: boolean) => void;
}> = (p) => {
  const track = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const isFavorite = useIsFavorite();
  const muted = useEffectivelyMuted();
  const queueOpen = useNavigationStore((s) => s.queueDrawerOpen);
  const family = useVisualizerStore((s) => s.family);

  const formatLine = track
    ? [
        track.format ? track.format.toUpperCase() : null,
        track.bitrateKbps ? `${track.bitrateKbps} kbps` : null,
        track.provider.charAt(0).toUpperCase() + track.provider.slice(1),
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Standby';

  return (
    <DeckShell world="plaque" label="Now Playing Plaque" {...p}>
      <div className="fs-pq-top">
        <DeckArt size={104} />
        <div className="fs-pq-meta">
          <div className="fs-pq-stack" style={{ gap: 3 }}>
            <h1 className="fs-pq-title">{track?.title || 'Silent Stage'}</h1>
            <div className="fs-pq-artist fs-ellip">{track?.artistName || '—'}</div>
          </div>
          <div className="fs-pq-stack" style={{ gap: 2 }}>
            <div className="fs-pq-album fs-ellip">{track?.albumTitle || ''}</div>
            <div className="fs-pq-format font-mono fs-ellip">{formatLine}</div>
          </div>
        </div>
      </div>

      <div className="fs-pq-scrub">
        <span className="fs-time fs-time--pos">
          <StageTime part="pos" />
        </span>
        <div style={{ flex: 1 }}>
          <StageScrubber look="te_deck" />
        </div>
        <span className="fs-time fs-time--dur">
          <StageTime part="dur" />
        </span>
      </div>

      <div className="fs-pq-row">
        <div className="fs-pq-group" style={{ gap: 4 }}>
          <button
            type="button"
            onClick={blurThen(player.prev)}
            aria-label="Previous"
            title="Previous"
            style={plaqueKey()}
          >
            <SkipBack size={12} />
          </button>
          <button
            type="button"
            onClick={blurThen(player.togglePlayPause)}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            style={plaqueKey(true)}
          >
            {isPlaying ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button type="button" onClick={blurThen(player.next)} aria-label="Next" title="Next" style={plaqueKey()}>
            <SkipForward size={12} />
          </button>
          <button
            type="button"
            disabled={!track}
            onClick={blurThen(player.toggleFavorite)}
            aria-label="Favorite"
            title={isFavorite ? 'Remove from Liked' : 'Like track'}
            style={plaqueKey(false, isFavorite)}
          >
            <Heart size={12} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>
          {track && (
            <AddToPlaylistButton
              track={track}
              compact
              placement="up"
              align="left"
              buttonClassName=""
              buttonStyle={ADD_BUTTON_STYLE}
            />
          )}
          <button
            type="button"
            onClick={blurThen(() => useNavigationStore.getState().toggleQueueDrawer())}
            aria-label="Up Next queue"
            title="Up Next queue (Q)"
            style={plaqueKey(false, queueOpen)}
          >
            <ListMusic size={12} />
          </button>
          <PopoverVolumeButton buttonStyle={plaqueKey(false, muted)} />
        </div>

        <div role="group" aria-label="Visualizer Family" className="fs-pq-group">
          {VISUALIZER_FAMILY_META.map((item) => (
            <button
              key={item.id}
              type="button"
              className="fs-pq-family"
              data-on={family === item.id || undefined}
              onClick={blurThen(() => useVisualizerStore.getState().setFamily(item.id))}
              title={`[${item.hotkey}] ${item.name}`}
            >
              {item.hotkey}
            </button>
          ))}
        </div>
      </div>

      <div className="fs-pq-row">
        <div className="fs-pq-group" style={{ gap: 5 }}>
          <PlaqueAction
            active={p.controlsOpen}
            title="Settings (C)"
            onClick={p.onToggleControls}
            icon={<SlidersHorizontal size={11} />}
            text="Settings"
          />
          {p.hasDisplayableLyrics && (
            <PlaqueAction
              active={p.lyricsVisible}
              title="Toggle Lyrics (L)"
              onClick={p.onToggleLyrics}
              icon={<AlignLeft size={11} />}
              text="Lyrics"
            />
          )}
          {p.isPortrait && p.onToggleCompanion && (
            <PlaqueAction
              title="Vertical Companion — Art + Lyrics + Queue (V)"
              onClick={p.onToggleCompanion}
              icon={<Rows3 size={11} />}
              text="Companion"
            />
          )}
        </div>
        <div className="fs-pq-group" style={{ gap: 5 }}>
          <PlaqueAction
            title="Hide Controls — keeps song info & lyrics visible (H)"
            label="Hide HUD Controls"
            onClick={p.onToggleHud}
            icon={<EyeOff size={11} />}
            text="Hide"
          />
          <PlaqueAction
            title="Exit Visualizer Stage (Esc)"
            label="Exit Visualizer Stage"
            onClick={p.onExit}
            icon={<X size={12} />}
          />
        </div>
      </div>
    </DeckShell>
  );
};
