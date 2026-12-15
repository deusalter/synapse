import React from 'react';
import { ChevronUp, ListMusic, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { usePlayerStore } from '../../../stores/playerStore';
import { AddToPlaylistButton } from '../../views/_shared';
import { useNavigationStore } from '../../../stores/navigationStore';
import { SteppedVolumeControl } from './Volume';
import { player, STAGE_EASE, type StageWorld } from './stageShared';

const DOCK_VOLUME_WIDTH: Record<StageWorld, number> = {
  art_flood: 96,
  nous_os: 92,
  tdr_y2k: 96,
  te_deck: 100,
  acid_riso: 96,
  prismatic: 100,
  plaque: 100,
};

/** Sized by the dock's own key rules, not the button's inline defaults. Constant for the memo. */
const DOCK_ADD_STYLE: React.CSSProperties = { width: undefined, height: undefined };

const DockKey: React.FC<{ label: string; onClick: () => void; primary?: boolean; children: React.ReactNode }> = ({
  label,
  onClick,
  primary = false,
  children,
}) => (
  <button
    type="button"
    className={`fs-dock-btn ${primary ? 'fs-dock-play' : 'fs-dock-key'}`}
    aria-label={label}
    title={label}
    onClick={(e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      onClick();
    }}
  >
    {children}
  </button>
);

/**
 * Peek dock: while the stage is settled (idled out or hidden), movement fades this in over the
 * art. Playback, volume, queue and a way back to the full controls, all without changing the
 * layout underneath. It is drawn as a small piece of the current world's deck (see the
 * .fs-dock rules in stage.css): flat print fills, bevels, hardware keys or neon, never generic glass.
 */
export const StagePeekDock: React.FC<{
  shown: boolean;
  reduceMotion: boolean;
  world: StageWorld;
  onShowControls: () => void;
  onHoverChange: (hovered: boolean) => void;
  onActivity: () => void;
}> = ({ shown, reduceMotion, world, onShowControls, onHoverChange, onActivity }) => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const track = usePlayerStore((s) => s.currentTrack);
  const iconSize = world === 'te_deck' || world === 'nous_os' || world === 'tdr_y2k' ? 13 : 15;
  const divider = <span aria-hidden="true" className="fs-dock-divider" />;
  return (
    <div
      role="toolbar"
      aria-label="Playback"
      aria-hidden={!shown || undefined}
      className={`fs-dock fs-dock--${world}`}
      onPointerEnter={() => onHoverChange(true)}
      onPointerLeave={() => onHoverChange(false)}
      onPointerMove={onActivity}
      style={{
        opacity: shown ? 1 : 0,
        transform: `translate3d(-50%, ${shown || reduceMotion ? 0 : 10}px, 0)`,
        pointerEvents: shown ? 'auto' : 'none',
        visibility: shown ? 'visible' : 'hidden',
        transition: reduceMotion
          ? 'none'
          : `opacity 220ms ${STAGE_EASE}, transform 260ms cubic-bezier(0.16, 1, 0.3, 1), `
            + `visibility 0s linear ${shown ? 0 : 260}ms`,
      }}
    >
      <DockKey label="Previous" onClick={player.prev}>
        <SkipBack size={iconSize} fill="currentColor" />
      </DockKey>
      <DockKey label={isPlaying ? 'Pause (Space)' : 'Play (Space)'} onClick={player.togglePlayPause} primary>
        {isPlaying ? (
          <Pause size={iconSize + 1} fill="currentColor" />
        ) : (
          <Play size={iconSize + 1} fill="currentColor" style={{ marginLeft: 2 }} />
        )}
      </DockKey>
      <DockKey label="Next" onClick={player.next}>
        <SkipForward size={iconSize} fill="currentColor" />
      </DockKey>
      {divider}
      <SteppedVolumeControl world={world} width={DOCK_VOLUME_WIDTH[world]} />
      {divider}
      {track && (
        <AddToPlaylistButton
          track={track}
          placement="up"
          align="left"
          buttonClassName="fs-dock-btn fs-dock-key"
          buttonStyle={DOCK_ADD_STYLE}
        />
      )}
      <DockKey label="Up next (Q)" onClick={() => useNavigationStore.getState().toggleQueueDrawer()}>
        <ListMusic size={iconSize} />
      </DockKey>
      <button
        type="button"
        className="fs-dock-label"
        title="Show the full controls (H, or click the art)"
        onClick={(e) => {
          e.stopPropagation();
          e.currentTarget.blur();
          onShowControls();
        }}
      >
        <ChevronUp size={13} />
        Controls
      </button>
    </div>
  );
};
