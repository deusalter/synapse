// Run: node --test tests/audio-settings-model.test.mjs  (Node 22.18+ strips TS types)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  band,
  biquadResponseDb,
  curvePath,
  describeOutput,
  designBiquad,
  eqCurve,
  formatDb,
  formatHz,
  peakBoostDb,
  EQ_PRESETS,
} from '../src/components/views/audioSettingsModel.ts';

test('peaking band reaches its gain at the centre frequency (matches the engine)', () => {
  const c = designBiquad(band('peaking', 1000, 6, 1.4), 48000);
  assert.ok(Math.abs(biquadResponseDb(c, 1000, 48000) - 6) < 0.01);
  assert.ok(Math.abs(biquadResponseDb(c, 50, 48000)) < 0.2);
});

test('high-pass is -3 dB at cutoff, filters above Nyquist are identity', () => {
  const hp = designBiquad(band('highPass', 80, 0, 0.707), 44100);
  assert.ok(Math.abs(biquadResponseDb(hp, 80, 44100) + 3) < 0.1);
  const lp = designBiquad(band('lowPass', 30000, 0, 0.707), 44100);
  assert.deepEqual(lp, { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
});

test('curve includes preamp, flat preset is flat, bass boost preamp offsets its boost', () => {
  const flat = eqCurve({ enabled: true, preampDb: -2, bands: EQ_PRESETS[0].bands }, 50);
  assert.equal(flat.length, 50);
  assert.ok(flat.every((p) => Math.abs(p.db + 2) < 1e-6));
  const bass = EQ_PRESETS.find((p) => p.name === 'Bass boost');
  assert.ok(peakBoostDb({ enabled: true, preampDb: bass.preampDb, bands: bass.bands }) <= 0.5);
});

test('formatting and svg path', () => {
  assert.equal(formatHz(250), '250 Hz');
  assert.equal(formatHz(2500), '2.5 kHz');
  assert.equal(formatHz(12000), '12 kHz');
  assert.equal(formatDb(3), '+3.0 dB');
  assert.equal(formatDb(-0.04), '0.0 dB');
  const d = curvePath([{ hz: 20, db: 0 }, { hz: 20000, db: 15 }], 300, 100);
  assert.equal(d, 'M0.0,50.0 L300.0,0.0');
  assert.equal(
    describeOutput({ open: true, device: 'DAC', fallback: false, exclusive: true, sampleRate: 44100, channels: 2, sampleFormat: 'I24', note: null, reopenCount: 0 }),
    'DAC · 44.1 kHz · exclusive · I24'
  );
  assert.equal(describeOutput(undefined), 'Not open');
});
