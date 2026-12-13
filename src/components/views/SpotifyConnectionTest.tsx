import React, { useEffect, useId, useRef, useState } from 'react';
import { CircleCheck, CircleMinus, CircleX, Stethoscope } from 'lucide-react';
import type {
  SpotifyDiagnosticCheck,
  SpotifyDiagnosticId,
  SpotifyDiagnosticStatus,
} from '../../types/synapse';
import { bridge } from '../../services/bridge';

type TestState =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'done'; checks: SpotifyDiagnosticCheck[] }
  | { phase: 'failed'; message: string };

const STEPS: Array<{ id: SpotifyDiagnosticId; label: string }> = [
  { id: 'session', label: 'Sign-in' },
  { id: 'search', label: 'Search' },
  { id: 'stream', label: 'Streaming' },
];

/** Plain-English outcome per step and status. */
const OUTCOME: Record<SpotifyDiagnosticId, Record<SpotifyDiagnosticStatus, string>> = {
  session: {
    ok: 'Signed in to Spotify.',
    error: "Spotify sign-in isn't working.",
    skipped: 'Sign-in was not checked.',
  },
  search: {
    ok: 'Spotify search works.',
    error: 'Spotify search failed.',
    skipped: 'Search was not tested.',
  },
  stream: {
    ok: 'Spotify granted access to a full track.',
    error: "Spotify can't stream full tracks right now.",
    skipped: 'Streaming was not tested.',
  },
};

const FIX_HINT: Record<SpotifyDiagnosticId, string> = {
  session: 'Check your network and connect Spotify Premium.',
  search: 'Catalog tracks may not find a Spotify match until this works.',
  stream: 'Full Spotify playback needs a Premium account. Other sources still work.',
};

const STATUS_WORD: Record<SpotifyDiagnosticStatus, string> = {
  ok: 'Passed',
  error: 'Failed',
  skipped: 'Not tested',
};

const STATUS_COLOR: Record<SpotifyDiagnosticStatus, string> = {
  ok: 'var(--accent-primary)',
  error: 'var(--accent-danger)',
  skipped: 'var(--ink-muted)',
};

/** Belt and braces: never echo anything that looks like a token or secret. */
function redact(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [hidden]')
    .replace(/\b(access_token|refresh_token|token|client_secret|password)=([^&\s]+)/gi, '$1=[hidden]')
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, '[hidden]');
}

function summarize(checks: SpotifyDiagnosticCheck[]): string {
  if (checks.length === 0) return "The test didn't return any results.";
  const byId = new Map(checks.map((c) => [c.id, c.status]));
  if (byId.get('session') === 'error') {
    return "Spotify sign-in isn't working, so search and streaming couldn't be checked fully.";
  }
  const failed = checks.filter((c) => c.status === 'error').length;
  const skipped = checks.filter((c) => c.status === 'skipped').length;
  if (failed === 0 && skipped === 0) return 'Everything works: Spotify can sign in, search and stream.';
  if (failed === 0) return `No problems found, but ${skipped} of ${checks.length} checks were not run.`;
  return `${failed} of ${checks.length} checks failed.`;
}

function errorMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

/** Runs `spotify_playback_diagnostics`: checks access only, never plays audio. */
export const SpotifyConnectionTest: React.FC = () => {
  const [state, setState] = useState<TestState>({ phase: 'idle' });
  const mounted = useRef(true);
  const statusId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const running = state.phase === 'running';

  const runTest = async () => {
    if (running) return;
    setState({ phase: 'running' });
    try {
      const checks = await bridge.spotifyPlaybackDiagnostics();
      if (mounted.current) setState({ phase: 'done', checks });
    } catch (err) {
      if (mounted.current) setState({ phase: 'failed', message: errorMessage(err) });
    }
  };

  const statusText =
    state.phase === 'running'
      ? 'Testing sign-in, search and streaming… Nothing will play.'
      : state.phase === 'done'
        ? summarize(state.checks)
        : state.phase === 'failed'
          ? `The test couldn't run: ${state.message}`
          : '';

  return (
    <div data-spotify-connection-test style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <button
        type="button"
        className="btn"
        onClick={() => void runTest()}
        disabled={running}
        aria-describedby={statusId}
        style={{
          padding: '8px 14px',
          fontSize: 12,
          boxShadow: 'none',
          width: 'fit-content',
          opacity: running ? 0.6 : 1,
          cursor: running ? 'progress' : undefined,
        }}
      >
        <Stethoscope size={13} aria-hidden="true" />
        {running ? 'Testing connection…' : 'Test connection'}
      </button>

      {/* Polite live region: announces progress and the final outcome once. */}
      <div
        id={statusId}
        role="status"
        aria-live="polite"
        style={{
          fontSize: 11.5,
          lineHeight: 1.45,
          color: state.phase === 'failed' ? 'var(--accent-danger)' : 'var(--ink-secondary)',
          minHeight: state.phase === 'idle' ? 0 : undefined,
        }}
      >
        {statusText}
      </div>

      {(state.phase === 'running' || state.phase === 'done') && (
        <ul
          aria-label="Spotify connection test results"
          aria-busy={running}
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {STEPS.map((step) => {
            const check = state.phase === 'done' ? state.checks.find((c) => c.id === step.id) : undefined;
            const status: SpotifyDiagnosticStatus | 'pending' | 'missing' =
              state.phase === 'running' ? 'pending' : check ? check.status : 'missing';
            const detail = check?.detail ? redact(check.detail) : '';
            const Icon =
              status === 'ok' ? CircleCheck : status === 'error' ? CircleX : CircleMinus;
            const color =
              status === 'ok' || status === 'error' || status === 'skipped'
                ? STATUS_COLOR[status]
                : 'var(--ink-muted)';
            const word =
              status === 'pending' ? 'Checking…' : status === 'missing' ? 'No result' : STATUS_WORD[status];
            const outcome =
              status === 'ok' || status === 'error' || status === 'skipped'
                ? OUTCOME[step.id][status]
                : status === 'missing'
                  ? 'This step reported nothing.'
                  : null;
            return (
              <li
                key={step.id}
                data-diagnostic={step.id}
                data-diagnostic-status={status}
                style={{
                  display: 'flex',
                  gap: 10,
                  alignItems: 'flex-start',
                  padding: '8px 10px',
                  background: 'var(--bg-elevated)',
                  border: `1px solid ${status === 'error' ? 'var(--accent-danger)' : 'var(--border-hairline)'}`,
                }}
              >
                <Icon
                  size={14}
                  aria-hidden="true"
                  style={{ color, flexShrink: 0, marginTop: 1, opacity: status === 'pending' ? 0.5 : 1 }}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <span style={{ fontSize: 12, color: 'var(--ink-primary)' }}>
                    <span className="font-mono" style={{ fontWeight: 600 }}>
                      {step.label}: {word}
                    </span>
                    {outcome && <span style={{ marginLeft: 6 }}>{outcome}</span>}
                  </span>
                  {detail && (
                    <span style={{ fontSize: 11.5, color: 'var(--ink-secondary)', overflowWrap: 'anywhere' }}>
                      {detail}
                    </span>
                  )}
                  {status === 'error' && (
                    <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>{FIX_HINT[step.id]}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
