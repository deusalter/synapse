import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, CircleAlert, ExternalLink, LogOut, RotateCcw, Send, X } from 'lucide-react';
import type { LastfmConnectStatus } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import { usePlayerStore } from '../../stores/playerStore';
import { prefersReducedMotion, usePresence } from '../../hooks/usePresence';

type View = 'idle' | 'waiting' | 'connected' | 'error';

const API_ACCOUNT_URL = 'https://www.last.fm/api/account/create';
const SWAP_OUT_MS = 120;

const eyebrow: React.CSSProperties = {
  fontSize: 10.5,
  color: 'var(--ink-muted)',
  textTransform: 'uppercase',
};

const linkButton: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  font: 'inherit',
  color: 'var(--accent-primary)',
  textDecoration: 'underline',
  textUnderlineOffset: 3,
  cursor: 'pointer',
};

/** Disabled buttons have no global style; dim them so they read as unavailable. */
function dimmed(disabled: boolean): React.CSSProperties {
  return {
    opacity: disabled ? 0.45 : 1,
    cursor: disabled ? 'not-allowed' : undefined,
    transition: 'opacity 160ms ease',
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Keeps showing the previous view for a short fade-out before swapping to the next one,
 * so state changes cross-fade instead of snapping.
 */
function useSwappedView(view: View): { shown: View; leaving: boolean } {
  const [shown, setShown] = useState(view);
  useEffect(() => {
    if (view === shown) return;
    if (prefersReducedMotion()) {
      setShown(view);
      return;
    }
    const timer = setTimeout(() => setShown(view), SWAP_OUT_MS);
    return () => clearTimeout(timer);
  }, [view, shown]);
  return { shown, leaving: view !== shown };
}

const Pill: React.FC<{ active: boolean; pulse?: boolean; label: string }> = ({ active, pulse, label }) => (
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
      transition: 'color 160ms ease',
    }}
  >
    <span
      className={pulse || active ? 'led-live' : undefined}
      style={{
        width: 6,
        height: 6,
        borderRadius: '50%',
        background: pulse ? 'var(--accent-tertiary)' : active ? 'var(--accent-primary)' : 'var(--ink-muted)',
        display: 'inline-block',
        flexShrink: 0,
        transition: 'background 160ms ease',
      }}
    />
    {label}
  </span>
);

export const LastfmConnect: React.FC = () => {
  const providerStatus = usePlayerStore((s) => s.providerStatus);
  const settings = usePlayerStore((s) => s.settings);
  const updateSettings = usePlayerStore((s) => s.updateSettings);
  const refreshProviderStatus = usePlayerStore((s) => s.refreshProviderStatus);
  const pushToast = usePlayerStore((s) => s.pushToast);

  const [status, setStatus] = useState<LastfmConnectStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [ownKey, setOwnKey] = useState('');
  const [ownSecret, setOwnSecret] = useState('');
  const [ownOpen, setOwnOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const phaseRef = useRef<LastfmConnectStatus['phase'] | null>(null);

  // Live flow status from the backend (survives leaving Settings: the backend keeps polling).
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void bridge.lastfmConnectStatus().then((s) => {
      if (alive) setStatus(s);
    });
    void bridge
      .onLastfmAuth((s) => {
        if (alive) setStatus(s);
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // Approval landed: turn scrobbling on and refresh the connected details.
  useEffect(() => {
    const prev = phaseRef.current;
    phaseRef.current = status?.phase ?? null;
    if (prev === 'waiting' && status?.phase === 'connected') {
      if (settings && !settings.lastfmEnabled) void updateSettings({ lastfmEnabled: true });
      void refreshProviderStatus();
    }
  }, [status?.phase, settings, updateSettings, refreshProviderStatus]);

  useEffect(() => {
    setOwnKey(settings?.lastfmApiKey ?? '');
    setOwnSecret(settings?.lastfmApiSecret ?? '');
  }, [settings?.lastfmApiKey, settings?.lastfmApiSecret]);

  const builtinKey = status?.builtinKeyAvailable ?? true;
  const needsOwnKey = status !== null && !builtinKey;
  const hasOwnInput = Boolean(ownKey.trim() && ownSecret.trim());
  const disclosureOpen = ownOpen || needsOwnKey;
  const disclosure = usePresence(disclosureOpen, 160);

  const connected = Boolean(providerStatus?.lastfmConnected) || status?.phase === 'connected';
  const view: View =
    status?.phase === 'waiting'
      ? 'waiting'
      : startError || status?.phase === 'error'
        ? 'error'
        : connected
          ? 'connected'
          : 'idle';
  const { shown, leaving } = useSwappedView(view);

  // Countdown while waiting for approval.
  useEffect(() => {
    if (view !== 'waiting') return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [view]);

  const username = providerStatus?.lastfmUser ?? status?.username ?? null;
  const pending = providerStatus?.lastfmPendingScrobbles ?? 0;
  const scrobbling = settings?.lastfmEnabled ?? false;
  const canConnect = !starting && (builtinKey || hasOwnInput);

  const handleConnect = async () => {
    const key = ownKey.trim();
    const secret = ownSecret.trim();
    if (Boolean(key) !== Boolean(secret)) {
      setOwnOpen(true);
      pushToast('warn', 'Enter both the Last.fm API key and its shared secret');
      return;
    }
    setStartError(null);
    setStarting(true);
    try {
      // Keep saved settings in step with the fields: own keys override the built-in one,
      // clearing them falls back to it.
      if ((settings?.lastfmApiKey ?? '') !== key || (settings?.lastfmApiSecret ?? '') !== secret) {
        await updateSettings({ lastfmApiKey: key || null, lastfmApiSecret: secret || null });
      }
      setStatus(await bridge.lastfmConnectBrowser(key || null, secret || null));
    } catch (err) {
      setStartError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    setStartError(null);
    try {
      setStatus(await bridge.lastfmCancelConnect());
    } catch (err) {
      pushToast('error', `Couldn't cancel: ${errorMessage(err)}`);
    }
  };

  const handleOpenAgain = () => {
    if (status?.authUrl) void bridge.openExternalUrl(status.authUrl);
  };

  const handleDismissError = async () => {
    setStartError(null);
    if (status?.phase === 'error') {
      try {
        setStatus(await bridge.lastfmCancelConnect());
      } catch {
        /* status refreshes on the next event */
      }
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await bridge.lastfmDisconnect();
      setStatus(await bridge.lastfmConnectStatus());
      await refreshProviderStatus();
      pushToast('info', 'Disconnected from Last.fm');
    } catch (err) {
      pushToast('error', `Disconnect failed: ${errorMessage(err)}`);
    } finally {
      setDisconnecting(false);
    }
  };

  const handleFlush = async () => {
    setFlushing(true);
    try {
      const flushed = await bridge.lastfmFlushScrobbles();
      await refreshProviderStatus();
      pushToast('success', `Sent ${flushed} queued scrobble${flushed === 1 ? '' : 's'}`);
    } catch (err) {
      pushToast('error', `Couldn't send scrobbles: ${errorMessage(err)}`);
    } finally {
      setFlushing(false);
    }
  };

  const pillLabel =
    view === 'waiting'
      ? 'Waiting for approval'
      : view === 'connected'
        ? `Connected · ${username ?? 'Last.fm'}`
        : 'Not connected';

  const renderPanel = () => {
    switch (shown) {
      case 'waiting': {
        const remaining = status?.expiresAtMs ? status.expiresAtMs - now : null;
        return (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                className="led-live"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: 'var(--accent-tertiary)',
                  flexShrink: 0,
                }}
              />
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink-primary)' }}>
                Waiting for approval in your browser…
              </span>
            </div>
            <p style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--ink-secondary)', margin: 0 }}>
              Log in to last.fm and click <strong>Yes, allow access</strong>. Synapse picks it up on its own.
              {remaining !== null && remaining > 0 && (
                <span className="font-mono" style={{ color: 'var(--ink-muted)', marginLeft: 6 }}>
                  ({formatRemaining(remaining)} left)
                </span>
              )}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn"
                data-lastfm-action="open-again"
                onClick={handleOpenAgain}
                disabled={!status?.authUrl}
                style={{ padding: '7px 12px', fontSize: 12, boxShadow: 'none', ...dimmed(!status?.authUrl) }}
              >
                <ExternalLink size={13} /> Open again
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                data-lastfm-action="cancel"
                onClick={() => void handleCancel()}
                style={{ padding: '7px 12px', fontSize: 12 }}
              >
                <X size={13} /> Cancel
              </button>
            </div>
          </>
        );
      }
      case 'connected':
        return (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="font-mono" style={eyebrow}>
                Scrobbling to
              </span>
              {username ? (
                <button
                  type="button"
                  data-lastfm-profile
                  onClick={() =>
                    void bridge.openExternalUrl(`https://www.last.fm/user/${encodeURIComponent(username)}`)
                  }
                  title="Open your Last.fm profile"
                  style={{
                    ...linkButton,
                    alignSelf: 'flex-start',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 16,
                    fontWeight: 700,
                    color: 'var(--ink-primary)',
                    textDecorationColor: 'var(--accent-primary)',
                  }}
                >
                  {username}
                  <ExternalLink size={13} style={{ color: 'var(--ink-muted)' }} />
                </button>
              ) : (
                <span style={{ fontSize: 16, fontWeight: 700 }}>Last.fm</span>
              )}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className={scrobbling ? 'btn btn--active' : 'btn btn--ghost'}
                data-lastfm-action="toggle-scrobbling"
                onClick={() => void updateSettings({ lastfmEnabled: !scrobbling })}
                style={{ padding: '7px 12px', fontSize: 12, boxShadow: 'none' }}
              >
                Scrobbling: {scrobbling ? 'On' : 'Off'}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                data-lastfm-action="disconnect"
                onClick={() => void handleDisconnect()}
                disabled={disconnecting}
                style={{ padding: '7px 12px', fontSize: 12, color: 'var(--accent-danger)', ...dimmed(disconnecting) }}
              >
                <LogOut size={13} /> {disconnecting ? 'Disconnecting…' : 'Disconnect'}
              </button>
            </div>
          </>
        );
      case 'error':
        return (
          <>
            <div
              role="alert"
              style={{
                display: 'flex',
                gap: 10,
                alignItems: 'flex-start',
                padding: '9px 11px',
                border: '1px solid var(--accent-danger)',
                background: 'var(--bg-elevated)',
              }}
            >
              <CircleAlert size={15} style={{ color: 'var(--accent-danger)', flexShrink: 0, marginTop: 1 }} />
              <span style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--ink-primary)' }}>
                {startError ?? status?.error ?? 'Could not connect to Last.fm.'}
              </span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn btn--primary"
                data-lastfm-action="retry"
                onClick={() => void handleConnect()}
                disabled={!canConnect}
                style={{ padding: '7px 14px', fontSize: 12, boxShadow: 'none', ...dimmed(!canConnect) }}
              >
                <RotateCcw size={13} /> {starting ? 'Starting…' : 'Try again'}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void handleDismissError()}
                style={{ padding: '7px 12px', fontSize: 12 }}
              >
                Dismiss
              </button>
            </div>
          </>
        );
      default:
        return (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
              <button
                type="button"
                className="btn btn--primary"
                data-lastfm-action="connect"
                onClick={() => void handleConnect()}
                disabled={!canConnect}
                style={{ padding: '9px 16px', fontSize: 13, boxShadow: 'none', ...dimmed(!canConnect) }}
              >
                <ExternalLink size={14} /> {starting ? 'Opening last.fm…' : 'Connect Last.fm'}
              </button>
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                {needsOwnKey && !hasOwnInput
                  ? 'Add an API key below first, then connect.'
                  : 'Opens last.fm in your browser to approve Synapse'}
              </span>
            </div>
            <button
              type="button"
              className={scrobbling ? 'btn btn--active' : 'btn btn--ghost'}
              data-lastfm-action="toggle-scrobbling"
              onClick={() => void updateSettings({ lastfmEnabled: !scrobbling })}
              title="Plays are queued while scrobbling is on and sent once you connect"
              style={{ alignSelf: 'flex-start', padding: '6px 11px', fontSize: 11.5, boxShadow: 'none' }}
            >
              Scrobbling: {scrobbling ? 'On' : 'Off'}
            </button>
          </>
        );
    }
  };

  return (
    <section className="print-plate" data-lastfm-connect={view} style={{ padding: 20 }}>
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
          Last.fm
        </h2>
        <Pill active={view === 'connected'} pulse={view === 'waiting'} label={pillLabel} />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(240px, 0.8fr)', gap: 18 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <div
            key={shown}
            data-lastfm-panel={shown}
            className={leaving ? 'synapse-fade-out' : 'synapse-rise-in'}
            style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 96 }}
          >
            {renderPanel()}
          </div>

          {view !== 'connected' && (
            <div style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 10 }}>
              {needsOwnKey ? (
                <span className="font-mono" style={eyebrow}>
                  Use your own API key
                </span>
              ) : (
                <button
                  type="button"
                  data-lastfm-action="own-key"
                  aria-expanded={disclosureOpen}
                  onClick={() => setOwnOpen((o) => !o)}
                  className="font-mono"
                  style={{
                    ...eyebrow,
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <ChevronRight
                    size={12}
                    style={{
                      transform: disclosureOpen ? 'rotate(90deg)' : 'none',
                      transition: 'transform 160ms var(--ease-tactile)',
                    }}
                  />
                  Use your own API key
                  {status?.hasOwnKey && (
                    <span style={{ color: 'var(--accent-primary)', marginLeft: 4 }}>· in use</span>
                  )}
                </button>
              )}

              {disclosure.mounted && (
                <div
                  className={disclosure.closing ? 'synapse-fade-out' : 'synapse-rise-in'}
                  style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}
                >
                  <p style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--ink-secondary)', margin: 0 }}>
                    {needsOwnKey
                      ? "This copy of Synapse doesn't include a Last.fm API key, so you'll need your own (it's free). "
                      : "Optional: your own key is used instead of Synapse's. "}
                    Create one at{' '}
                    <button
                      type="button"
                      style={linkButton}
                      onClick={() => void bridge.openExternalUrl(API_ACCOUNT_URL)}
                    >
                      last.fm/api/account/create
                    </button>
                    : any application name works and the callback URL can stay blank. Paste the API key and
                    shared secret here, then connect.
                  </p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                        API key
                      </span>
                      <input
                        className="synapse-input"
                        data-lastfm-field="key"
                        value={ownKey}
                        onChange={(e) => setOwnKey(e.target.value)}
                        placeholder="API key"
                        spellCheck={false}
                        autoComplete="off"
                        style={{ padding: '7px 10px', fontSize: 12.5 }}
                      />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                        Shared secret
                      </span>
                      <input
                        type="password"
                        className="synapse-input"
                        data-lastfm-field="secret"
                        value={ownSecret}
                        onChange={(e) => setOwnSecret(e.target.value)}
                        placeholder="Shared secret"
                        autoComplete="off"
                        style={{ padding: '7px 10px', fontSize: 12.5 }}
                      />
                    </label>
                  </div>
                  {builtinKey && hasOwnInput && (
                    <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                      Clear both fields to go back to Synapse's built-in key.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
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
            alignSelf: 'start',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
              Queued scrobbles
            </span>
            <span
              className="font-mono"
              data-lastfm-pending={pending}
              style={{
                fontSize: 18,
                fontWeight: 700,
                color: pending > 0 ? 'var(--accent-tertiary)' : 'var(--accent-primary)',
                transition: 'color 160ms ease',
              }}
            >
              {pending}
            </span>
          </div>
          <span style={{ fontSize: 11.5, lineHeight: 1.4, color: 'var(--ink-muted)' }}>
            {connected
              ? pending > 0
                ? 'Plays that have not reached Last.fm yet.'
                : 'Everything has been sent.'
              : 'Plays wait here until you connect.'}
          </span>
          <button
            type="button"
            className="btn"
            data-lastfm-action="flush"
            onClick={() => void handleFlush()}
            disabled={flushing || !connected || pending === 0}
            style={{
              width: '100%',
              padding: '7px 12px',
              fontSize: 12,
              boxShadow: 'none',
              ...dimmed(flushing || !connected || pending === 0),
            }}
          >
            <Send size={12} /> {flushing ? 'Sending…' : 'Send now'}
          </button>
        </div>
      </div>
    </section>
  );
};
