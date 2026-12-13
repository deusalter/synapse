// Builds the macOS app icon (src-tauri/icons/icon.icns) from the artwork in assets/icon.svg.
//
// macOS icons are not full-bleed: Apple's template puts the artwork on an ~824 px
// rounded "squircle" plate centred in a 1024 px canvas, transparent outside, so the
// icon sits at the same visual size as other apps in the Dock. This script:
//   1. composes that plate from the layers of assets/icon.svg (same gradients, grid,
//      dither, halo and emblem; the stepped Windows tile edge becomes a rounded rim),
//   2. rasterises it to a 1024x1024 PNG with a Chromium browser through playwright-core,
//   3. runs `tauri icon` into a scratch directory and copies ONLY icon.icns into
//      src-tauri/icons/ (the Windows PNG/ICO files are left alone).
//
// Usage: node scripts/generate-macos-icon.mjs [--out-dir <scratch dir>]
// Browser: Edge on Windows, Chrome elsewhere; override with SYNAPSE_BROWSER=<path>.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));

const outArg = process.argv.indexOf('--out-dir');
const scratch = resolve(outArg > 0 ? process.argv[outArg + 1] : join(tmpdir(), 'synapse-macos-icon'));
mkdirSync(scratch, { recursive: true });

// ---- 1. compose the plate ------------------------------------------------------------
const source = readFileSync('assets/icon.svg', 'utf8');
const defs = source.match(/<defs>([\s\S]*?)<\/defs>/)[1].replace(/<clipPath[\s\S]*?<\/clipPath>/, '');
// The three emblem layers (offset shadow, chromatic echo, flat emblem) keep their own transforms.
const emblem = [...source.matchAll(/<g transform="translate\([^"]*\) scale\(3\.5\)"[\s\S]*?<\/g>/g)]
  .map((m) => m[0])
  .join('\n');
if (!emblem.includes('#F4F1EA') || !defs.includes('nousPlateGrad')) throw Error('assets/icon.svg layout changed; update this script.');

const CANVAS = 1024;
const PLATE = 824; // Apple macOS icon template: 824x824 plate, ~185 corner radius
const INSET = (CANVAS - PLATE) / 2; // 100
const RADIUS = 185;
const k = PLATE / 256; // the source artwork is drawn on a 256 grid
const r = RADIUS / k; // corner radius in source units (~57.5)
const EMBLEM_SCALE = 0.9; // a little breathing room from the rounded rim

// The source uses <pattern> fills for its 16-unit grid and 8-unit dither. Chromium tiles
// patterns with visible diagonal seams at non-integer scales, so draw them explicitly.
let grid = '';
for (let i = 0; i <= 256; i += 16) grid += `M${i} 0 V256 M0 ${i} H256 `;
let dither = '';
let ditherBlue = '';
for (let y = 16; y < 240; y += 8) {
  for (let x = 16; x < 240; x += 8) {
    dither += `M${x} ${y}h2v2h-2Z`;
    ditherBlue += `M${x + 4} ${y + 4}h2v2h-2Z`;
  }
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    ${defs}
    <clipPath id="plate"><rect x="0" y="0" width="256" height="256" rx="${r}" ry="${r}" /></clipPath>
    <linearGradient id="rimLight" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#F4F1EA" stop-opacity="0.38" />
      <stop offset="0.5" stop-color="#F4F1EA" stop-opacity="0" />
    </linearGradient>
    <filter id="dropShadow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="${(12 / k).toFixed(3)}" />
      <feOffset dy="${(10 / k).toFixed(3)}" />
      <feComponentTransfer><feFuncA type="linear" slope="0.38" /></feComponentTransfer>
      <feMerge><feMergeNode /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>
  </defs>
  <g transform="translate(${INSET} ${INSET}) scale(${k})">
    <g filter="url(#dropShadow)">
      <rect x="0" y="0" width="256" height="256" rx="${r}" ry="${r}" fill="#090715" />
    </g>
    <g clip-path="url(#plate)">
      <rect x="0" y="0" width="256" height="256" fill="url(#nousPlateGrad)" />
      <path d="${grid}" stroke="#415FD6" stroke-opacity="0.14" stroke-width="1" fill="none" />
      <path d="${dither}" fill="#F4F1EA" fill-opacity="0.045" />
      <path d="${ditherBlue}" fill="#415FD6" fill-opacity="0.08" />
      <g opacity="0.08" shape-rendering="crispEdges">
        <path fill="#415FD6" d="M0 16 H16 V0 H128 V16 H96 V32 H64 V64 H32 V96 H16 V128 H0 Z" />
        <path fill="#E85838" d="M256 240 H240 V256 H128 V240 H160 V224 H192 V192 H224 V160 H240 V128 H256 Z" />
      </g>
      <circle cx="128" cy="128" r="102" fill="url(#synapseBloom)" />
      <!-- Registration brackets, pulled in so they clear the rounded corners -->
      <g shape-rendering="crispEdges">
        <path fill="#415FD6" fill-opacity="0.88" d="M34 34 H52 V38 H38 V52 H34 Z" />
        <path fill="#F2B84B" fill-opacity="0.82" d="M222 34 H204 V38 H218 V52 H222 Z" />
        <path fill="#F2B84B" fill-opacity="0.82" d="M34 222 H52 V218 H38 V204 H34 Z" />
        <path fill="#E85838" fill-opacity="0.88" d="M222 222 H204 V218 H218 V204 H222 Z" />
      </g>
      <g transform="translate(128 128) scale(${EMBLEM_SCALE}) translate(-128 -128)">
        ${emblem}
      </g>
    </g>
    <!-- Rim: cobalt edge, ivory light along the top, dark hairline outside -->
    <rect x="2" y="2" width="252" height="252" rx="${r - 2}" ry="${r - 2}" fill="none" stroke="#415FD6" stroke-opacity="0.68" stroke-width="3" />
    <rect x="1" y="1" width="254" height="254" rx="${r - 1}" ry="${r - 1}" fill="none" stroke="url(#rimLight)" stroke-width="1.2" />
    <rect x="0.25" y="0.25" width="255.5" height="255.5" rx="${r}" ry="${r}" fill="none" stroke="#05040D" stroke-opacity="0.6" stroke-width="0.5" />
  </g>
</svg>`;
writeFileSync(join(scratch, 'icon-macos.svg'), svg);

// ---- 2. rasterise to 1024x1024 --------------------------------------------------------
function browserPath() {
  if (process.env.SYNAPSE_BROWSER) return process.env.SYNAPSE_BROWSER;
  const candidates = {
    win32: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'],
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge'],
  }[process.platform] ?? [];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw Error('No Chromium browser found; set SYNAPSE_BROWSER to its executable.');
  return found;
}

const png = join(scratch, 'icon-1024.png');
const browser = await chromium.launch({ executablePath: browserPath(), headless: true });
try {
  const page = await browser.newPage({ viewport: { width: CANVAS, height: CANVAS }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg}</body></html>`);
  await page.locator('svg').screenshot({ path: png, omitBackground: true });
} finally {
  await browser.close();
}

// ---- 3. build the .icns and copy only that file -----------------------------------------
const iconsOut = join(scratch, 'icons-out');
const cli = resolve('node_modules/@tauri-apps/cli/tauri.js');
const run = spawnSync(process.execPath, [cli, 'icon', png, '-o', iconsOut], { stdio: 'inherit' });
if (run.status !== 0) throw Error('tauri icon failed.');
copyFileSync(join(iconsOut, 'icon.icns'), resolve('src-tauri/icons/icon.icns'));
console.log(`Wrote src-tauri/icons/icon.icns (source PNG: ${png})`);
