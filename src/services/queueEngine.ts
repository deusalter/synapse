/**
 * Queue engine for the browser preview. Mirrors src-tauri/src/commands/queue.rs so the
 * preview behaves like the desktop app:
 * - shuffle reorders `queue` itself (current first): what the drawer shows is what plays,
 *   every entry plays once per pass, Repeat All draws a fresh order per pass;
 * - `queueOrigin` keeps unshuffled places so shuffle off restores the order;
 * - `playNextCount` entries after the current one were added with Play Next and play first;
 * - `queueHistory` is what actually played; Previous walks back through it;
 * - edits can be undone (`captureQueue` / `restoreQueue`).
 */
import type { RepeatMode, ShuffleMode, Track } from '../types/synapse';

export const HISTORY_CAP = 50;
export const UNDO_CAP = 30;

export interface QueueState {
  currentTrack: Track | null;
  queue: Track[];
  queueIndex: number;
  shuffle: boolean;
  shuffleMode: ShuffleMode;
  repeatMode: RepeatMode;
  queueOrigin: number[];
  playNextCount: number;
  queueHistory: Track[];
}

export interface QueueUndo {
  queue: Track[];
  queueIndex: number;
  queueOrigin: number[];
  playNextCount: number;
  shuffle: boolean;
  shuffleMode: ShuffleMode;
}

export type Rng = () => number;

interface Entry {
  track: Track;
  key: number;
  next: boolean;
}

interface Model {
  entries: Entry[];
  index: number;
}

function explode(s: QueueState): Model {
  const keyed = s.shuffle && s.queueOrigin.length === s.queue.length;
  const index = Math.max(0, Math.min(s.queueIndex, s.queue.length - 1));
  return {
    index,
    entries: s.queue.map((track, i) => ({
      track,
      key: keyed ? s.queueOrigin[i] : i,
      next: i > index && i <= index + s.playNextCount,
    })),
  };
}

function implode(s: QueueState, m: Model): void {
  const len = m.entries.length;
  const index = len === 0 ? 0 : Math.min(m.index, len - 1);
  s.queueIndex = index;
  let count = 0;
  for (let i = index + 1; i < len && m.entries[i].next; i++) count++;
  s.playNextCount = count;
  s.queueOrigin = s.shuffle ? m.entries.map((e) => e.key) : [];
  s.queue = m.entries.map((e) => e.track);
}

const byKey = (a: Entry, b: Entry) => a.key - b.key;

function keyAfter(entries: Entry[], pos: number): number {
  const base = entries[pos]?.key;
  if (base === undefined) return maxKey(entries) + 1;
  let upper = Infinity;
  for (const e of entries) if (e.key > base && e.key < upper) upper = e.key;
  return upper === Infinity ? base + 1 : base + (upper - base) / 2;
}

function maxKey(entries: Entry[]): number {
  return entries.reduce((m, e) => Math.max(m, e.key), -1);
}

export function albumKey(t: Track): string {
  if (t.albumId) return t.albumId;
  return `${t.albumTitle.toLowerCase()}\u001f${(t.albumArtist ?? t.artistName).toLowerCase()}`;
}

function fisherYates<T>(items: T[], rng: Rng): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function shuffled(entries: Entry[], mode: ShuffleMode, rng: Rng): Entry[] {
  if (mode === 'tracks') return fisherYates(entries, rng);
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const k = albumKey(e.track);
    const g = groups.get(k);
    if (g) g.push(e);
    else groups.set(k, [e]);
  }
  const list = [...groups.values()].map((g) => g.sort(byKey));
  return fisherYates(list, rng).flat();
}

function shuffleAroundCurrent(m: Model, mode: ShuffleMode, rng: Rng): void {
  if (m.entries.length === 0) return;
  const [cur] = m.entries.splice(m.index, 1);
  const prio = m.entries.filter((e) => e.next);
  let rest = m.entries.filter((e) => !e.next);
  if (mode === 'albums') {
    const ck = albumKey(cur.track);
    const cont = rest.filter((e) => albumKey(e.track) === ck && e.key > cur.key).sort(byKey);
    const others = rest.filter((e) => !(albumKey(e.track) === ck && e.key > cur.key));
    rest = [...cont, ...shuffled(others, mode, rng)];
  } else {
    rest = shuffled(rest, mode, rng);
  }
  m.entries = [cur, ...prio, ...rest];
  m.index = 0;
}

export function pushHistory(s: QueueState, track: Track): void {
  if (s.queueHistory[s.queueHistory.length - 1]?.id === track.id) return;
  s.queueHistory = [...s.queueHistory, track].slice(-HISTORY_CAP);
}

function recordCurrent(s: QueueState): void {
  if (s.currentTrack) pushHistory(s, s.currentTrack);
}

export function setShuffle(s: QueueState, on: boolean, rng: Rng = Math.random): void {
  if (s.shuffle === on) return;
  const m = explode(s);
  if (on) {
    shuffleAroundCurrent(m, s.shuffleMode, rng);
  } else if (m.entries.length > 0) {
    const [cur] = m.entries.splice(m.index, 1);
    const prio = m.entries.filter((e) => e.next);
    const rest = m.entries.filter((e) => !e.next).sort(byKey);
    const at = rest.filter((e) => e.key < cur.key).length;
    rest.splice(at, 0, cur, ...prio);
    m.entries = rest;
    m.index = at;
  }
  s.shuffle = on;
  implode(s, m);
}

export function reshuffle(s: QueueState, rng: Rng = Math.random): void {
  if (!s.shuffle) return;
  const m = explode(s);
  shuffleAroundCurrent(m, s.shuffleMode, rng);
  implode(s, m);
}

export function applyShuffleMode(s: QueueState, mode: ShuffleMode, rng: Rng = Math.random): void {
  if (s.shuffleMode === mode) return;
  s.shuffleMode = mode;
  reshuffle(s, rng);
}

export function peekNext(s: QueueState): number | null {
  const len = s.queue.length;
  if (len === 0) return null;
  if (s.queueIndex + 1 < len) return s.queueIndex + 1;
  if (s.repeatMode === 'all' && !s.shuffle && len > 1) return 0;
  return null;
}

export function advance(s: QueueState, rng: Rng = Math.random): Track | null {
  const len = s.queue.length;
  if (len === 0) return null;
  const m = explode(s);
  if (m.index + 1 < len) {
    m.index += 1;
    m.entries[m.index].next = false;
  } else if (s.repeatMode === 'all') {
    m.entries.forEach((e) => (e.next = false));
    if (s.shuffle && len > 1) {
      const order = shuffled(m.entries, s.shuffleMode, rng);
      if (order[0].track.id === s.currentTrack?.id) order.push(order.shift()!);
      m.entries = order;
    }
    m.index = 0;
  } else {
    return null;
  }
  recordCurrent(s);
  implode(s, m);
  return s.queue[s.queueIndex] ?? null;
}

export function goBack(s: QueueState): Track | null {
  const curId = s.currentTrack?.id;
  let target: Track | undefined;
  while (s.queueHistory.length > 0) {
    const t = s.queueHistory[s.queueHistory.length - 1];
    s.queueHistory = s.queueHistory.slice(0, -1);
    if (t.id !== curId) {
      target = t;
      break;
    }
  }
  const m = explode(s);
  if (!target) {
    if (m.entries.length === 0) return null;
    if (m.index > 0) {
      m.entries[m.index].next = true;
      m.index -= 1;
      m.entries[m.index].next = false;
    } else if (s.repeatMode === 'all' && m.entries.length > 1) {
      m.entries.forEach((e) => (e.next = false));
      m.index = m.entries.length - 1;
    } else {
      return null;
    }
    implode(s, m);
    return s.queue[s.queueIndex] ?? null;
  }
  if (m.entries.length === 0) {
    m.entries = [{ track: target, key: 0, next: false }];
    m.index = 0;
    implode(s, m);
    return s.queue[0];
  }
  const idx = m.index;
  let blockEnd = idx + 1;
  while (blockEnd < m.entries.length && m.entries[blockEnd].next) blockEnd++;
  const block = m.entries.splice(idx, blockEnd - idx).map((e) => ({ ...e, next: true }));
  const curKey = block[0].key;
  let newIndex = -1;
  for (let j = idx - 1; j >= 0; j--) {
    if (m.entries[j].track.id === target.id) {
      newIndex = j;
      break;
    }
  }
  if (newIndex >= 0) {
    m.entries[newIndex].next = false;
  } else {
    const k = m.entries.findIndex((e, i) => i >= idx && e.track.id === target!.id);
    const entry =
      k >= 0
        ? { ...m.entries.splice(k, 1)[0], next: false }
        : { track: target, key: curKey - 0.5, next: false };
    m.entries.splice(idx, 0, entry);
    newIndex = idx;
  }
  m.entries.splice(newIndex + 1, 0, ...block);
  m.index = newIndex;
  implode(s, m);
  return s.queue[s.queueIndex] ?? null;
}

export function jump(s: QueueState, target: number): Track | null {
  if (target < 0 || target >= s.queue.length) return null;
  if (target === s.queueIndex) return s.queue[target];
  recordCurrent(s);
  const m = explode(s);
  const block: Entry[] = [];
  let newTarget = target;
  for (let i = m.entries.length - 1; i >= 0; i--) {
    if (m.entries[i].next && i !== target) {
      block.unshift(m.entries.splice(i, 1)[0]);
      if (i < target) newTarget -= 1;
    }
  }
  m.entries[newTarget].next = false;
  m.entries.splice(newTarget + 1, 0, ...block);
  m.index = newTarget;
  implode(s, m);
  return s.queue[s.queueIndex] ?? null;
}

export function playSingle(s: QueueState, track: Track): Track {
  if (s.queue.length === 0) {
    s.queue = [track];
    s.queueIndex = 0;
    s.queueOrigin = s.shuffle ? [0] : [];
    s.playNextCount = 0;
    return track;
  }
  if (s.queue[s.queueIndex]?.id === track.id) return track;
  const idx = s.queueIndex;
  let found = s.queue.findIndex((t, i) => i >= idx && t.id === track.id);
  if (found < 0) found = s.queue.findIndex((t) => t.id === track.id);
  if (found >= 0) return jump(s, found) ?? track;
  recordCurrent(s);
  const m = explode(s);
  m.entries.splice(m.index + 1, 0, { track, key: keyAfter(m.entries, m.index), next: false });
  m.index += 1;
  implode(s, m);
  return track;
}

export function replaceQueue(s: QueueState, queue: Track[], startIndex: number, rng: Rng = Math.random): void {
  recordCurrent(s);
  const m: Model = {
    entries: queue.map((track, i) => ({ track, key: i, next: false })),
    index: Math.max(0, Math.min(startIndex, queue.length - 1)),
  };
  if (s.shuffle) shuffleAroundCurrent(m, s.shuffleMode, rng);
  implode(s, m);
}

export function addNext(s: QueueState, tracks: Track[]): void {
  if (tracks.length === 0) return;
  const m = explode(s);
  if (m.entries.length === 0) {
    addEnd(s, tracks);
    return;
  }
  const at = m.index + 1 + Math.min(s.playNextCount, m.entries.length - m.index - 1);
  // Compute all K strictly increasing keys in O(Q + K) + a single splice instead of O(K*Q)
  const base = m.entries[at - 1]?.key ?? maxKey(m.entries);
  let upper = Infinity;
  for (let i = 0; i < m.entries.length; i++) {
    const k = m.entries[i].key;
    if (k > base && k < upper) upper = k;
  }
  const step = Number.isFinite(upper) ? (upper - base) / (tracks.length + 1) : 1;
  const inserted: Entry[] = tracks.map((track, idx) => ({
    track,
    key: base + step * (idx + 1),
    next: true,
  }));
  // Avoid `splice(at, 0, ...inserted)` which throws RangeError on very large (>65k) insertions
  m.entries = m.entries.slice(0, at).concat(inserted, m.entries.slice(at));
  implode(s, m);
}

export function addEnd(s: QueueState, tracks: Track[]): void {
  const m = explode(s);
  let k = maxKey(m.entries);
  for (const track of tracks) {
    k += 1;
    m.entries.push({ track, key: k, next: false });
  }
  implode(s, m);
}

export function removeAt(s: QueueState, index: number): boolean {
  if (index < 0 || index >= s.queue.length || (index === s.queueIndex && s.currentTrack)) return false;
  const m = explode(s);
  m.entries.splice(index, 1);
  if (index < m.index) m.index -= 1;
  implode(s, m);
  return true;
}

export function moveEntry(s: QueueState, from: number, to: number): boolean {
  const len = s.queue.length;
  if (from < 0 || to < 0 || from >= len || to >= len || from === to) return false;
  const m = explode(s);
  const [e] = m.entries.splice(from, 1);
  let finalIndex: number;
  if (from === m.index) {
    e.next = false;
    finalIndex = to;
  } else {
    const idx = m.index - (from < m.index ? 1 : 0);
    let c = 0;
    for (let i = idx + 1; i < m.entries.length && m.entries[i].next; i++) c++;
    const fi = to <= idx ? idx + 1 : idx;
    e.next = to > fi && to <= fi + c + 1 && (c > 0 || e.next);
    finalIndex = fi;
  }
  m.entries.splice(to, 0, e);
  m.index = finalIndex;
  implode(s, m);
  return true;
}

export function clearQueue(s: QueueState): void {
  s.queue = s.currentTrack ? [s.currentTrack] : [];
  s.queueIndex = 0;
  s.playNextCount = 0;
  s.queueOrigin = s.shuffle && s.queue.length > 0 ? [0] : [];
}

export function captureQueue(s: QueueState): QueueUndo {
  return {
    queue: [...s.queue],
    queueIndex: s.queueIndex,
    queueOrigin: [...s.queueOrigin],
    playNextCount: s.playNextCount,
    shuffle: s.shuffle,
    shuffleMode: s.shuffleMode,
  };
}

export function queueDiffers(before: QueueUndo, s: QueueState): boolean {
  return (
    before.shuffle !== s.shuffle ||
    before.shuffleMode !== s.shuffleMode ||
    before.queueIndex !== s.queueIndex ||
    before.playNextCount !== s.playNextCount ||
    before.queue.length !== s.queue.length ||
    before.queue.some((t, i) => t.id !== s.queue[i].id)
  );
}

export function restoreQueue(s: QueueState, u: QueueUndo): void {
  s.queue = [...u.queue];
  s.queueOrigin = [...u.queueOrigin];
  s.shuffle = u.shuffle;
  s.shuffleMode = u.shuffleMode;
  s.playNextCount = u.playNextCount;
  s.queueIndex = Math.max(0, Math.min(u.queueIndex, s.queue.length - 1));
  const cur = s.currentTrack;
  if (!cur || s.queue[s.queueIndex]?.id === cur.id) return;
  const anchor = s.queueIndex;
  let nearest = -1;
  s.queue.forEach((t, i) => {
    if (t.id === cur.id && (nearest < 0 || Math.abs(i - anchor) < Math.abs(nearest - anchor))) nearest = i;
  });
  s.playNextCount = 0;
  if (nearest >= 0) {
    s.queueIndex = nearest;
    return;
  }
  const m = explode(s);
  const at = Math.min(m.entries.length === 0 ? 0 : anchor + 1, m.entries.length);
  m.entries.splice(at, 0, { track: cur, key: keyAfter(m.entries, anchor), next: false });
  m.index = Math.min(at, m.entries.length - 1);
  implode(s, m);
}
