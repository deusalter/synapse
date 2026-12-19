import { create } from 'zustand';
import { usePlayerStore } from '../../../stores/playerStore';

/**
 * Lyric timing offsets (ms). Positive shows lyrics earlier; negative delays lyrics.
 *
 * Two independent, additive layers:
 * 1. Per-device offset (`synapse_device_lyric_offset:<deviceName>`): compensates hardware
 *    latencies the OS cannot measure (e.g. Bluetooth A2DP headphones or AirPlay speakers).
 * 2. Per-track offset (`synapse_lyric_offset:<trackId>`): compensates a single track whose
 *    source LRC timestamps are globally shifted relative to the audio master.
 *
 * Effective manual offset = deviceOffset + trackOffset.
 */
const TRACK_PREFIX = 'synapse_lyric_offset:';
const DEVICE_PREFIX = 'synapse_device_lyric_offset:';
const LIMIT = 10_000;
const DEVICE_LIMIT = 2_000;

function readStorageMs(key: string, limit: number): number {
  try {
    const raw = localStorage.getItem(key);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) ? Math.max(-limit, Math.min(limit, Math.round(n))) : 0;
  } catch {
    return 0;
  }
}

function writeStorageMs(key: string, ms: number): void {
  try {
    if (ms === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, String(ms));
  } catch {
    // ignore
  }
}

export function readTrackLyricOffset(trackId: string): number {
  return readStorageMs(`${TRACK_PREFIX}${trackId}`, LIMIT);
}

export function readDeviceLyricOffset(deviceName: string): number {
  if (!deviceName) return 0;
  return readStorageMs(`${DEVICE_PREFIX}${deviceName.toLowerCase()}`, DEVICE_LIMIT);
}

interface LyricSyncState {
  offsets: Record<string, number>;
  deviceOffsets: Record<string, number>;
  nudge: (trackId: string, deltaMs: number) => void;
  reset: (trackId: string) => void;
  nudgeDevice: (deviceName: string, deltaMs: number) => void;
  resetDevice: (deviceName: string) => void;
}

export const useLyricSyncStore = create<LyricSyncState>((set, get) => ({
  offsets: {},
  deviceOffsets: {},
  nudge: (trackId, deltaMs) => {
    const cur = get().offsets[trackId] ?? readTrackLyricOffset(trackId);
    const next = Math.max(-LIMIT, Math.min(LIMIT, cur + deltaMs));
    writeStorageMs(`${TRACK_PREFIX}${trackId}`, next);
    set((s) => ({ offsets: { ...s.offsets, [trackId]: next } }));
  },
  reset: (trackId) => {
    writeStorageMs(`${TRACK_PREFIX}${trackId}`, 0);
    set((s) => ({ offsets: { ...s.offsets, [trackId]: 0 } }));
  },
  nudgeDevice: (deviceName, deltaMs) => {
    const key = deviceName.toLowerCase();
    const cur = get().deviceOffsets[key] ?? readDeviceLyricOffset(deviceName);
    const next = Math.max(-DEVICE_LIMIT, Math.min(DEVICE_LIMIT, cur + deltaMs));
    writeStorageMs(`${DEVICE_PREFIX}${key}`, next);
    set((s) => ({ deviceOffsets: { ...s.deviceOffsets, [key]: next } }));
  },
  resetDevice: (deviceName) => {
    const key = deviceName.toLowerCase();
    writeStorageMs(`${DEVICE_PREFIX}${key}`, 0);
    set((s) => ({ deviceOffsets: { ...s.deviceOffsets, [key]: 0 } }));
  },
}));

/** Current per-track manual offset (falls back to localStorage before any edit this session). */
export function useTrackLyricOffset(trackId: string | null | undefined): number {
  const live = useLyricSyncStore((s) => (trackId ? s.offsets[trackId] : undefined));
  if (!trackId) return 0;
  return live ?? readTrackLyricOffset(trackId);
}

/** Current per-output-device offset (e.g. for Bluetooth headphones with unreported A2DP latency). */
export function useDeviceLyricOffset(deviceName: string | null | undefined): number {
  const key = deviceName ? deviceName.toLowerCase() : null;
  const live = useLyricSyncStore((s) => (key ? s.deviceOffsets[key] : undefined));
  if (!deviceName) return 0;
  return live ?? readDeviceLyricOffset(deviceName);
}

/** Combined manual lyric offset (active output device offset + per-track offset). */
export function useEffectiveLyricOffset(trackId: string | null | undefined): number {
  const deviceName = usePlayerStore((s) => s.playbackPath?.outputDevice ?? null);
  const trackOff = useTrackLyricOffset(trackId);
  const deviceOff = useDeviceLyricOffset(deviceName);
  return trackOff + deviceOff;
}
