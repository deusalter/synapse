import React, { useCallback, useEffect, useState } from 'react';
import { FileUp, FolderSync, AlertTriangle, RefreshCw } from 'lucide-react';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { setCachedPlaylistDetail } from '../../services/detailCache';
import { isTauriRuntime } from '../../services/bridge';
import {
  describeImport,
  describeInterval,
  libraryTools,
  type LibraryMonitorStatus,
  type PlaylistImportReport,
} from './libraryTools.api';

const INTERVAL_CHOICES = [30, 60, 90, 300, 900, 3600];

const panelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: '14px 16px',
  background: 'var(--bg-elevated)',
  border: '1px solid var(--border-hairline)',
};

const headingStyle: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--ink-primary)' };
const hintStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 };
const monoLabel: React.CSSProperties = {
  fontSize: 10.5,
  color: 'var(--ink-muted)',
  textTransform: 'uppercase',
  letterSpacing: '0.04em',
};

function timeAgo(unixSecs: number): string {
  const diff = Math.max(0, Math.round(Date.now() / 1000 - unixSecs));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  return `${Math.round(diff / 3600)} h ago`;
}

const PlaylistImportPanel: React.FC = () => {
  const pushToast = usePlayerStore((s) => s.pushToast);
  const openPlaylist = useNavigationStore((s) => s.openPlaylist);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<PlaylistImportReport | null>(null);

  const runImport = async () => {
    setBusy(true);
    try {
      const report = await libraryTools.importPlaylist();
      if (!report) return;
      setLast(report);
      setCachedPlaylistDetail(report.playlist);
      pushToast(report.missingCount > 0 || report.rejected > 0 ? 'warn' : 'success', describeImport(report));
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section style={panelStyle} aria-labelledby="libtools-import-heading">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div id="libtools-import-heading" style={headingStyle}>
            Import a playlist
          </div>
          <div style={hintStyle}>
            M3U, M3U8 or Synapse JSON. Local files and Spotify or NetEase tracks come in; web links and
            network paths are left out.
          </div>
        </div>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void runImport()}
          disabled={busy}
          style={{ padding: '8px 14px', fontSize: 12.5, boxShadow: 'none', flexShrink: 0 }}
        >
          <FileUp size={13} /> {busy ? 'Importing…' : 'Choose file…'}
        </button>
      </div>

      {last && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '10px 12px',
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
            <span style={{ fontSize: 12.5, color: 'var(--ink-primary)' }}>
              <strong>{last.playlist.name}</strong> · {last.tracksAdded} of {last.entriesRead} entries
            </span>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => openPlaylist(last.playlist.id, last.playlist.name)}
              style={{ padding: '4px 8px', fontSize: 11.5 }}
            >
              Open
            </button>
          </div>
          <div className="font-mono" style={monoLabel}>
            {last.localTracks} local · {last.providerTracks} streaming
            {last.localMatchedByTags > 0 ? ` · ${last.localMatchedByTags} found by title` : ''}
            {last.duplicatesSkipped > 0 ? ` · ${last.duplicatesSkipped} duplicates` : ''}
            {last.rejected > 0 ? ` · ${last.rejected} refused` : ''}
          </div>
          {last.missingCount > 0 && (
            <details>
              <summary style={{ fontSize: 11.5, color: 'var(--ink-secondary)', cursor: 'pointer' }}>
                {last.missingCount} not found
              </summary>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 11.5, color: 'var(--ink-muted)' }}>
                {last.missing.map((m, i) => (
                  <li key={`${i}-${m}`}>{m}</li>
                ))}
                {last.missingCount > last.missing.length && (
                  <li>and {last.missingCount - last.missing.length} more</li>
                )}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
};

const FolderMonitorPanel: React.FC = () => {
  const pushToast = usePlayerStore((s) => s.pushToast);
  const [status, setStatus] = useState<LibraryMonitorStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);

  const reload = useCallback(async () => {
    try {
      setStatus(await libraryTools.monitorStatus());
    } catch {
      /* keep last known status */
    }
  }, []);

  useEffect(() => {
    void reload();
    return libraryTools.onMonitorPass(() => void reload());
  }, [reload]);

  if (!status) return null;

  const configure = async (enabled: boolean, intervalSecs: number) => {
    setSaving(true);
    try {
      setStatus(await libraryTools.configureMonitor(enabled, intervalSecs));
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Could not save folder watching');
    } finally {
      setSaving(false);
    }
  };

  const checkNow = async () => {
    setChecking(true);
    try {
      const next = await libraryTools.checkFoldersNow();
      setStatus(next);
      const r = next.lastReport;
      if (r) {
        const changes = r.tracksUpdated + r.tracksRemoved;
        pushToast(
          'info',
          changes === 0
            ? 'Folders checked: no changes'
            : `Folders checked: ${r.tracksUpdated} added or updated, ${r.tracksRemoved} removed`
        );
      }
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Folder check failed');
    } finally {
      setChecking(false);
    }
  };

  const missing = status.folders.filter((f) => !f.available);
  const report = status.lastReport;
  const choices = INTERVAL_CHOICES.filter(
    (s) => s >= status.minIntervalSecs && s <= status.maxIntervalSecs
  );
  if (!choices.includes(status.intervalSecs)) {
    choices.push(status.intervalSecs);
    choices.sort((a, b) => a - b);
  }

  return (
    <section style={panelStyle} aria-labelledby="libtools-monitor-heading">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div id="libtools-monitor-heading" style={headingStyle}>
            Watch library folders
          </div>
          <div style={hintStyle}>
            Picks up new, changed and deleted files in your folders. A folder that goes missing, like an
            unplugged drive, keeps its tracks until it comes back.
          </div>
        </div>
        <label
          style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, flexShrink: 0, cursor: 'pointer' }}
        >
          <input
            type="checkbox"
            checked={status.enabled}
            disabled={saving}
            onChange={(e) => void configure(e.target.checked, status.intervalSecs)}
          />
          <span style={{ color: 'var(--ink-primary)' }}>{status.enabled ? 'On' : 'Off'}</span>
        </label>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-secondary)' }}>
          Check every
          <select
            value={status.intervalSecs}
            disabled={saving || !status.enabled}
            onChange={(e) => void configure(status.enabled, Number(e.target.value))}
            style={{
              fontSize: 12,
              padding: '4px 6px',
              background: 'var(--bg-surface)',
              color: 'var(--ink-primary)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            {choices.map((s) => (
              <option key={s} value={s}>
                {describeInterval(s)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn"
          onClick={() => void checkNow()}
          disabled={checking || status.scanning || status.folders.length === 0}
          style={{ padding: '6px 12px', fontSize: 12, boxShadow: 'none' }}
        >
          {checking || status.scanning ? <RefreshCw size={12} /> : <FolderSync size={12} />}
          {checking || status.scanning ? 'Checking…' : 'Check now'}
        </button>
        <span className="font-mono" style={monoLabel}>
          {status.folders.length === 0
            ? 'No folders added yet'
            : report
              ? `Last check ${timeAgo(report.finishedAt)} · ${report.filesSeen} files · ${report.durationMs} ms`
              : `${status.folders.length} ${status.folders.length === 1 ? 'folder' : 'folders'}`}
        </span>
      </div>

      {missing.length > 0 && (
        <div
          role="status"
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'flex-start',
            padding: '8px 10px',
            border: '1px solid var(--accent-danger)',
            fontSize: 11.5,
            color: 'var(--ink-secondary)',
          }}
        >
          <AlertTriangle size={13} style={{ color: 'var(--accent-danger)', flexShrink: 0, marginTop: 1 }} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <span>
              {missing.length === 1 ? 'This folder is' : 'These folders are'} not reachable. Their tracks stay
              in your library.
            </span>
            {missing.map((f) => (
              <span
                key={f.path}
                className="font-mono"
                title={f.path}
                style={{ fontSize: 11, color: 'var(--ink-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {f.path}
              </span>
            ))}
          </div>
        </div>
      )}
      {report && report.unreadableFiles > 0 && (
        <div style={hintStyle}>
          {report.unreadableFiles} {report.unreadableFiles === 1 ? 'file' : 'files'} could not be read and will be
          retried when they change.
        </div>
      )}
    </section>
  );
};

/** Playlist import and folder-watching settings. Mount anywhere in the Library view. */
export const LibraryTools: React.FC<{ tab: 'playlists' | 'local' }> = ({ tab }) => {
  if (!isTauriRuntime()) return null;
  return tab === 'playlists' ? <PlaylistImportPanel /> : <FolderMonitorPanel />;
};
