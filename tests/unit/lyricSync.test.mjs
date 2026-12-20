import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackClock } from '../../src/services/playbackClock.ts';
import { SeekReconciler } from '../../src/services/seekReconcile.ts';
import { buildTimeline } from '../../src/components/fullscreen/lyricTimeline.ts';
import { formatSourceCaption, formatSourceName, isSafeAttributionUrl } from '../../src/components/fullscreen/lyrics/lyricSource.ts';

test('PlaybackClock corrects negative drift monotonically without snapping backwards', () => {
  const clock = new PlaybackClock();
  // Start at 10_000 ms
  clock.onSnapshot(
    { positionMs: 10_000, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: 1000 },
    1000
  );

  // Inject a -180 ms negative offset (clock is running 180 ms ahead of backend)
  let prev = clock.sample(1000);
  for (let i = 1; i <= 40; i++) {
    const now = 1000 + i * 100;
    const truePos = 10_000 + i * 100 - 180;
    clock.onSnapshot(
      { positionMs: truePos, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: now - 5 },
      now
    );
    const cur = clock.sample(now);
    assert.ok(cur >= prev - 0.1, `expected monotonic progression, got ${cur} < ${prev}`);
    prev = cur;
  }

  // After 4s of gentle rate modulation, residual error should have converged below 15 ms
  const finalTrue = 10_000 + 40 * 100 - 180;
  const err = Math.abs(clock.sample(5000) - finalTrue);
  assert.ok(err < 15, `expected converged error < 15ms, got ${err.toFixed(1)}ms`);
});

test('PlaybackClock rejects transient IPC delay spikes via NTP minimum-delay filter', () => {
  const clock = new PlaybackClock();
  // Establish baseline IPC transit delay of 6 ms
  for (let i = 0; i < 10; i++) {
    const emit = 1000 + i * 100;
    clock.onSnapshot(
      { positionMs: 5000 + i * 100, isPlaying: true, isBuffering: false, trackId: 't2', clockMonoMs: emit },
      emit + 6
    );
  }

  // Deliver a delayed snapshot that sat in the IPC queue for 260 ms
  const spikeEmit = 2000;
  clock.onSnapshot(
    { positionMs: 6000, isPlaying: true, isBuffering: false, trackId: 't2', clockMonoMs: spikeEmit },
    spikeEmit + 266
  );

  // True audio at t = 2266 is 6260 ms (6000 + 260 ms elapsed since emit).
  // Clock must stay accurate and NOT jump backwards by 260 ms!
  const est = clock.sample(2266);
  assert.ok(
    Math.abs(est - 6260) < 25,
    `expected IPC spike compensation near 6260ms, got ${est.toFixed(1)}ms`
  );
});

test('PlaybackClock freezes during buffering/pause and snaps immediately on seek and track change', () => {
  const clock = new PlaybackClock();
  clock.onSnapshot(
    { positionMs: 20_000, isPlaying: true, isBuffering: false, trackId: 't3', clockMonoMs: 100 },
    105
  );
  assert.ok(clock.sample(205) > 20_080);

  // Buffering stalls audible position
  clock.onSnapshot(
    { positionMs: 20_200, isPlaying: true, isBuffering: true, trackId: 't3', clockMonoMs: 300 },
    305
  );
  const b1 = clock.sample(305);
  const b2 = clock.sample(1305);
  assert.equal(b1, b2, 'clock must freeze while buffering');

  // Explicit seek (>450ms jump) snaps immediately
  clock.onSnapshot(
    { positionMs: 95_000, isPlaying: true, isBuffering: false, trackId: 't3', clockMonoMs: 1395 },
    1400
  );
  assert.ok(Math.abs(clock.sample(1400) - 95_000) < 10, 'large seek discontinuity must snap immediately');

  // Track change resets immediately to new track start
  clock.onSnapshot(
    { positionMs: 120, isPlaying: true, isBuffering: false, trackId: 't4', clockMonoMs: 1500 },
    1505
  );
  assert.ok(clock.sample(1505) < 200, 'track change must reset position');
});

test('buildTimeline adapts synthetic word tempo to song speed and handles CJK scripts', () => {
  const fastLines = [
    { startMs: 1000, endMs: 3400, text: 'Running through the city with a rhythm in the stereo', translation: null, romanization: null, syllables: null, isBackground: false },
    { startMs: 3400, endMs: 5800, text: 'Every single syllable is hitting like a domino', translation: null, romanization: null, syllables: null, isBackground: false },
  ];
  const slowLines = [
    { startMs: 10_000, endMs: 18_500, text: 'Fade into the velvet haze', translation: null, romanization: null, syllables: null, isBackground: false },
    { startMs: 18_500, endMs: 27_000, text: 'Slowly drifting out of phase', translation: null, romanization: null, syllables: null, isBackground: false },
  ];

  const fastTimed = buildTimeline(fastLines);
  const slowTimed = buildTimeline(slowLines);
  assert.equal(fastTimed[0].realWords, false);
  assert.ok(
    slowTimed[0].vocalEndMs - 10_000 > (fastTimed[0].vocalEndMs - 1000) * 1.8,
    'slow shoegaze vocal span must adapt much longer than fast rap'
  );

  // Japanese moraic weights: small kana ょ glides much shorter than full mora き
  const jaTimed = buildTimeline([
    { startMs: 5000, endMs: 8000, text: 'きょうのそら', translation: null, romanization: null, syllables: null, isBackground: false },
    { startMs: 8000, endMs: 11000, text: 'あおくみえる', translation: null, romanization: null, syllables: null, isBackground: false },
  ]);
  const jaSyls = jaTimed[0].groups.flatMap((g) => g.syllables);
  const kiDur = jaSyls[0].endMs - jaSyls[0].startMs;
  const yoDur = jaSyls[1].endMs - jaSyls[1].startMs;
  assert.ok(yoDur < kiDur * 0.35, `small kana ょ (${yoDur}ms) should glide faster than き (${kiDur}ms)`);

  // Real word timings must pass through untouched
  const realTimed = buildTimeline([
    {
      startMs: 1000,
      endMs: 2500,
      text: 'Hello world',
      translation: null,
      romanization: null,
      syllables: [
        { startMs: 1000, endMs: 1450, text: 'Hello ' },
        { startMs: 1450, endMs: 2300, text: 'world' },
      ],
      isBackground: false,
    },
  ]);
  assert.equal(realTimed[0].realWords, true);
  assert.equal(realTimed[0].groups[1].syllables[0].startMs, 1450);
  assert.equal(realTimed[0].vocalEndMs, 2300);
});

test('PlaybackClock does not add stale IPC delay when clockMonoMs repeats (optimistic seek / volume update)', () => {
  const clock = new PlaybackClock();
  // Baseline ticks establish minOffset = 6ms
  clock.onSnapshot(
    { positionMs: 10_000, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: 1000 },
    1006
  );
  clock.onSnapshot(
    { positionMs: 10_100, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: 1100 },
    1106
  );

  // 220ms later, an optimistic store update arrives with new position 60_000 but SAME clockMonoMs=1100
  clock.onSnapshot(
    { positionMs: 60_000, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: 1100 },
    1326
  );
  // Must NOT jump to 60_220ms!
  assert.equal(clock.sample(1326), 60_000);
});

test('SeekReconciler clears immediately on coarse seekSeq ack and clears clockMonoMs on pre-seek overrides', () => {
  const rec = new SeekReconciler();
  rec.arm('tr1', 60_000, 1000, 3);

  // Stale pre-seek tick (seekSeq still 3) is overridden to expected position AND clockMonoMs cleared
  const stale = {
    positionMs: 12_000,
    isPlaying: true,
    currentTrack: { id: 'tr1' },
    clockMonoMs: 950,
    seekSeq: 3,
  };
  rec.reconcile(stale, 1040);
  assert.equal(stale.positionMs, 60_040);
  assert.equal(stale.clockMonoMs, undefined);
  assert.equal(rec.isArmed(), true);

  // Coarse MP3 seek lands +520ms away at 60_520ms with incremented seekSeq=4 -> settles immediately!
  const coarseAck = {
    positionMs: 60_520,
    isPlaying: true,
    currentTrack: { id: 'tr1' },
    clockMonoMs: 1055,
    seekSeq: 4,
  };
  rec.reconcile(coarseAck, 1060);
  assert.equal(coarseAck.positionMs, 60_520);
  assert.equal(coarseAck.clockMonoMs, 1055);
  assert.equal(rec.isArmed(), false);
});

test('PlaybackClock handles gapless track handoff without jumping ahead when fresh clockMonoMs arrives', () => {
  const clock = new PlaybackClock();
  clock.onSnapshot(
    { positionMs: 180_000, isPlaying: true, isBuffering: false, trackId: 't1', clockMonoMs: 5000 },
    5005
  );
  // Gapless handoff 200ms later emits Track 2 with fresh clockMonoMs=5200
  clock.onSnapshot(
    { positionMs: 0, isPlaying: true, isBuffering: false, trackId: 't2', clockMonoMs: 5200 },
    5205
  );
  // Must start at 0ms (not +200ms!)
  assert.equal(clock.sample(5205), 0);
});

test('buildTimeline groups Better Lyrics multi-syllable TTML spans into intact word boxes without spurious spaces', () => {
  const lines = [
    {
      startMs: 3725,
      endMs: 6373,
      text: 'Is this just fantasy?',
      translation: null,
      romanization: null,
      isBackground: false,
      syllables: [
        { startMs: 3725, endMs: 4140, text: 'Is ' },
        { startMs: 4140, endMs: 4526, text: 'this ' },
        { startMs: 4526, endMs: 4891, text: 'just ' },
        { startMs: 4891, endMs: 5274, text: 'fan' },
        { startMs: 5274, endMs: 5527, text: 'ta' },
        { startMs: 5527, endMs: 6373, text: 'sy?' },
      ],
    },
    {
      startMs: 25052,
      endMs: 28418,
      text: '(Ooh, poor)',
      translation: null,
      romanization: null,
      isBackground: true,
      syllables: [
        { startMs: 25052, endMs: 27549, text: '(Ooh, ' },
        { startMs: 27549, endMs: 28418, text: 'poor)' },
      ],
    },
  ];

  const timeline = buildTimeline(lines);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].realWords, true);
  assert.equal(timeline[0].groups.length, 4, '4 words: Is / this / just / fantasy?');
  assert.deepEqual(
    timeline[0].groups[3].syllables.map((s) => s.text),
    ['fan', 'ta', 'sy?']
  );
  assert.equal(timeline[0].groups[3].spaceBefore, true);
  assert.equal(timeline[0].groups[0].spaceBefore, false);
  assert.equal(timeline[1].groups.length, 2);
  assert.equal(timeline[1].groups[0].syllables[0].long, true, '2.5s held note flagged as long');
});

test('formatSourceCaption, formatSourceName, and isSafeAttributionUrl support Better Lyrics and Unison provenance', () => {
  assert.equal(formatSourceName('betterlyrics'), 'Better Lyrics');
  assert.equal(formatSourceName('unison'), 'Unison');
  assert.equal(formatSourceName('lrclib'), 'LRCLIB');
  assert.equal(formatSourceName('netease'), 'NetEase');
  assert.equal(formatSourceName('local'), 'Local');
  assert.equal(formatSourceName('none'), 'Archive');
  assert.equal(
    formatSourceCaption({ source: 'betterlyrics', hasWordSync: true, hasLineSync: true }),
    'Word-Sync · Better Lyrics'
  );
  assert.equal(
    formatSourceCaption({ source: 'unison', hasWordSync: true, hasLineSync: true }),
    'Word-Sync · Unison'
  );
  assert.equal(
    formatSourceCaption({ source: 'unison', hasWordSync: false, hasLineSync: true }),
    'Synced · Unison'
  );
  assert.equal(isSafeAttributionUrl('https://unison.betterlyrics.org/song/BSTsnWoslP4'), true);
  assert.equal(isSafeAttributionUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAttributionUrl('http://insecure.example.com'), false);
  assert.equal(isSafeAttributionUrl(null), false);
});
