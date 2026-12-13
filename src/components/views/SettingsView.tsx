import { CustomizeSettings } from './CustomizeSettings';
import React, { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../../hooks/usePresence';
import {
  Keyboard,
  Palette,
  Plug,
  SlidersHorizontal,
  Radio,
  QrCode,
  Activity,
  LogOut,
  Check,
  Volume2,
  ShieldCheck,
  Disc3,
  RefreshCw,
} from 'lucide-react';
import type { AudioCaptureMode, NeteaseQrInit } from '../../types/synapse';
import { bridge, isTauriRuntime } from '../../services/bridge';
import { isMac, shortcutLabel } from '../../services/platform';
import { LastfmConnect } from './LastfmConnect';
import { PlaybackSourceSettings } from './PlaybackSourceSettings';
import { ListeningSettings, GlobalKeys, SystemSettings } from './DesktopSettings';
import { AudioSettings } from './AudioSettings';
import { SpotifyConnectionTest } from './SpotifyConnectionTest';
import { usePlayerStore } from '../../stores/playerStore';
import { useVisualizerStore } from '../../stores/visualizerStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { formatDuration } from './_shared';

const StatusPill: React.FC<{
  active: boolean;
  label: string;
  tone?: 'accent' | 'warm';
}> = ({ active, label, tone = 'accent' }) => {
  const dotColor = active
    ? tone === 'warm'
      ? 'var(--accent-tertiary)'
      : 'var(--accent-primary)'
    : 'var(--ink-muted)';
  return (
    <span
      className="font-mono"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 11,
        fontWeight: 500,
        lineHeight: 1,
        padding: '5px 10px',
        border: '1px solid var(--border-hairline)',
        background: 'var(--bg-elevated)',
        color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
        whiteSpace: 'nowrap',
      }}
    >
      <span
        className={active ? 'led-live' : undefined}
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: dotColor,
          display: 'inline-block',
          flexShrink: 0,
        }}
      />
      {label}
    </span>
  );
};

function formatAudioCaptureLabel(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('preview')) return 'Preview Engine';
  if (lower.includes('direct pcm')) return 'Direct PCM';
  return raw;
}

/* Settings is split into segments so each page stays focused. */
type SettingsSegment = 'connections' | 'customize' | 'playback' | 'shortcuts' | 'system';

const SETTINGS_SEGMENTS: Array<{ id: SettingsSegment; label: string; icon: React.ReactNode }> = [
  { id: 'connections', label: 'Connections', icon: <Plug size={13} /> },
  { id: 'customize', label: 'Customize', icon: <Palette size={13} /> },
  { id: 'playback', label: 'Playback', icon: <SlidersHorizontal size={13} /> },
  { id: 'shortcuts', label: 'Shortcuts', icon: <Keyboard size={13} /> },
  { id: 'system', label: 'System', icon: <Activity size={13} /> },
];

const SEGMENT_STORAGE_KEY = 'synapse.settings.segment';
const SEGMENT_EXIT_MS = 110;

function readStoredSegment(): SettingsSegment {
  try {
    const raw = localStorage.getItem(SEGMENT_STORAGE_KEY);
    if (SETTINGS_SEGMENTS.some((s) => s.id === raw)) return raw as SettingsSegment;
  } catch {
    // storage can be unavailable; fall through to the default
  }
  return 'connections';
}

const ALL_CAPTURE_MODES: Array<{ id: AudioCaptureMode; title: string; spec: string }> = [
  { id: 'auto', title: 'Auto', spec: 'Direct PCM → WASAPI fallback' },
  { id: 'direct_pcm', title: 'Direct PCM', spec: 'Decode ring buffer · 2048-pt FFT' },
  { id: 'wasapi_process', title: 'WASAPI App Loopback', spec: 'Process-isolated audio capture' },
  { id: 'wasapi_system', title: 'WASAPI System Loopback', spec: 'Desktop master output capture' },
];

// WASAPI loopback capture exists only on Windows; on macOS the engine always reads its own PCM tap.
const CAPTURE_MODES = isMac
  ? ALL_CAPTURE_MODES.filter((m) => !m.id.startsWith('wasapi_')).map((m) =>
      m.id === 'auto' ? { ...m, spec: 'Direct PCM tap of the playing audio' } : m
    )
  : ALL_CAPTURE_MODES;

const KEYBOARD_SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: 'Space', action: 'Play / Pause' },
  { keys: shortcutLabel('Ctrl + K', 'Mod+K'), action: 'Quick Search' },
  { keys: 'F', action: 'Fullscreen Stage' },
  { keys: 'Q', action: 'Toggle Queue' },
  { keys: isMac ? '⌘[ / ⌘]' : 'Alt + ← / →', action: 'Back / Forward' },
  { keys: '↑ / ↓', action: 'Volume ±5%' },
  { keys: isMac ? '⇧← / ⇧→' : 'Shift + ← / →', action: 'Prev / Next Track' },
  { keys: '← / →', action: 'Seek ±5s' },
  { keys: 'M', action: 'Mute / Unmute' },
  { keys: '1 – 5', action: 'Visualizer Mode (Fullscreen)' },
  { keys: 'P', action: 'Cycle Palette (Fullscreen)' },
  { keys: 'C / L / H', action: 'Visualizer settings / Lyrics / HUD' },
  ...(isMac
    ? [
        { keys: '⌘,', action: 'Settings' },
        { keys: '⌃⌘F', action: 'Full Screen Window' },
      ]
    : []),
  { keys: 'Esc', action: 'Close Overlay' },
];

/** Isolated subscriber so the rest of SettingsView stays static during playback */
const DiscordActivityPreview: React.FC<{ discordEnabled: boolean }> = React.memo(
  ({ discordEnabled }) => {
    const currentTrack = usePlayerStore((s) => s.currentTrack);
    const positionMs = usePlayerStore((s) => s.positionMs);
    const durationMs = usePlayerStore((s) => s.durationMs);
    const isPlaying = usePlayerStore((s) => s.isPlaying);

    const effectiveDuration =
      durationMs > 0 ? durationMs : (currentTrack?.durationMs ?? 248000);
    const progressPct =
      currentTrack && effectiveDuration > 0
        ? Math.min(100, (positionMs / effectiveDuration) * 100)
        : 34;

    return (
      <div
        style={{
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-strong)',
          padding: 14,
          color: 'var(--ink-primary)',
          opacity: discordEnabled ? 1 : 0.48,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
            Listening to Synapse
          </span>
          <span
            className="font-mono"
            style={{
              fontSize: 10.5,
              color: isPlaying ? 'var(--accent-primary)' : 'var(--ink-muted)',
              fontWeight: 600,
            }}
          >
            {isPlaying ? '● Active' : '○ Paused'}
          </span>
        </div>

        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <div
            style={{
              width: 56,
              height: 56,
              flexShrink: 0,
              border: '1px solid var(--border-hairline)',
              background: 'var(--bg-void)',
            }}
          >
            {currentTrack?.artworkUrl ? (
              <ArtworkPlate
                url={currentTrack.artworkUrl}
                alt={currentTrack.albumTitle}
                size={56}
                showRegistration={false}
              />
            ) : (
              <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Disc3 size={22} style={{ color: 'var(--accent-secondary)' }} />
              </div>
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div
              style={{
                fontWeight: 700,
                fontSize: 13.5,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack?.title ?? 'Acroyear2'}
            </div>
            <div
              style={{
                fontSize: 12,
                color: 'var(--ink-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack?.artistName ?? 'Autechre'}
            </div>
            <div
              style={{
                fontSize: 11,
                color: 'var(--ink-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {currentTrack?.albumTitle ?? 'LP5'}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ height: 4, background: 'var(--bg-void)', border: '1px solid var(--border-hairline)', width: '100%' }}>
            <div style={{ height: '100%', width: `${progressPct}%`, background: 'var(--accent-primary)' }} />
          </div>
          <div
            className="font-mono"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 10,
              color: 'var(--ink-muted)',
            }}
          >
            <span>{formatDuration(currentTrack ? positionMs : 84000)}</span>
            <span>{formatDuration(currentTrack ? effectiveDuration : 248000)}</span>
          </div>
        </div>
      </div>
    );
  }
);

export const SettingsView: React.FC = () => {
  const providerStatus = usePlayerStore((s) => s.providerStatus);
  const settings = usePlayerStore((s) => s.settings);
  const audioCaptureActive = usePlayerStore((s) => s.audioCaptureActive);
  const refreshProviderStatus = usePlayerStore((s) => s.refreshProviderStatus);
  const syncSpotifyLibrary = usePlayerStore((s) => s.syncSpotifyLibrary);
  const updateSettings = usePlayerStore((s) => s.updateSettings);
  const pushToast = usePlayerStore((s) => s.pushToast);

  // Segment navigation: `segment` is the target, `shownSegment` what is on screen.
  // They differ only for the brief exit fade before the next segment rises in.
  const [segment, setSegment] = useState<SettingsSegment>(readStoredSegment);
  const [shownSegment, setShownSegment] = useState<SettingsSegment>(segment);
  const segmentLeaving = shownSegment !== segment;

  useEffect(() => {
    if (shownSegment === segment) return;
    const timer = setTimeout(() => setShownSegment(segment), SEGMENT_EXIT_MS);
    return () => clearTimeout(timer);
  }, [segment, shownSegment]);

  const selectSegment = (next: SettingsSegment) => {
    setSegment(next);
    if (prefersReducedMotion()) setShownSegment(next);
    try {
      localStorage.setItem(SEGMENT_STORAGE_KEY, next);
    } catch {
      // not persisting the tab is harmless
    }
  };

  const audioCaptureMode = useVisualizerStore((s) => s.audioCaptureMode);
  const setAudioCaptureMode = useVisualizerStore((s) => s.setAudioCaptureMode);

  // Spotify state
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifySyncing, setSpotifySyncing] = useState(false);
  const [spotifyMsg, setSpotifyMsg] = useState<string | null>(null);
  const [reportPlays, setReportPlays] = useState<boolean>(true);
  useEffect(() => {
    void bridge.getSpotifyReportPlays().then(setReportPlays).catch(() => {});
  }, []);
  const toggleReportPlays = async () => {
    const next = !reportPlays;
    setReportPlays(next);
    try {
      await bridge.setSpotifyReportPlays(next);
    } catch {
      setReportPlays(!next);
    }
  };
  const [spotifyClientId, setSpotifyClientId] = useState('');

  // NetEase QR state
  const [qrInit, setQrInit] = useState<NeteaseQrInit | null>(null);
  const [qrStatus, setQrStatus] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const qrPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Discord state
  const [discordBusy, setDiscordBusy] = useState(false);
  const [discordClientId, setDiscordClientId] = useState('');

  useEffect(() => {
    void refreshProviderStatus();
  }, [refreshProviderStatus]);

  useEffect(() => {
    setSpotifyClientId(settings?.spotifyWebApiClientId ?? '');
  }, [settings?.spotifyWebApiClientId]);

  useEffect(() => {
    setDiscordClientId(settings?.discordClientId ?? '');
  }, [settings?.discordClientId]);

  useEffect(() => {
    return () => {
      if (qrPollRef.current) {
        clearInterval(qrPollRef.current);
        qrPollRef.current = null;
      }
    };
  }, []);

  const stopQrPolling = () => {
    if (qrPollRef.current) {
      clearInterval(qrPollRef.current);
      qrPollRef.current = null;
    }
  };

  // Spotify handlers
  const handleSpotifyConnect = async () => {
    setSpotifyBusy(true);
    setSpotifyMsg('Opening Spotify OAuth PKCE callback on 127.0.0.1:8898…');
    try {
      const res = await bridge.spotifyStartOauth();
      setSpotifyMsg(res);
      await refreshProviderStatus();
      pushToast('success', res || 'Spotify Premium connected');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSpotifyMsg(`Auth error: ${msg}`);
      pushToast('error', `Spotify OAuth failed: ${msg}`);
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleSpotifyDisconnect = async () => {
    setSpotifyBusy(true);
    try {
      await bridge.spotifyDisconnect();
      setSpotifyMsg(null);
      await refreshProviderStatus();
      pushToast('info', 'Disconnected from Spotify');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleSpotifySync = async () => {
    if (spotifySyncing) return;
    setSpotifySyncing(true);
    setSpotifyMsg('Syncing Saved Albums, Liked Tracks & Playlists from Spotify…');
    try {
      const report = await syncSpotifyLibrary();
      if (report) {
        setSpotifyMsg(
          `Synced ${report.albumsSynced} albums, ${report.tracksSynced} liked tracks, ${report.playlistsSynced} playlists from Spotify.`
        );
      } else {
        setSpotifyMsg('Spotify library sync failed.');
      }
    } finally {
      setSpotifySyncing(false);
    }
  };

  const handleSaveSpotifyClientId = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = spotifyClientId.trim() || null;
    await updateSettings({ spotifyWebApiClientId: cleaned });
    await refreshProviderStatus();
    pushToast('success', cleaned ? 'Saved Spotify Web API Client ID' : 'Cleared Spotify Client ID');
  };

  // NetEase QR handlers
  const handleNeteaseQrStart = async () => {
    stopQrPolling();
    setQrLoading(true);
    setQrStatus('Generating QR code…');
    try {
      const init = await bridge.neteaseQrInit();
      setQrInit(init);
      setQrStatus('Scan with NetEase Cloud Music mobile app.');

      qrPollRef.current = setInterval(async () => {
        try {
          const poll = await bridge.neteaseQrPoll(init.key);
          if (poll.code === 801) {
            setQrStatus(poll.status || 'Waiting for scan…');
          } else if (poll.code === 802) {
            setQrStatus(poll.status || 'Scanned — confirm on phone');
          } else if (poll.code === 803) {
            stopQrPolling();
            setQrStatus(`Connected${poll.user ? ` as ${poll.user}` : ''}`);
            setQrInit(null);
            await refreshProviderStatus();
            pushToast('success', `NetEase Cloud Music connected${poll.user ? `: ${poll.user}` : ''}`);
          } else if (poll.code === 800) {
            stopQrPolling();
            setQrStatus('QR code expired.');
          } else {
            setQrStatus(poll.status || `Status ${poll.code}`);
          }
        } catch (pollErr) {
          stopQrPolling();
          setQrStatus(`Poll error: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`);
        }
      }, 2500);
    } catch (err) {
      setQrStatus(`QR init failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQrLoading(false);
    }
  };

  const handleNeteaseDisconnect = async () => {
    stopQrPolling();
    setQrInit(null);
    setQrStatus(null);
    await bridge.neteaseDisconnect();
    await refreshProviderStatus();
    pushToast('info', 'Disconnected from NetEase Cloud Music');
  };

  // Discord handler
  const handleToggleDiscord = async () => {
    const next = !(settings?.discordRpcEnabled ?? true);
    setDiscordBusy(true);
    try {
      await bridge.discordSetEnabled(next);
      await updateSettings({ discordRpcEnabled: next });
      await refreshProviderStatus();
      pushToast('info', next ? 'Discord Rich Presence enabled' : 'Discord Rich Presence disabled');
    } catch (err) {
      pushToast('error', `Discord toggle failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDiscordBusy(false);
    }
  };

  // Audio capture handler
  const handleSelectCaptureMode = async (mode: AudioCaptureMode) => {
    const active = await setAudioCaptureMode(mode);
    pushToast('info', `Audio capture: ${active}`);
  };

  const discordEnabled = settings?.discordRpcEnabled ?? true;

  const renderSectionHeader = (title: string, right?: React.ReactNode) => (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        paddingBottom: 12,
        borderBottom: '1px solid var(--border-hairline)',
        marginBottom: 16,
      }}
    >
      <h2 className="font-display" style={{ fontSize: 18, fontWeight: 800, lineHeight: 1.1 }}>
        {title}
      </h2>
      {right}
    </div>
  );

  return (
    <div
      style={{
        padding: '18px 28px 68px',
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
        maxWidth: 1260,
        margin: '0 auto',
      }}
    >
      {/* HEADER */}
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          paddingBottom: 12,
          borderBottom: '1px solid var(--border-strong)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <h1 className="font-display" style={{ fontSize: 24, fontWeight: 800, textTransform: 'uppercase' }}>
            Settings
          </h1>

          <nav className="settings-tabs" role="tablist" aria-label="Settings sections">
            {SETTINGS_SEGMENTS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={segment === s.id}
                data-settings-segment={s.id}
                className={segment === s.id ? 'btn btn--active' : 'btn'}
                onClick={() => selectSegment(s.id)}
              >
                {s.icon}
                {s.label}
              </button>
            ))}
          </nav>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <StatusPill
            active={Boolean(providerStatus?.smtcActive)}
            label={isMac ? 'Now Playing (Control Center)' : 'Windows Media Controls'}
          />
          <StatusPill
            active={audioCaptureActive !== 'Idle'}
            tone="warm"
            label={`Audio: ${formatAudioCaptureLabel(audioCaptureActive)}`}
          />
        </div>
      </header>

      <div
        key={shownSegment}
        role="tabpanel"
        data-settings-panel={shownSegment}
        className={segmentLeaving ? 'settings-segment settings-segment--leaving' : 'settings-segment synapse-view-enter'}
        style={{ display: 'flex', flexDirection: 'column', gap: 20 }}
      >
        {shownSegment === 'customize' && <CustomizeSettings />}

        {shownSegment === 'connections' && (
          <>
            {/* SPOTIFY PREMIUM */}
            <section className="print-plate" style={{ padding: 20 }}>
              {renderSectionHeader(
                'Spotify Premium',
                <StatusPill
                  active={Boolean(providerStatus?.spotifyConnected)}
                  label={
                    providerStatus?.spotifyConnected
                      ? `Connected · ${providerStatus.spotifyUser ?? 'Premium'}`
                      : 'Not connected'
                  }
                />
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 18, alignItems: 'start' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    librespot OAuth PKCE · 127.0.0.1:8898
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={() => void handleSpotifyConnect()}
                      disabled={spotifyBusy}
                      style={{ padding: '8px 14px', fontSize: 12, boxShadow: 'none' }}
                    >
                      <Radio size={13} />
                      {spotifyBusy ? 'Waiting for OAuth…' : 'Connect Spotify Premium'}
                    </button>

                    {providerStatus?.spotifyConnected && (
                      <>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleSpotifySync()}
                          disabled={spotifyBusy || spotifySyncing}
                          title="Sync Saved Albums, Liked Tracks & Playlists from Spotify"
                          style={{
                            padding: '8px 14px',
                            fontSize: 12,
                            boxShadow: 'none',
                            borderColor: 'var(--accent-primary)',
                          }}
                        >
                          {spotifySyncing ? (
                            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
                              <path d="M21 12a9 9 0 1 1-6.219-8.56">
                                <animateTransform
                                  attributeName="transform"
                                  type="rotate"
                                  from="0 12 12"
                                  to="360 12 12"
                                  dur="0.85s"
                                  repeatCount="indefinite"
                                />
                              </path>
                            </svg>
                          ) : (
                            <RefreshCw size={13} />
                          )}
                          <span>{spotifySyncing ? 'Syncing Spotify…' : 'Sync Spotify Library'}</span>
                        </button>

                        <button
                          type="button"
                          className="btn btn--ghost"
                          onClick={() => void handleSpotifyDisconnect()}
                          disabled={spotifyBusy || spotifySyncing}
                          style={{ padding: '8px 12px', fontSize: 12, color: 'var(--accent-danger)' }}
                        >
                          <LogOut size={13} /> Disconnect
                        </button>
                      </>
                    )}
                  </div>

                  {providerStatus?.spotifyConnected && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <button
                        type="button"
                        className={reportPlays ? 'btn btn--active' : 'btn'}
                        onClick={() => void toggleReportPlays()}
                        aria-pressed={reportPlays}
                        style={{ padding: '8px 14px', fontSize: 12, boxShadow: 'none', width: 'fit-content' }}
                      >
                        <Activity size={13} />
                        {reportPlays ? 'Count plays on Spotify: On' : 'Count plays on Spotify: Off'}
                      </button>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
                        Songs you play here for 30 seconds or more show up in Spotify's Recently played,
                        your stats and Wrapped.
                      </div>
                    </div>
                  )}

                  <SpotifyConnectionTest />

                  {spotifyMsg && (
                    <div
                      className="font-mono"
                      style={{
                        fontSize: 11.5,
                        padding: '8px 10px',
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-hairline)',
                        color: 'var(--accent-primary)',
                      }}
                    >
                      {spotifyMsg}
                    </div>
                  )}
                </div>

                <form
                  onSubmit={handleSaveSpotifyClientId}
                  style={{
                    padding: 12,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                      Web API Client ID (Optional)
                    </span>
                    {providerStatus?.spotifyHasWebApiKey && (
                      <span className="stamp-tag stamp-tag--accent font-mono" style={{ fontSize: 9.5, padding: '2px 6px' }}>
                        Active
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="synapse-input"
                      value={spotifyClientId}
                      onChange={(e) => setSpotifyClientId(e.target.value)}
                      placeholder="32-char Client ID"
                      style={{ padding: '6px 10px', fontSize: 12.5 }}
                    />
                    <button
                      type="submit"
                      className="btn"
                      style={{ padding: '6px 12px', fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0, boxShadow: 'none' }}
                    >
                      <Check size={12} /> Save
                    </button>
                  </div>
                </form>
              </div>
            </section>

            {/* NETEASE CLOUD MUSIC */}
            <section className="print-plate" style={{ padding: 20 }}>
              {renderSectionHeader(
                'NetEase Cloud Music',
                <StatusPill
                  active={Boolean(providerStatus?.neteaseConnected)}
                  label={
                    providerStatus?.neteaseConnected
                      ? `Connected · ${providerStatus.neteaseUser ?? 'Member'}`
                      : 'Not connected'
                  }
                />
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'flex-start' }}>
                <div style={{ flex: '1 1 320px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={() => void handleNeteaseQrStart()}
                      disabled={qrLoading}
                      style={{ padding: '8px 14px', fontSize: 12, boxShadow: 'none' }}
                    >
                      <QrCode size={13} />
                      {qrLoading ? 'Generating QR…' : 'Login with QR Code'}
                    </button>

                    {qrInit && (
                      <button
                        type="button"
                        className="btn btn--ghost"
                        onClick={() => {
                          stopQrPolling();
                          setQrInit(null);
                          setQrStatus(null);
                        }}
                        style={{ padding: '8px 12px', fontSize: 12 }}
                      >
                        Cancel
                      </button>
                    )}

                    {providerStatus?.neteaseConnected && (
                      <button
                        type="button"
                        className="btn btn--ghost"
                        onClick={() => void handleNeteaseDisconnect()}
                        style={{ padding: '8px 12px', fontSize: 12, color: 'var(--accent-danger)' }}
                      >
                        <LogOut size={13} /> Disconnect
                      </button>
                    )}
                  </div>

                  {qrStatus && (
                    <div
                      className="font-mono"
                      style={{
                        fontSize: 11.5,
                        padding: '8px 10px',
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--accent-secondary)',
                        color: 'var(--ink-primary)',
                      }}
                    >
                      {qrStatus}
                    </div>
                  )}
                </div>

                {qrInit && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 8,
                      padding: 12,
                      background: '#FFFFFF',
                      border: '1px solid var(--border-strong)',
                    }}
                  >
                    <img
                      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrInit.qrSvg)}`}
                      alt="NetEase login QR code"
                      style={{ width: 156, height: 156, display: 'block' }}
                    />
                    <span className="font-mono" style={{ fontSize: 10.5, color: '#111111' }}>
                      Scan with NetEase App
                    </span>
                  </div>
                )}
              </div>
            </section>

            {/* LAST.FM */}
            <LastfmConnect />

            {/* DISCORD RICH PRESENCE */}
            <section className="print-plate" style={{ padding: 20 }}>
              {renderSectionHeader(
                'Discord Rich Presence',
                <StatusPill
                  active={Boolean(providerStatus?.discordConnected && discordEnabled)}
                  label={
                    !discordEnabled
                      ? 'Disabled'
                      : providerStatus?.discordConnected
                        ? 'Broadcasting'
                        : 'Standby'
                  }
                />
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 1fr) minmax(280px, 420px)', gap: 20, alignItems: 'start', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <button
                    type="button"
                    className={discordEnabled ? 'btn btn--active' : 'btn'}
                    onClick={() => void handleToggleDiscord()}
                    disabled={discordBusy}
                    style={{ padding: '8px 16px', fontSize: 12.5, boxShadow: 'none', width: 'fit-content' }}
                  >
                    <Activity size={13} />
                    {discordEnabled ? 'Rich Presence: On' : 'Rich Presence: Off'}
                  </button>

                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const cleaned = discordClientId.trim() || null;
                      await updateSettings({ discordClientId: cleaned });
                      await refreshProviderStatus();
                      pushToast(
                        'success',
                        cleaned ? 'Saved custom Discord Application ID' : 'Using default Discord Rich Presence'
                      );
                    }}
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    <input
                      className="synapse-input"
                      value={discordClientId}
                      onChange={(e) => setDiscordClientId(e.target.value)}
                      placeholder="Optional custom Discord App ID"
                      style={{ padding: '6px 10px', fontSize: 12, flex: 1 }}
                    />
                    <button
                      type="submit"
                      className="btn"
                      style={{ padding: '6px 12px', fontSize: 11.5, boxShadow: 'none', flexShrink: 0 }}
                    >
                      Save ID
                    </button>
                  </form>
                </div>

                <DiscordActivityPreview discordEnabled={discordEnabled} />
              </div>
            </section>
          </>
        )}

        {/* AUDIO ENGINE & PLAYBACK */}
        {shownSegment === 'playback' && (
          <section className="print-plate" style={{ padding: 20 }}>
            {renderSectionHeader(
              'Audio Engine & Playback',
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span
                  className="font-mono"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11,
                    padding: '5px 10px',
                    border: '1px solid var(--border-hairline)',
                    background: 'var(--bg-elevated)',
                    color: 'var(--ink-primary)',
                  }}
                >
                  <Volume2 size={12} style={{ color: 'var(--accent-tertiary)' }} />
                  {formatAudioCaptureLabel(audioCaptureActive)}
                </span>
                <span
                  className="font-mono"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11,
                    padding: '5px 10px',
                    border: '1px solid var(--border-hairline)',
                    background: 'var(--bg-elevated)',
                    color: providerStatus?.smtcActive ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  }}
                >
                  <ShieldCheck
                    size={12}
                    style={{
                      color: providerStatus?.smtcActive ? 'var(--accent-primary)' : 'var(--ink-muted)',
                    }}
                  />
                  {isMac ? 'Now Playing (Control Center)' : 'Windows Media Controls'}:{' '}
                  {providerStatus?.smtcActive ? 'Active' : 'Offline'}
                </span>
              </div>
            )}

            <PlaybackSourceSettings />
            <ListeningSettings />
            {isTauriRuntime() && <AudioSettings />}

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '10px 14px',
                marginBottom: 14,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink-primary)' }}>
                  Auto-open Visualizer when playing a song
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  Opens the fullscreen visualizer automatically whenever you start a track or album.
                </div>
              </div>
              <button
                type="button"
                className={(settings?.autoOpenVisualizer ?? true) ? 'btn btn--active' : 'btn'}
                onClick={() =>
                  void updateSettings({ autoOpenVisualizer: !(settings?.autoOpenVisualizer ?? true) })
                }
                style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
              >
                {(settings?.autoOpenVisualizer ?? true) ? 'On' : 'Off'}
              </button>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 10,
              }}
            >
              {CAPTURE_MODES.map((m) => {
                const selected = audioCaptureMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void handleSelectCaptureMode(m.id)}
                    style={{
                      textAlign: 'left',
                      padding: '12px 14px',
                      background: selected ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                      border: selected ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-hairline)',
                      boxShadow: selected ? '3px 3px 0 0 var(--accent-primary)' : 'none',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span
                        className="font-display"
                        style={{
                          fontSize: 13.5,
                          fontWeight: 700,
                          color: selected ? 'var(--accent-primary)' : 'var(--ink-primary)',
                        }}
                      >
                        {m.title}
                      </span>
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: '50%',
                          border: `1.5px solid ${selected ? 'var(--accent-primary)' : 'var(--border-strong)'}`,
                          background: selected ? 'var(--accent-primary)' : 'transparent',
                          flexShrink: 0,
                        }}
                      />
                    </div>
                    <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      {m.spec}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

        )}

        {shownSegment === 'system' && <SystemSettings />}
        {/* KEYBOARD SHORTCUTS */}
        {shownSegment === 'shortcuts' && (
          <section className="print-plate" style={{ padding: 20 }}>
            {renderSectionHeader('Keyboard Shortcuts')}
            <GlobalKeys />

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
                gap: 8,
              }}
            >
              {KEYBOARD_SHORTCUTS.map((sc) => (
                <div
                  key={sc.keys}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '8px 12px',
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <span style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>{sc.action}</span>
                  <kbd
                    className="font-mono"
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      padding: '3px 7px',
                      background: 'var(--bg-void)',
                      border: '1px solid var(--border-strong)',
                      color: 'var(--accent-primary)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {sc.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
