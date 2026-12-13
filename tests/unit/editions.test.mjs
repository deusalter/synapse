// Run: node --experimental-strip-types --test tests/unit/editions.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAlbumTitle,
  groupAlbums,
  findSiblings,
  compareRecordings,
  groupKeyFor,
  normalizeArtist,
} from '../../src/components/views/editions/editionModel.ts';
import { createEditionPrefs, EDITION_PREFS_KEY } from '../../src/components/views/editions/editionPrefs.ts';

let n = 0;
const alb = (o) => ({
  id: `a${++n}`,
  provider: 'spotify',
  providerId: `p${n}`,
  artistName: 'The Beatles',
  releaseType: 'album',
  ...o,
});
const trk = (title, durationMs, isrc = null) => ({
  id: `t${++n}`, provider: 'spotify', providerId: `t${n}`, title, artistName: 'X', albumTitle: 'Y', durationMs, isrc,
});

test('parses edition descriptors but keeps non-edition parentheticals', () => {
  assert.deepEqual(parseAlbumTitle('Abbey Road (Remastered 2009)').base, 'Abbey Road');
  assert.equal(parseAlbumTitle('Abbey Road (Remastered 2009)').kind, 'remaster');
  assert.equal(parseAlbumTitle('Abbey Road (Remastered 2009)').tagYear, 2009);
  assert.equal(parseAlbumTitle('Rumours - Super Deluxe').base, 'Rumours');
  assert.equal(parseAlbumTitle('Nevermind (30th Anniversary Super Deluxe)').kind, 'legacy');
  assert.equal(parseAlbumTitle('Thriller (Legacy Edition)').kind, 'legacy');
  assert.equal(parseAlbumTitle('Hybrid Theory (Bonus Edition) [Remastered]').base, 'Hybrid Theory');
  assert.equal(parseAlbumTitle('Weezer (Blue Album)').base, 'Weezer (Blue Album)');
  assert.equal(parseAlbumTitle('(What\'s the Story) Morning Glory?').base, "(What's the Story) Morning Glory?");
  assert.equal(parseAlbumTitle('Random Access Memories (Remixes)').tags.length, 0);
  assert.equal(parseAlbumTitle('MTV Unplugged in New York').kind, 'original');
  assert.equal(parseAlbumTitle('Good Kid (Clean)').kind, 'clean');
  assert.notEqual(parseAlbumTitle('÷').baseKey, parseAlbumTitle('+').baseKey);
});

test('artist normalization drops features and leading "the"', () => {
  assert.equal(normalizeArtist('The Beatles'), normalizeArtist('Beatles'));
  assert.equal(normalizeArtist('Beyoncé feat. Jay-Z'), normalizeArtist('Beyonce'));
});

test('groups editions across providers and keeps local + representative ranking', () => {
  const groups = groupAlbums([
    alb({ title: 'Abbey Road (Remastered 2009)', releaseYear: 2009, trackCount: 17 }),
    alb({ title: 'Abbey Road', provider: 'deezer', releaseYear: 1969, trackCount: 17 }),
    alb({ title: 'Abbey Road (Super Deluxe Edition)', releaseYear: 2019, trackCount: 40 }),
    alb({ title: 'Let It Be', releaseYear: 1970 }),
  ]);
  assert.equal(groups.length, 2);
  const ar = groups[0];
  assert.equal(ar.editions.length, 3);
  assert.equal(ar.primary.kind, 'original');
  assert.equal(ar.primary.album.provider, 'deezer');
});

test('guards: self-titled records, singles vs albums, different artists, remix albums', () => {
  const groups = groupAlbums([
    alb({ title: 'Weezer', artistName: 'Weezer', releaseYear: 1994, trackCount: 10 }),
    alb({ title: 'Weezer', artistName: 'Weezer', releaseYear: 2001, trackCount: 10 }),
    alb({ title: 'Help!', releaseYear: 1965 }),
    alb({ title: 'Help!', releaseType: 'single', releaseYear: 1965 }),
    alb({ title: 'Help!', artistName: 'Someone Else', releaseYear: 1965 }),
    alb({ title: 'Discovery', artistName: 'Daft Punk', trackCount: 14 }),
    alb({ title: 'Discovery', artistName: 'Daft Punk', provider: 'deezer', trackCount: 3 }),
    alb({ title: 'RAM', artistName: 'Daft Punk' }),
    alb({ title: 'RAM (Remixes)', artistName: 'Daft Punk' }),
  ]);
  assert.equal(groups.length, 9);
});

test('compilations with the same generic title but different years stay apart', () => {
  const groups = groupAlbums([
    alb({ title: 'Greatest Hits', artistName: 'Queen', releaseType: 'compilation', releaseYear: 1981, provider: 'deezer' }),
    alb({ title: 'Greatest Hits', artistName: 'Queen', releaseType: 'compilation', releaseYear: 2004 }),
  ]);
  assert.equal(groups.length, 2);
});

test('preferences and splits are honored; extras only join existing groups', () => {
  const orig = alb({ title: 'Rumours', artistName: 'Fleetwood Mac', releaseYear: 1977 });
  const dlx = alb({ title: 'Rumours (Super Deluxe)', artistName: 'Fleetwood Mac', releaseYear: 2013 });
  const local = alb({ title: 'Rumours', artistName: 'Fleetwood Mac', provider: 'local' });
  const strayLocal = alb({ title: 'Tusk', artistName: 'Fleetwood Mac', provider: 'local' });
  const key = groupKeyFor(orig);

  let g = groupAlbums([orig, dlx], { preferred: { [key]: dlx.id } }, [local, strayLocal]);
  assert.equal(g.length, 1);
  assert.equal(g[0].editions.length, 3);
  assert.equal(g[0].primary.album.id, dlx.id);
  assert.equal(g[0].preferred, true);

  g = groupAlbums([orig, dlx], { splits: { [key]: [dlx.id] } });
  assert.equal(g.length, 2);

  const sib = findSiblings(orig, [dlx, local, strayLocal]);
  assert.deepEqual(sib.editions.map((e) => e.album.id).sort(), [orig.id, dlx.id, local.id].sort());
  assert.equal(sib.primary.album.provider, 'local');
});

test('recording evidence: ISRC, durations, tracklists, UPC', () => {
  const ref = { tracks: [trk('Come Together', 259000, 'GBAYE0601690'), trk('Something', 182000, 'GBAYE0601691')] };
  assert.equal(
    compareRecordings(ref, { tracks: [trk('Come Together - Remastered 2009', 259500, 'GBAYE0601690'), trk('Something', 182400, 'GBAYE0601691')] }).verdict,
    'same-release'
  );
  const remaster = compareRecordings(ref, { tracks: [trk('Come Together - 2019 Mix', 260000, 'GBUM71903894'), trk('Something (2019 Mix)', 183000, 'GBUM71903895')] });
  assert.equal(remaster.verdict, 'same-recordings');
  assert.equal(remaster.isrcOverlap, 0);
  const live = compareRecordings(ref, { tracks: [trk('Come Together (Live)', 301000), trk('Something - Live', 210000)] });
  assert.equal(live.verdict, 'variant');
  const wrong = compareRecordings(ref, { tracks: [trk('Other Song', 100000), trk('Another', 100000)] });
  assert.equal(wrong.verdict, 'mismatch');
  assert.equal(compareRecordings({ tracks: [], upc: '1' }, { tracks: [], upc: '1' }).verdict, 'same-release');
  assert.equal(compareRecordings({ tracks: [] }, { tracks: [] }).verdict, 'unknown');
});

test('prefs persist across instances (reopen) and survive bad JSON', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const a = createEditionPrefs(storage);
  const album = alb({ title: 'Abbey Road' });
  a.setPreferred('k', album);
  a.split('k2', 'x');
  const b = createEditionPrefs(storage);
  assert.equal(b.preferredFor('k'), album.id);
  assert.equal(b.summary(album.id)?.title, 'Abbey Road');
  assert.deepEqual(b.getState().splits.k2, ['x']);
  b.clearPreferred('k');
  assert.equal(createEditionPrefs(storage).preferredFor('k'), null);
  mem.set(EDITION_PREFS_KEY, '{nope');
  assert.equal(createEditionPrefs(storage).preferredFor('k'), null);
});
