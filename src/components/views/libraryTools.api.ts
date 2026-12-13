// Direct Tauri bindings for src-tauri/src/library_tools.rs.
// File paths never travel from the webview: the backend opens the native dialogs itself.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Playlist } from '../../types/synapse';
import { isTauriRuntime } from '../../services/bridge';

export type PlaylistFileFormat = 'm3u8' | 'json';

export interface PlaylistImportReport {
  playlist: Playlist;
  sourceFormat: 'm3u' | 'm3u8' | 'json';
  entriesRead: number;
  tracksAdded: number;
  localTracks: number;
  localMatchedByTags: number;
  providerTracks: number;
  duplicatesSkipped: number;
  rejected: number;
  missingCount: number;
  missing: string[];
}

export interface PlaylistExportReport {
  fileName: string;
  format: PlaylistFileFormat;
  tracksWritten: number;
  tracksSkipped: number;
}

export interface MonitorPassReport {
  finishedAt: number;
  durationMs: number;
  foldersChecked: number;
  missingFolders: string[];
  partialFolders: string[];
  filesSeen: number;
  tracksUpdated: number;
  tracksRemoved: number;
  unreadableFiles: number;
}

export interface LibraryMonitorStatus {
  enabled: boolean;
  intervalSecs: number;
  minIntervalSecs: number;
  maxIntervalSecs: number;
  running: boolean;
  scanning: boolean;
  folders: Array<{ path: string; available: boolean }>;
  lastReport: MonitorPassReport | null;
}

function requireDesktop(): void {
  if (!isTauriRuntime()) throw new Error('Available in the Synapse desktop app');
}

function errorText(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  return 'Something went wrong';
}

export const libraryTools = {
  /** Opens a picker; resolves null when the user cancels. */
  async importPlaylist(): Promise<PlaylistImportReport | null> {
    requireDesktop();
    try {
      return await invoke<PlaylistImportReport | null>('library_import_playlist');
    } catch (e) {
      throw new Error(errorText(e));
    }
  },

  /** Opens a save dialog; resolves null when the user cancels. */
  async exportPlaylist(playlistId: string, format: PlaylistFileFormat): Promise<PlaylistExportReport | null> {
    requireDesktop();
    try {
      return await invoke<PlaylistExportReport | null>('library_export_playlist', { playlistId, format });
    } catch (e) {
      throw new Error(errorText(e));
    }
  },

  async monitorStatus(): Promise<LibraryMonitorStatus | null> {
    if (!isTauriRuntime()) return null;
    return invoke<LibraryMonitorStatus>('library_monitor_status');
  },

  async configureMonitor(enabled: boolean, intervalSecs: number): Promise<LibraryMonitorStatus> {
    requireDesktop();
    try {
      return await invoke<LibraryMonitorStatus>('library_monitor_configure', { enabled, intervalSecs });
    } catch (e) {
      throw new Error(errorText(e));
    }
  },

  async checkFoldersNow(): Promise<LibraryMonitorStatus> {
    requireDesktop();
    try {
      return await invoke<LibraryMonitorStatus>('library_monitor_check_now');
    } catch (e) {
      throw new Error(errorText(e));
    }
  },

  /** Fires after every monitor pass. Returns an unsubscribe function. */
  onMonitorPass(cb: (report: MonitorPassReport) => void): () => void {
    if (!isTauriRuntime()) return () => {};
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<MonitorPassReport>('synapse://library-monitor', (ev) => cb(ev.payload)).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  },
};

export function describeImport(r: PlaylistImportReport): string {
  const parts = [`${r.tracksAdded} ${r.tracksAdded === 1 ? 'track' : 'tracks'}`];
  if (r.localMatchedByTags > 0) parts.push(`${r.localMatchedByTags} found by title`);
  if (r.missingCount > 0) parts.push(`${r.missingCount} not found`);
  if (r.rejected > 0) parts.push(`${r.rejected} refused (web links or network paths)`);
  return `Imported "${r.playlist.name}": ${parts.join(', ')}`;
}

export function describeInterval(secs: number): string {
  if (secs < 60) return `${secs} s`;
  const m = secs / 60;
  return Number.isInteger(m) ? `${m} min` : `${m.toFixed(1)} min`;
}
