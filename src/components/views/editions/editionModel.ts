/**
 * Unified albums: decide which catalog/local albums are editions of the same work,
 * classify each edition (original / remaster / deluxe / legacy / live / clean / local),
 * and weigh recording evidence (ISRC, durations, tracklists, release metadata).
 *
 * Pure module (type-only imports) so it runs under `node --experimental-strip-types` tests.
 *
 * False-positive guards, in order of strength:
 *  - artist must match after normalization (primary artist only, "feat." stripped);
 *  - only *known edition descriptors* are stripped from titles; any other parenthetical
 *    stays, so "Weezer (Blue Album)" and "Weezer (Green Album)" never merge;
 *  - singles/EPs group only with singles/EPs, albums/compilations only with albums/compilations;
 *  - same provider + identical plain title + no descriptors + years > 1 apart = different releases;
 *  - untagged editions whose track counts differ wildly are split;
 *  - recording evidence can later demote a member to "mismatch", and users can split manually.
 */
import type { AlbumDetail, AlbumSummary, ProviderKind, ReleaseType, Track } from '../../../types/synapse';

export type EditionKind =
  | 'original'
  | 'remaster'
  | 'deluxe'
  | 'legacy'
  | 'live'
  | 'clean'
  | 'local'
  | 'other';

export interface EditionInfo {
  album: AlbumSummary;
  kind: EditionKind;
  /** Human labels pulled from the title ("Remastered 2009", "Deluxe Edition"). */
  tags: string[];
  /** e.g. 2009 for "2009 Remaster". */
  tagYear: number | null;
}

export interface AlbumGroup {
  key: string;
  baseTitle: string;
  artistName: string;
  editions: EditionInfo[];
  /** Representative edition: manual preference first, then default ranking. */
  primary: EditionInfo;
  /** True when the primary came from a stored user preference. */
  preferred: boolean;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function fold(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const NORMALIZE_ARTIST_CACHE = new Map<string, string>();
const PARSE_TITLE_CACHE = new Map<string, ParsedTitle>();
const MAX_PARSE_CACHE = 4096;

export function normalizeArtist(name: string | null | undefined): string {
  if (!name) return '';
  const hit = NORMALIZE_ARTIST_CACHE.get(name);
  if (hit !== undefined) return hit;
  let s = name.split(/\s*(?:,|;|\/|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)[0] ?? name;
  s = fold(s).replace(/^the /, '');
  if (NORMALIZE_ARTIST_CACHE.size >= MAX_PARSE_CACHE) {
    const first = NORMALIZE_ARTIST_CACHE.keys().next().value;
    if (first !== undefined) NORMALIZE_ARTIST_CACHE.delete(first);
  }
  NORMALIZE_ARTIST_CACHE.set(name, s);
  return s;
}

const KIND_PATTERNS: Array<{ kind: EditionKind; re: RegExp }> = [
  { kind: 'live', re: /\b(live|in concert|unplugged)\b/i },
  { kind: 'clean', re: /\b(clean|edited)\b(?! by)/i },
  { kind: 'legacy', re: /\b(legacy|anniversary|\d+(st|nd|rd|th) anniversary|reissue|collector'?s|archive|centennial|jubilee)\b/i },
  { kind: 'deluxe', re: /\b(deluxe|super deluxe|expanded|bonus tracks?|special|complete|extended|platinum|tour|bonus|edition|version)\b/i },
  { kind: 'remaster', re: /\b(re-?master(ed)?|remix(ed)? \d{4}|\d{4} (re-?master|mix)|mono|stereo|hi-?res|24.?bit|mqa|atmos|spatial)\b/i },
  { kind: 'other', re: /\b(instrumentals?|acapella|a cappella)\b/i },
];

/** Words that make a parenthetical/dash suffix an *edition descriptor* (safe to strip). */
const DESCRIPTOR_RE =
  /\b(re-?master(ed)?|deluxe|expanded|edition|anniversary|legacy|bonus|special|collector'?s|reissue|mono|stereo|live|clean|explicit|edited|version|remix(ed)?|super|complete|extended|platinum|tour|hi-?res|24.?bit|mqa|atmos|spatial|instrumentals?|unplugged|in concert|archive|centennial|jubilee|\d{4} mix)\b/i;

/** Things that look like descriptors but name a different work. */
const NON_EDITION_RE = /\b(remixes|remixed by|soundtrack|ost|karaoke|tribute|covers?|demos?|sessions?|b-?sides|acoustic|piano|orchestral|sped up|slowed|reverb|chopped)\b/i;

export interface ParsedTitle {
  base: string;
  baseKey: string;
  tags: string[];
  tagYear: number | null;
  kind: EditionKind;
}

export function parseAlbumTitle(title: string): ParsedTitle {
  const cached = PARSE_TITLE_CACHE.get(title);
  if (cached) return cached;
  let rest = title.trim();
  const tags: string[] = [];
  // Peel descriptors repeatedly from the end: "(Deluxe) [2011 Remaster]", " - Remastered 2009".
  for (let i = 0; i < 4; i++) {
    const m =
      rest.match(/\s*[([{]([^()[\]{}]+)[)\]}]\s*$/) ??
      rest.match(/\s+[-–—:]\s+([^-–—:]+)$/);
    if (!m) break;
    const inner = m[1].trim();
    if (!DESCRIPTOR_RE.test(inner) || NON_EDITION_RE.test(inner)) break;
    tags.unshift(inner);
    rest = rest.slice(0, m.index).trim();
  }
  if (!rest) rest = title.trim();
  const joined = tags.join(' ');
  let kind: EditionKind = 'original';
  for (const p of KIND_PATTERNS) {
    if (p.re.test(joined)) {
      kind = p.kind;
      break;
    }
  }
  const y = joined.match(/\b(19[5-9]\d|20[0-4]\d)\b/);
  const parsed: ParsedTitle = {
    base: rest,
    baseKey: fold(rest) || rest.toLowerCase(),
    tags,
    tagYear: y ? Number(y[1]) : null,
    kind,
  };
  if (PARSE_TITLE_CACHE.size >= MAX_PARSE_CACHE) {
    const first = PARSE_TITLE_CACHE.keys().next().value;
    if (first !== undefined) PARSE_TITLE_CACHE.delete(first);
  }
  PARSE_TITLE_CACHE.set(title, parsed);
  return parsed;
}

export function typeBucket(t: ReleaseType | null | undefined): 'long' | 'short' | 'other' {
  if (t === 'single' || t === 'ep') return 'short';
  if (t === 'album' || t === 'compilation' || t === 'live') return 'long';
  return 'long';
}

export function groupKeyFor(album: Pick<AlbumSummary, 'artistName' | 'title' | 'releaseType'>): string {
  const p = parseAlbumTitle(album.title);
  return `${normalizeArtist(album.artistName)}::${p.baseKey}::${typeBucket(album.releaseType)}`;
}

export function describeEdition(album: AlbumSummary): EditionInfo {
  const p = parseAlbumTitle(album.title);
  let kind = p.kind;
  if (album.releaseType === 'live' && kind === 'original') kind = 'live';
  if (album.provider === 'local') kind = 'local';
  return { album, kind, tags: p.tags, tagYear: p.tagYear };
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

const KIND_RANK: Record<EditionKind, number> = {
  original: 0,
  remaster: 1,
  deluxe: 2,
  legacy: 3,
  local: 4,
  other: 5,
  clean: 6,
  live: 7,
};

const PROVIDER_RANK: Record<ProviderKind, number> = {
  local: 0,
  spotify: 1,
  netease: 2,
  deezer: 3,
  musicbrainz: 4,
};

export function compareEditions(a: EditionInfo, b: EditionInfo): number {
  // Local files are the user's own copy: lead with them when they exist, unless it's a live/clean oddity.
  const ak = a.album.provider === 'local' ? -1 : KIND_RANK[a.kind];
  const bk = b.album.provider === 'local' ? -1 : KIND_RANK[b.kind];
  if (ak !== bk) return ak - bk;
  const ap = PROVIDER_RANK[a.album.provider] ?? 9;
  const bp = PROVIDER_RANK[b.album.provider] ?? 9;
  if (ap !== bp) return ap - bp;
  if (Boolean(a.album.isSaved) !== Boolean(b.album.isSaved)) return a.album.isSaved ? -1 : 1;
  const ay = a.album.releaseYear ?? 9999;
  const by = b.album.releaseYear ?? 9999;
  if (ay !== by) return ay - by;
  return a.album.id.localeCompare(b.album.id);
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

function yearOf(a: AlbumSummary): number | null {
  if (a.releaseYear) return a.releaseYear;
  const m = a.releaseDate?.match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

/** Pairwise guard used inside a candidate bucket. False = definitely different releases. */
export function plausiblySameWork(a: EditionInfo, b: EditionInfo): boolean {
  if (a.album.id === b.album.id) return true;
  const untaggedA = a.tags.length === 0;
  const untaggedB = b.tags.length === 0;
  const ya = yearOf(a.album);
  const yb = yearOf(b.album);
  // Same provider, same plain title, both untagged, years apart → e.g. two self-titled records.
  if (
    a.album.provider === b.album.provider &&
    a.album.provider !== 'local' &&
    untaggedA &&
    untaggedB &&
    ya !== null &&
    yb !== null &&
    Math.abs(ya - yb) > 1
  ) {
    return false;
  }
  // Untagged on both sides with very different track counts → different records sharing a title.
  const ca = a.album.trackCount ?? 0;
  const cb = b.album.trackCount ?? 0;
  if (untaggedA && untaggedB && ca > 0 && cb > 0) {
    const diff = Math.abs(ca - cb);
    if (diff > Math.max(3, Math.round(Math.max(ca, cb) * 0.35))) return false;
  }
  // Compilations with generic titles need stronger proof: years must agree.
  if (
    (a.album.releaseType === 'compilation' || b.album.releaseType === 'compilation') &&
    ya !== null &&
    yb !== null &&
    Math.abs(ya - yb) > 1 &&
    untaggedA &&
    untaggedB
  ) {
    return false;
  }
  return true;
}

export interface GroupOptions {
  /** groupKey → preferred album id. */
  preferred?: Record<string, string>;
  /** groupKey → album ids the user split out ("not this album"). */
  splits?: Record<string, string[]>;
}

/**
 * Group albums into works. `extras` (e.g. local files in the Saved tab) only join
 * groups formed by `albums`; they never create standalone cards. Order of first
 * appearance in `albums` is preserved.
 */
export function groupAlbums(
  albums: AlbumSummary[],
  opts: GroupOptions = {},
  extras: AlbumSummary[] = []
): AlbumGroup[] {
  const buckets = new Map<string, EditionInfo[][]>();
  const order: Array<{ key: string; cluster: EditionInfo[] }> = [];
  const seen = new Set<string>();

  const place = (album: AlbumSummary, allowNew: boolean) => {
    if (seen.has(album.id)) return;
    const key = groupKeyFor(album);
    const info = describeEdition(album);
    const split = opts.splits?.[key]?.includes(album.id) ?? false;
    const clusters = buckets.get(key) ?? [];
    if (!split && key.split('::')[1]) {
      for (const cluster of clusters) {
        if (cluster.every((m) => !opts.splits?.[key]?.includes(m.album.id) && plausiblySameWork(m, info))) {
          cluster.push(info);
          seen.add(album.id);
          return;
        }
      }
    }
    if (!allowNew) return;
    const cluster = [info];
    clusters.push(cluster);
    buckets.set(key, clusters);
    order.push({
      key: split
        ? `${key}::split:${album.id}`
        : clusters.length > 1
          ? `${key}::${yearOf(album) ?? album.id}`
          : key,
      cluster,
    });
    seen.add(album.id);
  };

  for (const a of albums) place(a, true);
  for (const a of extras) place(a, false);

  return order.map(({ key, cluster }) => {
    const editions = [...cluster].sort(compareEditions);
    const prefId = opts.preferred?.[key];
    const pref = prefId ? editions.find((e) => e.album.id === prefId) : undefined;
    const primary = pref ?? editions[0];
    return {
      key,
      baseTitle: parseAlbumTitle(primary.album.title).base,
      artistName: primary.album.artistName,
      editions,
      primary,
      preferred: Boolean(pref),
    };
  });
}

/** Siblings of `album` among `candidates` (same work, guards applied, user splits honored). */
export function findSiblings(
  album: AlbumSummary,
  candidates: AlbumSummary[],
  opts: GroupOptions = {}
): AlbumGroup {
  const pool = [album, ...candidates.filter((c) => c.id !== album.id)];
  const groups = groupAlbums([album], opts, pool);
  return groups[0];
}

// ---------------------------------------------------------------------------
// Recording evidence
// ---------------------------------------------------------------------------

export type EvidenceVerdict = 'same-release' | 'same-recordings' | 'variant' | 'mismatch' | 'unknown';

export interface EditionEvidence {
  verdict: EvidenceVerdict;
  /** Share of reference tracks whose ISRC appears in the candidate (null when ISRCs are missing). */
  isrcOverlap: number | null;
  /** Share of reference tracks with a title match in the candidate. */
  titleOverlap: number;
  /** Median |Δduration| in ms over title-matched tracks (null when none). */
  medianDurationDeltaMs: number | null;
  trackDelta: number;
  sameUpc: boolean;
  notes: string[];
}

export function normalizeTrackTitle(t: string): string {
  return parseAlbumTitle(t.replace(/\s+[-–—]\s+(\d{4}\s+)?(re-?master(ed)?|mono|stereo|live)[^-]*$/i, '')).baseKey;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

type EvidenceInput = Pick<AlbumDetail, 'tracks'> & Partial<Pick<AlbumDetail, 'upc' | 'releaseYear' | 'label'>>;

export function compareRecordings(reference: EvidenceInput, candidate: EvidenceInput): EditionEvidence {
  const refTracks: Track[] = reference.tracks ?? [];
  const candTracks: Track[] = candidate.tracks ?? [];
  const notes: string[] = [];
  const sameUpc = Boolean(reference.upc && candidate.upc && reference.upc === candidate.upc);

  if (refTracks.length === 0 || candTracks.length === 0) {
    return {
      verdict: sameUpc ? 'same-release' : 'unknown',
      isrcOverlap: null,
      titleOverlap: 0,
      medianDurationDeltaMs: null,
      trackDelta: candTracks.length - refTracks.length,
      sameUpc,
      notes: sameUpc ? ['Same UPC barcode'] : ['Tracklist not available'],
    };
  }

  const refIsrc = refTracks.map((t) => t.isrc?.toUpperCase().trim()).filter(Boolean) as string[];
  const candIsrc = new Set(candTracks.map((t) => t.isrc?.toUpperCase().trim()).filter(Boolean) as string[]);
  const isrcOverlap =
    refIsrc.length >= Math.ceil(refTracks.length / 2) && candIsrc.size > 0
      ? refIsrc.filter((i) => candIsrc.has(i)).length / refTracks.length
      : null;

  const candByTitle = new Map<string, Track[]>();
  for (const t of candTracks) {
    const k = normalizeTrackTitle(t.title);
    const list = candByTitle.get(k) ?? [];
    list.push(t);
    candByTitle.set(k, list);
  }
  let titleHits = 0;
  const deltas: number[] = [];
  for (const t of refTracks) {
    const hits = candByTitle.get(normalizeTrackTitle(t.title));
    if (!hits || hits.length === 0) continue;
    titleHits++;
    if (t.durationMs > 0) {
      const best = Math.min(...hits.filter((h) => h.durationMs > 0).map((h) => Math.abs(h.durationMs - t.durationMs)));
      if (Number.isFinite(best)) deltas.push(best);
    }
  }
  const titleOverlap = titleHits / refTracks.length;
  const med = median(deltas);
  const trackDelta = candTracks.length - refTracks.length;

  if (isrcOverlap !== null) notes.push(`${Math.round(isrcOverlap * 100)}% shared ISRCs`);
  notes.push(`${titleHits}/${refTracks.length} titles match`);
  if (med !== null) notes.push(med < 1000 ? 'Durations within 1s' : `Durations differ ~${Math.round(med / 1000)}s`);
  if (trackDelta > 0) notes.push(`+${trackDelta} extra track${trackDelta === 1 ? '' : 's'}`);
  if (trackDelta < 0) notes.push(`${trackDelta} track${trackDelta === -1 ? '' : 's'}`);
  if (sameUpc) notes.push('Same UPC barcode');

  let verdict: EvidenceVerdict;
  if (sameUpc || (isrcOverlap !== null && isrcOverlap >= 0.9 && trackDelta === 0)) verdict = 'same-release';
  else if ((isrcOverlap !== null && isrcOverlap >= 0.6) || (titleOverlap >= 0.8 && med !== null && med <= 3000))
    verdict = 'same-recordings';
  else if (titleOverlap >= 0.5) verdict = 'variant';
  else verdict = 'mismatch';

  return { verdict, isrcOverlap, titleOverlap, medianDurationDeltaMs: med, trackDelta, sameUpc, notes };
}

export const KIND_LABELS: Record<EditionKind, string> = {
  original: 'Original',
  remaster: 'Remaster',
  deluxe: 'Expanded & deluxe',
  legacy: 'Anniversary & legacy',
  live: 'Live',
  clean: 'Clean',
  local: 'Your files',
  other: 'Other',
};

export const VERDICT_LABELS: Record<EvidenceVerdict, string> = {
  'same-release': 'Same release',
  'same-recordings': 'Same recordings',
  variant: 'Different mix or tracklist',
  mismatch: 'Likely a different album',
  unknown: 'Checking…',
};
