// Renders lab frames to PNG for review.
//   node mockups/visualizer-lab/shoot.mjs <outDir> "f=horizon&sec=drop&ff=400" ["f=..."]
// Each query is fast-forwarded by its ff= frame count at a fixed 60 Hz step, then captured.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [outDir, ...queries] = process.argv.slice(2);
const EDGE = process.env.SYNAPSE_EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const W = Number(process.env.SHOT_W ?? 1280);
const H = Number(process.env.SHOT_H ?? 720);

fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-gpu', '--enable-webgl'],
});
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') console.log(`[${m.type()}] ${m.text()}`);
});
page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));

// SHOT_PAGE=engine-check.html shoots the real engine instead of the lab
const base = pathToFileURL(path.join(here, process.env.SHOT_PAGE ?? 'index.html')).href;
for (const q of queries) {
  const hud = q.includes('hud=') ? '' : '&hud=0';
  const t0 = Date.now();
  await page.goto(`${base}?${q}${hud}&freeze=1`);
  await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 120000 });
  const name = q.replace(/[^a-z0-9]+/gi, '_').slice(0, 80);
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
  const stats = await page.evaluate(() => document.body.dataset.stats ?? '');
  console.log(`${name}.png  ${Date.now() - t0} ms  ${stats}`);
}
await browser.close();
