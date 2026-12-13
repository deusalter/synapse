// Run after npm run build. Exercise the browser simulation without any external services.
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const dist = resolve('dist');
const browser = await chromium.launch({
  executablePath: process.env.SYNAPSE_EDGE_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.setDefaultTimeout(6500);
  const origin = 'http://synapse.test';
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const file = resolve(dist, url.pathname.slice(1) || 'index.html');
    return url.origin === origin && file.startsWith(dist + sep)
      ? route.fulfill({ path: file })
      : route.abort();
  });
  await page.goto(origin);
  const settings = page.locator('[data-nav-id="settings"]:visible').first();
  const segment = (name) => page.locator('[data-settings-segment="' + name + '"]');
  await settings.click();
  await segment('playback').click();
  const option = (name) => page.locator('[data-playback-preference-option="' + name + '"]');
  await option('local').click();
  await option('local').press('ArrowRight');
  await page.locator('[data-playback-preference-option="spotify"][aria-checked="true"]').waitFor();
  await segment('connections').click();
  await page.getByRole('button', { name: 'Test connection' }).click();
  await page.locator('[data-diagnostic="stream"][data-diagnostic-status="skipped"]').waitFor();
  assert.equal(await page.locator('[data-diagnostic]').count(), 3);
  await page.reload();
  await settings.click();
  await segment('playback').click();
  await page.locator('[data-playback-preference-option="spotify"][aria-checked="true"]').waitFor();
  console.log('Preferences persisted. All three diagnostic rows rendered.');
  await segment('customize').click();
  for (const theme of ['art_flood', 'nous_os', 'tdr_y2k', 'te_deck', 'acid_riso', 'prismatic']) {
    await page.locator('[data-theme-btn="' + theme + '"]').click();
    await page.waitForTimeout(550);
    const badge = page.getByRole('button', { name: /Show playback path details/ }).first();
    await badge.click();
    const dialog = page.getByRole('dialog', { name: 'Playback path' });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /NetEase/i);
    const box = await dialog.boundingBox();
    assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1101 && box.y + box.height <= 761, theme);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    console.log(theme + ' playback details passed');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
