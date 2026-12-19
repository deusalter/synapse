import React from 'react';
import { usePlayerStore } from '../../../stores/playerStore';
import { formatSourceCaption } from '../LyricsOverlay';
import { useDeviceLyricOffset, useLyricSyncStore, useTrackLyricOffset } from './lyricSync';
import type { LyricsStudioColors } from './LyricsStudioSection';

function formatOffsetMs(ms: number, zeroLabel: string): string {
  if (ms === 0) return zeroLabel;
  const sign = ms > 0 ? '+' : '−';
  const abs = Math.abs(ms);
  return abs < 1000 && abs % 100 !== 0 ? `${sign}${abs}ms` : `${sign}${(abs / 1000).toFixed(2).replace(/0$/, '')}s`;
}

/** Nudge lyric timing (per-track + per-output-device); also names where the lyrics came from. */
export const LyricSyncRow: React.FC<{ st: LyricsStudioColors }> = ({ st }) => {
  const lyrics = usePlayerStore((s) => s.lyrics);
  const trackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const outputDevice = usePlayerStore((s) => s.playbackPath?.outputDevice ?? null);
  const live = lyrics && trackId && lyrics.trackId === trackId ? lyrics : null;
  const synced = Boolean(live && (live.hasLineSync || live.hasWordSync));
  const offset = useTrackLyricOffset(live?.trackId);
  const deviceOffset = useDeviceLyricOffset(outputDevice);
  const nudge = useLyricSyncStore((s) => s.nudge);
  const reset = useLyricSyncStore((s) => s.reset);
  const nudgeDevice = useLyricSyncStore((s) => s.nudgeDevice);
  const resetDevice = useLyricSyncStore((s) => s.resetDevice);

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
  const stepFor = (e: React.MouseEvent) => (e.shiftKey ? 200 : 50);
  const label = formatOffsetMs(offset, 'In sync');
  const devLabel = formatOffsetMs(deviceOffset, 'Auto');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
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
            title="Lyrics later (−50ms, Shift −200ms)"
            onClick={(e) => live && nudge(live.trackId, -stepFor(e))}
            style={btn}
          >
            −
          </button>
          <button
            type="button"
            disabled={!synced || offset === 0}
            onClick={() => live && reset(live.trackId)}
            title={offset === 0 ? 'Lyrics are at their original timing' : 'Reset track timing'}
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
            title="Lyrics earlier (+50ms, Shift +200ms)"
            onClick={(e) => live && nudge(live.trackId, stepFor(e))}
            style={btn}
          >
            +
          </button>
        </div>
      </div>

      {outputDevice && (
        <div
          data-device-lyric-sync
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '5px 9px',
            border: `1px solid ${st.border}`,
            background: st.cardBg,
            borderRadius: st.radius,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
            <span style={{ fontFamily: 'var(--font-body)', fontSize: 11, fontWeight: 500, color: st.text }}>
              Output calibration
            </span>
            <span
              title={outputDevice}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 9,
                color: st.muted,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {outputDevice}
            </span>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              aria-label="Delay lyrics for this output device"
              title="Delay for Bluetooth/DAC (−50ms, Shift −200ms)"
              onClick={(e) => nudgeDevice(outputDevice, -stepFor(e))}
              style={{ ...btn, cursor: 'pointer', opacity: 1 }}
            >
              −
            </button>
            <button
              type="button"
              disabled={deviceOffset === 0}
              onClick={() => resetDevice(outputDevice)}
              title={deviceOffset === 0 ? 'Using automatic hardware latency' : 'Reset output calibration'}
              style={{
                ...btn,
                width: 62,
                fontSize: 10,
                opacity: 1,
                color: deviceOffset === 0 ? st.muted : st.accent,
                cursor: deviceOffset !== 0 ? 'pointer' : 'default',
              }}
            >
              {devLabel}
            </button>
            <button
              type="button"
              aria-label="Advance lyrics for this output device"
              title="Advance for this output (+50ms, Shift +200ms)"
              onClick={(e) => nudgeDevice(outputDevice, stepFor(e))}
              style={{ ...btn, cursor: 'pointer', opacity: 1 }}
            >
              +
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
