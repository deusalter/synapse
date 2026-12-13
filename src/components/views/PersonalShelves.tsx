import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { EyeOff, Moon, RotateCcw, SkipForward, Waves } from 'lucide-react';
import type { AlbumSummary, Track } from '../../types/synapse';
import { bridge } from '../../services/bridge';
import {
  acousticSeed,
  continueListening,
  frequentlySkipped,
  heavyRotationSeed,
  lostInRotation,
  tonightsRecord,
  unplayedSaved,
  type ResumePoint,
} from '../../services/listeningInsights';
import {
  acousticIndexLibrary,
  acousticSimilar,
  isPrivateMode,
  type AcousticIndexStatus,
  type AcousticMatch,
} from '../../services/personalData';
import { useListeningHistory } from '../../hooks/useListeningHistory';
import { useDesktop } from '../../services/desktop';
import { usePlayerStore } from '../../stores/playerStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { GlyphPlay } from '../visual/SynapseIcons';
import { AlbumSleeveCard, formatDuration, formatRelativeTime } from './_shared';
import { sharedCredits } from './LinerNotes';
import './PersonalShelves.css';

// ---------------------------------------------------------------------------------------------
// "From the Same Hands": one credits lookup per seed album per week, shared across visits.
// ---------------------------------------------------------------------------------------------

const SAME_HANDS_KEY = 'synapse.sameHands.v1';
const SAME_HANDS_TTL_MS = 7 * 24 * 3600_000;
const SAME_HANDS_MAX_ENTRIES = 24;
const sameHandsInflight = new Map<string, Promise<AlbumSummary[]>>();

type SameHandsStore = Record<string, { at: number; albums: AlbumSummary[] }>;

function readSameHands(): SameHandsStore {
  try {
    const raw = localStorage.getItem(SAME_HANDS_KEY);
    return raw ? (JSON.parse(raw) as SameHandsStore) : {};
  } catch {
    return {};
  }
}

function writeSameHands(albumId: string, albums: AlbumSummary[]) {
  try {
    const store = readSameHands();
    store[albumId] = { at: Date.now(), albums };
    const keys = Object.keys(store).sort((a, b) => store[b].at - store[a].at);
    for (const k of keys.slice(SAME_HANDS_MAX_ENTRIES)) delete store[k];
    localStorage.setItem(SAME_HANDS_KEY, JSON.stringify(store));
  } catch {
    // storage full or unavailable: the in-memory promise still dedupes this session
  }
}

/** Cached credits lookup. Never called in private mode (it goes out to a credits service). */
export function sameHandsFor(seed: AlbumSummary): Promise<AlbumSummary[]> {
  const hit = readSameHands()[seed.id];
  if (hit && Date.now() - hit.at < SAME_HANDS_TTL_MS) return Promise.resolve(hit.albums);
  const existing = sameHandsInflight.get(seed.id);
  if (existing) return existing;
  const p: Promise<AlbumSummary[]> = Promise.resolve()
    .then(() => sharedCredits(seed))
    .then((albums: AlbumSummary[]) => {
      const clean = (albums ?? []).filter((a: AlbumSummary) => a && a.id !== seed.id).slice(0, 14);
      writeSameHands(seed.id, clean); // empty results are cached too: no retry storm
      return clean;
    })
    .catch((err: unknown) => {
      console.warn('[personal] shared credits failed', err);
      sameHandsInflight.delete(seed.id); // a failure may be transient: allow a later retry
      return [];
    });
  sameHandsInflight.set(seed.id, p);
  return p;
}

// ---------------------------------------------------------------------------------------------

/** Resume an album exactly where it was left: same track, same position, album queued around it. */
async function resumeFrom(point: ResumePoint): Promise<void> {
  const store = usePlayerStore.getState();
  let queue: Track[] = [point.track];
  let index = 0;
  if (point.track.albumId) {
    try {
      const detail = await bridge.getAlbumDetail(point.track.albumId);
      const i = detail.tracks.findIndex(
        (t) =>
          t.id === point.track.id ||
          (t.title === point.track.title &&
            (t.trackNumber ?? null) === (point.track.trackNumber ?? null) &&
            (t.discNumber ?? 1) === (point.track.discNumber ?? 1))
      );
      if (i >= 0) {
        queue = detail.tracks;
        index = i;
      }
    } catch {
      // play the single track; the album context is a nicety
    }
  }
  await store.playTrack(queue[index], queue, index, point.positionMs);
}

const Shelf: React.FC<{
  code: string;
  name: string;
  sub?: React.ReactNode;
  index: number;
  children: React.ReactNode;
}> = ({ code, name, sub, index, children }) => (
  <section className="ps-shelf" style={{ '--ps-i': index } as React.CSSProperties} aria-label={name}>
    <div className="ps-shelf__head">
      <span className="ps-shelf__code font-mono">{code}</span>
      <h3 className="ps-shelf__name font-display">{name}</h3>
      {sub ? <span className="ps-shelf__sub">{sub}</span> : null}
    </div>
    {children}
  </section>
);

export const PersonalShelves: React.FC = () => {
  const { events, saved, loaded } = useListeningHistory();
  const privateMode = useDesktop(s => s.status?.private ?? isPrivateMode());
  const [sameHands, setSameHands] = useState<AlbumSummary[]>([]);
  const [similar, setSimilar] = useState<AcousticMatch[]>([]);
  const [indexStatus, setIndexStatus] = useState<AcousticIndexStatus | null>(null);

  const playAlbum = usePlayerStore((s) => s.playAlbum);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggleSaveAlbum = usePlayerStore((s) => s.toggleSaveAlbum);
  const savedAlbumIds = usePlayerStore((s) => s.savedAlbumIds);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const openAlbum = useNavigationStore((s) => s.openAlbum);
  const openArtist = useNavigationStore((s) => s.openArtist);
  const openSearch = useNavigationStore((s) => s.openSearch);


  const resume = useMemo(
    () => continueListening(events, { excludeTrackId: currentTrackId }),
    [events, currentTrackId]
  );
  const bSides = useMemo(() => frequentlySkipped(events), [events]);
  const lost = useMemo(() => lostInRotation(events), [events]);
  const unplayed = useMemo(() => unplayedSaved(saved, events), [saved, events]);
  const tonight = useMemo(() => tonightsRecord(events, saved), [events, saved]);
  const handsSeed = useMemo(() => heavyRotationSeed(events), [events]);
  const soundSeed = useMemo(() => acousticSeed(events), [events]);

  useEffect(() => {
    if (privateMode || !handsSeed) {
      setSameHands([]);
      return;
    }
    let live = true;
    void sameHandsFor(handsSeed).then((albums) => live && setSameHands(albums));
    return () => {
      live = false;
    };
  }, [privateMode, handsSeed?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Acoustic similarity is computed on this machine from local files: allowed in private mode.
  useEffect(() => {
    if (!soundSeed) {
      setSimilar([]);
      return;
    }
    let live = true;
    void (async () => {
      const status = await acousticIndexLibrary();
      if (live) setIndexStatus(status);
      const matches = await acousticSimilar(soundSeed.id, 12);
      if (live) setSimilar(matches);
    })();
    return () => {
      live = false;
    };
  }, [soundSeed?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const onOpen = useCallback((a: AlbumSummary) => openAlbum(a.id, a.title), [openAlbum]);
  const onPlay = useCallback((a: AlbumSummary) => void playAlbum(a.id, 0), [playAlbum]);
  const onArtist = useCallback(
    (a: AlbumSummary) => (a.artistId ? openArtist(a.artistId, a.artistName) : openSearch(a.artistName)),
    [openArtist, openSearch]
  );
  const onToggleSave = useCallback((a: AlbumSummary) => void toggleSaveAlbum(a), [toggleSaveAlbum]);

  const albumRow = (albums: AlbumSummary[], caption?: (a: AlbumSummary) => string | null) => (
    <div className="ps-row">
      {albums.map((album) => (
        <div key={album.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <AlbumSleeveCard
            album={album}
            saved={savedAlbumIds.has(album.id)}
            onOpen={onOpen}
            onPlay={onPlay}
            onArtistClick={onArtist}
            onToggleSave={onToggleSave}
          />
          {caption ? <span className="ps-tile__meta font-mono">{caption(album)}</span> : null}
        </div>
      ))}
    </div>
  );

  if (!loaded) return null;
  const hasAnything =
    tonight || resume.length || bSides.length || lost.length || unplayed.length || sameHands.length || similar.length;
  if (!hasAnything) return null;

  let i = 0;
  const lostById = new Map(lost.map((l) => [l.album.id, l]));
  const similarTracks = similar.map((m) => m.track);

  return (
    <div className="ps">
      <div className="ps__masthead">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <h2 className="ps__title font-display">From your own shelves</h2>
          <span className="ps__kicker font-mono">Built on this machine from your listening</span>
        </div>
        {privateMode ? (
          <span className="ps__private font-mono" title="Private listening is on: no credit lookups leave this machine">
            <EyeOff size={12} /> Private
          </span>
        ) : null}
      </div>

      {tonight ? (
        <Shelf code="TNT-01" name="Tonight's Record" sub={new Date().toLocaleDateString(undefined, { weekday: 'long' })} index={i++}>
          <div className="ps-tonight print-plate print-plate--offset">
            {tonight.album.artworkUrl ? (
              <div className="ps-tonight__glow" style={{ backgroundImage: `url("${tonight.album.artworkUrl}")` }} />
            ) : null}
            <div className="ps-tonight__art" onClick={() => onOpen(tonight.album)}>
              <ArtworkPlate url={tonight.album.artworkUrl} alt={tonight.album.title} size="full" eager />
            </div>
            <div className="ps-tonight__body">
              <span className="ps__kicker font-mono">
                <Moon size={11} style={{ verticalAlign: -1, marginRight: 6 }} />
                The needle drops on
              </span>
              <div className="ps-tonight__album font-display" onClick={() => onOpen(tonight.album)}>
                {tonight.album.title}
              </div>
              <div className="ps-tonight__artist">{tonight.album.artistName}</div>
              <p className="ps-tonight__reason">{tonight.reason}</p>
              <div className="ps-tonight__actions">
                <button type="button" className="btn btn--primary" onClick={() => onPlay(tonight.album)}>
                  <GlyphPlay size={12} /> Play the record
                </button>
                <button type="button" className="btn" onClick={() => onOpen(tonight.album)}>
                  Open sleeve
                </button>
              </div>
            </div>
          </div>
        </Shelf>
      ) : null}

      {resume.length ? (
        <Shelf code="RSM-02" name="Continue Listening" sub="Right where the needle lifted" index={i++}>
          <div className="ps-row">
            {resume.map((p) => (
              <button
                key={p.album.id + p.track.id}
                type="button"
                className="ps-tile"
                onClick={() => void resumeFrom(p)}
                title={`Resume "${p.track.title}" at ${formatDuration(p.positionMs)}`}
              >
                <div className="ps-tile__art">
                  <ArtworkPlate url={p.album.artworkUrl} alt={p.album.title} size="full" />
                  <span className="ps-tile__badge font-mono">
                    <RotateCcw size={11} /> {formatDuration(p.positionMs)}
                  </span>
                </div>
                <div className="ps-progress" aria-hidden>
                  <span style={{ width: `${Math.round(p.progress * 100)}%` }} />
                </div>
                <span className="ps-tile__title">{p.album.title}</span>
                <span className="ps-tile__meta">
                  {p.track.trackNumber ? `${p.track.trackNumber}. ` : ''}
                  {p.track.title} · {formatRelativeTime(p.lastPlayedAt)}
                </span>
              </button>
            ))}
          </div>
        </Shelf>
      ) : null}

      {similar.length || (soundSeed && indexStatus?.running) ? (
        <Shelf
          code="SLT-03"
          name="Sounds Like This"
          sub={soundSeed ? `Heard in the grooves of “${soundSeed.title}”` : undefined}
          index={i++}
        >
          {similar.length ? (
            <div className="ps-row">
              {similar.map((m, idx) => (
                <button
                  key={m.track.id}
                  type="button"
                  className="ps-tile"
                  onClick={() => void playTrack(m.track, similarTracks, idx)}
                >
                  <div className="ps-tile__art">
                    <ArtworkPlate url={m.track.artworkUrl} alt={m.track.albumTitle} size="full" />
                    <span className="ps-tile__badge font-mono">
                      <Waves size={11} /> {Math.round(m.score * 100)}%
                    </span>
                  </div>
                  <span className="ps-tile__title">{m.track.title}</span>
                  <span className="ps-tile__meta">{m.track.artistName}</span>
                  {m.traits.length ? (
                    <span className="ps-match">
                      {m.traits.slice(0, 2).map((t) => (
                        <span key={t} className="ps-chip font-mono">
                          {t}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : (
            <span className="ps-note font-mono">
              Listening to your library… {indexStatus?.analyzed ?? 0} of {indexStatus?.total ?? 0} tracks fingerprinted.
            </span>
          )}
        </Shelf>
      ) : null}

      {sameHands.length && handsSeed ? (
        <Shelf code="SMH-04" name="From the Same Hands" sub={`Players and producers behind ${handsSeed.title}`} index={i++}>
          {albumRow(sameHands)}
        </Shelf>
      ) : null}

      {unplayed.length ? (
        <Shelf code="UNP-05" name="Still in the Shrink-Wrap" sub="Saved, never played" index={i++}>
          {albumRow(unplayed)}
        </Shelf>
      ) : null}

      {lost.length ? (
        <Shelf code="LIR-06" name="Lost in Rotation" sub="Records you wore in, gone quiet" index={i++}>
          {albumRow(
            lost.map((l) => l.album),
            (a) => {
              const l = lostById.get(a.id);
              return l ? `${l.completedListens} full listens · ${l.daysAway}d away` : null;
            }
          )}
        </Shelf>
      ) : null}

      {bSides.length ? (
        <Shelf code="BSD-07" name="B-Sides" sub="The ones you keep skipping. Give them the whole run." index={i++}>
          <div className="ps-bsides">
            {bSides.map((b) => (
              <button
                key={b.track.id}
                type="button"
                className="ps-bside"
                onClick={() => void playTrack(b.track, [b.track], 0)}
                title={`Skipped ${b.skips} of ${b.plays} plays, usually ${Math.round(b.meanHeard * 100)}% in`}
              >
                <ArtworkPlate url={b.track.artworkUrl} alt={b.track.albumTitle} size={40} />
                <span style={{ minWidth: 0 }}>
                  <span className="ps-tile__title" style={{ display: 'block' }}>
                    {b.track.title}
                  </span>
                  <span className="ps-tile__meta" style={{ display: 'block' }}>
                    {b.track.artistName} · {b.track.albumTitle}
                  </span>
                </span>
                <span className="ps-bside__meter font-mono">
                  <span>
                    <SkipForward size={10} style={{ verticalAlign: -1 }} /> {b.skips}× · {formatDuration(b.meanHeard * (b.track.durationMs || 0))} in
                  </span>
                  <span className="ps-bside__bar">
                    <span style={{ width: `${Math.round(b.skipRate * 100)}%` }} />
                  </span>
                </span>
              </button>
            ))}
          </div>
        </Shelf>
      ) : null}
    </div>
  );
};
