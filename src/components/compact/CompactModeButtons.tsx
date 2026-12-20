import React from 'react';
import { MicVocal, PictureInPicture2, Rows3 } from 'lucide-react';
import { useNavigationStore } from '../../stores/navigationStore';
import { useCompactMode } from './compactMode';

/**
 * Lightweight titlebar trigger buttons for Compact Modes (Lyrics Window / Mini Player)
 * and the 3-tier Vertical Companion mode (Art + Lyrics + Queue for vertical monitors).
 * Split out of CompactPlayer.tsx so TitleBar never defeats CompactPlayer's lazy chunk.
 */
export const CompactModeButtons: React.FC<{ height: number; ink: string; className?: string }> = ({
  height,
  ink,
  className,
}) => (
  <div className={`cmp-entry ${className ?? ''}`} data-no-drag="true" style={{ height }}>
    <button
      type="button"
      className="cmp-entry__btn"
      style={{ color: ink }}
      aria-label="Vertical companion"
      title="Vertical companion (Art + Lyrics + Queue)"
      onClick={() => useNavigationStore.getState().openPortraitCompanion()}
    >
      <Rows3 size={13} strokeWidth={2} />
    </button>
    <button
      type="button"
      className="cmp-entry__btn"
      style={{ color: ink }}
      aria-label="Lyrics window"
      title="Lyrics window"
      onClick={() => void useCompactMode.getState().enter('lyrics')}
    >
      <MicVocal size={13} strokeWidth={2} />
    </button>
    <button
      type="button"
      className="cmp-entry__btn"
      style={{ color: ink }}
      aria-label="Mini player"
      title="Mini player (always on top)"
      onClick={() => void useCompactMode.getState().enter('mini')}
    >
      <PictureInPicture2 size={13} strokeWidth={2} />
    </button>
  </div>
);
