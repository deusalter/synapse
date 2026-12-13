// Run: node --test tests/unit/
// Pure logic behind Discover's personal shelves and the listening ledger (no DOM, no audio).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acousticSeed,
  classifyListen,
  computeStats,
  continueListening,
  eventsFromHistoryEntries,
  frequentlySkipped,
  heavyRotationSeed,
  lostInRotation,
  monthlyRecap,
  normalizeEvents,
  tonightsRecord,
  unplayedSaved,
} from '../../src/services/listeningInsights.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 12, 21, 0, 0).getTime(); // 12 Dec 2026, 9pm local

function track(id, over = {}) {
  return {
    id,
    provider: 'local',
    providerId: id,
    title: `Track ${id}`,
    artistName: 'Artist A',
    albumTitle: 'Album One',
    albumId: 'local:album:one',
    trackNumber: 1,
    durationMs: 4 * MIN,
    artworkUrl: null,
    ...over,
  };
}

function ev(t, startedAt, playedMs, positionMs = playedMs, completed = false) {
  return { track: t, startedAt, playedMs, positionMs, completed };
}

test('classifies completed, partial, skip and accidental plays', () => {
  const t = track('a');
  assert.equal(classifyListen(ev(t, NOW, 4 * MIN, 4 * MIN, true)), 'completed');
  assert.equal(classifyListen(ev(t, NOW, 3.9 * MIN, 3.9 * MIN, false)), 'completed', 'stopped in the last seconds');
  assert.equal(classifyListen(ev(t, NOW, 1_500, 1_500)), 'accidental');
  assert.equal(classifyListen(ev(t, NOW, 2_000, 3 * MIN)), 'accidental', 'resume stopped instantly');
  assert.equal(classifyListen(ev(t, NOW, 40_000, 40_000)), 'skip');
  assert.equal(classifyListen(ev(t, NOW, 3 * MIN, 3 * MIN)), 'partial');
});

test('a very short track is not a mis-click just for being short', () => {
  const t = track('s', { durationMs: 8_000 });
  assert.equal(classifyListen(ev(t, NOW, 3_000, 3_000)), 'skip');
});

test('normalizeEvents sorts newest first, drops junk, accepts epoch seconds', () => {
  const t = track('a');
  const out = normalizeEvents([
    ev(t, NOW - DAY, 1000),
    null,
    { track: { title: 'no id' }, startedAt: NOW },
    { ...ev(t, Math.floor(NOW / 1000), 1000) },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].startedAt, Math.floor(NOW / 1000) * 1000);
  assert.deepEqual(normalizeEvents('nope'), []);
});

test('reconstructs play lengths from a start-only history', () => {
  const a = track('a');
  const b = track('b');
  const events = eventsFromHistoryEntries(
    [
      { id: 1, playedAt: NOW - 10 * MIN, track: a },
      { id: 2, playedAt: NOW - 9 * MIN - 58_000, track: b }, // a played only 2s
    ],
    NOW
  );
  assert.equal(events[0].track.id, 'b');
  assert.equal(events[0].completed, true);
  assert.equal(classifyListen(events[1]), 'accidental');
});

test('continue listening resumes the exact track and position, ignoring mis-clicks', () => {
  const t3 = track('t3', { trackNumber: 3 });
  const t1 = track('t1', { trackNumber: 1 });
  const other = track('x', { albumTitle: 'Done Album', albumId: 'local:album:done' });
  const events = [
    ev(t1, NOW - 1 * MIN, 1_200, 1_200), // stray click on track 1 afterwards
    ev(t3, NOW - 30 * MIN, 95_000, 95_000), // the real stopping point
    ev(other, NOW - 2 * DAY, 4 * MIN, 4 * MIN, true),
  ];
  const resume = continueListening(events, { now: NOW });
  assert.equal(resume.length, 1);
  assert.equal(resume[0].track.id, 't3');
  assert.equal(resume[0].positionMs, 95_000);
  assert.ok(resume[0].progress > 0.39 && resume[0].progress < 0.4);
  assert.equal(continueListening(events, { now: NOW, excludeTrackId: 't3' }).length, 0);
  assert.equal(continueListening(events, { now: NOW + 40 * DAY }).length, 0, 'outside window');
});

test('B-Sides counts deliberate skips only', () => {
  const s = track('skipme');
  const misclick = track('misclick');
  const events = [
    ev(s, NOW - 1 * DAY, 20_000),
    ev(s, NOW - 2 * DAY, 30_000),
    ev(s, NOW - 3 * DAY, 4 * MIN, 4 * MIN, true),
    ev(misclick, NOW - 1 * DAY, 800),
    ev(misclick, NOW - 2 * DAY, 900),
    ev(misclick, NOW - 3 * DAY, 700),
  ];
  const b = frequentlySkipped(events);
  assert.deepEqual(b.map((x) => x.track.id), ['skipme']);
  assert.equal(b[0].skips, 2);
  assert.equal(b[0].plays, 3);
});

test('lost in rotation needs repeat full listens and a long silence', () => {
  const old = track('o', { albumTitle: 'Worn In', albumId: 'local:album:worn' });
  const fresh = track('f', { albumTitle: 'Current', albumId: 'local:album:cur' });
  const events = [
    ev(fresh, NOW - DAY, 4 * MIN, 4 * MIN, true),
    ev(fresh, NOW - 60 * DAY, 4 * MIN, 4 * MIN, true),
    ev(fresh, NOW - 61 * DAY, 4 * MIN, 4 * MIN, true),
    ...[70, 80, 90].map((d) => ev(old, NOW - d * DAY, 4 * MIN, 4 * MIN, true)),
    ev(old, NOW - 2 * DAY, 1_000, 1_000), // a mis-click doesn't bring it back into rotation
  ];
  const lost = lostInRotation(events, { now: NOW });
  assert.deepEqual(lost.map((l) => l.album.title), ['Worn In']);
  assert.equal(lost[0].daysAway, 70);
});

test('unplayed saved albums match across providers by title and artist', () => {
  const played = track('p', { albumTitle: 'Geogaddi (Remastered)', artistName: 'Boards of Canada', albumId: 'local:album:g' });
  const saved = [
    { id: 'spotify:album:1', provider: 'spotify', providerId: '1', title: 'Geogaddi', artistName: 'Boards of Canada', releaseType: 'album' },
    { id: 'spotify:album:2', provider: 'spotify', providerId: '2', title: 'Untouched', artistName: 'Someone', releaseType: 'album' },
  ];
  const out = unplayedSaved(saved, [ev(played, NOW - DAY, 3 * MIN, 3 * MIN)]);
  assert.deepEqual(out.map((a) => a.id), ['spotify:album:2']);
  // a mis-click alone leaves an album unplayed
  const out2 = unplayedSaved(saved, [ev(played, NOW - DAY, 500, 500)]);
  assert.equal(out2.length, 2);
});

test("tonight's record is stable within a day and skips last week's records", () => {
  const recent = track('r', { albumTitle: 'Recent', albumId: 'local:album:r' });
  const classic = track('c', { albumTitle: 'Classic', albumId: 'local:album:c' });
  const events = [
    ev(recent, NOW - DAY, 4 * MIN, 4 * MIN, true),
    ev(classic, NOW - 20 * DAY, 4 * MIN, 4 * MIN, true),
  ];
  const a = tonightsRecord(events, [], NOW);
  const b = tonightsRecord(events, [], NOW + 2 * 3600_000 - 1);
  assert.equal(a.album.title, 'Classic');
  assert.equal(a.album.id, b.album.id);
  assert.equal(tonightsRecord([], [], NOW), null);
});

test('seeds: heavy rotation album and newest deliberate local track', () => {
  const x = track('x', { albumTitle: 'Heavy', albumId: 'local:album:h' });
  const y = track('y', { albumTitle: 'Light', albumId: 'spotify:album:l', provider: 'spotify' });
  const events = [
    ev(y, NOW - MIN, 60_000, 60_000),
    ev(x, NOW - 2 * DAY, 4 * MIN, 4 * MIN, true),
    ev(x, NOW - 3 * DAY, 4 * MIN, 4 * MIN, true),
  ];
  assert.equal(heavyRotationSeed(events, NOW).title, 'Heavy');
  assert.equal(acousticSeed(events).id, 'x');
});

test('stats keep mis-clicks out of every total but count them', () => {
  const a = track('a', { artistName: 'Alpha' });
  const b = track('b', { artistName: 'Beta', albumTitle: 'B Album', albumId: 'b' });
  const from = new Date(2026, 11, 1).getTime();
  const to = new Date(2027, 0, 1).getTime();
  const events = [
    ev(a, new Date(2026, 11, 10, 21).getTime(), 4 * MIN, 4 * MIN, true),
    ev(a, new Date(2026, 11, 11, 21).getTime(), 4 * MIN, 4 * MIN, true),
    ev(b, new Date(2026, 11, 11, 22).getTime(), 30_000, 30_000),
    ev(b, new Date(2026, 11, 11, 23).getTime(), 1_000, 1_000),
    ev(b, new Date(2026, 10, 3, 9).getTime(), 4 * MIN, 4 * MIN, true), // November: not in range
  ];
  const s = computeStats(events, from, to);
  assert.equal(s.completedListens, 2);
  assert.equal(s.skips, 1);
  assert.equal(s.accidentalClicks, 1);
  assert.equal(s.listenedMs, 8 * MIN + 30_000);
  assert.equal(s.completionRate, 2 / 3);
  assert.equal(s.topArtists[0].label, 'Alpha');
  assert.equal(s.peakHour, 21);
  assert.equal(s.longestStreakDays, 2);
  assert.deepEqual(s.newArtists, ['Alpha'], 'Beta was first heard in November');
  assert.equal(s.hourly.reduce((x, y) => x + y, 0), s.listenedMs);
});

test('monthly recap compares with the previous month', () => {
  const a = track('a', { artistName: 'Alpha' });
  const events = [
    ev(a, new Date(2026, 11, 5, 20).getTime(), 4 * MIN, 4 * MIN, true),
    ev(a, new Date(2026, 11, 6, 20).getTime(), 4 * MIN, 4 * MIN, true),
    ev(a, new Date(2026, 10, 6, 20).getTime(), 4 * MIN, 4 * MIN, true),
  ];
  const r = monthlyRecap(events, 2026, 11);
  assert.equal(r.listenedDelta, 1);
  assert.match(r.headline, /Alpha/);
  assert.ok(r.lines.some((l) => /up 100%/.test(l)));
  assert.ok(r.lines.some((l) => /accidental/.test(l)));
  const quiet = monthlyRecap([ev(a, new Date(2026, 9, 2).getTime(), 900, 900)], 2026, 9);
  assert.equal(quiet.stats.listenedMs, 0);
  assert.equal(quiet.stats.accidentalClicks, 1);
});
