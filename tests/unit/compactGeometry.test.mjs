// Run: node --test tests/unit/compactGeometry.test.mjs  (Node 22.18+ strips TS types)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampRectToArea,
  defaultPlacement,
  findActiveLineIndex,
  isMostlyVisible,
  layoutForSize,
  miniLyricPair,
  parseRect,
  PRESET_SIZE,
  resolveCompactRect,
} from '../../src/components/compact/compactGeometry.ts';

const AREA = { x: 0, y: 0, w: 1920, h: 1040 };

test('layout follows window shape', () => {
  assert.equal(layoutForSize(440, 136), 'horizontal');
  assert.equal(layoutForSize(320, 320), 'square');
  assert.equal(layoutForSize(400, 300), 'square');
  assert.equal(layoutForSize(0, 0), 'horizontal');
  // presets agree with their own layout
  assert.equal(layoutForSize(PRESET_SIZE.horizontal.w, PRESET_SIZE.horizontal.h), 'horizontal');
  assert.equal(layoutForSize(PRESET_SIZE.square.w, PRESET_SIZE.square.h), 'square');
});

test('rects are clamped into the work area', () => {
  assert.deepEqual(clampRectToArea({ x: 1800, y: 1000, w: 440, h: 136 }, AREA), { x: 1480, y: 904, w: 440, h: 136 });
  assert.deepEqual(clampRectToArea({ x: -50, y: -50, w: 3000, h: 100 }, AREA), { x: 0, y: 0, w: 1920, h: 100 });
});

test('default placement: mini bottom-right, lyrics right-centered', () => {
  assert.deepEqual(defaultPlacement('mini', { w: 440, h: 136 }, AREA), { x: 1456, y: 880, w: 440, h: 136 });
  const l = defaultPlacement('lyrics', { w: 440, h: 680 }, AREA);
  assert.equal(l.y, 180);
  assert.equal(l.x, 1456);
});

test('remembered rect reused only when visible and same layout', () => {
  const remembered = { x: 100, y: 100, w: 500, h: 150 };
  assert.deepEqual(resolveCompactRect('mini', 'horizontal', remembered, AREA), remembered);
  // layout switch keeps the spot, uses the new preset size
  assert.deepEqual(resolveCompactRect('mini', 'square', remembered, AREA), { x: 100, y: 100, w: 320, h: 320 });
  // off-screen (monitor unplugged) falls back to default placement
  const off = { x: 5000, y: 100, w: 500, h: 150 };
  assert.deepEqual(resolveCompactRect('mini', 'horizontal', off, AREA), defaultPlacement('mini', PRESET_SIZE.horizontal, AREA));
  // too-small remembered sizes grow to the mode minimum
  assert.ok(resolveCompactRect('lyrics', 'horizontal', { x: 10, y: 10, w: 100, h: 100 }, AREA).h >= 360);
  assert.equal(isMostlyVisible({ x: 1800, y: 0, w: 400, h: 100 }, AREA), false);
});

test('parseRect rejects junk', () => {
  assert.equal(parseRect(null), null);
  assert.equal(parseRect({ x: 1, y: 2, w: 'a', h: 4 }), null);
  assert.equal(parseRect({ x: 1, y: 2, w: 10, h: 400 }), null);
  assert.deepEqual(parseRect({ x: 1, y: 2, w: 300, h: 400 }), { x: 1, y: 2, w: 300, h: 400 });
});

const LINES = [
  { startMs: 1000, endMs: 3000, text: 'first' },
  { startMs: 3000, endMs: 5000, text: '' },
  { startMs: 5000, endMs: 7000, text: 'second' },
  { startMs: 6000, endMs: 7000, text: '(ooh)', isBackground: true },
  { startMs: 20000, endMs: 22000, text: 'third' },
];

test('active line lookup', () => {
  assert.equal(findActiveLineIndex(LINES, 0), -1);
  assert.equal(findActiveLineIndex(LINES, 1000), 0);
  assert.equal(findActiveLineIndex(LINES, 5500), 2);
  assert.equal(findActiveLineIndex(LINES, 99999), 4);
  assert.equal(findActiveLineIndex([], 10), -1);
});

test('mini lyric pair skips blanks/background and clears in long gaps', () => {
  assert.deepEqual(miniLyricPair(LINES, 500), { current: '', next: 'first', index: -1 });
  assert.equal(miniLyricPair(LINES, 3500).current, 'first');
  assert.equal(miniLyricPair(LINES, 3500).next, 'second');
  const mid = miniLyricPair(LINES, 6500);
  assert.equal(mid.current, 'second');
  assert.equal(mid.next, 'third');
  // 7000 end + 4000 gap -> blank during the instrumental break
  assert.equal(miniLyricPair(LINES, 12000).current, '');
  assert.equal(miniLyricPair(LINES, 21000).current, 'third');
});
