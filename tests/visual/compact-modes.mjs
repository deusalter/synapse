// Mini player + windowed lyrics in the browser simulation, every theme.
// Run after a web build: node tests/visual/compact-modes.mjs [distDir] [shotDir]
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const dist = resolve(process.argv[2] ?? 'dist');
const shots = process.argv[3] ? resolve(process.argv[3]) : null;
if (shots) mkdirSync(shots, { recursive: true });
const THEMES = ['art_flood', 'nous_os', 'tdr_y2k', 'te_deck', 'acid_riso', 'prismatic'];

const browser = await chromium.launch({
  executablePath: process.env.SYNAPSE_EDGE_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.setDefaultTimeout(6500);
  const origin = 'http://synapse.test';
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const file = resolve(dist, url.pathname.slice(1) || 'index.html');
    return url.origin === origin && file.startsWith(dist + sep) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(origin);
  await page.waitForTimeout(800);
  // Start something playing so lyrics and art exist.
  await page.keyboard.press('Space');
  await page.waitForTimeout(600);

  for (const theme of THEMES) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('[data-nav-id="settings"]:visible').first().click();
    await page.locator('[data-settings-segment="customize"]').click();
    await page.locator(`[data-theme-btn="${theme}"]`).click();
    await page.waitForTimeout(400);

    // Entry points are visible in the title bar of every theme.
    const miniBtn = page.getByRole('button', { name: 'Mini player', exact: true });
    const lyricsBtn = page.getByRole('button', { name: 'Lyrics window', exact: true });
    assert.ok(await miniBtn.isVisible(), `${theme}: mini entry visible`);
    assert.ok(await lyricsBtn.isVisible(), `${theme}: lyrics entry visible`);

    await miniBtn.click();
    await page.setViewportSize({ width: 440, height: 136 });
    const mini = page.getByRole('region', { name: 'Mini player' });
    await mini.waitFor();
    assert.equal(await page.locator('.synapse-shell').isVisible(), false, 'shell hidden');
    await mini.hover();
    if (shots) await page.screenshot({ path: `${shots}/${theme}-mini-h.png` });

    // Keyboard reachable controls.
    await page.getByRole('button', { name: /^(Play|Pause)$/ }).focus();
    assert.ok(await page.getByRole('button', { name: 'Previous track' }).isVisible());

    // Square layout: shape-driven and toggle-driven.
    await page.setViewportSize({ width: 320, height: 320 });
    await page.locator('.cmp-mini--square').waitFor();
    await page.mouse.move(160, 160);
    if (shots) await page.screenshot({ path: `${shots}/${theme}-mini-sq.png` });
    await page.getByRole('button', { name: 'Borderless' }).click();
    await page.locator('.cmp--borderless').waitFor();
    await page.getByRole('button', { name: 'Show frame' }).click();

    // Lyrics window via L.
    await page.keyboard.press('l');
    await page.setViewportSize({ width: 440, height: 680 });
    const lyr = page.getByRole('region', { name: 'Lyrics window' });
    await lyr.waitFor();
    await page.waitForTimeout(500);
    if (shots) await page.screenshot({ path: `${shots}/${theme}-lyrics.png` });

    // Escape restores the full window with the shell intact.
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('.synapse-shell').waitFor();
    assert.equal(await lyr.count(), 0);
    console.log(theme + ' compact modes passed');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
