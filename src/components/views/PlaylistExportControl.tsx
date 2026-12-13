import React, { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { usePlayerStore } from '../../stores/playerStore';
import { isTauriRuntime } from '../../services/bridge';
import { libraryTools, type PlaylistFileFormat } from './libraryTools.api';

const FORMATS: Array<{ id: PlaylistFileFormat; title: string; spec: string }> = [
  { id: 'm3u8', title: 'M3U8 playlist', spec: 'Opens in most players. Local files and Spotify/NetEase links.' },
  { id: 'json', title: 'Synapse JSON', spec: 'Portable: keeps titles so moved files can be found again.' },
];

export interface PlaylistExportControlProps {
  playlistId: string;
  disabled?: boolean;
}

/** "Export" button with a small format menu, for the playlist header. */
export const PlaylistExportControl: React.FC<PlaylistExportControlProps> = ({ playlistId, disabled }) => {
  const pushToast = usePlayerStore((s) => s.pushToast);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!isTauriRuntime()) return null;

  const runExport = async (format: PlaylistFileFormat) => {
    setOpen(false);
    setBusy(true);
    try {
      const report = await libraryTools.exportPlaylist(playlistId, format);
      if (!report) return;
      const skipped =
        report.tracksSkipped > 0
          ? ` (${report.tracksSkipped} preview-only ${report.tracksSkipped === 1 ? 'track' : 'tracks'} left out)`
          : '';
      pushToast('success', `Saved ${report.tracksWritten} tracks to ${report.fileName}${skipped}`);
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        className="btn"
        disabled={disabled || busy}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Export playlist to a file"
        onClick={() => setOpen((v) => !v)}
        style={{ padding: '8px 12px', fontSize: 12, boxShadow: 'none' }}
      >
        <Download size={12} /> {busy ? 'Exporting…' : 'Export'}
      </button>
      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            zIndex: 40,
            minWidth: 260,
            display: 'flex',
            flexDirection: 'column',
            padding: 4,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
            boxShadow: '4px 4px 0 0 var(--accent-primary)',
          }}
        >
          {FORMATS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="menuitem"
              className="btn btn--ghost"
              onClick={() => void runExport(f.id)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: 2,
                padding: '8px 10px',
                textAlign: 'left',
                boxShadow: 'none',
              }}
            >
              <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink-primary)' }}>{f.title}</span>
              <span style={{ fontSize: 11, color: 'var(--ink-muted)', lineHeight: 1.4, whiteSpace: 'normal' }}>
                {f.spec}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
