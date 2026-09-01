import React from 'react';
import { ListMusic } from 'lucide-react';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { SpineAudioFilament } from '../visual/GraphicMotifs';

function formatAudioStatus(raw: string, isPlaying: boolean): { label: string; active: boolean } {
  const lower = (raw || '').toLowerCase();
  if (isPlaying) {
    if (lower.includes('wasapi') || lower.includes('direct') || lower.includes('live')) {
      return { label: 'Live audio active', active: true };
    }
    return { label: 'Playing audio', active: true };
  }
  if (lower && lower !== 'idle' && !lower.includes('sim')) {
    return { label: 'Audio linked', active: true };
  }
  return { label: 'Ready to listen', active: false };
}

export const NavRail: React.FC = () => {
  const currentRoute = useNavigationStore((s) => s.currentRoute);
  const openDiscover = useNavigationStore((s) => s.openDiscover);
  const openSearch = useNavigationStore((s) => s.openSearch);
  const openLibrary = useNavigationStore((s) => s.openLibrary);
  const openSettings = useNavigationStore((s) => s.openSettings);

  const playlists = usePlayerStore((s) => s.playlists);
  const providerStatus = usePlayerStore((s) => s.providerStatus);
  const audioCaptureActive = usePlayerStore((s) => s.audioCaptureActive);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const scanProgress = usePlayerStore((s) => s.scanProgress);

  const navItems = [
    {
      id: 'library' as const,
      index: '01',
      label: 'Library',
      active: currentRoute.view === 'library' || currentRoute.view === 'playlist',
      onClick: () => openLibrary(),
    },
    {
      id: 'search' as const,
      index: '02',
      label: 'Search',
      active: currentRoute.view === 'search',
      onClick: () => openSearch(),
    },
    {
      id: 'discover' as const,
      index: '03',
      label: 'Discover',
      active: currentRoute.view === 'discover',
      onClick: openDiscover,
    },
    {
      id: 'settings' as const,
      index: '04',
      label: 'Connect',
      titleLabel: 'Connections',
      active: currentRoute.view === 'settings',
      onClick: openSettings,
    },
  ];

  const trackCount = providerStatus?.localTrackCount ?? 0;
  const albumCount = providerStatus?.localAlbumCount ?? 0;
  const audioStatus = formatAudioStatus(audioCaptureActive, isPlaying);

  const playlistsActive =
    currentRoute.view === 'playlist' ||
    (currentRoute.view === 'library' && currentRoute.tab === 'playlists');

  const scanPct =
    scanProgress && scanProgress.total > 0
      ? Math.min(100, Math.round((scanProgress.scanned / scanProgress.total) * 100))
      : null;

  const statusTooltip =
    trackCount > 0 || albumCount > 0
      ? `${audioStatus.label} · ${albumCount} albums, ${trackCount} tracks`
      : `${audioStatus.label} · Open Connections`;

  return (
    <aside className="synapse-rail" aria-label="Primary Navigation">
      {/* TOP: Diagonal Hazard Accent + Chamfered Vector Navigation */}
      <div
        style={{
          width: '100%',
          padding: '10px 4px 0 0',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {/* WipEout / tDR Hazard Mark */}
        <div
          aria-hidden="true"
          style={{
            width: 34,
            height: 6,
            background:
              'repeating-linear-gradient(-45deg, var(--accent-primary) 0px, var(--accent-primary) 4px, #090c14 4px, #090c14 8px)',
            marginBottom: 4,
          }}
        />

        <nav
          aria-label="Primary Sections"
          style={{
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 8,
          }}
        >
          {navItems.map((item) => {
            const active = item.active;
            return (
              <button
                key={item.id}
                type="button"
                data-nav-id={item.id}
                onClick={item.onClick}
                aria-current={active ? 'page' : undefined}
                title={`${item.index} · ${item.titleLabel ?? item.label}`}
                style={{
                  position: 'relative',
                  width: 42,
                  padding: '10px 0 11px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 7,
                  background: active ? 'var(--accent-primary)' : 'rgba(18, 24, 42, 0.72)',
                  border: active ? '1px solid var(--accent-primary)' : '1px solid rgba(244, 246, 250, 0.12)',
                  color: active ? 'var(--bg-void)' : '#8ca0c4',
                  clipPath:
                    'polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px))',
                  transition: 'background 110ms ease, color 110ms ease, border-color 110ms ease',
                }}
                onMouseEnter={(e) => {
                  if (!active) {
                    e.currentTarget.style.background = 'rgba(0, 229, 255, 0.15)';
                    e.currentTarget.style.borderColor = 'var(--accent-secondary)';
                    e.currentTarget.style.color = 'var(--accent-quaternary)';
                  }
                }}
                onMouseLeave={(e) => {
                  if (!active) {
                    e.currentTarget.style.background = 'rgba(18, 24, 42, 0.72)';
                    e.currentTarget.style.borderColor = 'rgba(244, 246, 250, 0.12)';
                    e.currentTarget.style.color = '#8ca0c4';
                  }
                }}
              >
                <span
                  aria-hidden="true"
                  className="font-mono"
                  style={{
                    fontSize: 8.5,
                    lineHeight: 1,
                    fontWeight: 700,
                    opacity: active ? 0.92 : 0.65,
                  }}
                >
                  {item.index}
                </span>

                <span
                  className="vertical-spine-text font-pixel"
                  style={{
                    fontSize: 8.5,
                    letterSpacing: '0.14em',
                    textTransform: 'uppercase',
                    lineHeight: 1,
                  }}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* BOTTOM: Playlists Shortcut + Diamond Audio LED */}
      <div
        style={{
          width: '100%',
          padding: '10px 4px 12px 0',
          borderTop: '1px solid rgba(0, 229, 255, 0.22)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 10,
          flexShrink: 0,
        }}
      >
        {scanPct !== null && (
          <div
            title={`Scanning library: ${scanProgress?.scanned ?? 0} / ${scanProgress?.total ?? 0}`}
            style={{
              width: 34,
              height: 4,
              background: 'rgba(244, 246, 250, 0.15)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${scanPct}%`,
                height: '100%',
                background: 'var(--accent-primary)',
              }}
            />
          </div>
        )}

        <button
          type="button"
          onClick={() => openLibrary('playlists')}
          aria-label={`Playlists (${playlists.length})`}
          title={`Playlists (${playlists.length})`}
          style={{
            position: 'relative',
            width: 36,
            height: 36,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            border: `1px solid ${playlistsActive ? 'var(--accent-secondary)' : 'rgba(244, 246, 250, 0.18)'}`,
            background: playlistsActive ? 'var(--accent-secondary)' : 'rgba(18, 24, 42, 0.8)',
            color: playlistsActive ? 'var(--bg-void)' : '#8ca0c4',
            clipPath:
              'polygon(5px 0, 100% 0, 100% calc(100% - 5px), calc(100% - 5px) 100%, 0 100%, 0 5px)',
          }}
        >
          <ListMusic size={14} strokeWidth={2} />
          <span
            aria-hidden="true"
            className="font-mono"
            style={{
              position: 'absolute',
              top: 1,
              right: 2,
              fontSize: 8.5,
              fontWeight: 700,
              color: playlistsActive ? 'var(--bg-void)' : 'var(--accent-primary)',
            }}
          >
            {playlists.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (trackCount > 0 || albumCount > 0) {
              openLibrary('local');
            } else {
              openSettings();
            }
          }}
          title={statusTooltip}
          aria-label={statusTooltip}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 5,
            padding: '4px 0',
          }}
        >
          <span
            aria-hidden="true"
            className={audioStatus.active ? 'led-live' : undefined}
            style={{
              width: 9,
              height: 9,
              background: audioStatus.active ? 'var(--accent-primary)' : '#435372',
              clipPath: 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)',
              boxShadow: audioStatus.active ? '0 0 8px var(--accent-primary)' : undefined,
              display: 'block',
            }}
          />
          <span
            aria-hidden="true"
            className="font-pixel"
            style={{
              fontSize: 7.5,
              color: audioStatus.active ? 'var(--accent-primary)' : '#6f84a8',
              letterSpacing: '0.08em',
            }}
          >
            {audioStatus.active ? 'LIVE' : 'IDLE'}
          </span>
        </button>
      </div>

      {/* Right Edge Live Audio Filament */}
      <SpineAudioFilament />
    </aside>
  );
};
