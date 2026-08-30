import { chromium } from 'playwright-core';
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EDGE_PATH =
  process.env.SYNAPSE_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT_DIR = path.resolve('test-artifacts/screenshots/pages');
const PORT = 4174;
const URL = `http://127.0.0.1:${PORT}/`;

fs.mkdirSync(OUT_DIR, { recursive: true });

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server at ${url} did not become ready within ${timeoutMs}ms`);
}

async function waitFrames(page, n = 18) {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        let i = 0;
        function step() {
          i++;
          if (i >= count) resolve();
          else requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      }),
    n,
  );
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {}
}

async function run() {
  const server = spawn(
    'cmd.exe',
    ['/c', 'npx.cmd', 'vite', 'preview', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'],
    { stdio: 'pipe' },
  );

  let browser = null;
  try {
    await waitForServer(URL);

    browser = await chromium.launch({
      executablePath: EDGE_PATH,
      headless: true,
      args: ['--use-gl=angle', '--use-angle=d3d11', '--enable-webgl', '--ignore-gpu-blocklist'],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    await page.goto(URL, { waitUntil: 'networkidle' });
    await waitFrames(page, 20);
    await page.waitForTimeout(400);

    const shot = async (name) => {
      const p = path.join(OUT_DIR, name);
      await page.screenshot({ path: p });
      console.log(`[SHOT] ${name}`);
    };

    // 1. Library — Saved Albums (unblurred!)
    await page.locator('.synapse-rail button').filter({ hasText: /Library/i }).first().click();
    await waitFrames(page, 18);
    await page.waitForTimeout(350);
    await shot('page-01-library-saved-albums.png');

    // 2. Library — Liked Tracks
    const likedTab = page.locator('.synapse-main button').filter({ hasText: /Liked Tracks/i }).first();
    if (await likedTab.count()) {
      await likedTab.click();
      await page.waitForTimeout(350);
    }
    await shot('page-02-library-liked-tracks.png');

    // 3. Library — Playlists
    const playlistsTab = page.locator('.synapse-main button').filter({ hasText: /Playlists/i }).first();
    if (await playlistsTab.count()) {
      await playlistsTab.click();
      await page.waitForTimeout(350);
    }
    await shot('page-03-library-playlists.png');

    // 4. Playlist Detail (click into first playlist)
    const openPlaylistBtn = page.locator('.synapse-main button').filter({ hasText: /Open|Late Night|Ambient|Mix/i }).first();
    const playlistCard = page.locator('.synapse-main article, .synapse-main [role="button"], .synapse-main .print-plate').first();
    if (await openPlaylistBtn.count()) {
      await openPlaylistBtn.click();
      await waitFrames(page, 16);
      await page.waitForTimeout(400);
    } else if (await playlistCard.count()) {
      await playlistCard.click();
      await waitFrames(page, 16);
      await page.waitForTimeout(400);
    }
    await shot('page-04-playlist-detail.png');

    // Back to Library -> Local Folders
    await page.locator('.synapse-rail button').filter({ hasText: /Library/i }).first().click();
    await page.waitForTimeout(300);
    const localTab = page.locator('.synapse-main button').filter({ hasText: /Local/i }).first();
    if (await localTab.count()) {
      await localTab.click();
      await page.waitForTimeout(350);
    }
    await shot('page-05-library-local-folders.png');

    // Library -> History
    const historyTab = page.locator('.synapse-main button').filter({ hasText: /History/i }).first();
    if (await historyTab.count()) {
      await historyTab.click();
      await page.waitForTimeout(350);
    }
    await shot('page-06-library-history.png');

    // Search — Empty Explore Grid
    await page.locator('.synapse-rail button').filter({ hasText: /Search/i }).first().click();
    await page.waitForTimeout(350);
    await shot('page-07-search-empty-explore.png');

    // Search — Scrolled to Track Results
    const searchInput = page.locator('.synapse-main input').first();
    await searchInput.fill('Autechre');
    await page.waitForTimeout(450);
    await page.evaluate(() => {
      const m = document.querySelector('.synapse-main');
      if (m) m.scrollTop = 580;
    });
    await page.waitForTimeout(250);
    await shot('page-08-search-tracks-results.png');

    // Connections — Spotify, NetEase QR, Last.fm
    await page.locator('.synapse-rail button').filter({ hasText: /Connections/i }).first().click();
    await page.waitForTimeout(350);
    await page.evaluate(() => {
      const m = document.querySelector('.synapse-main');
      if (m) m.scrollTop = 560;
    });
    await page.waitForTimeout(250);
    await shot('page-09-connections-providers.png');

    // Connections — Discord RPC + Audio Engine + Shortcuts
    await page.evaluate(() => {
      const m = document.querySelector('.synapse-main');
      if (m) m.scrollTop = 1480;
    });
    await page.waitForTimeout(250);
    await shot('page-10-connections-discord-audio.png');

    await browser.close();
    browser = null;
    killTree(server.pid);
    process.exit(0);
  } catch (err) {
    console.error('[CAPTURE FAILED]', err);
    if (browser) await browser.close().catch(() => {});
    killTree(server.pid);
    process.exit(1);
  }
}

run();
