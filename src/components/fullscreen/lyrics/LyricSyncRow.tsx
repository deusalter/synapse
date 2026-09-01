import React from 'react';
import { usePlayerStore } from '../../../stores/playerStore';
import { formatSourceCaption } from '../LyricsOverlay';
import { useLyricSyncStore, useTrackLyricOffset } from './lyricSync';
import type { LyricsStudioColors } from './LyricsStudioSection';

/** Nudge the current song's lyric timing; also names where the lyrics came from. */
export const LyricSyncRow: React.FC<{ st: LyricsStudioColors }> = ({ st }) => {
  const lyrics = usePlayerStore((s) => s.lyrics);
  const trackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const live = lyrics && trackId && lyrics.trackId === trackId ? lyrics : null;
  const synced = Boolean(live && (live.hasLineSync || live.hasWordSync));
  const offset = useTrackLyricOffset(live?.trackId);
  const nudge = useLyricSyncStore((s) => s.nudge);
  const reset = useLyricSyncStore((s) => s.reset);

  const btn: React.CSSProperties = {
    width: 26,
    height: 24,
    border: `1px solid ${st.border}`,
    background: st.cardBg,
    color: st.text,
    borderRadius: st.radius,
    fontFamily: 'var(--font-mono)',
    fontSize: 13,
    fontWeight: 700,
    cursor: synced ? 'pointer' : 'not-allowed',
    opacity: synced ? 1 : 0.5,
  };
  const label = offset === 0 ? 'In sync' : `${offset > 0 ? '+' : '−'}${(Math.abs(offset) / 1000).toFixed(1)}s`;

  return (
    <div
      data-lyric-sync
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: '6px 9px',
        border: `1px solid ${st.border}`,
        background: st.cardBg,
        borderRadius: st.radius,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
        <span style={{ fontFamily: 'var(--font-body)', fontSize: 11.5, fontWeight: 500, color: st.text }}>
          Lyric timing
        </span>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 9.5,
            color: st.muted,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {live ? formatSourceCaption(live) : 'No lyrics for this song'}
        </span>
      </div>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <button
          type="button"
          disabled={!synced}
          aria-label="Show lyrics later"
          title="Lyrics later (−0.2s)"
          onClick={() => live && nudge(live.trackId, -200)}
          style={btn}
        >
          −
        </button>
        <button
          type="button"
          disabled={!synced || offset === 0}
          onClick={() => live && reset(live.trackId)}
          title={offset === 0 ? 'Lyrics are at their original timing' : 'Reset timing'}
          style={{
            ...btn,
            width: 62,
            fontSize: 10,
            color: offset === 0 ? st.muted : st.accent,
            cursor: synced && offset !== 0 ? 'pointer' : 'default',
          }}
        >
          {label}
        </button>
        <button
          type="button"
          disabled={!synced}
          aria-label="Show lyrics earlier"
          title="Lyrics earlier (+0.2s)"
          onClick={() => live && nudge(live.trackId, 200)}
          style={btn}
        >
          +
        </button>
      </div>
    </div>
  );
};
