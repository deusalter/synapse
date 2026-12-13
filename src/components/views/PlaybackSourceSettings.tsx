import React, { useRef, useState } from 'react';
import type { PlaybackPath, PlaybackPreference } from '../../types/synapse';
import { usePlayerStore } from '../../stores/playerStore';

const PREFERENCE_OPTIONS: Array<{ id: PlaybackPreference; title: string; spec: string }> = [
  { id: 'auto', title: 'Best available', spec: 'Local lossless → Spotify → local lossy' },
  { id: 'local', title: 'Prefer local files', spec: 'A matching file from your library first' },
  { id: 'spotify', title: 'Prefer Spotify', spec: 'Stream from Spotify first when it has the track' },
];

const SOURCE_LABEL: Record<PlaybackPath['source'], string> = {
  local: 'Local file',
  spotify: 'Spotify',
  netease: 'NetEase',
  preview: '30-second preview',
};

function formatKhz(hz: number): string {
  const khz = hz / 1000;
  return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`;
}

function describePath(path: PlaybackPath): string {
  const parts: string[] = [SOURCE_LABEL[path.source] ?? path.source];
  const quality = [path.format, path.bitrateKbps ? `${path.bitrateKbps} kbps` : null]
    .filter(Boolean)
    .join(' ');
  if (quality) parts.push(quality);
  if (path.sourceSampleRate && path.outputSampleRate && path.sourceSampleRate !== path.outputSampleRate) {
    parts.push(`${formatKhz(path.sourceSampleRate)} → ${formatKhz(path.outputSampleRate)}`);
  } else if (path.outputSampleRate || path.sourceSampleRate) {
    parts.push(formatKhz((path.outputSampleRate ?? path.sourceSampleRate)!));
  }
  if (path.outputDevice) parts.push(path.outputDevice);
  return parts.join(' · ');
}

/** Isolated subscriber: re-renders only when the resolved path itself changes. */
const NowPlayingPath: React.FC = React.memo(() => {
  const path = usePlayerStore((s) => s.playbackPath);
  return (
    <div
      data-playback-path
      style={{
        padding: '8px 12px',
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-hairline)',
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
      }}
    >
      <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
        Playing now
      </span>
      {path ? (
        <>
          <span className="font-mono" style={{ fontSize: 12, color: 'var(--ink-primary)' }}>
            {describePath(path)}
          </span>
          {path.reason && (
            <span style={{ fontSize: 11.5, color: 'var(--ink-secondary)', lineHeight: 1.45 }}>{path.reason}</span>
          )}
        </>
      ) : (
        <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Nothing is loaded.</span>
      )}
    </div>
  );
});

export const PlaybackSourceSettings: React.FC = () => {
  const stored = usePlayerStore((s) => s.settings?.playbackPreference ?? 'auto');
  const updateSettings = usePlayerStore((s) => s.updateSettings);
  const pushToast = usePlayerStore((s) => s.pushToast);
  // Shown immediately while the save is in flight; cleared once settings catch up.
  const [pending, setPending] = useState<PlaybackPreference | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const saveSeq = useRef(0);

  const selected = pending ?? stored;

  const choose = async (next: PlaybackPreference) => {
    if (next === selected) return;
    const seq = ++saveSeq.current;
    setPending(next);
    try {
      await updateSettings({ playbackPreference: next });
    } catch (err) {
      pushToast(
        'error',
        `Couldn't save the playback source: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      // Only the latest choice clears the optimistic value (arrow keys can fire several saves).
      if (seq === saveSeq.current) setPending(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent, index: number) => {
    const last = PREFERENCE_OPTIONS.length - 1;
    let target: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') target = index === last ? 0 : index + 1;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') target = index === 0 ? last : index - 1;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = last;
    if (target === null) return;
    e.preventDefault();
    optionRefs.current[target]?.focus();
    void choose(PREFERENCE_OPTIONS[target].id);
  };

  return (
    <div
      data-playback-preference
      style={{
        padding: '12px 14px',
        marginBottom: 14,
        background: 'var(--bg-elevated)',
        border: '1px solid var(--border-hairline)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div>
        <div id="playback-preference-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink-primary)' }}>
          Source for catalog tracks
        </div>
        <div id="playback-preference-hint" style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
          Catalog tracks are songs from Discover, search and album pages that need a playable match. Songs you
          pick from Local, Spotify or NetEase always play from that source. If a full track can't play, you can
          choose a 30-second preview from the player.
        </div>
      </div>

      <div
        role="radiogroup"
        aria-labelledby="playback-preference-label"
        aria-describedby="playback-preference-hint"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 8 }}
      >
        {PREFERENCE_OPTIONS.map((opt, i) => {
          const active = selected === opt.id;
          return (
            <button
              key={opt.id}
              ref={(el) => {
                optionRefs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              data-playback-preference-option={opt.id}
              onClick={() => void choose(opt.id)}
              onKeyDown={(e) => onKeyDown(e, i)}
              style={{
                textAlign: 'left',
                padding: '10px 12px',
                background: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-hairline)',
                boxShadow: active ? '3px 3px 0 0 var(--accent-primary)' : 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                color: 'var(--ink-primary)',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span
                  className="font-display"
                  style={{
                    fontSize: 13,
                    fontWeight: 700,
                    color: active ? 'var(--accent-primary)' : 'var(--ink-primary)',
                  }}
                >
                  {opt.title}
                </span>
                <span
                  aria-hidden="true"
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: '50%',
                    border: `1.5px solid ${active ? 'var(--accent-primary)' : 'var(--border-strong)'}`,
                    background: active ? 'var(--accent-primary)' : 'transparent',
                    flexShrink: 0,
                  }}
                />
              </span>
              <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                {opt.spec}
              </span>
            </button>
          );
        })}
      </div>

      <NowPlayingPath />
    </div>
  );
};
