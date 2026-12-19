/**
 * Pure listening-history analysis for Discover's personal shelves and the stats/recap panel.
 *
 * Everything here is synchronous and side-effect free (type-only imports), so it runs under
 * `node --test` without a bundler. Times are epoch milliseconds; calendar math (months, hours,
 * weekdays) uses the machine's local time zone, which is what "this month" means to a listener.
 */
import type { AlbumSummary, HistoryEntry, Track } from '../types/synapse';

/** One play attempt, as returned newest-first by the native `listening_history` command. */
export interface ListenEvent {
  track: Track;
  /** Wall-clock time actually spent listening. */
  playedMs: number;
  /** Where playback stopped inside the track. */
  positionMs: number;
  startedAt: number;
  completed: boolean;
}

export type ListenKind = 'completed' | 'partial' | 'skip' | 'accidental';

/** Under this a play is a mis-click, not a decision: it never counts as a skip or a listen. */
export const ACCIDENTAL_MS = 5_000;
/** A play that stops before this share of the track (and isn't accidental) is a skip. */
export const SKIP_FRACTION = 0.5;
/** A non-completed play this close to the end still counts as finished. */
const NEAR_END_MS = 12_000;

const DAY_MS = 86_400_000;

export function classifyListen(e: ListenEvent): ListenKind {
  const duration = Math.max(0, e.track.durationMs || 0);
  if (e.completed) return 'completed';
  if (duration > 0 && e.positionMs >= duration - NEAR_END_MS && e.playedMs >= duration * 0.5) {
    return 'completed';
  }
  // A mis-click is short on both clocks: brief listening and barely into the track (a resume
  // that's stopped right away is still accidental, even deep into the track).
  if (e.playedMs < Math.min(ACCIDENTAL_MS, duration > 0 ? duration * 0.25 : ACCIDENTAL_MS)) {
    return 'accidental';
  }
  if (duration > 0 && e.positionMs < duration * SKIP_FRACTION) return 'skip';
  return 'partial';
}

/** A deliberate listen (anything but a mis-click). */
export function isDeliberate(e: ListenEvent): boolean {
  return classifyListen(e) !== 'accidental';
}

/**
 * The browser preview (and older native builds) only record "a track started at T". Reconstruct
 * how long each one played from the gap to the next start, capped at the track's duration.
 */
export function eventsFromHistoryEntries(entries: HistoryEntry[], now = Date.now()): ListenEvent[] {
  const sorted = [...entries].sort((a, b) => b.playedAt - a.playedAt);
  return sorted.map((entry, i) => {
    const startedAt = entry.playedAt < 1e12 ? entry.playedAt * 1000 : entry.playedAt;
    const newer = i > 0 ? sorted[i - 1].playedAt : null;
    const newerAt = newer == null ? now : newer < 1e12 ? newer * 1000 : newer;
    const duration = Math.max(0, entry.track.durationMs || 0);
    const gap = Math.max(0, newerAt - startedAt);
    const playedMs = duration > 0 ? Math.min(duration, gap) : gap;
    return {
      track: entry.track,
      playedMs,
      positionMs: playedMs,
      startedAt,
      completed: duration > 0 && playedMs >= duration * 0.9,
    };
  });
}

/** Native events arrive newest first, but don't rely on it. Drops malformed rows. */
export function normalizeEvents(raw: unknown): ListenEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: ListenEvent[] = [];
  for (const r of raw as Array<Partial<ListenEvent>>) {
    if (!r || typeof r !== 'object' || !r.track || typeof r.track.id !== 'string') continue;
    const startedAt = Number(r.startedAt);
    if (!Number.isFinite(startedAt)) continue;
    out.push({
      track: r.track,
      playedMs: Math.max(0, Number(r.playedMs) || 0),
      positionMs: Math.max(0, Number(r.positionMs) || 0),
      startedAt: startedAt < 1e12 ? startedAt * 1000 : startedAt,
      completed: Boolean(r.completed),
    });
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

// ---------------------------------------------------------------------------------------------
// Album identity
// ---------------------------------------------------------------------------------------------

const normCache = new Map<string, string>();
function norm(s: string | null | undefined): string {
  const key = s ?? '';
  const hit = normCache.get(key);
  if (hit !== undefined) return hit;
  const result = key
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s*[([][^)\]]*(remaster|deluxe|edition|expanded|anniversary|version)[^)\]]*[)\]]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (normCache.size >= 4096) normCache.clear();
  normCache.set(key, result);
  return result;
}

/** Provider-independent key, so a Spotify and a local copy of one record count together. */
export function albumKey(title: string, artist: string | null | undefined): string {
  return `${norm(artist)}::${norm(title)}`;
}

export function trackAlbumKey(t: Track): string {
  return albumKey(t.albumTitle, t.albumArtist || t.artistName);
}

export function albumSummaryFromTrack(t: Track): AlbumSummary {
  return {
    id: t.albumId || `synthetic:${trackAlbumKey(t)}`,
    provider: t.provider,
    providerId: t.albumId || t.providerId,
    title: t.albumTitle || 'Unknown album',
    artistName: t.albumArtist || t.artistName,
    artistId: t.artistId ?? null,
    artworkUrl: t.artworkUrl ?? t.publicArtworkUrl ?? null,
    releaseYear: t.releaseYear ?? null,
    releaseType: 'album',
  };
}

interface AlbumAggregate {
  key: string;
  album: AlbumSummary;
  completed: number;
  deliberate: number;
  listenedMs: number;
  lastDeliberateAt: number;
  firstAt: number;
  hours: number[];
}

const aggregateAlbumsCache = new WeakMap<ListenEvent[], Map<string, AlbumAggregate>>();

function aggregateAlbums(events: ListenEvent[]): Map<string, AlbumAggregate> {
  const cached = aggregateAlbumsCache.get(events);
  if (cached) return cached;
  const map = new Map<string, AlbumAggregate>();
  for (const e of events) {
    if (!e.track.albumTitle) continue;
    const kind = classifyListen(e);
    const key = trackAlbumKey(e.track);
    let agg = map.get(key);
    if (!agg) {
      agg = {
        key,
        album: albumSummaryFromTrack(e.track),
        completed: 0,
        deliberate: 0,
        listenedMs: 0,
        lastDeliberateAt: 0,
        firstAt: e.startedAt,
        hours: new Array(24).fill(0),
      };
      map.set(key, agg);
    }
    agg.firstAt = Math.min(agg.firstAt, e.startedAt);
    if (kind === 'accidental') continue;
    agg.deliberate += 1;
    agg.listenedMs += e.playedMs;
    agg.lastDeliberateAt = Math.max(agg.lastDeliberateAt, e.startedAt);
    agg.hours[new Date(e.startedAt).getHours()] += 1;
    if (kind === 'completed') agg.completed += 1;
    // Prefer artwork from any play that has it.
    if (!agg.album.artworkUrl && (e.track.artworkUrl || e.track.publicArtworkUrl)) {
      agg.album.artworkUrl = e.track.artworkUrl ?? e.track.publicArtworkUrl ?? null;
    }
  }
  aggregateAlbumsCache.set(events, map);
  return map;
}

function isSortedDesc(events: ListenEvent[]): boolean {
  for (let i = 1; i < events.length; i++) {
    if (events[i].startedAt > events[i - 1].startedAt) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Shelves
// ---------------------------------------------------------------------------------------------

export interface ResumePoint {
  album: AlbumSummary;
  track: Track;
  positionMs: number;
  /** 0..1 through the track. */
  progress: number;
  lastPlayedAt: number;
}

/**
 * Albums left mid-track: for each album, the newest deliberate play (mis-clicks are ignored, so a
 * stray click on track 1 doesn't erase where you really stopped). Resumable when that play
 * stopped meaningfully inside the track, within the last `windowDays`.
 */
export function continueListening(
  events: ListenEvent[],
  opts: { now?: number; windowDays?: number; limit?: number; excludeTrackId?: string | null } = {}
): ResumePoint[] {
  const now = opts.now ?? Date.now();
  const since = now - (opts.windowDays ?? 30) * DAY_MS;
  const seen = new Set<string>();
  const out: ResumePoint[] = [];
  const ordered = isSortedDesc(events) ? events : [...events].sort((a, b) => b.startedAt - a.startedAt);
  for (const e of ordered) {
    if (e.startedAt < since) break;
    if (!e.track.albumTitle) continue;
    const kind = classifyListen(e);
    if (kind === 'accidental') continue;
    const key = trackAlbumKey(e.track);
    if (seen.has(key)) continue;
    seen.add(key);
    if (kind === 'completed' || e.track.id === opts.excludeTrackId) continue;
    const duration = e.track.durationMs || 0;
    if (e.positionMs < 15_000 || (duration > 0 && e.positionMs > duration - NEAR_END_MS)) continue;
    out.push({
      album: albumSummaryFromTrack(e.track),
      track: e.track,
      positionMs: e.positionMs,
      progress: duration > 0 ? Math.min(1, e.positionMs / duration) : 0,
      lastPlayedAt: e.startedAt,
    });
  }
  return out.slice(0, opts.limit ?? 12);
}

export interface SkippedTrack {
  track: Track;
  skips: number;
  plays: number;
  completions: number;
  /** skips / deliberate plays. */
  skipRate: number;
  /** Mean share of the track heard before skipping. */
  meanHeard: number;
}

/** B-Sides: tracks you keep starting and abandoning. Mis-clicks don't count against a track. */
export function frequentlySkipped(
  events: ListenEvent[],
  opts: { minSkips?: number; minRate?: number; limit?: number } = {}
): SkippedTrack[] {
  const byTrack = new Map<string, { track: Track; skips: number; plays: number; completions: number; heard: number }>();
  for (const e of events) {
    const kind = classifyListen(e);
    if (kind === 'accidental') continue;
    let row = byTrack.get(e.track.id);
    if (!row) {
      row = { track: e.track, skips: 0, plays: 0, completions: 0, heard: 0 };
      byTrack.set(e.track.id, row);
    }
    row.plays += 1;
    if (kind === 'completed') row.completions += 1;
    if (kind === 'skip') {
      row.skips += 1;
      const d = e.track.durationMs || 0;
      row.heard += d > 0 ? e.positionMs / d : 0;
    }
  }
  const minSkips = opts.minSkips ?? 2;
  const minRate = opts.minRate ?? 0.5;
  return [...byTrack.values()]
    .filter((r) => r.skips >= minSkips && r.skips / r.plays >= minRate)
    .map((r) => ({
      track: r.track,
      skips: r.skips,
      plays: r.plays,
      completions: r.completions,
      skipRate: r.skips / r.plays,
      meanHeard: r.skips > 0 ? r.heard / r.skips : 0,
    }))
    .sort((a, b) => b.skips - a.skips || b.skipRate - a.skipRate)
    .slice(0, opts.limit ?? 14);
}

export interface RotationAlbum {
  album: AlbumSummary;
  completedListens: number;
  lastPlayedAt: number;
  daysAway: number;
}

/** Lost in Rotation: records you used to play through that have gone quiet. */
export function lostInRotation(
  events: ListenEvent[],
  opts: { now?: number; quietDays?: number; minCompleted?: number; limit?: number } = {}
): RotationAlbum[] {
  const now = opts.now ?? Date.now();
  const quietMs = (opts.quietDays ?? 45) * DAY_MS;
  const min = opts.minCompleted ?? 3;
  return [...aggregateAlbums(events).values()]
    .filter((a) => a.completed >= min && a.lastDeliberateAt > 0 && now - a.lastDeliberateAt >= quietMs)
    .map((a) => ({
      album: a.album,
      completedListens: a.completed,
      lastPlayedAt: a.lastDeliberateAt,
      daysAway: Math.floor((now - a.lastDeliberateAt) / DAY_MS),
    }))
    .sort((a, b) => b.completedListens * Math.log(2 + b.daysAway) - a.completedListens * Math.log(2 + a.daysAway))
    .slice(0, opts.limit ?? 12);
}

/** Saved albums with no deliberate play of any of their tracks (a mis-click doesn't count). */
export function unplayedSaved(saved: AlbumSummary[], events: ListenEvent[], limit = 14): AlbumSummary[] {
  const playedIds = new Set<string>();
  const playedKeys = new Set<string>();
  for (const e of events) {
    if (!isDeliberate(e)) continue;
    if (e.track.albumId) playedIds.add(e.track.albumId);
    playedKeys.add(trackAlbumKey(e.track));
  }
  return saved
    .filter((a) => !playedIds.has(a.id) && !playedKeys.has(albumKey(a.title, a.artistName)))
    .slice(0, limit);
}

/** Which album to seed "From the Same Hands" with: the most-heard album of the recent weeks. */
export function heavyRotationSeed(events: ListenEvent[], now = Date.now(), windowDays = 28): AlbumSummary | null {
  const recent = events.filter((e) => e.startedAt >= now - windowDays * DAY_MS);
  const ranked = [...aggregateAlbums(recent.length ? recent : events).values()]
    .filter((a) => a.deliberate > 0)
    .sort((a, b) => b.listenedMs - a.listenedMs);
  const pick = ranked.find((a) => !a.album.id.startsWith('synthetic:')) ?? ranked[0];
  return pick?.album ?? null;
}

/** The track "Sounds Like This" grows from: the newest deliberate local play. */
export function acousticSeed(events: ListenEvent[]): Track | null {
  let best: ListenEvent | null = null;
  for (const e of events) {
    if (e.track.provider === 'local' && isDeliberate(e)) {
      if (!best || e.startedAt > best.startedAt) best = e;
    }
  }
  return best?.track ?? null;
}

export interface TonightPick {
  album: AlbumSummary;
  reason: string;
  /** Stable for the whole evening: same date, same record. */
  dateKey: string;
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function localDateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Tonight's Record: one album, the same all day. Favors records you finish, that you tend to play
 * around this hour, that haven't been on in the last week; unplayed saved records get a turn too.
 * A date-seeded draw among the best few keeps it from being the same pick every night.
 */
export function tonightsRecord(
  events: ListenEvent[],
  saved: AlbumSummary[],
  now = Date.now()
): TonightPick | null {
  const dateKey = localDateKey(now);
  const hour = new Date(now).getHours();
  const candidates: Array<{ album: AlbumSummary; score: number; reason: string }> = [];
  for (const a of aggregateAlbums(events).values()) {
    if (a.deliberate === 0) continue;
    const daysAway = (now - a.lastDeliberateAt) / DAY_MS;
    if (daysAway < 7) continue;
    let near = 0;
    for (let d = -2; d <= 2; d++) near += a.hours[(hour + d + 24) % 24];
    const hourFit = near / a.deliberate;
    const score = (a.completed + 1) * (0.6 + hourFit) * Math.min(3, 1 + Math.log1p(daysAway / 14));
    const reason =
      hourFit >= 0.4
        ? `You keep coming back to this around this hour — ${a.completed} full ${a.completed === 1 ? 'listen' : 'listens'}.`
        : `${a.completed} full ${a.completed === 1 ? 'listen' : 'listens'}, last on ${Math.floor(daysAway)} days ago.`;
    candidates.push({ album: a.album, score, reason });
  }
  for (const album of unplayedSaved(saved, events, 50)) {
    candidates.push({ album, score: 1.4, reason: 'Saved, never played. Tonight it gets the needle.' });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.album.id.localeCompare(b.album.id));
  const top = candidates.slice(0, 5);
  const pick = top[hash32(dateKey) % top.length];
  return { album: pick.album, reason: pick.reason, dateKey };
}

// ---------------------------------------------------------------------------------------------
// Statistics & monthly recap
// ---------------------------------------------------------------------------------------------

export interface RankedEntry {
  key: string;
  label: string;
  sublabel?: string;
  artworkUrl?: string | null;
  listens: number;
  listenedMs: number;
  /** A representative track to play / open from. */
  track: Track;
}

export interface ListeningStats {
  from: number;
  to: number;
  totalEvents: number;
  completedListens: number;
  partialListens: number;
  skips: number;
  accidentalClicks: number;
  /** Time spent on deliberate plays; mis-clicks contribute nothing. */
  listenedMs: number;
  /** completed / deliberate plays. */
  completionRate: number;
  distinctArtists: number;
  distinctAlbums: number;
  distinctTracks: number;
  hourly: number[];
  weekday: number[];
  /** listenedMs per local day of the range, oldest first. */
  daily: Array<{ dateKey: string; listenedMs: number }>;
  topArtists: RankedEntry[];
  topAlbums: RankedEntry[];
  topTracks: RankedEntry[];
  longestStreakDays: number;
  peakHour: number | null;
  busiestDay: { dateKey: string; listenedMs: number } | null;
  /** Artists whose first deliberate play in all of history falls inside this range. */
  newArtists: string[];
}

function rank(
  map: Map<string, RankedEntry>,
  key: string,
  label: string,
  e: ListenEvent,
  countListen: boolean,
  sublabel?: string
) {
  let row = map.get(key);
  if (!row) {
    row = { key, label, sublabel, artworkUrl: e.track.artworkUrl ?? e.track.publicArtworkUrl ?? null, listens: 0, listenedMs: 0, track: e.track };
    map.set(key, row);
  }
  if (countListen) row.listens += 1;
  row.listenedMs += e.playedMs;
  if (!row.artworkUrl) row.artworkUrl = e.track.artworkUrl ?? e.track.publicArtworkUrl ?? null;
}

function topOf(map: Map<string, RankedEntry>, n: number): RankedEntry[] {
  return [...map.values()]
    .filter((r) => r.listens > 0 || r.listenedMs > 0)
    .sort((a, b) => b.listens - a.listens || b.listenedMs - a.listenedMs)
    .slice(0, n);
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Stats over [from, to). `allEvents` (whole history) is only used to tell which artists are new.
 * Top lists rank by completed listens (then time), so a pile of skips can't crown a track.
 */
export function computeStats(
  allEvents: ListenEvent[],
  from: number,
  to: number,
  topN = 5
): ListeningStats {
  const events = allEvents.filter((e) => e.startedAt >= from && e.startedAt < to);
  const hourly = new Array(24).fill(0);
  const weekday = new Array(7).fill(0);
  const dayTotals = new Map<string, number>();
  const artists = new Map<string, RankedEntry>();
  const albums = new Map<string, RankedEntry>();
  const tracks = new Map<string, RankedEntry>();
  let completed = 0;
  let partial = 0;
  let skips = 0;
  let accidental = 0;
  let listenedMs = 0;

  for (const e of events) {
    const kind = classifyListen(e);
    if (kind === 'accidental') {
      accidental += 1;
      continue;
    }
    if (kind === 'completed') completed += 1;
    else if (kind === 'skip') skips += 1;
    else partial += 1;
    listenedMs += e.playedMs;
    const d = new Date(e.startedAt);
    hourly[d.getHours()] += e.playedMs;
    weekday[d.getDay()] += e.playedMs;
    const dk = localDateKey(e.startedAt);
    dayTotals.set(dk, (dayTotals.get(dk) ?? 0) + e.playedMs);
    const counts = kind === 'completed';
    const artist = e.track.artistName || 'Unknown artist';
    rank(artists, norm(artist) || artist, artist, e, counts);
    if (e.track.albumTitle) {
      rank(albums, trackAlbumKey(e.track), e.track.albumTitle, e, counts, e.track.albumArtist || e.track.artistName);
    }
    rank(tracks, e.track.id, e.track.title, e, counts, artist);
  }

  const deliberate = completed + partial + skips;
  const daily: Array<{ dateKey: string; listenedMs: number }> = [];
  let streak = 0;
  let longest = 0;
  const lastDay = Math.min(to - 1, events.reduce((m, e) => Math.max(m, e.startedAt), from));
  if (events.length > 0) {
    for (let t = startOfLocalDay(from); t <= lastDay; ) {
      const dk = localDateKey(t);
      const ms = dayTotals.get(dk) ?? 0;
      daily.push({ dateKey: dk, listenedMs: ms });
      streak = ms > 0 ? streak + 1 : 0;
      longest = Math.max(longest, streak);
      const next = new Date(t);
      next.setDate(next.getDate() + 1);
      t = next.getTime();
    }
  }

  let peakHour: number | null = null;
  hourly.forEach((ms, h) => {
    if (ms > 0 && (peakHour === null || ms > hourly[peakHour])) peakHour = h;
  });
  let busiestDay: { dateKey: string; listenedMs: number } | null = null;
  for (const d of daily) if (d.listenedMs > 0 && (!busiestDay || d.listenedMs > busiestDay.listenedMs)) busiestDay = d;

  const firstHeard = new Map<string, number>();
  for (const e of allEvents) {
    if (!isDeliberate(e)) continue;
    const k = norm(e.track.artistName) || e.track.artistName;
    const prev = firstHeard.get(k);
    if (prev === undefined || e.startedAt < prev) firstHeard.set(k, e.startedAt);
  }
  const newArtists = [...artists.values()]
    .filter((a) => {
      const first = firstHeard.get(a.key);
      return first !== undefined && first >= from && first < to;
    })
    .sort((a, b) => b.listenedMs - a.listenedMs)
    .map((a) => a.label);

  return {
    from,
    to,
    totalEvents: events.length,
    completedListens: completed,
    partialListens: partial,
    skips,
    accidentalClicks: accidental,
    listenedMs,
    completionRate: deliberate > 0 ? completed / deliberate : 0,
    distinctArtists: artists.size,
    distinctAlbums: albums.size,
    distinctTracks: tracks.size,
    hourly,
    weekday,
    daily,
    topArtists: topOf(artists, topN),
    topAlbums: topOf(albums, topN),
    topTracks: topOf(tracks, topN),
    longestStreakDays: longest,
    peakHour,
    busiestDay,
    newArtists,
  };
}

export interface MonthRange {
  year: number;
  /** 0-11 */
  month: number;
  from: number;
  to: number;
  label: string;
}

export function monthRange(year: number, month: number): MonthRange {
  const from = new Date(year, month, 1).getTime();
  const to = new Date(year, month + 1, 1).getTime();
  const label = new Date(year, month, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return { year, month, from, to, label };
}

export function shiftMonth(r: Pick<MonthRange, 'year' | 'month'>, delta: number): MonthRange {
  const d = new Date(r.year, r.month + delta, 1);
  return monthRange(d.getFullYear(), d.getMonth());
}

export interface MonthlyRecap {
  range: MonthRange;
  stats: ListeningStats;
  previous: ListeningStats;
  /** Fractional change in listening time vs the previous month; null when last month was silent. */
  listenedDelta: number | null;
  headline: string;
  lines: string[];
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function formatHour(h: number): string {
  const suffix = h < 12 ? 'am' : 'pm';
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${hh}${suffix}`;
}

export function formatListenTime(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function monthlyRecap(events: ListenEvent[], year: number, month: number): MonthlyRecap {
  const range = monthRange(year, month);
  const prevRange = shiftMonth(range, -1);
  const stats = computeStats(events, range.from, range.to);
  const previous = computeStats(events, prevRange.from, prevRange.to);
  const listenedDelta = previous.listenedMs > 0 ? (stats.listenedMs - previous.listenedMs) / previous.listenedMs : null;

  const lines: string[] = [];
  let headline: string;
  if (stats.listenedMs === 0) {
    headline = stats.accidentalClicks > 0 ? 'A month of near-misses.' : 'A quiet month.';
    if (stats.accidentalClicks > 0) {
      lines.push(`${stats.accidentalClicks} stray ${stats.accidentalClicks === 1 ? 'click' : 'clicks'}, no real listening.`);
    }
  } else {
    const top = stats.topArtists[0];
    headline = top ? `${range.label.split(' ')[0]} belonged to ${top.label}.` : `${formatListenTime(stats.listenedMs)} of music.`;
    lines.push(
      `${formatListenTime(stats.listenedMs)} across ${stats.completedListens} full ${stats.completedListens === 1 ? 'listen' : 'listens'}` +
        (listenedDelta === null ? '.' : `, ${listenedDelta >= 0 ? 'up' : 'down'} ${Math.abs(Math.round(listenedDelta * 100))}% on ${prevRange.label.split(' ')[0]}.`)
    );
    if (stats.topAlbums[0]) lines.push(`Record of the month: ${stats.topAlbums[0].label}${stats.topAlbums[0].sublabel ? ` — ${stats.topAlbums[0].sublabel}` : ''}.`);
    if (stats.topTracks[0] && stats.topTracks[0].listens > 1) {
      lines.push(`On repeat: "${stats.topTracks[0].label}", ${stats.topTracks[0].listens} times through.`);
    }
    if (stats.peakHour !== null) {
      const dow = stats.weekday.indexOf(Math.max(...stats.weekday));
      lines.push(`Peak hour ${formatHour(stats.peakHour)}; ${DAY_NAMES[dow]}s were loudest.`);
    }
    if (stats.newArtists.length > 0) {
      const names = stats.newArtists.slice(0, 3).join(', ');
      lines.push(`New voices: ${names}${stats.newArtists.length > 3 ? ` and ${stats.newArtists.length - 3} more` : ''}.`);
    }
    if (stats.longestStreakDays >= 3) lines.push(`Longest streak: ${stats.longestStreakDays} days running.`);
    lines.push(
      `${stats.skips} ${stats.skips === 1 ? 'skip' : 'skips'}; ${stats.accidentalClicks} accidental ${stats.accidentalClicks === 1 ? 'click' : 'clicks'} left out of every number.`
    );
  }
  return { range, stats, previous, listenedDelta, headline, lines };
}
