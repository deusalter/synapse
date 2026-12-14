// Drives the app's real SynapseVisualizerEngine outside the app, so a change to the engine or a
// family can be looked at (and screenshotted) without building Tauri.
//   ?f=<family>&sec=<section>&ms=<run time>&pal=<palette>&px=<pixel scale>&cover=<n | none>
//   &then=<family to switch to at 60%>&cover2=<cover to change to at 50%>&low=1 (low-power mode)
//   &hz=<analysis stream rate, default 60>
import { SynapseVisualizerEngine } from '../../src/visualizer/Engine';
import { setPerfPref } from '../../src/services/perfTier';
import type { VisualizerFamily, VisualizerPalette } from '../../src/types/synapse';
import { SimAudio, type Section } from './audio';

declare const __COVERS__: string[];

const params = new URLSearchParams(location.search);
const canvas = document.querySelector('canvas') as HTMLCanvasElement;
const family = (params.get('f') ?? 'synaptic_fluid') as VisualizerFamily;
const runMs = Number(params.get('ms') ?? 2500);

setPerfPref(params.get('low') === '1' ? 'low' : 'full');
const engine = new SynapseVisualizerEngine(canvas, {
  family,
  palette: (params.get('pal') ?? 'infrared_signal') as VisualizerPalette,
  pixelScale: Number(params.get('px') ?? 2),
});
engine.setAlbumArtAmount(Number(params.get('backdrop') ?? 0));

const sim = new SimAudio();
if (params.get('sec')) sim.forced = params.get('sec') as Section;
sim.t = 15.5;

// The app's analysis stream is its own 60 Hz clock, not the display's: feed it the same way
const hz = Number(params.get('hz') ?? 60);
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  sim.update(Math.min(0.1, (now - last) / 1000));
  last = now;
  engine.pushAudioFrame(sim.frame);
}, 1000 / hz);

function loadCover(src: string): Promise<HTMLCanvasElement> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 512;
      c.getContext('2d')!.drawImage(img, 0, 0, 512, 512);
      resolve(c);
    };
    img.src = src;
  });
}

async function main(): Promise<void> {
  const covers = typeof __COVERS__ !== 'undefined' ? __COVERS__ : [];
  const pick = params.get('cover') ?? '0';
  if (pick !== 'none' && covers.length) engine.setAlbumArt(await loadCover(covers[Number(pick) % covers.length]));
  engine.start();

  const then = params.get('then') as VisualizerFamily | null;
  if (then) setTimeout(() => engine.setConfig({ family: then }), runMs * 0.6);
  const cover2 = params.get('cover2');
  if (cover2) {
    setTimeout(
      async () => engine.setAlbumArt(cover2 === 'none' ? null : await loadCover(covers[Number(cover2) % covers.length])),
      runMs * 0.5
    );
  }
  setTimeout(() => {
    document.body.dataset.stats = JSON.stringify(engine.getStats());
    document.body.dataset.ready = '1';
  }, runMs);
}
void main();
