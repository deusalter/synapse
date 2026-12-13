import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import type { AlbumDetail, AlbumSummary, Track } from '../../types/synapse';
import { bridge, isTauriRuntime } from '../../services/bridge';
import { useNavigationStore } from '../../stores/navigationStore';
import './LinerNotes.css';

/** Any album the app shows; detail fields (UPC, MBID, tracks) sharpen the match. */
export type Album = AlbumSummary & Partial<Pick<AlbumDetail, 'upc' | 'musicbrainzId' | 'tracks' | 'copyright'>>;

// ---- Wire types (src-tauri/src/liner_notes.rs) ----

interface Credit {
  role: string;
  section: string;
  name: string;
  mbid?: string | null;
  creditedAs?: string | null;
}
interface WorkNote {
  mbid: string;
  title: string;
  writers: Credit[];
  iswcs: string[];
  language?: string | null;
  disambiguation?: string | null;
}
interface Session {
  role: string;
  place?: string | null;
  placeMbid?: string | null;
  area?: string | null;
  person?: string | null;
  begin?: string | null;
  end?: string | null;
  tracks: string[];
}
interface TrackNote {
  position: string;
  disc: number;
  number: string;
  title: string;
  lengthMs?: number | null;
  isrcs: string[];
  recordingMbid?: string | null;
  firstReleaseDate?: string | null;
  disambiguation?: string | null;
  credits: Credit[];
  works: WorkNote[];
  sessions: Session[];
  appTrackId?: string | null;
}
interface PersonnelEntry {
  mbid: string;
  name: string;
  roles: string[];
  tracks: string[];
  allTracks: boolean;
}
interface PersonnelSection {
  section: string;
  people: PersonnelEntry[];
}
interface Contributor {
  mbid: string;
  name: string;
  disambiguation?: string | null;
  roles: string[];
  sections: string[];
  tracks: string[];
  isPrimaryArtist: boolean;
  weight: number;
}
interface ReleaseInfo {
  mbid: string;
  releaseGroupMbid?: string | null;
  title: string;
  artistCredit: string;
  date?: string | null;
  firstReleaseDate?: string | null;
  country?: string | null;
  status?: string | null;
  barcode?: string | null;
  packaging?: string | null;
  formats: string[];
  labels: { mbid?: string | null; name: string; catalogNumber?: string | null }[];
  rights: string[];
  primaryType?: string | null;
  secondaryTypes: string[];
  disambiguation?: string | null;
  annotation?: string | null;
  editionCount?: number | null;
  totalLengthMs: number;
  language?: string | null;
}
interface BookletImage {
  types: string[];
  url: string;
  thumb: string;
  large: string;
  comment?: string | null;
  front: boolean;
}
interface SourceLink {
  label: string;
  url: string;
  kind: string;
}
export interface LinerNotesDoc {
  status: 'found' | 'not_found';
  queryTitle: string;
  queryArtist: string;
  matchedBy?: string | null;
  confidence: number;
  release?: ReleaseInfo | null;
  personnel: PersonnelSection[];
  contributors: Contributor[];
  tracks: TrackNote[];
  sessions: Session[];
  history?: {
    firstReleaseDate?: string | null;
    editionCount?: number | null;
    summary?: string | null;
    sourceTitle?: string | null;
    sourceUrl?: string | null;
  } | null;
  images: BookletImage[];
  sources: SourceLink[];
  creditsNote?: string | null;
  fetchedAt: number;
}
interface ContributorRecord {
  releaseMbid?: string | null;
  releaseGroupMbid?: string | null;
  title: string;
  artist?: string | null;
  year?: number | null;
  primaryType?: string | null;
  roles: string[];
  own: boolean;
  coverUrl?: string | null;
  url: string;
}
interface ContributorRecords {
  mbid: string;
  name: string;
  disambiguation?: string | null;
  kind?: string | null;
  area?: string | null;
  begin?: string | null;
  end?: string | null;
  url: string;
  records: ContributorRecord[];
}

interface LinerQuery {
  albumId: string;
  title: string;
  artistName: string;
  releaseYear?: number | null;
  upc?: string | null;
  musicbrainzId?: string | null;
  trackCount?: number | null;
  tracks: {
    id: string;
    title: string;
    isrc?: string | null;
    durationMs?: number | null;
    trackNumber?: number | null;
    discNumber?: number | null;
  }[];
}

function buildQuery(album: Album, tracks: Track[]): LinerQuery {
  const list = tracks.length ? tracks : album.tracks ?? [];
  return {
    albumId: album.id,
    title: album.title,
    artistName: album.artistName,
    releaseYear: album.releaseYear ?? null,
    upc: album.upc ?? null,
    musicbrainzId: album.musicbrainzId ?? null,
    trackCount: album.trackCount ?? (list.length || null),
    tracks: list.map((t) => ({
      id: t.id,
      title: t.title,
      isrc: t.isrc ?? null,
      durationMs: t.durationMs,
      trackNumber: t.trackNumber ?? null,
      discNumber: t.discNumber ?? null,
    })),
  };
}

// ---- Data access: Tauri commands, with in-memory request sharing ----

const notesMemo = new Map<string, Promise<LinerNotesDoc>>();
const contributorMemo = new Map<string, Promise<ContributorRecords>>();
const sharedMemo = new Map<string, Promise<Album[]>>();

function fetchNotes(query: LinerQuery, refresh = false): Promise<LinerNotesDoc> {
  const key = query.albumId;
  if (notesMemo.has(key)) return notesMemo.get(key)!;
  const p = isTauriRuntime()
    ? invoke<LinerNotesDoc>('liner_notes_get', { query, refresh })
    : Promise.resolve(previewNotes(query));
  notesMemo.set(key, p);
  // Share in-flight work only. The native cache distinguishes albums from editions.
  const clear = () => notesMemo.delete(key);
  p.then(clear, clear);
  return p;
}

function fetchContributor(mbid: string): Promise<ContributorRecords> {
  if (contributorMemo.has(mbid)) return contributorMemo.get(mbid)!;
  const p = isTauriRuntime()
    ? invoke<ContributorRecords>('liner_notes_contributor', { mbid })
    : Promise.resolve(previewContributor(mbid));
  contributorMemo.set(mbid, p);
  p.catch(() => contributorMemo.delete(mbid));
  return p;
}

async function resolveAlbum(title: string, artist: string): Promise<AlbumSummary | null> {
  if (isTauriRuntime()) {
    return invoke<AlbumSummary | null>('liner_notes_resolve_album', { title, artist });
  }
  const results = await bridge.searchCatalog(`${artist} ${title}`);
  return results.albums?.[0] ?? null;
}

/**
 * Albums sharing producers or musicians with `album`, as catalog albums the app can
 * open. Backed by MusicBrainz credits and cached on disk; repeat calls for the same
 * album share one request. Returns [] outside the desktop app or when nothing matches.
 */
export async function sharedCredits(album: Album): Promise<Album[]> {
  if (!isTauriRuntime()) return [];
  const key = album.id;
  if (!sharedMemo.has(key)) {
    const p = invoke<AlbumSummary[]>('liner_notes_shared_credits', {
      query: buildQuery(album, []),
    }).catch((err) => {
      sharedMemo.delete(key);
      console.warn('[liner-notes] shared credits failed', err);
      return [] as AlbumSummary[];
    });
    sharedMemo.set(key, p);
  }
  return sharedMemo.get(key)!;
}

// ---- Formatting ----

function fmtDuration(ms?: number | null): string {
  if (!ms) return '';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function fmtDate(d?: string | null): string {
  if (!d) return '';
  const [y, m, day] = d.split('-');
  if (!m) return y;
  const month = MONTHS[Number(m) - 1] ?? m;
  return day ? `${Number(day)} ${month} ${y}` : `${month} ${y}`;
}

function fmtSpan(begin?: string | null, end?: string | null): string {
  if (begin && end && begin !== end) return `${fmtDate(begin)} – ${fmtDate(end)}`;
  return fmtDate(begin || end);
}

function trackSpan(tracks: string[], all: boolean): string {
  if (all || !tracks.length) return '';
  return `${tracks.length === 1 && !tracks[0].includes('–') ? 'track' : 'tracks'} ${tracks.join(', ')}`;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---- Component ----

type Page = { key: string; kind: string; node: React.ReactNode };

export interface LinerNotesProps {
  album: Album;
  tracks: Track[];
}

export const LinerNotes: React.FC<LinerNotesProps> = ({ album, tracks }) => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ albumId?: string } | undefined>).detail;
      if (!detail?.albumId || detail.albumId === album.id) setOpen(true);
    };
    window.addEventListener('synapse:liner-notes', onOpen);
    return () => window.removeEventListener('synapse:liner-notes', onOpen);
  }, [album.id]);

  return (
    <>
      <button
        type="button"
        className="ln-trigger"
        onClick={() => setOpen(true)}
        title="Open the digital liner notes: credits, sessions, history and scans"
      >
        <span className="ln-trigger__glyph" aria-hidden>
          <span />
          <span />
        </span>
        Liner notes
      </button>
      {open && createPortal(<LinerBooklet key={album.id} album={album} tracks={tracks} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
};

const LinerBooklet: React.FC<{ album: Album; tracks: Track[]; onClose: () => void }> = ({ album, tracks, onClose }) => {
  const query = useMemo(() => buildQuery(album, tracks), [album, tracks]);
  const [doc, setDoc] = useState<LinerNotesDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [spread, setSpread] = useState(0);
  const [turning, setTurning] = useState<null | 'next' | 'prev'>(null);
  const [single, setSingle] = useState(() => window.innerWidth < 980);
  const [person, setPerson] = useState<{ mbid: string; name: string } | null>(null);
  const [lightbox, setLightbox] = useState<BookletImage | null>(null);
  const [closing, setClosing] = useState(false);
  const turnTimer = useRef<number | null>(null);

  const load = useCallback(
    (refresh = false) => {
      const id = ++request.current;
      setError(null);
      setLoading(true);
      if (!refresh && isTauriRuntime()) {
        void invoke<LinerNotesDoc | null>('liner_notes_quick', { query }).then((early) => {
          if (id === request.current && early?.status === 'found') setDoc(current => current ?? early);
        }).catch(() => { /* The edition request still runs independently. */ });
      }
      fetchNotes(query, refresh)
        .then((result) => {
          if (id !== request.current) return;
          // A failed refresh must never replace a full edition with album-only credits.
          setDoc(current => current?.status === 'found' &&
            (result.status !== 'found' || (current.release?.mbid && !result.release?.mbid))
            ? current : result);
          if (refresh && !result.release?.mbid) setError('No new edition credits found');
        })
        .catch(() => { if (id === request.current) setError('Credits unavailable'); })
        .finally(() => { if (id === request.current) setLoading(false); });
    },
    [query]
  );
  useEffect(() => {
    load();
    return () => { request.current++; };
  }, [load]);

  useEffect(() => {
    const onResize = () => setSingle(window.innerWidth < 980);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const close = useCallback(() => {
    setClosing(true);
    window.setTimeout(onClose, 220);
  }, [onClose]);

  const openPerson = useCallback((mbid?: string | null, name?: string) => {
    if (mbid) setPerson({ mbid, name: name ?? '' });
  }, []);

  const pages = useMemo<Page[]>(
    () => buildPages(doc, album, query, openPerson, setLightbox),
    [doc, album, query, openPerson]
  );
  const step = single ? 1 : 2;
  const lastSpread = Math.max(0, single ? pages.length - 1 : pages.length - 2);

  const turn = useCallback(
    (dir: 'next' | 'prev') => {
      if (turning) return;
      if (dir === 'next' && spread >= lastSpread) return;
      if (dir === 'prev' && spread <= 0) return;
      setTurning(dir);
      turnTimer.current = window.setTimeout(() => {
        setSpread((s) => Math.max(0, Math.min(lastSpread, s + (dir === 'next' ? step : -step))));
        setTurning(null);
      }, single ? 380 : 760);
    },
    [turning, spread, lastSpread, step, single]
  );
  useEffect(() => () => {
    if (turnTimer.current) window.clearTimeout(turnTimer.current);
  }, []);
  // Keep the reader on the same section when edition credits add or remove pages.
  const previousPages = useRef(pages);
  useLayoutEffect(() => {
    const before = previousPages.current;
    previousPages.current = pages;
    // The destination is already visible during the page-turn animation.
    const offset = turning === 'next' ? step : turning === 'prev' ? -step : 0;
    if (turnTimer.current) window.clearTimeout(turnTimer.current);
    setTurning(null);
    setSpread(s => {
      const target = Math.max(0, s + offset);
      const match = pages.findIndex(p => p.key === before[target]?.key);
      const index = Math.min(lastSpread, match < 0 ? target : match);
      return index - (index % step);
    });
  }, [pages, step, lastSpread]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightbox) setLightbox(null);
        else if (person) setPerson(null);
        else close();
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') turn('next');
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') turn('prev');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, turn, person, lightbox]);

  const art = album.artworkUrl ?? undefined;
  const page = (i: number) => (i >= 0 && i < pages.length ? pages[i] : null);

  const renderPage = (p: Page | null, side: 'left' | 'right' | 'single') => (
    <div className={`ln-page ln-page--${side} ${p ? `ln-page--${p.kind}` : 'ln-page--blank'}`}>
      {p?.node}
    </div>
  );

  let stage: React.ReactNode;
  if (single) {
    const shown = turning === 'next' ? spread + 1 : turning === 'prev' ? spread - 1 : spread;
    stage = (
      <div className={`ln-book ln-book--single ${turning ? `is-turning-${turning}` : ''}`}>
        <div key={shown} className="ln-single-leaf">
          {renderPage(page(shown), 'single')}
        </div>
      </div>
    );
  } else {
    // Two-page spread; a leaf turns over the fixed pages beneath it.
    const L = spread;
    let left = page(L);
    let right = page(L + 1);
    let leaf: React.ReactNode = null;
    if (turning === 'next') {
      right = page(L + 3);
      leaf = (
        <div className="ln-leaf ln-leaf--next">
          <div className="ln-leaf__face ln-leaf__front">{renderPage(page(L + 1), 'right')}</div>
          <div className="ln-leaf__face ln-leaf__back">{renderPage(page(L + 2), 'left')}</div>
        </div>
      );
    } else if (turning === 'prev') {
      left = page(L - 2);
      leaf = (
        <div className="ln-leaf ln-leaf--prev">
          <div className="ln-leaf__face ln-leaf__front">{renderPage(page(L), 'left')}</div>
          <div className="ln-leaf__face ln-leaf__back">{renderPage(page(L - 1), 'right')}</div>
        </div>
      );
    }
    stage = (
      <div className="ln-book">
        <div className="ln-book__half ln-book__half--left">{renderPage(left, 'left')}</div>
        <div className="ln-book__half ln-book__half--right">{renderPage(right, 'right')}</div>
        <div className="ln-book__spine" aria-hidden />
        {leaf}
      </div>
    );
  }

  const shownIndex = Math.min(spread, Math.max(0, pages.length - 1));
  return (
    <div
      className={`ln-overlay ${closing ? 'is-closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Liner notes for ${album.title}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="ln-backdrop" style={art ? { backgroundImage: `url(${art})` } : undefined} aria-hidden />
      <header className="ln-bar">
        <div className="ln-bar__title">
          <span className="ln-bar__kicker">Liner notes</span>
          <span className="ln-bar__album">
            {album.title} <em>— {album.artistName}</em>
          </span>
        </div>
        <div className="ln-bar__actions">
          <span role="status" className="ln-bar__status">
            {error ?? (loading
              ? (doc?.release?.mbid ? 'Refreshing credits…' : doc ? 'Album credits · checking edition…' : 'Finding credits…')
              : doc?.status === 'found' && !doc.release?.mbid ? 'Album credits only' : '')}
          </span>
          {!loading && (
            <button type="button" className="ln-btn ln-btn--ghost" onClick={() => load(true)} title="Fetch the credits again">
              {error ? 'Retry' : 'Refresh'}
            </button>
          )}
          <button type="button" className="ln-btn ln-btn--close" onClick={close} aria-label="Close liner notes">
            ✕
          </button>
        </div>
      </header>

      <div className="ln-stage">
        <button
          type="button"
          className="ln-nav ln-nav--prev"
          onClick={() => turn('prev')}
          disabled={spread <= 0}
          aria-label="Previous page"
        >
          ‹
        </button>
        {stage}
        <button
          type="button"
          className="ln-nav ln-nav--next"
          onClick={() => turn('next')}
          disabled={spread >= lastSpread}
          aria-label="Next page"
        >
          ›
        </button>
      </div>

      {pages.length > 0 && (
        <nav className="ln-dots" aria-label="Booklet pages">
          {pages.map((p, i) =>
            single || i % 2 === 0 ? (
              <button
                type="button"
                key={p.key}
                className={`ln-dot ${i === shownIndex ? 'is-active' : ''}`}
                onClick={() => !turning && setSpread(i)}
                aria-label={`Go to page ${i + 1}`}
                title={p.kind}
              />
            ) : null
          )}
        </nav>
      )}

      {person && (
        <ContributorPanel
          mbid={person.mbid}
          fallbackName={person.name}
          currentGroup={doc?.release?.releaseGroupMbid ?? null}
          onClose={() => setPerson(null)}
          onNavigate={close}
        />
      )}
      {lightbox && (
        <div className="ln-lightbox" onMouseDown={() => setLightbox(null)}>
          <img src={lightbox.large || lightbox.url} alt={lightbox.types.join(', ') || 'Booklet scan'} />
          <span>{[lightbox.types.join(' · '), lightbox.comment].filter(Boolean).join(' — ')}</span>
        </div>
      )}
    </div>
  );
};

// ---- Pages ----

function Person({ mbid, name, onOpen }: { mbid?: string | null; name: string; onOpen: (m?: string | null, n?: string) => void }) {
  if (!mbid) return <span className="ln-person ln-person--plain">{name}</span>;
  return (
    <button type="button" className="ln-person" onClick={() => onOpen(mbid, name)} title={`Other records with ${name}`}>
      {name}
    </button>
  );
}

function buildPages(
  doc: LinerNotesDoc | null,
  album: Album,
  query: LinerQuery,
  openPerson: (mbid?: string | null, name?: string) => void,
  zoom: (img: BookletImage) => void
): Page[] {
  const pages: Page[] = [];
  const rel = doc?.release;
  const art = album.artworkUrl ?? doc?.images.find((i) => i.front)?.large;

  pages.push({
    key: 'cover',
    kind: 'cover',
    node: (
      <div className="ln-cover">
        <div className="ln-cover__art" style={art ? { backgroundImage: `url(${art})` } : undefined} />
        <div className="ln-cover__meta">
          <span className="ln-kicker">Digital liner notes</span>
          <h1 className="ln-cover__title">{rel?.title ?? album.title}</h1>
          <p className="ln-cover__artist">{rel?.artistCredit || album.artistName}</p>
          <p className="ln-cover__fine">
            {[fmtDate(rel?.firstReleaseDate ?? rel?.date) || album.releaseYear, rel?.labels[0]?.name ?? album.label]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      </div>
    ),
  });

  const addTrackList = () => {
    const groups = chunk(query.tracks, 10);
    groups.forEach((group, index) => pages.push({
      key: `tracks-${index}`,
      kind: 'tracks',
      node: (
        <div className="ln-list">
          <h2 className="ln-h">Track list</h2>
          {group.map((track, i) => (
            <div className="ln-track" key={i}>
              <div className="ln-track__head">
                <span className="ln-track__no">{index * 10 + i + 1}</span>
                <h3 className="ln-track__title">{track.title}</h3>
                <span className="ln-track__len">{fmtDuration(track.durationMs)}</span>
              </div>
            </div>
          ))}
        </div>
      ),
    }));
  };

  if (!doc || doc.status !== 'found' || !rel) {
    addTrackList();
    if (doc) pages.push({
      key: 'missing',
      kind: 'empty',
      node: (
        <div className="ln-empty">
          <h2 className="ln-h">No booklet on file</h2>
          <p>
            MusicBrainz has no release that matches <strong>{doc.queryTitle}</strong> by{' '}
            <strong>{doc.queryArtist}</strong> yet.
          </p>
          <button
            type="button"
            className="ln-link"
            onClick={() =>
              void bridge.openExternalUrl(
                `https://musicbrainz.org/search?type=release&query=${encodeURIComponent(`${doc.queryTitle} ${doc.queryArtist}`)}`
              )
            }
          >
            Search MusicBrainz ↗
          </button>
        </div>
      ),
    });
    if (pages.length % 2) pages.push({ key: 'endpaper', kind: 'endpaper', node: <div className="ln-endpaper" /> });
    return pages;
  }

  // Release facts and history.
  const facts: [string, React.ReactNode][] = [];
  if (rel.firstReleaseDate) facts.push(['First released', fmtDate(rel.firstReleaseDate)]);
  if (rel.date && rel.date !== rel.firstReleaseDate)
    facts.push(['This edition', `${fmtDate(rel.date)}${rel.country ? ` · ${rel.country}` : ''}`]);
  else if (rel.country) facts.push(['Country', rel.country]);
  if (rel.labels.length)
    facts.push([
      'Label',
      rel.labels.map((l) => [l.name, l.catalogNumber].filter(Boolean).join(' — ')).join(' / '),
    ]);
  if (rel.formats.length) facts.push(['Format', [rel.formats.join(' + '), rel.packaging].filter(Boolean).join(', ')]);
  if (rel.totalLengthMs) facts.push(['Running time', fmtDuration(rel.totalLengthMs)]);
  if (rel.primaryType)
    facts.push(['Type', [rel.primaryType, ...rel.secondaryTypes].join(' · ')]);
  if (rel.barcode) facts.push(['Barcode', <span className="ln-mono">{rel.barcode}</span>]);
  if (rel.editionCount && rel.editionCount > 1) facts.push(['Editions', `${rel.editionCount} known releases`]);

  pages.push({
    key: 'history',
    kind: 'history',
    node: (
      <div className="ln-history">
        <span className="ln-kicker">About the record</span>
        {doc.history?.summary ? (
          <p className="ln-dropcap">{doc.history.summary}</p>
        ) : (
          <p className="ln-muted">
            No written history yet. The facts below come straight from the release as it was catalogued.
          </p>
        )}
        {doc.history?.sourceUrl && (
          <button type="button" className="ln-link" onClick={() => void bridge.openExternalUrl(doc.history!.sourceUrl!)}>
            {doc.history.sourceTitle ?? 'Read more'} ↗
          </button>
        )}
        <dl className="ln-facts">
          {facts.map(([k, v]) => (
            <React.Fragment key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </React.Fragment>
          ))}
        </dl>
        {rel.rights.length > 0 && <p className="ln-rights">{rel.rights.join('   ')}</p>}
        {rel.annotation && <p className="ln-annotation">{rel.annotation}</p>}
      </div>
    ),
  });

  // Personnel: split long sections across pages.
  const blocks: { section: string; people: PersonnelEntry[] }[] = [];
  for (const sec of doc.personnel) {
    chunk(sec.people, 12).forEach((people, i) => blocks.push({ section: i ? `${sec.section} (cont.)` : sec.section, people }));
  }
  const personnelPages: (typeof blocks)[] = [];
  let current: typeof blocks = [];
  let weight = 0;
  for (const b of blocks) {
    const w = b.people.length + 2;
    if (current.length && weight + w > 15) {
      personnelPages.push(current);
      current = [];
      weight = 0;
    }
    current.push(b);
    weight += w;
  }
  if (current.length) personnelPages.push(current);
  personnelPages.forEach((secs, pi) =>
    pages.push({
      key: `personnel-${pi}`,
      kind: 'personnel',
      node: (
        <div className="ln-personnel">
          {pi === 0 && <h2 className="ln-h">Personnel</h2>}
          {secs.map((sec) => (
            <section key={sec.section} className="ln-section">
              <h3 className="ln-section__title">{sec.section}</h3>
              <ul className="ln-credits">
                {sec.people.map((p) => (
                  <li key={p.mbid}>
                    <Person mbid={p.mbid} name={p.name} onOpen={openPerson} />
                    <span className="ln-credits__role">
                      {p.roles.join(', ')}
                      {trackSpan(p.tracks, p.allTracks) && <em> · {trackSpan(p.tracks, p.allTracks)}</em>}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {pi === 0 && doc.creditsNote && <p className="ln-fine">{doc.creditsNote}</p>}
        </div>
      ),
    })
  );

  // Track by track.
  if (!doc.tracks.length) addTrackList();
  const multiDisc = new Set(doc.tracks.map((t) => t.disc)).size > 1;
  chunk(doc.tracks, 4).forEach((group, gi) =>
    pages.push({
      key: `tracks-${gi}`,
      kind: 'tracks',
      node: (
        <div className="ln-tracks">
          {gi === 0 && <h2 className="ln-h">The songs</h2>}
          {group.map((t) => {
            const writers = t.works.flatMap((w) => w.writers);
            const writerNames = new Map<string, Credit>();
            writers.forEach((c) => writerNames.set(c.mbid ?? c.name, c));
            const players = t.credits.filter((c) => c.section !== 'Songwriting');
            return (
              <article key={t.position} className="ln-track">
                <header className="ln-track__head">
                  <span className="ln-track__no">{multiDisc ? t.position : t.number}</span>
                  <h3 className="ln-track__title">{t.title}</h3>
                  <span className="ln-track__len">{fmtDuration(t.lengthMs)}</span>
                </header>
                {writerNames.size > 0 && (
                  <p className="ln-track__writers">
                    Written by{' '}
                    {[...writerNames.values()].map((c, i, all) => (
                      <React.Fragment key={c.mbid ?? c.name}>
                        <Person mbid={c.mbid} name={c.name} onOpen={openPerson} />
                        {i < all.length - 2 ? ', ' : i === all.length - 2 ? ' & ' : ''}
                      </React.Fragment>
                    ))}
                  </p>
                )}
                {players.length > 0 && (
                  <p className="ln-track__credits">
                    {players.map((c, i) => (
                      <span key={`${c.mbid}-${c.role}-${i}`} className="ln-chip">
                        <Person mbid={c.mbid} name={c.name} onOpen={openPerson} />
                        <em>{c.role}</em>
                      </span>
                    ))}
                  </p>
                )}
                <p className="ln-track__meta">
                  {[
                    t.sessions.map((s) => [s.role, s.place ?? s.person, s.area, fmtSpan(s.begin, s.end)].filter(Boolean).join(' ')).join('; '),
                    t.disambiguation,
                    t.firstReleaseDate && `First released ${fmtDate(t.firstReleaseDate)}`,
                    t.isrcs[0] && `ISRC ${t.isrcs[0]}`,
                    t.works[0]?.iswcs[0] && `ISWC ${t.works[0].iswcs[0]}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </article>
            );
          })}
        </div>
      ),
    })
  );

  // Sessions and photography.
  const scans = doc.images.filter((i) => !i.front || doc.images.length === 1);
  const photographers = doc.personnel.find((s) => s.section === 'Artwork & Photography')?.people ?? [];
  if (doc.sessions.length || scans.length || photographers.length) {
    pages.push({
      key: 'sessions',
      kind: 'sessions',
      node: (
        <div className="ln-sessions">
          {doc.sessions.length > 0 && (
            <>
              <h2 className="ln-h">Sessions</h2>
              <ul className="ln-session-list">
                {doc.sessions.map((s, i) => (
                  <li key={i}>
                    <strong>{s.place ?? s.person ?? s.area ?? s.role}</strong>
                    <span>
                      {[s.place || s.person ? s.role : null, s.place && s.area, fmtSpan(s.begin, s.end), trackSpan(s.tracks, false)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h2 className="ln-h">Photography &amp; artwork</h2>
          {photographers.length > 0 && (
            <p className="ln-photo-credits">
              {photographers.map((p, i) => (
                <React.Fragment key={p.mbid}>
                  <Person mbid={p.mbid} name={p.name} onOpen={openPerson} /> <em>{p.roles.join(', ').toLowerCase()}</em>
                  {i < photographers.length - 1 ? ' · ' : ''}
                </React.Fragment>
              ))}
            </p>
          )}
          {scans.length > 0 ? (
            <div className="ln-scans">
              {scans.slice(0, 9).map((img) => (
                <button type="button" key={img.url} className="ln-scan" onClick={() => zoom(img)}>
                  <img src={img.thumb} alt={img.types.join(', ') || 'Scan'} loading="lazy" />
                  <span>{img.types.join(' · ') || 'Scan'}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="ln-muted">No booklet scans have been archived for this edition yet.</p>
          )}
        </div>
      ),
    });
  }

  pages.push({
    key: 'sources',
    kind: 'sources',
    node: (
      <div className="ln-sources">
        <h2 className="ln-h">Sources</h2>
        <ul>
          {doc.sources.map((s) => (
            <li key={s.url}>
              <button type="button" className="ln-link" onClick={() => void bridge.openExternalUrl(s.url)}>
                {s.label} ↗
              </button>
            </li>
          ))}
        </ul>
        <p className="ln-fine">
          {rel.mbid ? 'Credits from MusicBrainz (CC0). Scans from the Cover Art Archive. History from Wikipedia (CC BY-SA).' : 'Album history and credits adapted from Wikipedia contributors (CC BY-SA).'}
          {' '}Matched by {doc.matchedBy ?? 'search'}
          {doc.confidence < 0.9 ? ` (${Math.round(doc.confidence * 100)}% confidence)` : ''}.
        </p>
      </div>
    ),
  });

  // Back cover so the last spread closes neatly.
  const back = doc.images.find((i) => i.types.includes('Back'));
  if (pages.length % 2 === 1 || back) {
    pages.push({
      key: 'back',
      kind: 'back',
      node: (
        <div className="ln-back" style={back ? { backgroundImage: `url(${back.large})` } : art ? { backgroundImage: `url(${art})` } : undefined}>
          <span className="ln-back__mark">{rel.labels[0]?.catalogNumber ?? rel.title}</span>
        </div>
      ),
    });
  }
  if (pages.length % 2 === 1) {
    pages.push({ key: 'endpaper', kind: 'endpaper', node: <div className="ln-endpaper" /> });
  }
  return pages;
}

// ---- Contributor panel ----

const ContributorPanel: React.FC<{
  mbid: string;
  fallbackName: string;
  currentGroup: string | null;
  onClose: () => void;
  onNavigate: () => void;
}> = ({ mbid, fallbackName, currentGroup, onClose, onNavigate }) => {
  const [data, setData] = useState<ContributorRecords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [miss, setMiss] = useState<Set<string>>(new Set());
  const openAlbum = useNavigationStore((s) => s.openAlbum);

  useEffect(() => {
    setData(null);
    setError(null);
    fetchContributor(mbid)
      .then(setData)
      .catch((e) => setError(String(e)));
  }, [mbid]);

  const openRecord = async (r: ContributorRecord) => {
    const key = r.releaseGroupMbid ?? r.releaseMbid ?? r.title;
    if (!r.artist) {
      void bridge.openExternalUrl(r.url);
      return;
    }
    setPending(key);
    try {
      const hit = await resolveAlbum(r.title, r.artist);
      if (hit) {
        openAlbum(hit.id, hit.title);
        onNavigate();
      } else {
        setMiss((m) => new Set(m).add(key));
      }
    } catch {
      setMiss((m) => new Set(m).add(key));
    } finally {
      setPending(null);
    }
  };

  const life = data ? [data.kind, data.area, fmtSpan(data.begin, data.end)].filter(Boolean).join(' · ') : '';
  return (
    <aside className="ln-person-panel" aria-label={`Records with ${data?.name ?? fallbackName}`}>
      <header>
        <div>
          <span className="ln-kicker">Also on</span>
          <h2>{data?.name ?? fallbackName}</h2>
          {(data?.disambiguation || life) && <p>{[data?.disambiguation, life].filter(Boolean).join(' — ')}</p>}
        </div>
        <button type="button" className="ln-btn ln-btn--close" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </header>
      {!data && !error && <p className="ln-muted ln-pad">Looking through their credits…</p>}
      {error && <p className="ln-muted ln-pad">{error}</p>}
      {data && (
        <>
          <div className="ln-records">
            {data.records.map((r) => {
              const key = r.releaseGroupMbid ?? r.releaseMbid ?? r.title;
              const isThis = !!currentGroup && r.releaseGroupMbid === currentGroup;
              return (
                <button
                  type="button"
                  key={key}
                  className={`ln-record ${isThis ? 'is-current' : ''} ${pending === key ? 'is-pending' : ''}`}
                  onClick={() => (miss.has(key) ? void bridge.openExternalUrl(r.url) : void openRecord(r))}
                  disabled={isThis}
                  title={miss.has(key) ? 'Open credit source' : `Open ${r.title}`}
                >
                  <span className="ln-record__art">
                    {r.coverUrl && (
                      <img
                        src={r.coverUrl}
                        alt=""
                        loading="lazy"
                        onError={(e) => ((e.currentTarget as HTMLImageElement).style.visibility = 'hidden')}
                      />
                    )}
                  </span>
                  <span className="ln-record__title">{r.title}</span>
                  <span className="ln-record__sub">
                    {[r.artist, r.year].filter(Boolean).join(' · ')}
                  </span>
                  <span className="ln-record__role">
                    {isThis ? 'This record' : miss.has(key) ? 'Not in catalog ↗' : r.own ? 'Own record' : r.roles.slice(0, 2).join(', ')}
                  </span>
                </button>
              );
            })}
          </div>
          <button type="button" className="ln-link ln-pad" onClick={() => void bridge.openExternalUrl(data.url)}>
            {mbid.startsWith('wiki:') ? 'Contributor on Wikipedia' : 'Full credits on MusicBrainz'} ↗
          </button>
        </>
      )}
    </aside>
  );
};

// ---- Browser preview fallback (no Tauri): a small sample so the layout can be seen ----

function previewNotes(q: LinerQuery): LinerNotesDoc {
  const credit = (name: string, role: string, section: string): Credit => ({ name, role, section, mbid: `preview-${name}` });
  return {
    status: 'found',
    queryTitle: q.title,
    queryArtist: q.artistName,
    matchedBy: 'browser preview sample',
    confidence: 0.5,
    release: {
      mbid: 'preview',
      title: q.title,
      artistCredit: q.artistName,
      date: q.releaseYear ? String(q.releaseYear) : null,
      firstReleaseDate: q.releaseYear ? String(q.releaseYear) : null,
      formats: ['Digital Media'],
      labels: [{ name: 'Preview Records', catalogNumber: 'PRV 001' }],
      rights: [],
      secondaryTypes: [],
      totalLengthMs: q.tracks.reduce((n, t) => n + (t.durationMs ?? 0), 0),
      primaryType: 'Album',
    },
    personnel: [
      {
        section: 'Production',
        people: [{ mbid: 'preview-producer', name: 'Sample Producer', roles: ['Producer', 'Mixing'], tracks: [], allTracks: true }],
      },
      {
        section: 'Musicians',
        people: [{ mbid: 'preview-artist', name: q.artistName, roles: ['Vocals', 'Guitar'], tracks: [], allTracks: true }],
      },
    ],
    contributors: [],
    tracks: q.tracks.map((t, i) => ({
      position: String(i + 1),
      disc: 1,
      number: String(i + 1),
      title: t.title,
      lengthMs: t.durationMs,
      isrcs: t.isrc ? [t.isrc] : [],
      credits: [credit('Sample Producer', 'Producer', 'Production')],
      works: [],
      sessions: [],
      appTrackId: t.id,
    })),
    sessions: [],
    history: {
      summary:
        'Browser preview: the desktop app fills this page from MusicBrainz and Wikipedia. Open Synapse to see the real credits.',
    },
    images: [],
    sources: [{ label: 'MusicBrainz', url: 'https://musicbrainz.org', kind: 'musicbrainz' }],
    fetchedAt: Date.now() / 1000,
  };
}

function previewContributor(mbid: string): ContributorRecords {
  return { mbid, name: 'Preview contributor', url: 'https://musicbrainz.org', records: [] };
}

export default LinerNotes;
