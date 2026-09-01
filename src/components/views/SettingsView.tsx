import { AlbumBackdropControl, PaletteEditor } from './AppearanceControls';
import React, { useEffect, useRef, useState } from 'react';
import {
  Radio,
  QrCode,
  Activity,
  ExternalLink,
  LogOut,
  Check,
  Send,
  Volume2,
  ShieldCheck,
  Disc3,
  RefreshCw,
} from 'lucide-react';
import type {
  ArtworkMode,
  AudioCaptureMode,
  NeteaseQrInit,
  SensoryLevel,
  ThemeId,
} from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { usePlayerStore } from '../../stores/playerStore';
import { useThemeStore } from '../../stores/themeStore';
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

const VISUAL_WORLDS: Array<{
  id: ThemeId;
  name: string;
  isDefault?: boolean;
  swatches: [string, string, string, string];
}> = [
  {
    id: 'nous_os',
    name: 'Nous Pixel OS',
    isDefault: true,
    swatches: ['#141226', '#415FD6', '#E85838', '#F2B84B'],
  },
  {
    id: 'art_flood',
    name: 'Art-Flood Tapestry',
    swatches: ['#0C0B16', '#293E7A', '#D64C34', '#E8A23C'],
  },
  {
    id: 'tdr_y2k',
    name: 'WipEout / tDR Y2K',
    swatches: ['#08090E', '#00E5FF', '#CCFF00', '#FF3344'],
  },
  {
    id: 'te_deck',
    name: 'Hardware Deck',
    swatches: ['#191B1F', '#E6E3DA', '#FF4F17', '#00C4A7'],
  },
  {
    id: 'acid_riso',
    name: 'Acid Risograph',
    swatches: ['#F0E9D8', '#111014', '#FF2A85', '#F5E628'],
  },
  {
    id: 'prismatic',
    name: 'Prismatic Dither',
    swatches: ['#0E081C', '#FF2E88', '#00F0FF', '#FFD60A'],
  },
];

const TEXTURE_LEVELS: Array<{ id: SensoryLevel; label: string }> = [
  { id: 'hyperfocus', label: 'Calm' },
  { id: 'standard', label: 'Rich' },
  { id: 'overdrive', label: 'Vivid' },
];

const ARTWORK_FILTERS: Array<{ id: ArtworkMode; label: string }> = [
  { id: 'raw', label: 'Original' },
  { id: 'bayer', label: 'Bayer' },
  { id: 'xerox', label: 'Xerox' },
  { id: 'riso_2p', label: 'Risograph' },
];

const CAPTURE_MODES: Array<{ id: AudioCaptureMode; title: string; spec: string }> = [
  { id: 'auto', title: 'Auto', spec: 'Direct PCM → WASAPI fallback' },
  { id: 'direct_pcm', title: 'Direct PCM', spec: 'Decode ring buffer · 2048-pt FFT' },
  { id: 'wasapi_process', title: 'WASAPI App Loopback', spec: 'Process-isolated audio capture' },
  { id: 'wasapi_system', title: 'WASAPI System Loopback', spec: 'Desktop master output capture' },
];

const KEYBOARD_SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: 'Space', action: 'Play / Pause' },
  { keys: 'Ctrl + K', action: 'Quick Search' },
  { keys: 'F', action: 'Fullscreen Stage' },
  { keys: 'Q', action: 'Toggle Queue' },
  { keys: 'Alt + ← / →', action: 'Back / Forward' },
  { keys: '↑ / ↓', action: 'Volume ±5%' },
  { keys: 'Shift + ← / →', action: 'Prev / Next Track' },
  { keys: '← / →', action: 'Seek ±5s' },
  { keys: 'M', action: 'Mute / Unmute' },
  { keys: '1 – 5', action: 'Visualizer Mode (Fullscreen)' },
  { keys: 'P', action: 'Cycle Palette (Fullscreen)' },
  { keys: 'C / L / H', action: 'Visualizer settings / Lyrics / HUD' },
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

  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const setTheme = useThemeStore((s) => s.setTheme);
  const setSensoryLevel = useThemeStore((s) => s.setSensoryLevel);
  const setArtworkMode = useThemeStore((s) => s.setArtworkMode);

  const audioCaptureMode = useVisualizerStore((s) => s.audioCaptureMode);
  const setAudioCaptureMode = useVisualizerStore((s) => s.setAudioCaptureMode);

  // Spotify state
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifySyncing, setSpotifySyncing] = useState(false);
  const [spotifyMsg, setSpotifyMsg] = useState<string | null>(null);
  const [spotifyClientId, setSpotifyClientId] = useState('');

  // NetEase QR state
  const [qrInit, setQrInit] = useState<NeteaseQrInit | null>(null);
  const [qrStatus, setQrStatus] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const qrPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Last.fm state
  const [lfmApiKey, setLfmApiKey] = useState('');
  const [lfmApiSecret, setLfmApiSecret] = useState('');
  const [lfmPendingToken, setLfmPendingToken] = useState<string | null>(null);
  const [lfmBusy, setLfmBusy] = useState(false);
  const [lfmFlushing, setLfmFlushing] = useState(false);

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
    setLfmApiKey(settings?.lastfmApiKey ?? '');
    setLfmApiSecret(settings?.lastfmApiSecret ?? '');
  }, [settings?.lastfmApiKey, settings?.lastfmApiSecret]);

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

  // Last.fm handlers
  const handleLastfmStart = async () => {
    const key = lfmApiKey.trim();
    const secret = lfmApiSecret.trim();
    if (!key || !secret) {
      pushToast('warn', 'Enter both Last.fm API Key and Shared Secret');
      return;
    }
    setLfmBusy(true);
    try {
      await updateSettings({ lastfmApiKey: key, lastfmApiSecret: secret });
      const init = await bridge.lastfmStartAuth(key, secret);
      setLfmPendingToken(init.token);
      if (init.authUrl) {
        await bridge.openExternalUrl(init.authUrl);
      }
      pushToast('info', 'Approve in browser, then click Complete Authorization');
    } catch (err) {
      pushToast('error', `Last.fm auth failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLfmBusy(false);
    }
  };

  const handleLastfmComplete = async () => {
    if (!lfmPendingToken) return;
    setLfmBusy(true);
    try {
      const user = await bridge.lastfmCompleteAuth(lfmPendingToken);
      setLfmPendingToken(null);
      await updateSettings({ lastfmEnabled: true });
      await refreshProviderStatus();
      pushToast('success', `Last.fm connected as ${user}`);
    } catch (err) {
      pushToast('error', `Last.fm auth error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLfmBusy(false);
    }
  };

  const handleLastfmDisconnect = async () => {
    setLfmBusy(true);
    try {
      await bridge.lastfmDisconnect();
      setLfmPendingToken(null);
      await refreshProviderStatus();
      pushToast('info', 'Disconnected from Last.fm');
    } finally {
      setLfmBusy(false);
    }
  };

  const handleFlushScrobbles = async () => {
    setLfmFlushing(true);
    try {
      const flushed = await bridge.lastfmFlushScrobbles();
      await refreshProviderStatus();
      pushToast('success', `Flushed ${flushed} queued scrobble${flushed === 1 ? '' : 's'}`);
    } catch (err) {
      pushToast('error', `Flush failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLfmFlushing(false);
    }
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
  const lastfmEnabled = settings?.lastfmEnabled ?? false;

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
        <h1 className="font-display" style={{ fontSize: 24, fontWeight: 800, textTransform: 'uppercase' }}>
          Settings
        </h1>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <StatusPill active={Boolean(providerStatus?.smtcActive)} label="Windows Media Controls" />
          <StatusPill
            active={audioCaptureActive !== 'Idle'}
            tone="warm"
            label={`Audio: ${formatAudioCaptureLabel(audioCaptureActive)}`}
          />
        </div>
      </header>

      {/* APPEARANCE: 6 VISUAL MODES + TEXTURE + ARTWORK FILTER */}
      <section className="print-plate print-plate--offset" style={{ padding: 20 }}>
        {renderSectionHeader('Appearance')}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Visual Mode 3x2 Grid */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
              Visual Mode
            </span>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                gap: 10,
              }}
            >
              {VISUAL_WORLDS.map((w) => {
                const active = theme === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    data-theme-btn={w.id}
                    onClick={() => setTheme(w.id)}
                    style={{
                      textAlign: 'left',
                      padding: '12px 14px',
                      background: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                      border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-hairline)',
                      boxShadow: active ? '3px 3px 0 0 var(--accent-primary)' : 'none',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                      transition: 'border-color 110ms ease, background 110ms ease',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span
                        className="font-display"
                        style={{
                          fontSize: 14.5,
                          fontWeight: 800,
                          color: active ? 'var(--accent-primary)' : 'var(--ink-primary)',
                        }}
                      >
                        {w.name}
                      </span>
                      {w.isDefault && (
                        <span className="font-mono" style={{ fontSize: 9.5, color: 'var(--ink-muted)' }}>
                          DEFAULT
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
                      {w.swatches.map((hex, i) => (
                        <span
                          key={i}
                          style={{
                            height: 14,
                            background: hex,
                            border: '1px solid var(--border-strong)',
                            display: 'block',
                          }}
                        />
                      ))}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Texture Intensity & Artwork Filter */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 18 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                Texture Intensity
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 0 }}>
                {TEXTURE_LEVELS.map((s, idx) => {
                  const active = sensoryLevel === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className={active ? 'btn btn--active' : 'btn'}
                      onClick={() => setSensoryLevel(s.id)}
                      style={{
                        marginLeft: idx > 0 ? -1 : 0,
                        padding: '8px 10px',
                        fontSize: 12,
                        boxShadow: 'none',
                      }}
                    >
                      {s.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span className="font-mono" style={{ fontSize: 11, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                Artwork Filter
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 0 }}>
                {ARTWORK_FILTERS.map((m, idx) => {
                  const active = artworkMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      data-artwork-btn={m.id}
                      className={active ? 'btn btn--active' : 'btn'}
                      onClick={() => setArtworkMode(m.id)}
                      style={{
                        marginLeft: idx > 0 ? -1 : 0,
                        padding: '8px 8px',
                        fontSize: 12,
                        boxShadow: 'none',
                      }}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <AlbumBackdropControl />
          </div>

          <div style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 16 }}>
            <PaletteEditor themeName={VISUAL_WORLDS.find((w) => w.id === theme)?.name ?? 'Theme'} />
          </div>
        </div>
      </section>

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
      <section className="print-plate" style={{ padding: 20 }}>
        {renderSectionHeader(
          'Last.fm',
          <StatusPill
            active={Boolean(providerStatus?.lastfmConnected)}
            label={
              providerStatus?.lastfmConnected
                ? `Connected · ${providerStatus.lastfmUser ?? 'User'}`
                : 'Not connected'
            }
          />
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(240px, 0.8fr)', gap: 18 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                  API Key
                </label>
                <input
                  className="synapse-input"
                  value={lfmApiKey}
                  onChange={(e) => setLfmApiKey(e.target.value)}
                  placeholder="API Key"
                  style={{ padding: '7px 10px', fontSize: 12.5 }}
                />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                  Shared Secret
                </label>
                <input
                  type="password"
                  className="synapse-input"
                  value={lfmApiSecret}
                  onChange={(e) => setLfmApiSecret(e.target.value)}
                  placeholder="Shared Secret"
                  style={{ padding: '7px 10px', fontSize: 12.5 }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => void handleLastfmStart()}
                disabled={lfmBusy}
                style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
              >
                <ExternalLink size={13} /> Authorize
              </button>

              {lfmPendingToken && (
                <button
                  type="button"
                  className="btn btn--active"
                  onClick={() => void handleLastfmComplete()}
                  disabled={lfmBusy}
                  style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none' }}
                >
                  <Check size={13} /> Complete Authorization
                </button>
              )}

              {providerStatus?.lastfmConnected && (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => void handleLastfmDisconnect()}
                  disabled={lfmBusy}
                  style={{ padding: '7px 12px', fontSize: 12, color: 'var(--accent-danger)' }}
                >
                  <LogOut size={13} /> Disconnect
                </button>
              )}

              <button
                type="button"
                className={lastfmEnabled ? 'btn btn--active' : 'btn btn--ghost'}
                onClick={() => void updateSettings({ lastfmEnabled: !lastfmEnabled })}
                style={{ marginLeft: 'auto', padding: '7px 12px', fontSize: 12, boxShadow: 'none' }}
              >
                Scrobbling: {lastfmEnabled ? 'On' : 'Off'}
              </button>
            </div>
          </div>

          <div
            style={{
              padding: 12,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-hairline)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                Offline Scrobble Outbox
              </span>
              <span
                className="font-mono"
                style={{
                  fontSize: 18,
                  fontWeight: 700,
                  color:
                    (providerStatus?.lastfmPendingScrobbles ?? 0) > 0
                      ? 'var(--accent-tertiary)'
                      : 'var(--accent-primary)',
                }}
              >
                {providerStatus?.lastfmPendingScrobbles ?? 0}
              </span>
            </div>
            <button
              type="button"
              className="btn"
              onClick={() => void handleFlushScrobbles()}
              disabled={lfmFlushing}
              style={{ width: '100%', padding: '7px 12px', fontSize: 12, boxShadow: 'none' }}
            >
              <Send size={12} /> {lfmFlushing ? 'Flushing…' : 'Flush Outbox'}
            </button>
          </div>
        </div>
      </section>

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

      {/* AUDIO ENGINE & PLAYBACK */}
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
              Windows Media Controls: {providerStatus?.smtcActive ? 'Active' : 'Offline'}
            </span>
          </div>
        )}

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

      {/* KEYBOARD SHORTCUTS */}
      <section className="print-plate" style={{ padding: 20 }}>
        {renderSectionHeader('Keyboard Shortcuts')}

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
    </div>
  );
};
