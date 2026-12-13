// Offline integration checks against the production frontend after npm run build.
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const dist = resolve('dist');
const origin = 'http://synapse.test';
const browser = await chromium.launch({
  executablePath: process.env.SYNAPSE_EDGE_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: {width: 1240, height: 800} });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = resolve(dist, url.pathname.slice(1) || 'index.html');
    return url.origin === origin && path.startsWith(dist + sep) ? route.fulfill({path}) : route.abort();
  });
  const nav = id => page.locator('[data-nav-id="' + id + '"]:visible').first().click();
  const segment = id => page.locator('[data-settings-segment="' + id + '"]').click();
  await page.goto(origin);
  await nav('settings');
  await segment('playback');
  const privacy = page.getByRole('switch', { name: 'Private listening' });
  await privacy.click();
  assert.equal(await privacy.getAttribute('aria-checked'),'true');
  await segment('shortcuts');
  const assign = page.getByRole('button', { name: 'Set shortcut for Next track' });
  await assign.click();
  await page.keyboard.press('Control+Shift+N');
  await assign.getByText('Ctrl+Shift+N').waitFor();
  await page.reload();
  await nav('settings');
  await segment('shortcuts');
  await assign.getByText('Ctrl+Shift+N').waitFor();
  await segment('system');
  await page.getByText('Playback error log', {exact:true}).waitFor();
  await segment('playback');
  await privacy.waitFor();
  assert.equal(await privacy.getAttribute('aria-checked'),'true');
  await privacy.click();
  console.log('Privacy, shortcut persistence and system panel passed');
  await nav('discover');
  await page.getByRole('button',{name:/Open Album/i}).first().click();
  await page.locator('.ln-trigger').click();
  const dialog = page.getByRole('dialog',{name:/Liner notes for/});
  await dialog.waitFor();
  await dialog.getByRole('button',{name:'Next page'}).click();
  await dialog.getByText('Personnel',{exact:true}).first().waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  console.log('Liner notes opened, turned and closed');
  await page.keyboard.press('q');
  const shuffle = page.locator('.qd-chip');
  await shuffle.click();
  const albums = page.getByRole('radio',{name:'Albums'});
  await albums.click();
  assert.equal(await albums.getAttribute('aria-checked'),'true');
  await page.getByRole('button',{name:'Undo last queue change'}).click();
  assert.equal(await albums.getAttribute('aria-checked'),'false');
  console.log('Album shuffle and undo passed');
  await page.keyboard.press('q');

  // Hold both native responses so no network or timing assumptions can mask a blocking UI.
  await page.evaluate(() => {
    window.pendingNotes = {};
    window.__TAURI_INTERNALS__ = {
      metadata: {currentWindow: {label: 'main'}, currentWebview: {label: 'main'}},
      invoke(command, {query} = {}) {
        if (!command.startsWith('liner_notes_')) return Promise.resolve(null);
        return new Promise((resolve, reject) => {
          window.pendingNotes[command] = (source) => {
            if (source === 'error') return reject('offline');
            if (source === 'miss') return resolve(null);
            resolve({
              status: 'found', queryTitle: query.title, queryArtist: query.artistName,
              release: {mbid: source === 'edition' ? 'release' : '', title: query.title, artistCredit: query.artistName,
                formats: [], labels: [], rights: [], secondaryTypes: []},
              personnel: [], contributors: [], tracks: [], images: [], sessions: [], sources: [],
              history: {summary: source + ' history'},
            });
          };
        });
      },
    };
  });
  await page.locator('.ln-trigger').click();
  await dialog.getByText('Track list',{exact:true}).waitFor();
  const respond = (cmd,source) => page.evaluate(([cmd,source])=>window.pendingNotes[cmd](source), [cmd,source]);
  await respond('liner_notes_quick','album');
  await dialog.getByText('album history',{exact:true}).waitFor();
  await respond('liner_notes_get','edition');
  await dialog.getByText('edition history',{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'Refresh'}).click();
  assert.ok(await dialog.getByText('edition history',{exact:true}).isVisible());
  await respond('liner_notes_get','error');
  await dialog.getByRole('button',{name:'Retry'}).waitFor();
  assert.ok(await dialog.getByText('edition history',{exact:true}).isVisible());
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.locator('.ln-trigger').click();
  await dialog.getByText('Track list',{exact:true}).waitFor();
  await respond('liner_notes_get','edition');
  await dialog.getByText('edition history',{exact:true}).waitFor();
  await respond('liner_notes_quick','album');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await dialog.getByText('edition history',{exact:true}).isVisible());
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.setViewportSize({width:900, height:750});
  await page.locator('.ln-trigger').click();
  await dialog.locator('.ln-cover').waitFor();
  await respond('liner_notes_quick','miss');
  await dialog.getByRole('button',{name:'Next page'}).click();
  await dialog.getByText('Track list',{exact:true}).waitFor();
  await respond('liner_notes_get','error');
  await dialog.getByRole('button',{name:'Retry'}).waitFor();
  assert.ok(await dialog.getByText('Track list',{exact:true}).isVisible());
  await dialog.getByRole('button',{name:'Retry'}).click();
  await respond('liner_notes_get','edition');
  await dialog.getByRole('button',{name:'Refresh'}).waitFor();
  assert.ok(await dialog.getByText('Track list',{exact:true}).isVisible());
  assert.deepEqual(errors,[]);
  console.log('Instant track list, incremental credits, retry and late results passed');
} finally {await browser.close();}
