// Queue engine tests for the browser preview (mirrors src-tauri/src/commands/queue.rs tests).
// Run: node --test tests/queue/queue-engine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Q from '../../src/services/queueEngine.ts';

function seeded(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

const t = (id, album = 'x', n = 0) => ({
  id,
  provider: 'local',
  providerId: id,
  title: id,
  artistName: 'A',
  artistId: null,
  albumTitle: album,
  albumId: album,
  albumArtist: null,
  trackNumber: n,
  discNumber: null,
  durationMs: 1000,
  artworkUrl: null,
});
const tracks = (n) => Array.from({ length: n }, (_, i) => t(`t${i}`, 'x', i));
const ids = (s) => s.queue.map((x) => x.id);

function started(q, idx, rng = seeded(1)) {
  const s = {
    currentTrack: null,
    queue: [],
    queueIndex: 0,
    shuffle: false,
    shuffleMode: 'tracks',
    repeatMode: 'off',
    queueOrigin: [],
    playNextCount: 0,
    queueHistory: [],
  };
  Q.replaceQueue(s, q, idx, rng);
  s.currentTrack = s.queue[s.queueIndex];
  return s;
}
const play = (s, tr) => {
  if (tr) s.currentTrack = tr;
  return tr;
};

test('shuffle plays every track once per pass', () => {
  const rng = seeded(7);
  const s = started(tracks(12), 3);
  s.repeatMode = 'all';
  Q.setShuffle(s, true, rng);
  assert.equal(s.queue[0].id, 't3');
  for (let pass = 0; pass < 3; pass++) {
    const seen = new Set([s.currentTrack.id]);
    for (let i = 0; i < 11; i++) {
      const tr = play(s, Q.advance(s, rng));
      assert.ok(!seen.has(tr.id), 'repeat inside a pass');
      seen.add(tr.id);
    }
    assert.equal(seen.size, 12);
    const last = s.currentTrack.id;
    const tr = play(s, Q.advance(s, rng));
    assert.notEqual(tr.id, last);
  }
});

test('visible shuffled order is the play order; unshuffle restores', () => {
  const rng = seeded(3);
  const s = started(tracks(8), 2);
  Q.setShuffle(s, true, rng);
  const shown = ids(s);
  assert.equal(Q.peekNext(s), 1);
  const tr = play(s, Q.advance(s, rng));
  assert.equal(tr.id, shown[1]);
  Q.setShuffle(s, false, rng);
  assert.deepEqual(ids(s), tracks(8).map((x) => x.id));
  assert.equal(s.queue[s.queueIndex].id, tr.id);
});

test('Previous follows actual history and Next returns', () => {
  const s = started(tracks(10), 0);
  play(s, Q.jump(s, 6));
  play(s, Q.advance(s));
  assert.equal(s.currentTrack.id, 't7');
  assert.equal(play(s, Q.goBack(s)).id, 't6');
  assert.equal(play(s, Q.goBack(s)).id, 't0');
  assert.equal(Q.advance(s).id, 't6');
});

test('Play Next is FIFO and survives shuffle and jumps', () => {
  const rng = seeded(5);
  const s = started(tracks(10), 0);
  Q.addNext(s, [t('a', 'y', 1)]);
  Q.addNext(s, [t('b', 'y', 2)]);
  assert.deepEqual(ids(s).slice(0, 3), ['t0', 'a', 'b']);
  Q.setShuffle(s, true, rng);
  assert.deepEqual(ids(s).slice(0, 3), ['t0', 'a', 'b']);
  play(s, Q.jump(s, 7));
  assert.equal(ids(s)[s.queueIndex + 1], 'a');
  assert.equal(play(s, Q.advance(s, rng)).id, 'a');
  assert.equal(s.playNextCount, 1);
  Q.setShuffle(s, false, rng);
  assert.equal(ids(s)[s.queueIndex + 1], 'b');
});

test('album shuffle keeps each album in order', () => {
  const q = [];
  for (const a of ['p', 'q', 'r', 's']) for (let n = 0; n < 4; n++) q.push(t(`${a}${n}`, a, n));
  const s = started(q, 1);
  s.shuffleMode = 'albums';
  Q.setShuffle(s, true, seeded(11));
  const got = ids(s);
  assert.deepEqual(got.slice(0, 3), ['p1', 'p2', 'p3']);
  for (const a of ['q', 'r', 's']) {
    const pos = [0, 1, 2, 3].map((n) => got.indexOf(`${a}${n}`));
    pos.slice(1).forEach((p, i) => assert.equal(p, pos[i] + 1));
  }
});

test('undo restores edits and keeps the playing track', () => {
  const s = started(tracks(5), 1);
  const before = Q.captureQueue(s);
  assert.ok(Q.removeAt(s, 3));
  assert.ok(Q.queueDiffers(before, s));
  play(s, Q.advance(s));
  Q.restoreQueue(s, before);
  assert.deepEqual(ids(s), tracks(5).map((x) => x.id));
  assert.equal(s.queue[s.queueIndex].id, 't2');
});

test('remove and move keep the Play Next block', () => {
  const s = started(tracks(6), 0);
  Q.addNext(s, [t('a'), t('b')]);
  assert.equal(Q.removeAt(s, 0), false);
  assert.ok(Q.removeAt(s, 1));
  assert.equal(s.playNextCount, 1);
  assert.ok(Q.moveEntry(s, 5, 1));
  assert.deepEqual(ids(s).slice(1, 3), ['t4', 'b']);
  assert.equal(s.playNextCount, 2);
  assert.ok(Q.moveEntry(s, 1, 5));
  assert.equal(s.playNextCount, 1);
});

test('repeat off stops at the end', () => {
  const s = started(tracks(2), 1);
  assert.equal(Q.advance(s), null);
  assert.equal(Q.peekNext(s), null);
  s.repeatMode = 'all';
  assert.equal(Q.peekNext(s), 0);
});
